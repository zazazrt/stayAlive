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

const INJECTION_HEADER_LINES = [
  "=== stayAlive memory (long-term SQLite store) ===",
  "These memories persist across sessions in human-readable tables (requirements, preferences, important_info, key_memories, skills, goals, task_lists/task_items). Treat pinned entries as standing instructions.",
  "Work autonomously without asking the user to manage memory: whenever you learn a durable requirement, preference, important fact, decision, skill or goal, proactively save or update it with memory_save/memory_update (reuse keys); whenever work has multiple steps, maintain a task checklist with task_set/task_add/task_update and update statuses only with evidence.",
  "Use memory_list/memory_read/task_list to look up older or more specific memories; stayAlive also audits unfinished tasks/goals against your conversation when you stop.",
]

const INJECTION_FULL_HEADER = INJECTION_HEADER_LINES.join("\n") + "\n"
const INJECTION_MIN_HEADER = INJECTION_HEADER_LINES[0] + "\n"
const INJECTION_FOOTER = "\n\n=== end stayAlive memory ==="
const RECORD_SEPARATOR = "\n\n"

function clipText(text: string, limit: number): string {
  if (limit <= 0) return ""
  if (text.length <= limit) return text
  if (limit <= 3) return text.slice(0, limit)
  return text.slice(0, limit - 3).trimEnd() + "..."
}

function recordMeta(record: MemoryRecord): string {
  return [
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
}

export function buildMemoryInjection(
  pinned: readonly MemoryRecord[],
  relevant: readonly MemoryRecord[],
  options: InjectionOptions = {},
): string | undefined {
  const rawMaxChars = options.maxChars ?? MAX_INJECTED_CHARS
  if (!Number.isFinite(rawMaxChars) || rawMaxChars <= 0) return undefined
  const maxChars = Math.floor(rawMaxChars)
  const maxPerMemory = Math.max(1, options.maxPerMemory ?? MAX_INJECTED_PER_MEMORY)
  const maxRecords = options.maxRecords ?? MAX_INJECTED_RECORDS
  if (maxChars <= 0 || maxRecords <= 0) return undefined

  const seen = new Set<number>()
  const items: string[] = []

  // Choose the richest header that still leaves room for at least one record.
  const header =
    INJECTION_FULL_HEADER.length + INJECTION_FOOTER.length < maxChars
      ? INJECTION_FULL_HEADER
      : INJECTION_MIN_HEADER

  const push = (record: MemoryRecord) => {
    if (seen.has(record.id)) return
    if (items.length >= maxRecords) return
    const meta = recordMeta(record)
    const body = record.content.trim()
    const clipped = body.length > maxPerMemory ? clipText(body, maxPerMemory) : body

    const sepLen = items.length > 0 ? RECORD_SEPARATOR.length : 0
    const usedByItems = items.length > 0 ? items.join(RECORD_SEPARATOR).length : 0
    const availableForBlock =
      maxChars - header.length - INJECTION_FOOTER.length - usedByItems - sepLen

    // If not even the metadata line fits, skip this record.
    if (meta.length > availableForBlock) return

    let block: string
    const desiredLen = meta.length + 1 + clipped.length
    if (desiredLen <= availableForBlock) {
      block = `${meta}\n${clipped}`
    } else if (availableForBlock > meta.length + 1) {
      const contentBudget = availableForBlock - meta.length - 1
      block = `${meta}\n${clipText(clipped, contentBudget)}`
    } else {
      block = meta
    }

    seen.add(record.id)
    items.push(block)
  }

  for (const record of pinned) push(record)
  for (const record of relevant) push(record)

  if (items.length === 0) return undefined

  return header + items.join(RECORD_SEPARATOR) + INJECTION_FOOTER
}
