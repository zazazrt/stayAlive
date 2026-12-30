import { createHash } from "node:crypto"
import type { AuditDecision, AuditTaskListUpdate } from "./audit.ts"
import type { MemoryKind, MemoryRecord, MemoryStore } from "./store.ts"
import { normalizeKind } from "./store.ts"
import {
  normalizeTaskStatus,
  parseTaskContent,
  renderTaskContent,
  updateTaskItem,
  type TaskDraft,
  type TaskStatus,
} from "./tasks.ts"

export interface CurateContext {
  readonly projectScope: string
  readonly sessionScope: string
  readonly sessionId: string
  readonly maxUpdates?: number
}

export interface CurateSummary {
  readonly memoryUpserts: number
  readonly memoryDeletes: number
  readonly taskListsUpserted: number
  readonly taskListsDeleted: number
  readonly taskItemUpdates: number
  readonly goalUpdates: number
  readonly skipped: number
  readonly errors: readonly string[]
}

const MEMORY_TABLES: readonly MemoryKind[] = [
  "requirement",
  "preference",
  "important_info",
  "key_memory",
  "skill",
]

const TASK_STATUSES: readonly TaskStatus[] = ["pending", "in_progress", "completed", "cancelled"]

function hashText(text: string): string {
  return createHash("sha256").update(text.trim().toLowerCase()).digest("hex").slice(0, 12)
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff._/-]+/g, "-")
    .replace(/^[-._/]+|[-._/]+$/g, "")
    .slice(0, 60)
}

function fallbackKey(prefix: string, identity: string): string {
  const slug = slugify(identity)
  if (slug.length >= 3) return `auto/${prefix}/${slug.slice(0, 48)}`
  return `auto/${prefix}/${hashText(identity)}`
}

function resolveScope(value: string | null | undefined, context: CurateContext, fallback?: string): string {
  const raw = typeof value === "string" ? value.trim() : ""
  if (!raw) return fallback ?? context.projectScope
  if (raw === "project") return context.projectScope
  if (raw === "session") return context.sessionScope
  if (raw === "global") return "global"
  return raw
}

function asImportance(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined
  return Math.max(1, Math.min(5, Math.round(value)))
}

function normalizeTaskStatusForList(value: string | null | undefined): TaskStatus | undefined {
  return normalizeTaskStatus(value ?? undefined)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}


function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function normalizeStringList(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string")
  if (typeof value === "string") return value.split(",").map((item) => item.trim()).filter(Boolean)
  return undefined
}

const REQUIREMENT_STATUSES: readonly string[] = ["active", "in_progress", "fulfilled", "superseded", "cancelled"]
const GOAL_STATUSES: readonly string[] = ["active", "paused", "completed", "cancelled"]
const TASK_LIST_STATUSES: readonly string[] = ["active", "paused", "completed", "archived", "cancelled"]

const INVALID_STATUS = Symbol("invalid-status")
type ParsedStatus = string | null | typeof INVALID_STATUS

function parseRequirementStatus(raw: string): ParsedStatus {
  if (raw === "done") return "fulfilled"
  if (raw === "fulfill") return "fulfilled"
  if (raw === "completed") return "fulfilled"
  if (raw === "pending") return "active"
  if (raw === "in_progress") return "in_progress"
  return REQUIREMENT_STATUSES.includes(raw) ? raw : INVALID_STATUS
}

function parseGoalStatus(raw: string): ParsedStatus {
  if (raw === "done") return "completed"
  if (raw === "fulfill") return "completed"
  if (raw === "fulfilled") return "completed"
  if (raw === "in_progress") return "active"
  if (raw === "canceled") return "cancelled"
  return GOAL_STATUSES.includes(raw) ? raw : INVALID_STATUS
}

function parseTaskListStatus(raw: string): ParsedStatus {
  if (raw === "done") return "completed"
  if (raw === "archive") return "archived"
  if (raw === "canceled") return "cancelled"
  if (raw === "in_progress") return "active"
  return TASK_LIST_STATUSES.includes(raw) ? raw : INVALID_STATUS
}

