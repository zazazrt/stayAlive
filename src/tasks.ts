export type TaskStatus = "pending" | "in_progress" | "completed" | "cancelled"

export const TASK_STATUSES: readonly TaskStatus[] = [
  "pending",
  "in_progress",
  "completed",
  "cancelled",
]

export interface TaskItem {
  readonly index: number
  readonly status: TaskStatus
  readonly text: string
  readonly lineIndex: number
}

export interface TaskDraft {
  readonly text: string
  readonly status?: TaskStatus
}

const CHECKBOX_LINE = /^(\s*(?:[-*+]|\d+[.)])\s+)\[([ xX/~\-])\]\s+(.*\S)\s*$/
const BULLET_LINE = /^\s*(?:[-*+]|\d+[.)])\s+(.*\S)\s*$/
const FENCE_LINE = /^\s*(`{3,}|~{3,})(.*)$/

function parseFence(line: string): { readonly char: string; readonly length: number; readonly rest: string } | null {
  const trimmed = line.trimStart()
  if (trimmed.startsWith("\\")) return null
  const match = FENCE_LINE.exec(line)
  if (!match) return null
  return { char: match[1][0], length: match[1].length, rest: match[2] }
}

const MARKER_BY_STATUS: Record<TaskStatus, string> = {
  pending: "[ ]",
  in_progress: "[/]",
  completed: "[x]",
  cancelled: "[-]",
}

function statusFromMarker(marker: string): TaskStatus {
  switch (marker) {
    case "x":
    case "X":
      return "completed"
    case "/":
    case "~":
      return "in_progress"
    case "-":
      return "cancelled"
    default:
      return "pending"
  }
}

export function normalizeTaskStatus(value: unknown): TaskStatus | undefined {
  if (typeof value !== "string") return undefined
  const key = value.trim().toLowerCase().replace(/[\s-]+/g, "_")
  if (key === "todo" || key === "open" || key === "pending") return "pending"
  if (key === "doing" || key === "active" || key === "in_progress") return "in_progress"
  if (key === "done" || key === "complete" || key === "completed") return "completed"
  if (key === "cancelled" || key === "canceled" || key === "skipped") return "cancelled"
  return undefined
}

export function parseTaskContent(content: string): TaskItem[] {
  const items: TaskItem[] = []
  const lines = content.split(/\r?\n/)
  let fenceChar: string | null = null
  let fenceLength = 0
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex].replace(/\r$/, "")
    const fence = parseFence(line)
    if (fenceChar !== null) {
      if (
        fence &&
        fence.char === fenceChar &&
        fence.length >= fenceLength &&
        fence.rest.trim() === ""
      ) {
        fenceChar = null
        fenceLength = 0
      }
      continue
    }
    if (fence && !fence.rest.startsWith(fence.char)) {
      fenceChar = fence.char
      fenceLength = fence.length
      continue
    }
    if (!line || line.trim() === "") continue
    const checkbox = CHECKBOX_LINE.exec(line)
    if (checkbox) {
      items.push({
        index: items.length,
        status: statusFromMarker(checkbox[2]),
        text: checkbox[3].trim(),
        lineIndex,
      })
      continue
    }
    const bullet = BULLET_LINE.exec(line)
    if (bullet) {
      items.push({
        index: items.length,
        status: "pending",
        text: bullet[1].trim(),
        lineIndex,
      })
      continue
    }
    if (!line.startsWith("#")) {
      items.push({
        index: items.length,
        status: "pending",
        text: line.trim(),
        lineIndex,
      })
    }
  }
  return items
}

export function renderTaskContent(items: readonly TaskDraft[]): string {
  return items
    .map((item) => `- ${MARKER_BY_STATUS[item.status ?? "pending"]} ${item.text.trim()}`)
    .join("\n")
}

/** Rewrites one task item in the checklist content. Returns undefined when the index is out of range. */
export function updateTaskItem(
  content: string,
  index: number,
  patch: { readonly status?: TaskStatus; readonly text?: string },
): string | undefined {
  const items = parseTaskContent(content)
  const target = items[index]
  if (!target) return undefined
  const nextText = patch.text !== undefined && patch.text.trim() !== "" ? patch.text.trim() : target.text
  const nextStatus = patch.status ?? target.status
  const eol = content.includes("\r\n") ? "\r\n" : "\n"
  const lines = content.split(/\r?\n/)
  const original = lines[target.lineIndex] ?? ""
  const indentMatch = /^\s*/.exec(original)?.[0] ?? ""
  lines[target.lineIndex] = `${indentMatch}- ${MARKER_BY_STATUS[nextStatus]} ${nextText}`
  return lines.join(eol)
}

/** Appends items to an existing checklist content. */
export function appendTaskItems(content: string, items: readonly TaskDraft[]): string {
  const existing = content.trim()
  const appended = renderTaskContent(items)
  if (!existing) return appended
  if (!appended) return existing
  return `${existing}\n${appended}`
}

export function pendingTaskItems(content: string): TaskItem[] {
  return parseTaskContent(content).filter(
    (item) => item.status === "pending" || item.status === "in_progress",
  )
}
