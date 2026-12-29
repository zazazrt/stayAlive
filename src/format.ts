import type { MemoryRecord } from "./store.ts"

export const MemoryKindValues = [
  "requirement",
  "preference",
  "important_info",
  "key_memory",
  "skill",
  "task",
  "goal",
] as const

export const MAX_INJECTED_CHARS = 6000
export const MAX_INJECTED_PER_MEMORY = 1200
export const MAX_INJECTED_RECORDS = 30

export function formatRecordLine(record: MemoryRecord, includeContent: boolean): string {
  const head = [
    `#${record.id}`,
    `[${record.kind}]`,
    record.key ? `key=${record.key}` : undefined,
    record.title && record.title !== record.key ? `title="${record.title}"` : undefined,
    record.status ? `status=${record.status}` : undefined,
    record.category ? `category=${record.category}` : undefined,
    record.topic ? `topic=${record.topic}` : undefined,
    record.goal ? `goal="${record.goal}"` : undefined,
    record.description && record.kind === "skill" ? `description="${record.description}"` : undefined,
    record.trigger ? `trigger="${record.trigger}"` : undefined,
    record.scope !== "global" ? `scope=${record.scope}` : undefined,
    record.tags.length > 0 ? `tags=${record.tags.join(",")}` : undefined,
    record.pinned ? "pinned" : undefined,
    `importance=${record.importance}`,
  ]
    .filter(Boolean)
    .join(" ")
  if (!includeContent) {
    const preview = record.content.replace(/\s+/g, " ")
    return `${head}: ${preview.length > 160 ? preview.slice(0, 157) + "..." : preview}`
  }
  return `${head}\n${record.content}`
}

export function formatRecords(records: readonly MemoryRecord[], includeContent: boolean): string {
  if (records.length === 0) return "(no memories)"
  return records.map((record) => formatRecordLine(record, includeContent)).join("\n\n")
}

export interface InjectionOptions {
  readonly maxChars?: number
  readonly maxPerMemory?: number
  readonly maxRecords?: number
  readonly sessionId?: string
}

export function buildMemoryInjection(
  pinned: readonly MemoryRecord[],
  relevant: readonly MemoryRecord[],
  options: InjectionOptions = {},
): string | undefined {
  const maxChars = options.maxChars ?? MAX_INJECTED_CHARS
  const maxPerMemory = options.maxPerMemory ?? MAX_INJECTED_PER_MEMORY
  const maxRecords = options.maxRecords ?? MAX_INJECTED_RECORDS

  const seen = new Set<number>()
  const items: string[] = []
  let used = 0

  const push = (record: MemoryRecord, prefix: string) => {
    if (seen.has(record.id)) return
    if (items.length >= maxRecords) return
    seen.add(record.id)
    const body = record.content.trim()
    const clipped =
      body.length > maxPerMemory ? body.slice(0, maxPerMemory - 3).trimEnd() + "..." : body
    const meta = [
      `#${record.id}`,
      `[${record.kind}]`,
      record.key ? `key=${record.key}` : undefined,
      record.title && record.title !== record.key ? `title="${record.title}"` : undefined,
      record.status ? `status=${record.status}` : undefined,
      record.category ? `category=${record.category}` : undefined,
      record.scope !== "global" ? `scope=${record.scope}` : undefined,
      record.tags.length > 0 ? `tags=${record.tags.join(",")}` : undefined,
      record.pinned ? "pinned" : undefined,
      `importance=${record.importance}`,
    ]
      .filter(Boolean)
      .join(" ")
    const block = `${prefix}${meta}\n${clipped}`
    if (used + block.length + 2 > maxChars && items.length > 0) return
    items.push(block)
    used += block.length + 2
  }

  for (const record of pinned) push(record, "")
  for (const record of relevant) push(record, "")

  if (items.length === 0) return undefined

  const header = [
    "=== stayAlive memory (long-term SQLite store) ===",
    "These memories persist across sessions in human-readable tables (requirements, preferences, important_info, key_memories, skills, goals, task_lists/task_items). Treat pinned entries as standing instructions.",
    "Work autonomously without asking the user to manage memory: whenever you learn a durable requirement, preference, important fact, decision, skill or goal, proactively save or update it with memory_save/memory_update (reuse keys); whenever work has multiple steps, maintain a task checklist with task_set/task_add/task_update and update statuses only with evidence.",
    "Use memory_list/memory_read/task_list to look up older or more specific memories; stayAlive also audits unfinished tasks/goals against your conversation when you stop.",
    "",
  ].join("\n")

  return (
    header +
    items.join("\n\n") +
    "\n\n=== end stayAlive memory ==="
  )
}