function parseAuditStatus(kind: MemoryKind, value: unknown): ParsedStatus {
  if (value === undefined) return undefined as unknown as ParsedStatus
  if (value === null) return null
  if (typeof value !== "string") return INVALID_STATUS
  const raw = value.trim().toLowerCase().replace(/[\s\-_]+/g, "_")
  if (!raw) return null
  if (kind === "requirement") return parseRequirementStatus(raw)
  if (kind === "goal") return parseGoalStatus(raw)
  if (kind === "task") return parseTaskListStatus(raw)
  return raw
}

function resolveTaskList(
  store: MemoryStore,
  context: CurateContext,
  input: { memory_id?: number; list_key?: string | null; list_title?: string | null },
): MemoryRecord | undefined {
  if (input.memory_id !== undefined) {
    const record = store.getById(Math.round(input.memory_id))
    if (record?.kind === "task") return record
  }
  if (input.list_key && input.list_key.trim() !== "") {
    const record = store.getByKey(input.list_key.trim())
    if (record?.kind === "task") return record
  }
  if (input.list_title && input.list_title.trim() !== "") {
    const title = input.list_title.trim().toLowerCase()
    const candidates = [
      ...store.list({ kind: "task", scope: context.projectScope, limit: 100 }),
      ...store.list({ kind: "task", scope: context.sessionScope, limit: 100 }),
      ...store.list({ kind: "task", scope: "global", limit: 100 }),
    ]
    const exact = candidates.find((record) => (record.title ?? "").trim().toLowerCase() === title)
    if (exact) return exact
    return candidates.find((record) => (record.title ?? "").toLowerCase().includes(title))
  }
  return undefined
}

