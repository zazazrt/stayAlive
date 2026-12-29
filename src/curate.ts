import { createHash } from "node:crypto"
import type {
  AuditDecision,
  AuditGoalUpdate,
  AuditMemoryUpdate,
  AuditTaskItemUpdate,
  AuditTaskListUpdate,
} from "./audit.ts"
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
  update: AuditMemoryUpdate,
): "upserted" | "deleted" | "skipped" {
  const tableRaw = update.table ?? update.kind
  const kind = normalizeKind(tableRaw ?? "")
  if (!kind || !MEMORY_TABLES.includes(kind)) return "skipped"
  const action = (update.action ?? "upsert").trim().toLowerCase()
  const key = update.key !== undefined && update.key !== null && update.key.trim() !== "" ? update.key.trim() : undefined

  if (action === "delete" || action === "remove") {
    if (!key) return "skipped"
    const existing = store.getByKey(key)
    if (!existing || existing.kind !== kind) return "skipped"
    return store.delete(existing.id) ? "deleted" : "skipped"
  }
  if (action !== "upsert" && action !== "create" && action !== "update" && action !== "add") return "skipped"

  const existing = key ? store.getByKey(key) : undefined
  if (existing && existing.kind !== kind) return "skipped"

  const content =
    update.content !== undefined && update.content !== null && update.content.trim() !== ""
      ? update.content.trim()
      : undefined
  if (!existing && !content) return "skipped"

  const resolvedKey =
    key ??
    fallbackKey(
      kind,
      (update.title ?? "").trim() || (update.topic ?? "").trim() || content || "",
    )
  const scope = update.scope !== undefined ? resolveScope(update.scope, context, existing?.scope ?? context.projectScope) : existing?.scope ?? context.projectScope

  const shared = {
    kind,
    scope,
    source: "audit",
    ...(content !== undefined ? { content } : {}),
    ...(update.title !== undefined ? { title: update.title } : {}),
    ...(update.status !== undefined ? { status: update.status } : {}),
    ...(update.category !== undefined ? { category: update.category } : {}),
    ...(update.description !== undefined ? { description: update.description } : {}),
    ...(update.topic !== undefined ? { topic: update.topic } : {}),
    ...(update.trigger !== undefined ? { trigger: update.trigger } : {}),
    ...(update.tags !== undefined ? { tags: update.tags } : {}),
    ...(asImportance(update.importance) !== undefined ? { importance: asImportance(update.importance) } : {}),
    ...(update.pinned !== undefined ? { pinned: update.pinned } : {}),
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

function draftsFromAudit(items: readonly { text?: string; title?: string; status?: string }[] | undefined): TaskDraft[] | undefined {
  if (!items || items.length === 0) return undefined
  const drafts: TaskDraft[] = []
  for (const item of items) {
    const text = (item.text ?? item.title ?? "").trim()
    if (!text) continue
    const status = normalizeTaskStatusForList(item.status ?? undefined) ?? "pending"
    drafts.push({ text, status })
  }
  return drafts.length > 0 ? drafts : undefined
}

function applyTaskListUpdate(
  store: MemoryStore,
  context: CurateContext,
  update: AuditTaskListUpdate,
): "upserted" | "deleted" | "skipped" {
  const action = (update.action ?? "upsert").trim().toLowerCase()
  const key = update.key !== undefined && update.key !== null && update.key.trim() !== "" ? update.key.trim() : undefined
  if (action === "delete" || action === "remove") {
    if (!key) return "skipped"
    const existing = store.getByKey(key)
    if (!existing || existing.kind !== "task") return "skipped"
    return store.delete(existing.id) ? "deleted" : "skipped"
  }
  if (action !== "upsert" && action !== "create" && action !== "update" && action !== "add") return "skipped"

  const items = draftsFromAudit(update.items)
  const existingByKey = key ? store.getByKey(key) : undefined
  if (existingByKey && existingByKey.kind !== "task") return "skipped"
  const existing =
    existingByKey?.kind === "task"
      ? existingByKey
      : key
        ? undefined
        : resolveTaskList(store, context, { list_title: update.title ?? null })
  const titleInput = update.title !== undefined && update.title !== null && update.title.trim() !== "" ? update.title.trim() : undefined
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
      ...(update.scope !== undefined ? { scope: resolveScope(update.scope, context, existing.scope) } : {}),
      ...(asImportance(update.importance ?? update.priority) !== undefined
        ? { importance: asImportance(update.importance ?? update.priority) }
        : {}),
      ...(update.pinned !== undefined ? { pinned: update.pinned } : {}),
      ...(update.tags !== undefined ? { tags: update.tags } : {}),
    })
    return "upserted"
  }

  const scope = update.scope !== undefined ? resolveScope(update.scope, context, context.projectScope) : context.projectScope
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
  update: AuditTaskItemUpdate,
): boolean {
  const record = resolveTaskList(store, context, {
    memory_id: update.memory_id,
    list_key: update.list_key,
    list_title: update.list_title,
  })
  if (!record) return false
  const current = store.getById(record.id)
  if (!current || current.kind !== "task") return false
  const items = parseTaskContent(current.content)
  if (items.length === 0) return false

  let targetIndex: number | undefined
  if (update.index !== undefined && Number.isFinite(update.index)) {
    targetIndex = Math.max(0, Math.round(update.index))
  } else {
    const needleRaw = update.match ?? update.text ?? undefined
    const needle = typeof needleRaw === "string" ? needleRaw.trim().toLowerCase() : ""
    if (!needle) return false
    const found = items.find((item) => item.text.toLowerCase() === needle) ?? items.find((item) => item.text.toLowerCase().includes(needle))
    if (!found) return false
    targetIndex = found.index
  }
  const target = items.find((item) => item.index === targetIndex)
  if (!target) return false

  if (update.remove === true) {
    const remaining = items.filter((item) => item.index !== target.index).map((item) => ({ text: item.text, status: item.status }))
    store.update(current.id, { content: renderTaskContent(remaining), source: "audit" })
    return true
  }

  const status = update.status !== undefined ? normalizeTaskStatusForList(update.status) : undefined
  if (update.status !== undefined && update.status !== null && status === undefined) return false
  const replacementText =
    update.text !== undefined && update.text !== null && update.text.trim() !== "" && update.index !== undefined
      ? update.text.trim()
      : undefined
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
  update: AuditGoalUpdate,
): boolean {
  const action = (update.action ?? "upsert").trim().toLowerCase()
  const key = update.key !== undefined && update.key !== null && update.key.trim() !== "" ? update.key.trim() : undefined
  if (action === "delete" || action === "remove") {
    if (!key) return false
    const existing = store.getByKey(key)
    if (!existing || existing.kind !== "goal") return false
    return store.delete(existing.id)
  }
  if (action !== "upsert" && action !== "create" && action !== "update" && action !== "add") return false
  const existing = key ? store.getByKey(key) : undefined
  if (existing && existing.kind !== "goal") return false
  const objective =
    update.objective !== undefined && update.objective !== null && update.objective.trim() !== ""
      ? update.objective.trim()
      : update.content !== undefined && update.content !== null && update.content.trim() !== ""
        ? update.content.trim()
        : undefined
  if (!existing && !objective) return false
  const resolvedKey =
    key ?? existing?.key ?? fallbackKey("goal", (update.title ?? "").trim() || objective || "")
  const scope = update.scope !== undefined ? resolveScope(update.scope, context, existing?.scope ?? context.projectScope) : existing?.scope ?? context.projectScope

  if (existing && existing.kind === "goal") {
    store.update(existing.id, {
      kind: "goal",
      source: "audit",
      ...(objective !== undefined ? { content: objective } : {}),
      ...(update.title !== undefined ? { title: update.title } : {}),
      ...(update.status !== undefined ? { status: update.status } : {}),
      ...(update.scope !== undefined ? { scope } : {}),
      ...(asImportance(update.importance ?? update.priority) !== undefined
        ? { importance: asImportance(update.importance ?? update.priority) }
        : {}),
      ...(update.pinned !== undefined ? { pinned: update.pinned } : {}),
      ...(update.tags !== undefined ? { tags: update.tags } : {}),
    })
    return true
  }
  store.upsert({
    kind: "goal",
    key: resolvedKey,
    content: objective ?? "",
    ...(update.title !== undefined ? { title: update.title } : {}),
    status: update.status ?? "active",
    scope,
    importance: asImportance(update.importance ?? update.priority),
    pinned: update.pinned,
    tags: update.tags,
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
  const maxUpdates = Math.max(1, Math.min(100, context.maxUpdates ?? 30))
  let memoryUpserts = 0
  let memoryDeletes = 0
  let taskListsUpserted = 0
  let taskListsDeleted = 0
  let taskItemUpdates = 0
  let goalUpdates = 0
  let skipped = 0
  const errors: string[] = []
  let applied = 0

  for (const update of decision.memories ?? []) {
    if (applied >= maxUpdates) break
    applied++
    try {
      const result = applyMemoryUpdate(store, context, update)
      if (result === "upserted") memoryUpserts++
      else if (result === "deleted") memoryDeletes++
      else skipped++
    } catch (error) {
      errors.push(`memory update failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  for (const update of decision.goals ?? []) {
    if (applied >= maxUpdates) break
    applied++
    try {
      if (applyGoalUpdate(store, context, update)) goalUpdates++
      else skipped++
    } catch (error) {
      errors.push(`goal update failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  for (const update of decision.task_lists ?? []) {
    if (applied >= maxUpdates) break
    applied++
    try {
      const result = applyTaskListUpdate(store, context, update)
      if (result === "upserted") taskListsUpserted++
      else if (result === "deleted") taskListsDeleted++
      else skipped++
    } catch (error) {
      errors.push(`task list update failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  for (const update of decision.task_updates ?? []) {
    if (applied >= maxUpdates) break
    applied++
    try {
      if (applyTaskItemUpdate(store, context, update)) taskItemUpdates++
      else skipped++
    } catch (error) {
      errors.push(`task item update failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { memoryUpserts, memoryDeletes, taskListsUpserted, taskListsDeleted, taskItemUpdates, goalUpdates, skipped, errors }
}
