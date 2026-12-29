import { Plugin } from "@opencode/plugin"
import type { SessionHooks } from "@opencode/plugin/promise/session"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { Tool } from "@opencode/schema/tool"

import { buildMemoryInjection, formatRecords } from "./format.ts"
import {
  MemoryDeleteInput,
  MemoryListInput,
  MemoryReadInput,
  MemorySaveInput,
  MemoryStatsInput,
  MemoryUpdateInput,
} from "./schemas.ts"
import { MemoryStore, MEMORY_KINDS, type MemoryKind, type MemoryQuery, type MemoryRecord } from "./store.ts"

const PLUGIN_ID = "stayAlive"
const DEFAULT_LIMIT = 20
const DEFAULT_MAX_CHARS = 8000
const MEMORY_MARKER = "=== stayAlive memory (long-term SQLite store) ==="
const MEMORY_MARKER_END = "=== end stayAlive memory ==="

interface Config {
  readonly dbPath?: string
  readonly inject: boolean
  readonly maxInjectChars: number
  readonly maxInjectPerMemory: number
  readonly maxInjectRecords: number
  readonly autoRelevantLimit: number
  readonly skills: boolean
}

function readConfig(options: Readonly<Record<string, unknown>>): Config {
  const num = (name: string, fallback: number, min: number, max: number): number => {
    const raw = options[name]
    const value =
      typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN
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
  const summary = firstLine.replace(/^#+\s*/, "").trim()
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
  return typeof value === "string" && (MEMORY_KINDS as readonly string[]).includes(value)
    ? (value as MemoryKind)
    : undefined
}

function asTags(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string")
  if (typeof value === "string") return value.split(",")
  return undefined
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

function hashText(text: string): string {
  let value = 5381
  for (let index = 0; index < text.length; index++) value = ((value << 5) + value + text.charCodeAt(index)) >>> 0
  return value.toString(36)
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "into", "when", "where", "which", "what",
  "your", "you", "are", "was", "were", "will", "would", "should", "could", "can", "may", "might", "must",
  "not", "but", "all", "any", "our", "their", "there", "here", "then", "than", "them", "they", "his", "her",
  "its", "about", "after", "before", "over", "under", "again", "also", "please", "just", "very", "more",
  "some", "such", "only", "own", "same", "does", "did", "doing", "been", "being", "has", "had", "how",
])

function tokenizePrompt(text: string): string[] {
  const seen = new Set<string>()
  const tokens: string[] = []
  for (const raw of text.toLowerCase().split(/[^\p{L}\p{N}_./:-]+/u)) {
    const token = raw.replace(/^[-./:]+|[-./:]+$/g, "")
    if (token.length < 3 || token.length > 64 || STOPWORDS.has(token)) continue
    if (/^\d+$/.test(token)) continue
    if (seen.has(token)) continue
    seen.add(token)
    tokens.push(token)
    if (tokens.length >= 12) break
  }
  return tokens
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
    const scopeForWrite = (requested?: string): string => {
      if (!requested || requested.trim() === "") return projectScope
      const value = requested.trim()
      if (value === "project") return projectScope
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
            kind: asKind(input.kind) ?? "note",
            content,
            tags: asTags(input.tags),
            scope: scopeForWrite(asString(input.scope)),
            session_id: String(context.sessionID),
            importance: asNumber(input.importance),
            pinned: asBool(input.pinned),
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
          `Search and list long-term memories from stayAlive's SQLite store. Without a scope filter it covers ${readScopes.join(", ")}, ` +
          `ordered by pinned, importance, then recency. Filter with query text (content/key/tag substring), kind, tag, scope or pinned. ` +
          `Results include full content unless include_content=false.`,
        input: MemoryListInput,
        execute: async (rawInput): Promise<Tool.Result> => {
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
            : selectRecords(store, query, readScopes, limit)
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
          `When no id/key is given, returns memories matching query across ${readScopes.join(", ")}.`,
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
            : selectRecords(store, query, readScopes, limit)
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
        execute: async (rawInput): Promise<Tool.Result> => {
          const input = (rawInput ?? {}) as Record<string, unknown>
          const id = asNumber(input.id)
          if (id === undefined) throw new Error("id is required")
          const record = store.update(Math.round(id), {
            ...("key" in input ? { key: input.key === null ? null : asString(input.key) ?? null } : {}),
            ...("content" in input ? { content: asString(input.content) } : {}),
            ...("kind" in input ? { kind: asKind(input.kind) } : {}),
            ...("tags" in input ? { tags: asTags(input.tags) } : {}),
            ...("scope" in input ? { scope: scopeForWrite(asString(input.scope)) } : {}),
            ...("importance" in input ? { importance: asNumber(input.importance) } : {}),
            ...("pinned" in input ? { pinned: asBool(input.pinned) } : {}),
            ...("touch" in input ? { touch: asBool(input.touch) } : {}),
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
        for (const record of skillRecords()) {
          const id = skillIdFor(record)
          const content = record.content.trim()
          if (!content) continue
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

      await ctx.tool.hook("execute.after", async (event) => {
        if (!event.tool.startsWith("memory_")) return
        if (event.status !== "completed") return
        if (
          event.tool !== "memory_save" &&
          event.tool !== "memory_update" &&
          event.tool !== "memory_delete"
        )
          return
        try {
          await ctx.skill.reload()
        } catch (error) {
          console.warn("[stayAlive] failed to reload skills:", error)
        }
      })
    }

    await ctx.command.transform((editor) => {
      editor.add({
        name: "memory",
        description:
          "Show stayAlive long-term memory for this project: pinned rules, recent memories, and counts.",
        execute: async ({ sessionID }) => {
          const pinned = store.pinnedRecords()
          const recent: MemoryRecord[] = []
          const seen = new Set<number>(pinned.map((record) => record.id))
          for (const scope of readScopes) {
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

    if (!config.inject) return () => store.close()

    const injectedSignatures = new Map<string, string>()
    const rememberSignature = (key: string, value: string): boolean => {
      if (injectedSignatures.get(key) === value) return false
      injectedSignatures.set(key, value)
      while (injectedSignatures.size > 128) {
        const first = injectedSignatures.keys().next().value
        if (first === undefined) break
        injectedSignatures.delete(first)
      }
      return true
    }

    const gather = (needle?: string): { pinned: MemoryRecord[]; relevant: MemoryRecord[] } => {
      const pinned = store.pinnedRecords()
      const text = needle?.trim()
      if (!text || config.autoRelevantLimit === 0) return { pinned, relevant: [] }
      const tokens = tokenizePrompt(text)
      if (tokens.length === 0) return { pinned, relevant: [] }
      const hits = new Map<number, { record: MemoryRecord; score: number }>()
      for (const token of tokens) {
        for (const scope of readScopes) {
          for (const record of store.list({ query: token, scope, limit: config.autoRelevantLimit })) {
            const current = hits.get(record.id)
            if (current) current.score += 1
            else hits.set(record.id, { record, score: 1 })
          }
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

    await ctx.session.hook("context", (event) => {
      try {
        const promptText = extractPromptText(event)
        const { pinned, relevant } = gather(promptText)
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

    await ctx.session.hook("experimental.step", (event) => {
      try {
        if (!event.first) return
        const promptText = event.messages.map((message) => message.text).join("\n")
        const { pinned, relevant } = gather(promptText || undefined)
        const block = buildMemoryInjection(pinned, relevant, {
          maxChars: config.maxInjectChars,
          maxPerMemory: config.maxInjectPerMemory,
          maxRecords: config.maxInjectRecords,
        })
        if (!block) return
        if (!rememberSignature(`${String(event.sessionID)}:step`, hashText(block))) return
        event.messages.push({
          text: block,
          metadata: { source: PLUGIN_ID },
        })
      } catch (error) {
        console.warn("[stayAlive] step injection failed:", error)
      }
    })

    return () => {
      store.close()
    }
  },
})