function applyMemoryUpdate(
  store: MemoryStore,
  context: CurateContext,
  input: unknown,
): "upserted" | "deleted" | "skipped" {
  if (!isPlainObject(input)) return "skipped"
  const raw = input
  const tableRaw = raw.table ?? raw.kind
  const kind = normalizeKind(typeof tableRaw === "string" ? tableRaw : "")
  if (!kind || !MEMORY_TABLES.includes(kind)) return "skipped"
  if (raw.action !== undefined && raw.action !== null && typeof raw.action !== "string") return "skipped"
  const action = ((raw.action as string | null | undefined) ?? "upsert").trim().toLowerCase()
  if (raw.key !== undefined && raw.key !== null && typeof raw.key !== "string") return "skipped"
  const keyRaw = raw.key as string | null | undefined
  const key = keyRaw !== undefined && keyRaw !== null && keyRaw.trim() !== "" ? keyRaw.trim() : undefined

  if (action === "delete" || action === "remove") {
    if (!key) return "skipped"
    const existing = store.getByKey(key)
    if (!existing || existing.kind !== kind) return "skipped"
    return store.delete(existing.id) ? "deleted" : "skipped"
  }
  if (action !== "upsert" && action !== "create" && action !== "update" && action !== "add") return "skipped"

  const existing = key ? store.getByKey(key) : undefined
  if (existing && existing.kind !== kind) return "skipped"

  for (const field of ["content", "title", "category", "description", "topic", "trigger", "scope"] as const) {
    const value = raw[field]
    if (value !== undefined && value !== null && typeof value !== "string") return "skipped"
  }
  if (raw.importance !== undefined && raw.importance !== null && typeof raw.importance !== "number") return "skipped"
  if (raw.pinned !== undefined && raw.pinned !== null && typeof raw.pinned !== "boolean") return "skipped"
  const tags = normalizeStringList(raw.tags)
  if (raw.tags !== undefined && raw.tags !== null && tags === undefined) return "skipped"
  const status = parseAuditStatus(kind, raw.status)
  if (status === INVALID_STATUS) return "skipped"

  const contentRaw = typeof raw.content === "string" ? raw.content : undefined
  const content = contentRaw !== undefined && contentRaw.trim() !== "" ? contentRaw.trim() : undefined
  if (!existing && !content) return "skipped"

  const title = raw.title as string | null | undefined
  const topic = raw.topic as string | null | undefined
  const scopeRaw = raw.scope as string | null | undefined
  const resolvedKey =
    key ??
    fallbackKey(
      kind,
      (title ?? "").trim() || (topic ?? "").trim() || content || "",
    )
  const scope =
    scopeRaw !== undefined && scopeRaw !== null
      ? resolveScope(scopeRaw, context, existing?.scope ?? context.projectScope)
      : existing?.scope ?? context.projectScope
  const importance = typeof raw.importance === "number" ? raw.importance : undefined
  const pinned = typeof raw.pinned === "boolean" ? raw.pinned : undefined

  const shared = {
    kind,
    scope,
    source: "audit",
    ...(content !== undefined ? { content } : {}),
    ...(raw.title !== undefined ? { title } : {}),
    ...(raw.status !== undefined && raw.status !== null ? { status: status ?? null } : {}),
    ...(raw.category !== undefined ? { category: raw.category as string | null } : {}),
    ...(raw.description !== undefined ? { description: raw.description as string | null } : {}),
    ...(raw.topic !== undefined ? { topic } : {}),
    ...(raw.trigger !== undefined ? { trigger: raw.trigger as string | null } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(asImportance(importance) !== undefined ? { importance: asImportance(importance) } : {}),
    ...(pinned !== undefined ? { pinned } : {}),
  }

  if (existing) {
    store.update(existing.id, { ...shared, ...(key !== undefined ? { key: resolvedKey } : {}) })
    return "upserted"
  }
  store.upsert({
    ...shared,
    key: resolvedKey,
    content: content ?? "",
    session_id: context.sessionId,
  })
  return "upserted"
}

function draftsFromAudit(items: unknown): TaskDraft[] | undefined {
  if (!Array.isArray(items)) return undefined
  const drafts: TaskDraft[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (!isPlainObject(item)) continue
    const rawText = item.text ?? item.title
    const text = typeof rawText === "string" ? rawText.trim() : ""
    if (!text) continue
    const status = normalizeTaskStatusForList(typeof item.status === "string" ? item.status : undefined) ?? "pending"
    const identity = `${status}\u0000${text.toLowerCase()}`
    if (seen.has(identity)) continue
    seen.add(identity)
    drafts.push({ text, status })
  }
  return drafts.length > 0 ? drafts : undefined
}

function applyTaskListUpdate(
  store: MemoryStore,
  context: CurateContext,
  input: unknown,
): "upserted" | "deleted" | "skipped" {
  if (!isPlainObject(input)) return "skipped"
  const raw = input
  if (raw.action !== undefined && raw.action !== null && typeof raw.action !== "string") return "skipped"
  const action = ((raw.action as string | null | undefined) ?? "upsert").trim().toLowerCase()
  if (raw.key !== undefined && raw.key !== null && typeof raw.key !== "string") return "skipped"
  const keyRaw = raw.key as string | null | undefined
  const key = keyRaw !== undefined && keyRaw !== null && keyRaw.trim() !== "" ? keyRaw.trim() : undefined
  if (action === "delete" || action === "remove") {
    if (!key) return "skipped"
    const existing = store.getByKey(key)
    if (!existing || existing.kind !== "task") return "skipped"
    return store.delete(existing.id) ? "deleted" : "skipped"
  }
  if (action !== "upsert" && action !== "create" && action !== "update" && action !== "add") return "skipped"

  for (const field of ["title", "description", "goal", "scope"] as const) {
    const value = raw[field]
    if (value !== undefined && value !== null && typeof value !== "string") return "skipped"
  }
  if (raw.importance !== undefined && raw.importance !== null && typeof raw.importance !== "number") return "skipped"
  if (raw.priority !== undefined && raw.priority !== null && typeof raw.priority !== "number") return "skipped"
  if (raw.pinned !== undefined && raw.pinned !== null && typeof raw.pinned !== "boolean") return "skipped"
  const tags = normalizeStringList(raw.tags)
  if (raw.tags !== undefined && raw.tags !== null && tags === undefined) return "skipped"
  const status = parseAuditStatus("task", raw.status)
  if (status === INVALID_STATUS) return "skipped"

  const update: AuditTaskListUpdate = {
    action,
    key,
    title: raw.title as string | null | undefined,
    description: raw.description as string | null | undefined,
    goal: raw.goal as string | null | undefined,
    status: status as string | null | undefined,
    items: Array.isArray(raw.items) ? raw.items.filter(isPlainObject) as unknown as AuditTaskListUpdate["items"] : undefined,
    scope: raw.scope as string | null | undefined,
    priority: typeof raw.priority === "number" ? raw.priority : undefined,
    importance: typeof raw.importance === "number" ? raw.importance : typeof raw.priority === "number" ? raw.priority : undefined,
    pinned: typeof raw.pinned === "boolean" ? raw.pinned : undefined,
    tags,
  }

  const items = draftsFromAudit(raw.items)
  const existingByKey = key ? store.getByKey(key) : undefined
  if (existingByKey && existingByKey.kind !== "task") return "skipped"
  const existing =
    existingByKey?.kind === "task"
      ? existingByKey
      : key
        ? undefined
        : resolveTaskList(store, context, { list_title: update.title ?? null })
  const titleInput =
    update.title !== undefined && update.title !== null && update.title.trim() !== "" ? update.title.trim() : undefined
  const resolvedKey =
    key ??
    existing?.key ??
    fallbackKey(
      "task",
      titleInput ?? update.goal ?? items?.map((item) => item.text).join(" | ") ?? "",
    )

  if (existing && existing.kind === "task") {
    store.update(existing.id, {
      kind: "task",
      source: "audit",
      ...(items ? { content: renderTaskContent(items) } : {}),
      ...(titleInput !== undefined ? { title: titleInput } : {}),
      ...(update.description !== undefined ? { description: update.description } : {}),
      ...(update.goal !== undefined ? { goal: update.goal } : {}),
      ...(update.status !== undefined ? { status: update.status } : {}),
      ...(update.scope !== undefined && update.scope !== null
        ? { scope: resolveScope(update.scope, context, existing.scope) }
        : {}),
      ...(asImportance(update.importance ?? update.priority) !== undefined
        ? { importance: asImportance(update.importance ?? update.priority) }
        : {}),
      ...(update.pinned !== undefined ? { pinned: update.pinned } : {}),
      ...(update.tags !== undefined ? { tags: update.tags } : {}),
    })
    return "upserted"
  }

  const scope =
    update.scope !== undefined && update.scope !== null
      ? resolveScope(update.scope, context, context.projectScope)
      : context.projectScope
  store.upsert({
    kind: "task",
    key: resolvedKey,
    content: items ? renderTaskContent(items) : "",
    ...(titleInput !== undefined ? { title: titleInput } : { title: resolvedKey }),
    ...(update.description !== undefined ? { description: update.description } : {}),
    ...(update.goal !== undefined ? { goal: update.goal } : {}),
    ...(update.status !== undefined ? { status: update.status } : {}),
    scope,
    importance: asImportance(update.importance ?? update.priority),
    pinned: update.pinned,
    tags: update.tags,
    source: "audit",
    session_id: context.sessionId,
  })
  return "upserted"
}

function applyTaskItemUpdate(
  store: MemoryStore,
  context: CurateContext,
  input: unknown,
): boolean {
  if (!isPlainObject(input)) return false
  const raw = input
  for (const field of ["list_key", "list_title", "match", "text", "status"] as const) {
    const value = raw[field]
    if (value !== undefined && value !== null && typeof value !== "string") return false
  }
  for (const field of ["memory_id", "index"] as const) {
    const value = raw[field]
    if (value !== undefined && value !== null && typeof value !== "number") return false
  }
  if (raw.remove !== undefined && raw.remove !== null && typeof raw.remove !== "boolean") return false
  const indexRaw = typeof raw.index === "number" ? raw.index : undefined
  if (indexRaw !== undefined && (!Number.isFinite(indexRaw) || indexRaw < 0)) return false
  const memoryIdRaw = typeof raw.memory_id === "number" ? raw.memory_id : undefined
  if (memoryIdRaw !== undefined && (!Number.isFinite(memoryIdRaw) || memoryIdRaw <= 0)) return false

  const listKey = typeof raw.list_key === "string" ? raw.list_key : undefined
  const listTitle = typeof raw.list_title === "string" ? raw.list_title : undefined
  const record = resolveTaskList(store, context, {
    memory_id: memoryIdRaw,
    list_key: listKey,
    list_title: listTitle,
  })
  if (!record) return false
  const current = store.getById(record.id)
  if (!current || current.kind !== "task") return false
  const items = parseTaskContent(current.content)
  if (items.length === 0) return false

  const matchText = typeof raw.match === "string" ? raw.match : undefined
  const textValue = typeof raw.text === "string" ? raw.text : undefined
  let targetIndex: number | undefined
  let locatedByMatch = false
  if (indexRaw !== undefined) {
    targetIndex = Math.max(0, Math.round(indexRaw))
  } else {
    const needleRaw = matchText ?? textValue ?? undefined
    const needle = typeof needleRaw === "string" ? needleRaw.trim().toLowerCase() : ""
    if (!needle) return false
    const found =
      items.find((item) => item.text.toLowerCase() === needle) ??
      items.find((item) => item.text.toLowerCase().includes(needle))
    if (!found) return false
    targetIndex = found.index
    locatedByMatch = true
  }
  const target = items.find((item) => item.index === targetIndex)
  if (!target) return false

  if (raw.remove === true) {
    const remaining = items.filter((item) => item.index !== target.index).map((item) => ({ text: item.text, status: item.status }))
    store.update(current.id, { content: remaining.length > 0 ? renderTaskContent(remaining) : "", source: "audit" })
    return true
  }

  const statusRaw = typeof raw.status === "string" ? raw.status : undefined
  let status: TaskStatus | undefined
  if (statusRaw !== undefined && statusRaw.trim() !== "") {
    status = normalizeTaskStatusForList(statusRaw)
    if (status === undefined) return false
  }
  const textTrimmed = textValue !== undefined ? textValue.trim() : ""
  let replacementText: string | undefined
  if (textTrimmed !== "") {
    const textOnlyMatch = locatedByMatch && matchText === undefined && indexRaw === undefined && status === undefined
    if (!textOnlyMatch || textTrimmed.toLowerCase() !== target.text.toLowerCase()) replacementText = textTrimmed
  }
  if (status === undefined && replacementText === undefined) return false
  const nextContent = updateTaskItem(current.content, target.index, {
    ...(status !== undefined ? { status } : {}),
    ...(replacementText !== undefined ? { text: replacementText } : {}),
  })
  if (nextContent === undefined) return false
  store.update(current.id, { content: nextContent, source: "audit" })
  return true
}

function applyGoalUpdate(
  store: MemoryStore,
  context: CurateContext,
  input: unknown,
): boolean {
  if (!isPlainObject(input)) return false
  const raw = input
  if (raw.action !== undefined && raw.action !== null && typeof raw.action !== "string") return false
  const action = ((raw.action as string | null | undefined) ?? "upsert").trim().toLowerCase()
  if (raw.key !== undefined && raw.key !== null && typeof raw.key !== "string") return false
  const keyRaw = raw.key as string | null | undefined
  const key = keyRaw !== undefined && keyRaw !== null && keyRaw.trim() !== "" ? keyRaw.trim() : undefined
  if (action === "delete" || action === "remove") {
    if (!key) return false
    const existing = store.getByKey(key)
    if (!existing || existing.kind !== "goal") return false
    return store.delete(existing.id)
  }
  if (action !== "upsert" && action !== "create" && action !== "update" && action !== "add") return false
  for (const field of ["objective", "content", "title", "scope"] as const) {
    const value = raw[field]
    if (value !== undefined && value !== null && typeof value !== "string") return false
  }
  if (raw.importance !== undefined && raw.importance !== null && typeof raw.importance !== "number") return false
  if (raw.priority !== undefined && raw.priority !== null && typeof raw.priority !== "number") return false
  if (raw.pinned !== undefined && raw.pinned !== null && typeof raw.pinned !== "boolean") return false
  const tags = normalizeStringList(raw.tags)
  if (raw.tags !== undefined && raw.tags !== null && tags === undefined) return false
  const status = parseAuditStatus("goal", raw.status)
  if (status === INVALID_STATUS) return false

  const objectiveRaw = typeof raw.objective === "string" ? raw.objective : undefined
  const contentRaw = typeof raw.content === "string" ? raw.content : undefined
  const titleRaw = typeof raw.title === "string" ? raw.title : undefined
  const scopeRaw = typeof raw.scope === "string" || raw.scope === null ? raw.scope : undefined
  const importanceRaw = typeof raw.importance === "number" ? raw.importance : typeof raw.priority === "number" ? raw.priority : undefined
  const pinnedRaw = typeof raw.pinned === "boolean" ? raw.pinned : undefined

  const existing = key ? store.getByKey(key) : undefined
  if (existing && existing.kind !== "goal") return false
  const objective =
    objectiveRaw !== undefined && objectiveRaw.trim() !== ""
      ? objectiveRaw.trim()
      : contentRaw !== undefined && contentRaw.trim() !== ""
        ? contentRaw.trim()
        : undefined
  if (!existing && !objective) return false
  const resolvedKey =
    key ?? existing?.key ?? fallbackKey("goal", (titleRaw ?? "").trim() || objective || "")
  const scope =
    scopeRaw !== undefined && scopeRaw !== null
      ? resolveScope(scopeRaw, context, existing?.scope ?? context.projectScope)
      : existing?.scope ?? context.projectScope
  const statusValue = typeof raw.status === "string" && status !== undefined && status !== null && String(status).trim() !== "" ? String(status) : undefined

  if (existing && existing.kind === "goal") {
    store.update(existing.id, {
      kind: "goal",
      source: "audit",
      ...(objective !== undefined ? { content: objective } : {}),
      ...(titleRaw !== undefined ? { title: titleRaw } : {}),
      ...(raw.status !== undefined && raw.status !== null ? { status: statusValue ?? null } : {}),
      ...(scopeRaw !== undefined && scopeRaw !== null ? { scope } : {}),
      ...(asImportance(importanceRaw) !== undefined ? { importance: asImportance(importanceRaw) } : {}),
      ...(pinnedRaw !== undefined ? { pinned: pinnedRaw } : {}),
      ...(tags !== undefined ? { tags } : {}),
    })
    return true
  }
  store.upsert({
    kind: "goal",
    key: resolvedKey,
    content: objective ?? "",
    ...(titleRaw !== undefined ? { title: titleRaw } : {}),
    status: statusValue ?? "active",
    scope,
    importance: asImportance(importanceRaw),
    pinned: pinnedRaw,
    tags,
    source: "audit",
    session_id: context.sessionId,
  })
  return true
}

export function applyAuditDecision(
  store: MemoryStore,
  decision: AuditDecision,
  context: CurateContext,
): CurateSummary {
  const rawLimit = context.maxUpdates ?? 30
  const maxUpdates = Number.isFinite(rawLimit) ? Math.min(100, Math.max(0, Math.floor(rawLimit))) : 30
  let memoryUpserts = 0
  let memoryDeletes = 0
  let taskListsUpserted = 0
  let taskListsDeleted = 0
  let taskItemUpdates = 0
  let goalUpdates = 0
  let skipped = 0
  const errors: string[] = []
  let applied = 0
  const decisionRecord = isPlainObject(decision) ? decision : {}

  const fields: { label: string; key: keyof AuditDecision; run: (update: unknown) => boolean }[] = [
    {
      label: "memory update",
      key: "memories",
      run: (update) => {
        const result = applyMemoryUpdate(store, context, update)
        if (result === "upserted") memoryUpserts++
        else if (result === "deleted") memoryDeletes++
        return result !== "skipped"
      },
    },
    {
      label: "goal update",
      key: "goals",
      run: (update) => {
        const result = applyGoalUpdate(store, context, update)
        if (result) goalUpdates++
        return result
      },
    },
    {
      label: "task list update",
      key: "task_lists",
      run: (update) => {
        const result = applyTaskListUpdate(store, context, update)
        if (result === "upserted") taskListsUpserted++
        else if (result === "deleted") taskListsDeleted++
        return result !== "skipped"
      },
    },
    {
      label: "task item update",
      key: "task_updates",
      run: (update) => {
        const result = applyTaskItemUpdate(store, context, update)
        if (result) taskItemUpdates++
        return result
      },
    },
  ]

  for (const field of fields) {
    const raw = decisionRecord[field.key]
    if (raw === undefined || raw === null) continue
    if (!Array.isArray(raw)) {
      errors.push(`${field.label} failed: expected an array`)
      continue
    }
    for (const update of raw) {
      if (applied >= maxUpdates) break
      try {
        if (field.run(update)) applied++
        else skipped++
      } catch (error) {
        skipped++
        errors.push(`${field.label} failed: ${errorMessage(error)}`)
      }
    }
  }
  return { memoryUpserts, memoryDeletes, taskListsUpserted, taskListsDeleted, taskItemUpdates, goalUpdates, skipped, errors }
}
