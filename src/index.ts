import { Plugin } from "@opencode/plugin"
import type { SessionHooks } from "@opencode/plugin/promise/session"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { Tool } from "@opencode/schema/tool"

import {
  auditVerdictStatus,
  buildAuditPrompt,
  parseAuditDecision,
  type AuditDecision,
  type AuditVerdict,
} from "./audit.ts"
import { applyAuditDecision } from "./curate.ts"
import { buildMemoryInjection, formatRecords } from "./format.ts"
import {
  MemoryDeleteInput,
  MemoryListInput,
  MemoryReadInput,
  MemorySaveInput,
  MemoryStatsInput,
  MemoryUpdateInput,
  TaskAddInput,
  TaskListInput,
  TaskSetInput,
  TaskUpdateInput,
} from "./schemas.ts"
import {
  MemoryStore,
  normalizeKind,
  type MemoryInput as StoreMemoryInput,
  type MemoryKind,
  type MemoryQuery,
  type MemoryRecord,
} from "./store.ts"
import {
  appendTaskItems,
  normalizeTaskStatus,
  parseTaskContent,
  pendingTaskItems,
  renderTaskContent,
  updateTaskItem,
  type TaskDraft,
  type TaskItem,
  type TaskStatus,
} from "./tasks.ts"

const PLUGIN_ID = "stayAlive"
const DEFAULT_LIMIT = 20
const DEFAULT_MAX_CHARS = 8000
const MEMORY_MARKER = "=== stayAlive memory (long-term SQLite store) ==="
const MEMORY_MARKER_END = "=== end stayAlive memory ==="

interface TaskLoopState {
  count: number
  stalls: number
  lastHash: string
}

export interface Config {
  readonly dbPath?: string
  readonly inject: boolean
  readonly maxInjectChars: number
  readonly maxInjectPerMemory: number
  readonly maxInjectRecords: number
  readonly autoRelevantLimit: number
  readonly skills: boolean
  readonly tasks: boolean
  readonly maxTaskContinuations: number
  readonly maxTaskStalls: number
  readonly curate: boolean
  readonly audit: boolean
  readonly curateTimeoutMs: number
  readonly maxCuratedUpdates: number
}

export function readConfig(options: Readonly<Record<string, unknown>>): Config {
  const num = (name: string, fallback: number, min: number, max: number): number => {
    const raw = options[name]
    const value =
      typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw.trim()) : NaN
    if (!Number.isFinite(value)) return fallback
    return Math.max(min, Math.min(max, Math.round(value)))
  }
  const bool = (name: string, fallback: boolean): boolean => {
    const raw = options[name]
    if (typeof raw === "boolean") return raw
    if (typeof raw === "string") {
      const value = raw.toLowerCase().trim()
      if (["1", "true", "yes", "on"].includes(value)) return true
      if (["0", "false", "no", "off"].includes(value)) return false
    }
    return fallback
  }
  const pathOption =
    typeof options.dbPath === "string" && options.dbPath.trim() !== ""
      ? options.dbPath.trim()
      : typeof options.database === "string" && options.database.trim() !== ""
        ? options.database.trim()
        : undefined
  return {
    dbPath: pathOption,
    inject: bool("inject", true),
    maxInjectChars: num("maxInjectChars", 6000, 500, 40000),
    maxInjectPerMemory: num("maxInjectPerMemory", 1200, 100, 10000),
    maxInjectRecords: num("maxInjectRecords", 30, 1, 200),
    autoRelevantLimit: num("autoRelevantLimit", 8, 0, 50),
    skills: bool("skills", true),
    tasks: bool("tasks", true),
    maxTaskContinuations: num("maxTaskContinuations", 10, 0, 100),
    maxTaskStalls: num("maxTaskStalls", 3, 1, 20),
    curate: options.curate !== undefined ? bool("curate", true) : bool("autoCurate", true),
    audit: bool("audit", true),
    curateTimeoutMs: num("curateTimeoutMs", 120000, 50, 600000),
    maxCuratedUpdates: num("maxCuratedUpdates", 30, 1, 100),
  }
}

function skillIdFor(record: MemoryRecord): string {
  const raw = record.key ?? `memory-${record.id}`
  const slug = raw
    .toLowerCase()
    .replace(/^skill[:/_]+/, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 64)
  return `stayalive-memory-${slug || record.id}`
}

function skillDescriptionFor(record: MemoryRecord): string {
  const firstLine = record.content.trim().split("\n")[0] ?? ""
  const summary = (record.description ?? "").trim() || firstLine.replace(/^#+\s*/, "").trim()
  const clipped = summary.length > 140 ? summary.slice(0, 137) + "..." : summary
  return `[stayAlive memory #${record.id}] ${clipped || record.kind}`
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value)
  return undefined
}

function asBool(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value
  if (value === "true") return true
  if (value === "false") return false
  return undefined
}

function asKind(value: unknown): MemoryKind | undefined {
  return normalizeKind(value)
}

const MEMORY_EXTRA_FIELDS = [
  "title",
  "status",
  "category",
  "description",
  "goal",
  "topic",
  "trigger",
  "source",
] as const

function taskMetaFrom(input: Record<string, unknown>): Partial<StoreMemoryInput> {
  const meta: Record<string, unknown> = {}
  for (const field of ["title", "goal", "description"]) {
    if (!(field in input)) continue
    meta[field] = typeof input[field] === "string" ? input[field] : null
  }
  return meta as Partial<StoreMemoryInput>
}

function memoryExtrasFrom(input: Record<string, unknown>): Partial<StoreMemoryInput> {
  const extras: Record<string, unknown> = {}
  for (const field of MEMORY_EXTRA_FIELDS) {
    if (field in input) extras[field] = input[field]
  }
  return extras as Partial<StoreMemoryInput>
}

function asTags(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string")
  if (typeof value === "string") return value.split(",")
  return undefined
}

function asTaskStatus(value: unknown): TaskStatus | undefined {
  return normalizeTaskStatus(value)
}

function asTaskDrafts(value: unknown): TaskDraft[] | undefined {
  if (!Array.isArray(value)) return undefined
  const drafts: TaskDraft[] = []
  for (const item of value) {
    if (!item || typeof item !== "object") continue
    const record = item as Record<string, unknown>
    const text = asString(record.text)
    if (!text || text.trim() === "") continue
    const status = asTaskStatus(record.status)
    drafts.push(status ? { text: text.trim(), status } : { text: text.trim() })
  }
  return drafts.length > 0 ? drafts : undefined
}

function hashRecords(records: readonly MemoryRecord[]): string {
  let value = 5381
  const feed = (text: string) => {
    for (let index = 0; index < text.length; index++) value = ((value << 5) + value + text.charCodeAt(index)) >>> 0
  }
  for (const record of records) {
    feed(`${record.id}:${record.scope}:${record.content};`)
  }
  return value.toString(36)
}

