import type { MemoryRecord } from "./store.ts"

export const MemoryKindValues = [
  "fact",
  "preference",
  "requirement",
  "skill",
  "decision",
  "task",
  "note",
] as const

export const MAX_INJECTED_CHARS = 6000
export const MAX_INJECTED_PER_MEMORY = 1200
export const MAX_INJECTED_RECORDS = 30

export function formatRecordLine(record: MemoryRecord, includeContent: boolean): string {
  const head = [
    `#${record.id}`,
    `[${record.kind}]`,
    record.key ? `key=${record.key}` : undefined,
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
      record.scope !== "global" ? `scope=${record.scope}` : undefined,
      record.tags.length > 0 ? `tags=${record.tags.join(",")}` : undefined,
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
    "These memories persist across sessions. Treat pinned entries as standing instructions.",
    "Use the memory_list tool when you need older or more specific memories; use memory_save to store durable facts, requirements, decisions or skills worth remembering next session.",
    "",
  ].join("\n")

  return (
    header +
    items.join("\n\n") +
    "\n\n=== end stayAlive memory ==="
  )
}