function projectScopeFor(directory: string): string {
  const explicit =
    (typeof process.env.STAYALIVE_SCOPE === "string" && process.env.STAYALIVE_SCOPE.trim()) ||
    (typeof process.env.STAYALIVE_PROJECT === "string" && process.env.STAYALIVE_PROJECT.trim())
  if (explicit) return explicit.startsWith("project:") || explicit === "global" ? explicit : `project:${explicit}`
  return `project:${directory}`
}

function scopesForProject(projectScope: string): string[] {
  const seen = new Set<string>(["global", projectScope])
  if (projectScope.startsWith("project:")) {
    const raw = projectScope.slice("project:".length)
    const parts = raw.split(/[\\/]/).filter(Boolean)
    for (let i = parts.length - 1; i >= 1; i--) seen.add(`project:${parts.slice(0, i).join("/")}`)
    const base = parts.at(-1)
    if (base) seen.add(`project:${base}`)
  }
  return [...seen]
}

function sortScore(record: MemoryRecord): number {
  return (record.pinned ? 1e9 : 0) + record.importance * 1e6 + record.updated_at
}

function selectRecords(store: MemoryStore, query: MemoryQuery, scopes: readonly string[], limit: number): MemoryRecord[] {
  const collected: MemoryRecord[] = []
  for (const scope of scopes) collected.push(...store.list({ ...query, scope }))
  const seen = new Set<number>()
  return collected
    .filter((record) => {
      if (seen.has(record.id)) return false
      seen.add(record.id)
      return true
    })
    .sort((a, b) => sortScore(b) - sortScore(a))
    .slice(0, limit)
}

function promptTextFromMessageContent(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  for (const part of content) {
    if (!part || typeof part !== "object") continue
    const record = part as { type?: unknown; text?: unknown }
    if ((record.type === undefined || record.type === "text") && typeof record.text === "string")
      parts.push(record.text)
  }
  return parts.join("\n")
}

function extractPromptText(event: SessionHooks["context"]): string {
  const eventRecord = event as unknown as Record<string, unknown>
  const promptRecord = eventRecord.prompt as Record<string, unknown> | undefined
  const nestedPrompt = promptRecord?.prompt as Record<string, unknown> | undefined
  if (typeof nestedPrompt?.text === "string") return nestedPrompt.text.slice(-4000)
  if (typeof promptRecord?.text === "string") return promptRecord.text.slice(-4000)
  const messages = eventRecord.messages
  if (Array.isArray(messages)) {
    const texts: string[] = []
    for (const message of messages.slice(-8)) {
      if (!message || typeof message !== "object") continue
      const record = message as { role?: unknown; content?: unknown }
      if (typeof record.role === "string" && record.role !== "user") continue
      const text = promptTextFromMessageContent(record.content)
      if (text.trim() !== "") texts.push(text)
    }
    return texts.slice(-3).join("\n").slice(-4000)
  }
  return ""
}

function appendSystemBlock(system: unknown, block: string): void {
  if (!Array.isArray(system)) return
  for (const part of system) {
    if (part && typeof part === "object") {
      const target = part as { text?: unknown; content?: unknown }
      const current = typeof target.text === "string" ? target.text : typeof target.content === "string" ? target.content : undefined
      if (current === undefined) continue
      const start = current.indexOf(MEMORY_MARKER)
      if (start === -1) {
        const next = `${current}\n\n${block}`
        if (typeof target.text === "string") target.text = next
        else if (typeof target.content === "string") target.content = next
        return
      }
      const endIndex = current.indexOf(MEMORY_MARKER_END, start)
      const end = endIndex === -1 ? current.length : endIndex + MEMORY_MARKER_END.length
      const next = `${current.slice(0, start)}${block}${current.slice(end)}`
      if (typeof target.text === "string") target.text = next
      else if (typeof target.content === "string") target.content = next
      return
    }
  }
  system.push({ text: block })
}


const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "into", "when", "where", "which", "what",
  "your", "you", "are", "was", "were", "will", "would", "should", "could", "can", "may", "might", "must",
  "not", "but", "all", "any", "our", "their", "there", "here", "then", "than", "them", "they", "his", "her",
  "its", "about", "after", "before", "over", "under", "again", "also", "please", "just", "very", "more",
  "some", "such", "only", "own", "same", "does", "did", "doing", "been", "being", "has", "had", "how",
])

const CJK_STOP_TOKENS = new Set([
  "请你", "帮我", "我们", "你们", "他们", "这个", "那个", "这些", "那些", "一下", "可以", "需要", "然后",
  "已经", "还是", "就是", "不要", "没有", "什么", "怎么", "为了", "如果", "因为", "所以", "但是", "一个",
  "进行", "以及", "或者", "并且", "麻烦", "谢谢", "现在", "这里", "那里", "自己", "如何", "是否",
])

function tokenizePrompt(text: string): string[] {
  const seen = new Set<string>()
  const tokens: string[] = []
  const lower = text.toLowerCase()
  const pushToken = (token: string) => {
    if (!token || seen.has(token)) return
    seen.add(token)
    tokens.push(token)
  }

  for (const raw of lower.match(/[a-z0-9][a-z0-9_.\/:-]*/g) ?? []) {
    const token = raw.replace(/^[-./:]+|[-./:]+$/g, "")
    if (token.length < 3 || token.length > 64 || STOPWORDS.has(token)) continue
    if (/^\d+$/.test(token)) continue
    pushToken(token)
  }

  for (const chunk of lower.match(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g) ?? []) {
    if (chunk.length < 2) continue
    if (chunk.length <= 8 && !CJK_STOP_TOKENS.has(chunk)) pushToken(chunk)
    for (let index = 0; index + 1 < chunk.length; index++) {
      const bigram = chunk.slice(index, index + 2)
      if (!CJK_STOP_TOKENS.has(bigram)) pushToken(bigram)
    }
  }

  return tokens.slice(0, 24)
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx: Context) {
    const config = readConfig(ctx.options ?? {})
    const store = new MemoryStore(config.dbPath)
    try {
      store.stats()
    } catch (error) {
      console.warn(`[stayAlive] cannot open memory database at ${store.path}:`, error)
    }

    const projectScope = projectScopeFor(ctx.location?.directory ?? process.cwd())
    const readScopes = scopesForProject(projectScope)
    const sessionScopeFor = (sessionID?: string): string => (sessionID ? `session:${sessionID}` : projectScope)
    const readScopesForSession = (sessionID?: string): string[] => {
      const scopes = [...readScopes]
      if (sessionID) scopes.push(`session:${sessionID}`)
      return scopes
    }
    const pinnedForSession = (sessionID?: string): MemoryRecord[] => {
      const records: MemoryRecord[] = []
      const seen = new Set<number>()
      for (const scope of readScopesForSession(sessionID)) {
        for (const record of store.list({ pinned: true, scope, limit: 200 })) {
          if (seen.has(record.id)) continue
          seen.add(record.id)
          records.push(record)
        }
      }
      return records.sort((a, b) => sortScore(b) - sortScore(a))
    }
    const scopeForWrite = (requested?: string, sessionID?: string): string => {
      if (!requested || requested.trim() === "") return projectScope
      const value = requested.trim()
      if (value === "project") return projectScope
      if (value === "session") return sessionScopeFor(sessionID)
      return value
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "memory_save",
        description:
          `Save or update a long-term memory in stayAlive's SQLite store (${store.path}). ` +
          `Use whenever the user states a durable requirement, preference, decision, project fact, workflow, or skill worth remembering in future sessions. ` +
          `Passing an existing key updates that memory instead of creating a duplicate. Set pinned=true only for standing rules that must always apply. ` +
          `Default scope is "${projectScope}"; pass scope="global" for knowledge shared across projects.`,
        input: MemorySaveInput,
        execute: async (rawInput, context): Promise<Tool.Result> => {
          const input = (rawInput ?? {}) as Record<string, unknown>
          const content = asString(input.content)
          if (!content || content.trim() === "") throw new Error("content is required")
          const before = store.getByKey(asString(input.key) ?? "")
          const record = store.upsert({
            key: input.key === undefined ? null : (asString(input.key) ?? null),
            kind: asKind(input.kind) ?? "key_memory",
            content,
            tags: asTags(input.tags),
            scope: scopeForWrite(asString(input.scope), String(context.sessionID)),
            session_id: String(context.sessionID),
            importance: asNumber(input.importance),
            pinned: asBool(input.pinned),
            ...memoryExtrasFrom(input),
          })
          try {
            await ctx.storage.set("stayAlive.lastSaveAt", Date.now())
          } catch {
            // storage is best-effort metadata only; SQLite is the source of truth
          }
          const action = before ? "Updated" : "Saved"
          return {
            content:
              `${action} memory #${record.id}${record.key ? ` key=${record.key}` : ""} [${record.kind}] ` +
              `scope=${record.scope}${record.pinned ? " pinned" : ""}\n${record.content}`,
            metadata: { id: record.id, key: record.key, kind: record.kind, scope: record.scope },
          }
        },
      })

      editor.add({
        name: "memory_list",
        description:
          `Search and list long-term memories from stayAlive's SQLite store. Without a scope filter it covers ${readScopes.join(", ")}, plus session:<sessionID>, ` +
          `ordered by pinned, importance, then recency. Filter with query text (content/key/tag substring), kind, tag, scope or pinned. ` +
          `Results include full content unless include_content=false.`,
        input: MemoryListInput,
        execute: async (rawInput, context): Promise<Tool.Result> => {
          const input = (rawInput ?? {}) as Record<string, unknown>
          const query: MemoryQuery = {
            query: asString(input.query),
            kind: asKind(input.kind),
            tag: asString(input.tag),
            pinned: asBool(input.pinned),
          }
          const limit = asNumber(input.limit) ?? DEFAULT_LIMIT
          const scopeFilter = asString(input.scope)
          const records = scopeFilter
            ? store.list({ ...query, scope: scopeFilter, limit })
            : selectRecords(store, query, readScopesForSession(String(context.sessionID)), limit)
          const includeContent = asBool(input.include_content) !== false
          const maxChars = asNumber(input.max_chars) ?? DEFAULT_MAX_CHARS
          const shown: MemoryRecord[] = []
          let used = 0
          for (const record of records) {
            const size = includeContent ? record.content.length : 160
            if (shown.length > 0 && used + size > maxChars) break
            shown.push(record)
            used += size
          }
          return {
            content: formatRecords(shown, includeContent),
            metadata: { count: shown.length },
          }
        },
      })

      editor.add({
        name: "memory_read",
        description:
          `Read one long-term memory by id or key from stayAlive's SQLite store; reading marks it accessed for this session. ` +
          `When no id/key is given, returns memories matching query across ${readScopes.join(", ")}, plus session:<sessionID>.`,
        input: MemoryReadInput,
        execute: async (rawInput, context): Promise<Tool.Result> => {
          const input = (rawInput ?? {}) as Record<string, unknown>
          const id = asNumber(input.id)
          const key = asString(input.key)
          const sessionId = String(context.sessionID)
          if (id !== undefined) {
            const record = store.markRead(Math.round(id), sessionId)
            if (!record) throw new Error(`memory #${Math.round(id)} not found`)
            return { content: formatRecords([record], true), metadata: { id: record.id } }
          }
          if (key !== undefined && key.trim() !== "") {
            const found = store.getByKey(key.trim())
            if (!found) throw new Error(`memory with key "${key.trim()}" not found`)
            const record = store.markRead(found.id, sessionId) ?? found
            return { content: formatRecords([record], true), metadata: { id: record.id } }
          }
          const limit = asNumber(input.limit) ?? DEFAULT_LIMIT
          const scopeFilter = asString(input.scope)
          const queryText = asString(input.query)
          const query: MemoryQuery = { query: queryText, kind: asKind(input.kind) }
          const records = scopeFilter
            ? store.list({ ...query, scope: scopeFilter, limit })
            : selectRecords(store, query, readScopesForSession(sessionId), limit)
          for (const record of records) store.markRead(record.id, sessionId)
          return { content: formatRecords(records, true), metadata: { count: records.length } }
        },
      })

      editor.add({
        name: "memory_update",
        description:
          `Update an existing long-term memory by id: content, kind, tags, scope, importance, pinned status, or its key. ` +
          `Use instead of memory_save when you know the id and want to edit in place without creating a duplicate.`,
        input: MemoryUpdateInput,
        execute: async (rawInput, context): Promise<Tool.Result> => {
          const input = (rawInput ?? {}) as Record<string, unknown>
          const id = asNumber(input.id)
          if (id === undefined) throw new Error("id is required")
          const record = store.update(Math.round(id), {
            ...("key" in input ? { key: input.key === null ? null : asString(input.key) ?? null } : {}),
            ...("content" in input ? { content: asString(input.content) } : {}),
            ...("kind" in input ? { kind: asKind(input.kind) } : {}),
            ...("tags" in input ? { tags: asTags(input.tags) } : {}),
            ...("scope" in input ? { scope: scopeForWrite(asString(input.scope), String(context.sessionID)) } : {}),
            ...("importance" in input ? { importance: asNumber(input.importance) } : {}),
            ...("pinned" in input ? { pinned: asBool(input.pinned) } : {}),
            ...("touch" in input ? { touch: asBool(input.touch) } : {}),
            ...memoryExtrasFrom(input),
          })
          if (!record) throw new Error(`memory #${Math.round(id)} not found`)
          return { content: formatRecords([record], true), metadata: { id: record.id } }
        },
      })

      editor.add({
        name: "memory_delete",
        description:
          `Delete a long-term memory from stayAlive's SQLite store by id or key. Use only when it is wrong, outdated, or the user asks to forget it; ` +
          `prefer memory_update when only details changed.`,
        input: MemoryDeleteInput,
        execute: async (rawInput): Promise<Tool.Result> => {
          const input = (rawInput ?? {}) as Record<string, unknown>
          const id = asNumber(input.id)
          const key = asString(input.key)
          if (id === undefined && (!key || key.trim() === "")) throw new Error("id or key is required")
          const ok =
            id !== undefined ? store.delete(Math.round(id)) : store.delete(undefined, key!.trim())
          if (!ok) throw new Error("memory not found")
          return {
            content: `Deleted memory ${id !== undefined ? `#${Math.round(id)}` : `key=${key!.trim()}`}`,
          }
        },
      })

      editor.add({
        name: "memory_stats",
        description:
          `Show stayAlive memory statistics: database path, total and pinned counts, counts by kind and scope, stored bytes.`,
        input: MemoryStatsInput,
        execute: async (): Promise<Tool.Result> => {
          const stats = store.stats()
          return {
            content: [
              `database: ${store.path}`,
              `total: ${stats.total}`,
              `pinned: ${stats.pinned}`,
              `bytes: ${stats.bytes}`,
              `kinds: ${JSON.stringify(stats.kinds)}`,
              `scopes: ${JSON.stringify(stats.scopes)}`,
            ].join("\n"),
            metadata: { total: stats.total },
          }
        },
      })

      editor.add({
        name: "task_list",
        description:
          `List structured task checklist items stored in stayAlive memory (kind="task") for this session's scope set: global, project and session:<sessionID>. ` +
          `Each item shows its memory id, item index, status and text. Use to inspect remaining work before finishing; task_set/task_add/task_update edit these lists.`,
        input: TaskListInput,
        execute: async (rawInput, context): Promise<Tool.Result> => {
          const input = (rawInput ?? {}) as Record<string, unknown>
          const memoryId = asNumber(input.memory_id)
          const scopeFilter = asString(input.scope)
          const includeCompleted = asBool(input.include_completed) !== false
          const records: MemoryRecord[] = []
          const seenRecords = new Set<number>()
          const pushRecord = (record: MemoryRecord) => {
            if (record.kind !== "task") return
            if (seenRecords.has(record.id)) return
            seenRecords.add(record.id)
            records.push(record)
          }
          if (memoryId !== undefined) {
            const record = store.getById(Math.round(memoryId))
            if (!record) throw new Error(`memory #${Math.round(memoryId)} not found`)
            if (record.kind !== "task") throw new Error(`memory #${record.id} is not a task list`)
            pushRecord(record)
          } else if (scopeFilter) {
            for (const record of store.list({ kind: "task", scope: scopeFilter, limit: 200 })) pushRecord(record)
          } else {
            for (const scope of readScopesForSession(String(context.sessionID))) {
              for (const record of store.list({ kind: "task", scope, limit: 200 })) pushRecord(record)
            }
          }
          const blocks: string[] = []
          let pendingTotal = 0
          let totalItems = 0
          for (const record of records) {
            const items = parseTaskContent(record.content)
            totalItems += items.length
            const shownItems = includeCompleted
              ? items
              : items.filter((item) => item.status === "pending" || item.status === "in_progress")
            pendingTotal += items.filter((item) => item.status === "pending" || item.status === "in_progress").length
            if (shownItems.length === 0) continue
            const head = [
              `memory #${record.id}`,
              `key=${record.key ?? ""}`,
              record.title ? `title="${record.title}"` : undefined,
              record.status ? `status=${record.status}` : undefined,
              record.goal ? `goal="${record.goal}"` : undefined,
              `scope=${record.scope}`,
              record.pinned ? "pinned" : undefined,
              `importance=${record.importance}`,
            ]
              .filter((part): part is string => part !== undefined && part !== "")
              .join(" ")
            const lines = shownItems.map(
              (item) => `#${record.id}:${item.index} [${item.status}] ${item.text}`,
            )
            blocks.push(`${head}\n${lines.join("\n")}`)
          }
          return {
            content:
              blocks.length > 0
                ? blocks.join("\n\n")
                : includeCompleted
                  ? "(no task lists)"
                  : "(no pending tasks)",
            metadata: {
              memories: records.length,
              items: totalItems,
              pending: pendingTotal,
            },
          }
        },
      })

      editor.add({
        name: "task_set",
        description:
          `Create or replace a structured task checklist memory (kind="task") with the given ordered items and statuses. ` +
          `Use this to record the task list for this session so stayAlive can remind you when you stop before finishing. ` +
          `Target an existing memory via memory_id or key, otherwise a new task memory is created; omitted scope defaults to "session" for the current session.`,
        input: TaskSetInput,
        execute: async (rawInput, context): Promise<Tool.Result> => {
          const input = (rawInput ?? {}) as Record<string, unknown>
          const drafts = asTaskDrafts(input.items)
          if (!drafts || drafts.length === 0) throw new Error("items must contain at least one task with text")
          const content = renderTaskContent(drafts)
          const memoryId = asNumber(input.memory_id)
          const key = asString(input.key)?.trim()
          const sessionId = String(context.sessionID)
          const explicitScope = asString(input.scope)
          const scope = explicitScope
            ? scopeForWrite(explicitScope, sessionId)
            : sessionScopeFor(sessionId)
          const meta = taskMetaFrom(input)
          let record: MemoryRecord | undefined
          if (memoryId !== undefined) {
            const existing = store.getById(Math.round(memoryId))
            if (!existing) throw new Error(`memory #${Math.round(memoryId)} not found`)
            record = store.update(existing.id, {
              kind: "task",
              content,
              ...meta,
              ...(explicitScope ? { scope } : {}),
              ...("importance" in input ? { importance: asNumber(input.importance) } : {}),
              ...("pinned" in input ? { pinned: asBool(input.pinned) } : {}),
            })
          } else if (key && key !== "") {
            const existing = store.getByKey(key)
            if (existing) {
              record = store.update(existing.id, {
                kind: "task",
                content,
                ...meta,
                ...(explicitScope ? { scope } : {}),
                ...("importance" in input ? { importance: asNumber(input.importance) } : {}),
                ...("pinned" in input ? { pinned: asBool(input.pinned) } : {}),
              })
            } else {
              record = store.upsert({
                kind: "task",
                content,
                key,
                scope,
                session_id: sessionId,
                importance: asNumber(input.importance),
                pinned: asBool(input.pinned),
                ...meta,
              })
            }
          } else {
            record = store.upsert({
              kind: "task",
              content,
              key: null,
              scope,
              session_id: sessionId,
              importance: asNumber(input.importance),
              pinned: asBool(input.pinned),
              ...meta,
            })
          }
          if (!record) throw new Error("failed to save task list")
          return {
            content:
              `Saved task list memory #${record.id}${record.key ? ` key=${record.key}` : ""}` +
              `${record.title ? ` title="${record.title}"` : ""}${record.goal ? ` goal="${record.goal}"` : ""}` +
              `${record.status ? ` status=${record.status}` : ""} scope=${record.scope}\n${record.content}`,
            metadata: { id: record.id, items: drafts.length },
          }
        },
      })

      editor.add({
        name: "task_add",
        description:
          `Append items to an existing task checklist memory, or create a new one when memory_id/key is not found. Use for incremental work items after task_set.`,
        input: TaskAddInput,
        execute: async (rawInput, context): Promise<Tool.Result> => {
          const input = (rawInput ?? {}) as Record<string, unknown>
          const drafts = asTaskDrafts(input.items)
          if (!drafts || drafts.length === 0) throw new Error("items must contain at least one task with text")
          const memoryId = asNumber(input.memory_id)
          const key = asString(input.key)?.trim()
          const sessionId = String(context.sessionID)
          const explicitScope = asString(input.scope)
          const scope = explicitScope ? scopeForWrite(explicitScope, sessionId) : sessionScopeFor(sessionId)
          const meta = taskMetaFrom(input)
          let existing: MemoryRecord | undefined
          if (memoryId !== undefined) {
            existing = store.getById(Math.round(memoryId))
            if (!existing) throw new Error(`memory #${Math.round(memoryId)} not found`)
          } else if (key && key !== "") {
            existing = store.getByKey(key)
          }
          let record: MemoryRecord | undefined
          if (existing) {
            const merged = appendTaskItems(existing.content, drafts)
            record = store.update(existing.id, {
              kind: "task",
              content: merged,
              ...meta,
              ...("importance" in input ? { importance: asNumber(input.importance) } : {}),
              ...("pinned" in input ? { pinned: asBool(input.pinned) } : {}),
            })
          } else {
            record = store.upsert({
              kind: "task",
              content: renderTaskContent(drafts),
              key: key && key !== "" ? key : null,
              scope,
              session_id: sessionId,
              importance: asNumber(input.importance),
              pinned: asBool(input.pinned),
              ...meta,
            })
          }
          if (!record) throw new Error("failed to save task")
          return {
            content:
              `Task list memory #${record.id}${record.key ? ` key=${record.key}` : ""}` +
              `${record.title ? ` title="${record.title}"` : ""}${record.goal ? ` goal="${record.goal}"` : ""} scope=${record.scope}\n${record.content}`,
            metadata: { id: record.id },
          }
        },
      })

      editor.add({
        name: "task_update",
        description:
          `Update one task item's status or text in a task checklist memory by memory_id and zero-based index (shown in task_list output as #memoryId:index). ` +
          `Mark items completed only after verifying with evidence; keep the checklist accurate so stayAlive knows when work is actually finished.`,
        input: TaskUpdateInput,
        execute: async (rawInput): Promise<Tool.Result> => {
          const input = (rawInput ?? {}) as Record<string, unknown>
          const memoryId = asNumber(input.memory_id)
          const index = asNumber(input.index)
          if (memoryId === undefined) throw new Error("memory_id is required")
          if (index === undefined) throw new Error("index is required")
          const record = store.getById(Math.round(memoryId))
          if (!record) throw new Error(`memory #${Math.round(memoryId)} not found`)
          if (record.kind !== "task") throw new Error(`memory #${record.id} is not a task list`)
          const status = "status" in input ? asTaskStatus(input.status) : undefined
          const text = asString(input.text)
          if ("status" in input && input.status !== undefined && status === undefined)
            throw new Error(`invalid status "${String(input.status)}"`)
          const content = updateTaskItem(record.content, Math.round(index), {
            ...(status !== undefined ? { status } : {}),
            ...(text !== undefined ? { text } : {}),
          })
          if (content === undefined) throw new Error(`task index ${Math.round(index)} not found in memory #${record.id}`)
          const updated = store.update(record.id, { content })
          if (!updated) throw new Error(`memory #${record.id} not found`)
          const items = parseTaskContent(updated.content)
          const target = items[Math.round(index)]
          return {
            content: `Updated task #${updated.id}:${Math.round(index)} [${target?.status ?? "pending"}] ${target?.text ?? ""}\n${updated.content}`,
            metadata: { id: updated.id, index: Math.round(index) },
          }
        },
      })
    })

    if (config.skills) {
      const skillRecords = (): MemoryRecord[] => {
        const records: MemoryRecord[] = []
        const seen = new Set<number>()
        for (const scope of readScopes) {
          for (const record of store.list({ kind: "skill", scope, limit: 200 })) {
            if (seen.has(record.id)) continue
            seen.add(record.id)
            records.push(record)
          }
        }
        return records
      }

      await ctx.skill.transform((editor) => {
        for (const existing of editor.list()) {
          if (existing.id.startsWith("stayalive-memory-")) editor.remove(existing.id)
        }
        const usedIds = new Set<string>()
        for (const record of skillRecords()) {
          const content = record.content.trim()
          if (!content) continue
          let id = skillIdFor(record)
          if (usedIds.has(id)) {
            const suffix = `-${record.id}`
            id = `${id.slice(0, Math.max(1, 80 - suffix.length))}${suffix}`
          }
          while (usedIds.has(id)) id = `${id}-${record.id}`
          usedIds.add(id)
          editor.add({
            id,
            name: id,
            description: skillDescriptionFor(record),
            autoinvoke: true,
            path: `skill://${id}`,
            content,
          } as never)
        }
      })

    }

    await ctx.command.transform((editor) => {
      editor.add({
        name: "memory",
        description:
          "Show stayAlive long-term memory for this project: pinned rules, recent memories, and counts.",
        execute: async ({ sessionID }) => {
          const pinned = pinnedForSession(String(sessionID))
          const recent: MemoryRecord[] = []
          const seen = new Set<number>(pinned.map((record) => record.id))
          for (const scope of readScopesForSession(String(sessionID))) {
            for (const record of store.list({ scope, limit: DEFAULT_LIMIT })) {
              if (seen.has(record.id)) continue
              seen.add(record.id)
              recent.push(record)
            }
          }
          recent.sort((a, b) => sortScore(b) - sortScore(a))
          const stats = store.stats()
          const blocked = buildMemoryInjection(pinned, recent.slice(0, DEFAULT_LIMIT), {
            maxChars: config.maxInjectChars,
            maxPerMemory: config.maxInjectPerMemory,
            maxRecords: config.maxInjectRecords,
            sessionId: String(sessionID),
          })
          const summary = `stayAlive database: ${store.path} | total ${stats.total}, pinned ${stats.pinned}, kinds ${JSON.stringify(stats.kinds)}`
          try {
            await ctx.session.prompt({
              sessionID,
              text: `${summary}\n\n${blocked ?? "(no memories yet)"}\n\nUse memory_save to store durable requirements, preferences, decisions or skills for future sessions; memory_list / memory_read to search older entries.`,
              delivery: "steer",
            })
          } catch (error) {
            console.warn("[stayAlive] /memory command failed:", error)
          }
        },
      })
    })

    const activityBySession = new Map<string, boolean>()
    const markSessionActive = (sessionId: string): void => {
      activityBySession.delete(sessionId)
      activityBySession.set(sessionId, true)
      while (activityBySession.size > 512) {
        const first = activityBySession.keys().next().value
        if (first === undefined) break
        activityBySession.delete(first)
      }
    }
    await ctx.tool.hook("execute.after", async (event) => {
      try {
        markSessionActive(String(event.sessionID))
      } catch {
        // ignore activity bookkeeping errors
      }
      if (!config.skills) return
      if (event.status !== "completed") return
      if (
        event.tool !== "memory_save" &&
        event.tool !== "memory_update" &&
        event.tool !== "memory_delete" &&
        event.tool !== "task_set" &&
        event.tool !== "task_add" &&
        event.tool !== "task_update"
      )
        return
      try {
        await ctx.skill.reload()
      } catch (error) {
        console.warn("[stayAlive] failed to reload skills:", error)
      }
    })

    const gather = (
      needle?: string,
      sessionId?: string,
    ): { pinned: MemoryRecord[]; relevant: MemoryRecord[] } => {
      const pinned = pinnedForSession(sessionId)
      const text = needle?.trim()
      if (!text || config.autoRelevantLimit === 0) return { pinned, relevant: [] }
      const tokens = tokenizePrompt(text)
      if (tokens.length === 0) return { pinned, relevant: [] }
      const scopes = sessionId ? readScopesForSession(sessionId) : readScopes
      const hits = new Map<number, { record: MemoryRecord; score: number }>()
      for (const group of store.searchTokenGroups(tokens, scopes, config.autoRelevantLimit)) {
        for (const record of group.records) {
          const current = hits.get(record.id)
          if (current) current.score += 1
          else hits.set(record.id, { record, score: 1 })
        }
      }
      const pinnedIds = new Set(pinned.map((record) => record.id))
      const relevant = [...hits.values()]
        .filter((item) => !pinnedIds.has(item.record.id))
        .sort((a, b) => b.score - a.score || sortScore(b.record) - sortScore(a.record))
        .slice(0, config.autoRelevantLimit)
        .map((item) => item.record)
      return { pinned, relevant }
    }

    if (config.inject)
    await ctx.session.hook("context", (event) => {
      try {
        const promptText = extractPromptText(event)
        const { pinned, relevant } = gather(promptText, String(event.sessionID))
        const block = buildMemoryInjection(pinned, relevant, {
          maxChars: config.maxInjectChars,
          maxPerMemory: config.maxInjectPerMemory,
          maxRecords: config.maxInjectRecords,
        })
        if (!block) return
        appendSystemBlock((event as unknown as { system?: unknown }).system, block)
      } catch (error) {
        console.warn("[stayAlive] context injection failed:", error)
      }
    })

    const taskRecordsForSession = (sessionId: string): MemoryRecord[] => {
      const records: MemoryRecord[] = []
      const seen = new Set<number>()
      for (const scope of readScopesForSession(sessionId)) {
        for (const record of store.list({ kind: "task", scope, limit: 200 })) {
          if (seen.has(record.id)) continue
          seen.add(record.id)
          records.push(record)
        }
      }
      return records.sort((a, b) => sortScore(b) - sortScore(a))
    }

    const isStoppedListStatus = (status: string | null): boolean =>
      status === "paused" || status === "completed" || status === "cancelled" || status === "archived"

    const taskBlocksForSession = (
      sessionId: string,
      pendingOnly: boolean,
    ): { record: MemoryRecord; items: TaskItem[] }[] => {
      const blocks: { record: MemoryRecord; items: TaskItem[] }[] = []
      for (const record of taskRecordsForSession(sessionId)) {
        if (isStoppedListStatus(record.status ?? null)) continue
        const items = parseTaskContent(record.content)
        if (pendingOnly) {
          const pending = items.filter((item) => item.status === "pending" || item.status === "in_progress")
          if (pending.length > 0) blocks.push({ record, items: pending })
        } else if (items.length > 0) {
          blocks.push({ record, items })
        }
      }
      return blocks
    }

    const pendingTaskBlocks = (
      sessionId: string,
    ): { record: MemoryRecord; items: TaskItem[] }[] => taskBlocksForSession(sessionId, true)

    const activeGoalRecords = (sessionId: string): MemoryRecord[] => {
      const records: MemoryRecord[] = []
      const seen = new Set<number>()
      for (const scope of readScopesForSession(sessionId)) {
        for (const record of store.list({ kind: "goal", scope, limit: 100 })) {
          if (seen.has(record.id)) continue
          if ((record.status ?? "active") !== "active") continue
          seen.add(record.id)
          records.push(record)
        }
      }
      return records.sort((a, b) => sortScore(b) - sortScore(a))
    }

    const knownMemoriesForAudit = (sessionId: string): MemoryRecord[] => {
      const records: MemoryRecord[] = []
      const seen = new Set<number>()
      const kinds: MemoryKind[] = ["requirement", "preference", "important_info", "key_memory", "skill"]
      for (const scope of readScopesForSession(sessionId)) {
        for (const kind of kinds) {
          for (const record of store.list({ kind, scope, limit: 50 })) {
            if (seen.has(record.id)) continue
            seen.add(record.id)
            records.push(record)
          }
        }
      }
      return records.sort((a, b) => sortScore(b) - sortScore(a)).slice(0, 60)
    }

    const hashContinuationRecords = (
      blocks: readonly { record: MemoryRecord; items: TaskItem[] }[],
      goals: readonly MemoryRecord[],
    ): string => hashRecords([...blocks.map((block) => block.record), ...goals])

    const buildTaskReminder = (
      blocks: readonly { record: MemoryRecord; items: TaskItem[] }[],
      state: TaskLoopState,
      goals: readonly MemoryRecord[],
      verdict?: AuditVerdict,
    ): string => {
      const MAX_REMINDER_BLOCKS = 12
      const MAX_REMINDER_ITEMS_PER_BLOCK = 60
      const MAX_REMINDER_TEXT_CHARS = 240
      const MAX_REMINDER_GOALS = 12
      const preview = (text: string, limit: number): string =>
        text.length > limit ? `${text.slice(0, Math.max(0, limit - 3)).trimEnd()}...` : text
      const lines: string[] = [
        "=== stayAlive task reminder ===",
        "You ended your turn, but stayAlive's long-term memory still records unfinished work:",
        "",
      ]
      if (blocks.length > 0) lines.push("Unfinished task checklist items:")
      for (const block of blocks.slice(0, MAX_REMINDER_BLOCKS)) {
        const head = [
          `memory #${block.record.id}`,
          block.record.key ? `key=${block.record.key}` : undefined,
          block.record.title ? `title="${block.record.title}"` : undefined,
          block.record.goal ? `goal="${block.record.goal}"` : undefined,
          `scope=${block.record.scope}`,
        ]
          .filter(Boolean)
          .join(" ")
        lines.push(head)
        const shown = block.items.slice(0, MAX_REMINDER_ITEMS_PER_BLOCK)
        for (const item of shown) {
          lines.push(`- #${block.record.id}:${item.index} [${item.status}] ${preview(item.text, MAX_REMINDER_TEXT_CHARS)}`)
        }
        if (block.items.length > shown.length) {
          lines.push(`- ... and ${block.items.length - shown.length} more unfinished items in this task list`)
        }
        lines.push("")
      }
      if (blocks.length > MAX_REMINDER_BLOCKS) {
        lines.push(`... ${blocks.length - MAX_REMINDER_BLOCKS} more task lists with unfinished items omitted`, "")
      }
      if (goals.length > 0) lines.push("Active goals:")
      for (const goal of goals.slice(0, MAX_REMINDER_GOALS)) {
        lines.push(
          `- goal memory #${goal.id}${goal.key ? ` key=${goal.key}` : ""}${goal.title ? ` title="${goal.title}"` : ""} scope=${goal.scope}: ${preview(goal.content, MAX_REMINDER_TEXT_CHARS)}`,
        )
      }
      if (goals.length > MAX_REMINDER_GOALS) {
        lines.push(`... ${goals.length - MAX_REMINDER_GOALS} more active goals omitted`, "")
      } else if (goals.length > 0) lines.push("")
      if (verdict) {
        const statusLabel = verdict.status ?? "continue"
        lines.push(
          `Audit verdict: ${statusLabel}${verdict.reason ? ` — ${verdict.reason}` : ""}${verdict.next_step ? ` Next step: ${verdict.next_step}` : ""}`,
        )
        if (statusLabel === "done") {
          lines.push(
            "Although the audit claimed done, checklist/goal items still remain unfinished in memory. Re-check the evidence and update their statuses honestly with task_update/memory_update before ending again.",
          )
        }
        lines.push("")
      }
      lines.push(
        "Continue working toward these unfinished tasks/goals now using your currently configured model and tools; do not claim completion without evidence.",
        "Verify each item with tests, command output or file contents before marking it completed with task_update(status=\"completed\"), memory_update, or updating the goal/task list status.",
        `If blocked on the user, state exactly what you need instead of marking anything done. This is continuation ${state.count}/${config.maxTaskContinuations}.`,
        "=== end stayAlive task reminder ===",
      )
      return lines.join("\n")
    }

    const loopStateKey = (sessionId: string): string => `stayAlive.taskLoop:${sessionId}`

    const readLoopState = async (sessionId: string): Promise<TaskLoopState | undefined> => {
      try {
        const raw = await ctx.storage.get(loopStateKey(sessionId))
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
        const record = raw as Record<string, unknown>
        const count = asNumber(record.count)
        const stalls = asNumber(record.stalls)
        const lastHash = asString(record.lastHash)
        if (count === undefined || stalls === undefined || lastHash === undefined) return undefined
        return { count: Math.max(0, Math.round(count)), stalls: Math.max(0, Math.round(stalls)), lastHash }
      } catch {
        return undefined
      }
    }

    const writeLoopState = async (sessionId: string, state: TaskLoopState): Promise<void> => {
      try {
        await ctx.storage.set(loopStateKey(sessionId), {
          count: state.count,
          stalls: state.stalls,
          lastHash: state.lastHash,
        })
      } catch {
        // task loop bookkeeping is best-effort; SQLite remains authoritative for tasks
      }
    }

    const clearLoopState = async (sessionId: string): Promise<void> => {
      activityBySession.delete(sessionId)
      try {
        await ctx.storage.remove(loopStateKey(sessionId))
      } catch {
        // ignore
      }
    }

    const dirtyAuditSessions = new Set<string>()
    const markDirtyAudit = (sessionId: string): void => {
      dirtyAuditSessions.delete(sessionId)
      dirtyAuditSessions.add(sessionId)
      while (dirtyAuditSessions.size > 512) {
        const first = dirtyAuditSessions.values().next().value
        if (first === undefined) break
        dirtyAuditSessions.delete(first)
      }
    }

    const auditGenerationAvailable = (): boolean =>
      typeof (ctx.session as unknown as { generate?: unknown }).generate === "function"

    const runAuditDecision = async (
      sessionId: string,
      blocks: readonly { record: MemoryRecord; items: TaskItem[] }[],
      goals: readonly MemoryRecord[],
    ): Promise<AuditDecision | undefined> => {
      if (!auditGenerationAvailable()) return undefined
      const prompt = buildAuditPrompt({
        projectScope,
        sessionScope: sessionScopeFor(sessionId),
        taskBlocks: blocks,
        goals,
        memories: knownMemoriesForAudit(sessionId),
      })
      const generate = (
        ctx.session as unknown as {
          generate: (
            input: { sessionID: string; prompt: string },
            options?: { readonly signal?: AbortSignal },
          ) => Promise<{ text?: unknown } | undefined>
        }
      ).generate.bind(ctx.session)
      const controller = typeof AbortController !== "undefined" ? new AbortController() : undefined
      let settled = false
      let timerId: ReturnType<typeof setTimeout> | undefined
      const generation = Promise.resolve(
        generate({ sessionID: sessionId, prompt }, controller ? { signal: controller.signal } : undefined),
      )
        .then((result) => (result && typeof result.text === "string" ? result.text : ""))
        .catch((error) => {
          if (!controller?.signal.aborted) console.warn("[stayAlive] audit generate call failed:", error)
          return undefined
        })
      const timeout = new Promise<undefined>((resolve) => {
        timerId = setTimeout(() => {
          if (!settled) {
            settled = true
            console.warn(`[stayAlive] audit timed out after ${config.curateTimeoutMs}ms for session ${sessionId}`)
            try {
              controller?.abort(new Error("stayAlive audit timed out"))
            } catch {
              // ignore abort errors
            }
            resolve(undefined)
          }
        }, config.curateTimeoutMs)
        if (typeof (timerId as { unref?: () => void }).unref === "function") {
          ;(timerId as { unref: () => void }).unref()
        }
      })
      let text: string | undefined
      try {
        text = await Promise.race([
          generation.then((value) => {
            if (!settled) settled = true
            return value
          }),
          timeout,
        ])
      } finally {
        if (timerId !== undefined) clearTimeout(timerId)
      }
      if (typeof text !== "string" || text.trim() === "") return undefined
      const decision = parseAuditDecision(text)
      if (!decision) console.warn("[stayAlive] audit returned unparseable JSON")
      return decision
    }

    const applyDecisionSafely = (
      sessionId: string,
      decision: AuditDecision,
    ): ReturnType<typeof applyAuditDecision> | undefined => {
      try {
        const summary = applyAuditDecision(store, decision, {
          projectScope,
          sessionScope: sessionScopeFor(sessionId),
          sessionId,
          maxUpdates: config.maxCuratedUpdates,
        })
        if (summary.errors.length > 0) console.warn("[stayAlive] audit update errors:", summary.errors.join("; "))
        return summary
      } catch (error) {
        console.warn("[stayAlive] failed applying audit updates:", error)
        return undefined
      }
    }

    if ((config.tasks && config.maxTaskContinuations > 0) || config.curate || config.audit) {
      await ctx.session.hook("prompt", async (event) => {
        const sessionId = String(event.sessionID)
        activityBySession.delete(sessionId)
        if (config.tasks) await clearLoopState(sessionId)
        if (config.curate) markDirtyAudit(sessionId)
      })

      await ctx.session.hook("experimental.idle", async (event) => {
        try {
          const sessionId = String(event.sessionID)
          const info = await ctx.session.get({ sessionID: sessionId }).catch(() => undefined)
          const sessionRecord = info as unknown as { parentID?: unknown; fork?: unknown } | undefined
          if (
            (sessionRecord?.parentID !== undefined && sessionRecord.parentID !== null) ||
            (sessionRecord?.fork !== undefined && sessionRecord.fork !== null)
          ) {
            activityBySession.delete(sessionId)
            dirtyAuditSessions.delete(sessionId)
            return
          }
          const background = Array.isArray(event.background) ? event.background : []
          if (background.length > 0) return

          const dirtyPrompt = dirtyAuditSessions.has(sessionId)
          const preBlocks = pendingTaskBlocks(sessionId)
          const preGoals = activeGoalRecords(sessionId)
          const shouldAudit =
            auditGenerationAvailable() &&
            ((config.audit && (preBlocks.length > 0 || preGoals.length > 0)) || (config.curate && dirtyPrompt))

          let decision: AuditDecision | undefined
          if (shouldAudit) {
            dirtyAuditSessions.delete(sessionId)
            const auditBlocks = taskBlocksForSession(sessionId, false)
            decision = await runAuditDecision(sessionId, auditBlocks, preGoals)
            if (dirtyAuditSessions.has(sessionId)) {
              // A new user prompt arrived while auditing; let its execution drive instead of applying stale results.
              return
            }
            if (decision) {
              const summary = applyDecisionSafely(sessionId, decision)
              if (
                summary &&
                config.skills &&
                summary.memoryUpserts + summary.memoryDeletes > 0 &&
                typeof ctx.skill.reload === "function"
              ) {
                try {
                  await ctx.skill.reload()
                } catch (error) {
                  console.warn("[stayAlive] failed to reload skills after audit:", error)
                }
              }
            }
          }

          const previous = await readLoopState(sessionId)
          const hadActivity = activityBySession.get(sessionId) === true
          activityBySession.delete(sessionId)

          let blocks = pendingTaskBlocks(sessionId)
          let goals = activeGoalRecords(sessionId)
          const verdictStatus = decision?.verdict ? auditVerdictStatus(decision.verdict.status) : undefined

          if (verdictStatus === "done" && blocks.length === 0 && goals.length > 0) {
            for (const goal of goals) {
              try {
                store.update(goal.id, { status: "completed", source: "audit" })
              } catch (error) {
                console.warn("[stayAlive] failed to complete goal:", error)
              }
            }
            goals = activeGoalRecords(sessionId)
          }

          if (verdictStatus === "blocked" && blocks.length + goals.length > 0) {
            await clearLoopState(sessionId)
            return
          }

          if (blocks.length === 0 && goals.length === 0) {
            if (previous) await clearLoopState(sessionId)
            return
          }

          const hash = hashContinuationRecords(blocks, goals)
          const state: TaskLoopState = previous ? { ...previous } : { count: 0, stalls: 0, lastHash: hash }
          const progressed = previous === undefined || hadActivity || previous.lastHash !== hash
          if (previous !== undefined && !progressed) state.stalls += 1
          if (previous !== undefined && progressed) state.stalls = 0
          state.lastHash = hash

          if (!config.tasks || config.maxTaskContinuations <= 0) {
            if (previous) await clearLoopState(sessionId)
            return
          }
          if (state.count >= config.maxTaskContinuations || state.stalls >= config.maxTaskStalls) {
            await writeLoopState(sessionId, state)
            console.warn(
              `[stayAlive] stopped task continuation for session ${sessionId}: count=${state.count} stalls=${state.stalls}`,
            )
            return
          }

          state.count += 1
          await writeLoopState(sessionId, state)
          activityBySession.delete(sessionId)
          await ctx.session.synthetic({
            sessionID: sessionId,
            text: buildTaskReminder(
              blocks,
              state,
              goals,
              verdictStatus && verdictStatus !== "blocked" ? decision?.verdict : undefined,
            ),
            description: "stayAlive task reminder",
            metadata: {
              source: PLUGIN_ID,
              taskReminder: true,
              continuation: state.count,
              pendingTasks: blocks.reduce((total, block) => total + block.items.length, 0),
              pendingGoals: goals.length,
              auditStatus: verdictStatus ?? null,
            },
          })
        } catch (error) {
          console.warn("[stayAlive] task continuation failed:", error)
        }
      })
    }

    return () => {
      store.close()
    }
  },
})
