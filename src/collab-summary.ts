export interface CollabDigestMessage {
  readonly messageId: string
  readonly linkId: string
  readonly peerNodeId: string
  readonly direction: "inbound" | "outbound"
  readonly seq: number
  readonly type: string
  readonly status: string
  readonly sentAt: number
  readonly receivedAt?: number | null
  readonly note?: string | null
  readonly threadId?: string | null
  readonly replyTo?: string | null
  readonly payloadPreview?: string
}

export interface CollabThreadDigestOptions {
  readonly linkId?: string
  readonly threadId?: string
  readonly limit?: number
}

export interface CollabThreadDigest {
  readonly linkId: string
  readonly threadId: string
  readonly peerNodeId: string
  readonly messageCount: number
  readonly inboundCount: number
  readonly outboundCount: number
  readonly replyCount: number
  readonly taskAssignCount: number
  readonly taskReportCount: number
  readonly pendingCount: number
  readonly statusCounts: Readonly<Record<string, number>>
  readonly typeCounts: Readonly<Record<string, number>>
  readonly firstSentAt: number
  readonly lastSentAt: number
  readonly latestMessageId: string
  readonly latestDirection: "inbound" | "outbound"
  readonly latestType: string
  readonly latestStatus: string
  readonly latestPreview: string
  readonly needsReply: boolean
}

export interface CollabThreadDigestResult {
  readonly totalThreads: number
  readonly matchedMessages: number
  readonly returned: number
  readonly threads: readonly CollabThreadDigest[]
}

interface ThreadAccumulator {
  linkId: string
  threadId: string
  peerNodeId: string
  messageCount: number
  inboundCount: number
  outboundCount: number
  replyCount: number
  taskAssignCount: number
  taskReportCount: number
  pendingCount: number
  statusCounts: Record<string, number>
  typeCounts: Record<string, number>
  firstSentAt: number
  lastSentAt: number
  latestOrder: number
  latestMessageId: string
  latestDirection: "inbound" | "outbound"
  latestType: string
  latestStatus: string
  latestPreview: string
}

function bump(counter: Record<string, number>, key: string): void {
  counter[key] = (counter[key] ?? 0) + 1
}

function sortedCounts(counter: Record<string, number>): Record<string, number> {
  const result: Record<string, number> = {}
  for (const key of Object.keys(counter).sort()) result[key] = counter[key]
  return result
}

function resolveThreadId(message: CollabDigestMessage, byId: ReadonlyMap<string, CollabDigestMessage>): string {
  let current: CollabDigestMessage | undefined = message
  const seen = new Set<string>()
  while (current && !seen.has(current.messageId)) {
    seen.add(current.messageId)
    const explicit = current.threadId?.trim()
    if (explicit) return explicit
    if (!current.replyTo) return current.messageId
    const parent = byId.get(current.replyTo)
    if (!parent) return current.replyTo
    current = parent
  }
  return message.threadId?.trim() || message.messageId
}

/**
 * Pure, deterministic conversation-thread digest over already-authorized message views.
 * Groups replies under explicit thread ids or resolved reply-chain roots without decrypting
 * mailbox files or performing any side effects/interaction.
 */
export function summarizeCollabThreads(
  messages: readonly CollabDigestMessage[],
  options: CollabThreadDigestOptions = {},
): CollabThreadDigestResult {
  const linkFilter = options.linkId?.trim()
  const threadFilter = options.threadId?.trim()
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)))
  const linkMessages = linkFilter ? messages.filter((message) => message.linkId === linkFilter) : [...messages]
  const byId = new Map(linkMessages.map((message) => [message.messageId, message]))
  const groups = new Map<string, ThreadAccumulator>()
  let matchedMessages = 0

  for (let order = 0; order < linkMessages.length; order++) {
    const message = linkMessages[order]
    const threadId = resolveThreadId(message, byId)
    if (threadFilter && threadId !== threadFilter) continue
    matchedMessages += 1
    const key = `${message.linkId}\u0000${threadId}`
    let acc = groups.get(key)
    if (!acc) {
      acc = {
        linkId: message.linkId,
        threadId,
        peerNodeId: message.peerNodeId,
        messageCount: 0,
        inboundCount: 0,
        outboundCount: 0,
        replyCount: 0,
        taskAssignCount: 0,
        taskReportCount: 0,
        pendingCount: 0,
        statusCounts: {},
        typeCounts: {},
        firstSentAt: message.sentAt,
        lastSentAt: message.sentAt,
        latestOrder: order,
        latestMessageId: message.messageId,
        latestDirection: message.direction,
        latestType: message.type,
        latestStatus: message.status,
        latestPreview: message.payloadPreview ?? "",
      }
      groups.set(key, acc)
    }
    acc.messageCount += 1
    if (message.direction === "inbound") acc.inboundCount += 1
    else acc.outboundCount += 1
    if (message.replyTo) acc.replyCount += 1
    if (message.type === "task_assign") acc.taskAssignCount += 1
    if (message.type === "task_report") acc.taskReportCount += 1
    if (message.status === "pending") acc.pendingCount += 1
    bump(acc.statusCounts, message.status)
    bump(acc.typeCounts, message.type)
    acc.firstSentAt = Math.min(acc.firstSentAt, message.sentAt)
    const isNewer =
      message.sentAt > acc.lastSentAt ||
      (message.sentAt === acc.lastSentAt && order >= acc.latestOrder)
    if (isNewer) {
      acc.lastSentAt = message.sentAt
      acc.latestOrder = order
      acc.latestMessageId = message.messageId
      acc.latestDirection = message.direction
      acc.latestType = message.type
      acc.latestStatus = message.status
      acc.latestPreview = message.payloadPreview ?? ""
      acc.peerNodeId = message.peerNodeId
    }
  }

  const threads: CollabThreadDigest[] = [...groups.values()]
    .sort(
      (a, b) =>
        b.lastSentAt - a.lastSentAt ||
        b.messageCount - a.messageCount ||
        a.linkId.localeCompare(b.linkId) ||
        a.threadId.localeCompare(b.threadId),
    )
    .map((acc) => ({
      linkId: acc.linkId,
      threadId: acc.threadId,
      peerNodeId: acc.peerNodeId,
      messageCount: acc.messageCount,
      inboundCount: acc.inboundCount,
      outboundCount: acc.outboundCount,
      replyCount: acc.replyCount,
      taskAssignCount: acc.taskAssignCount,
      taskReportCount: acc.taskReportCount,
      pendingCount: acc.pendingCount,
      statusCounts: sortedCounts(acc.statusCounts),
      typeCounts: sortedCounts(acc.typeCounts),
      firstSentAt: acc.firstSentAt,
      lastSentAt: acc.lastSentAt,
      latestMessageId: acc.latestMessageId,
      latestDirection: acc.latestDirection,
      latestType: acc.latestType,
      latestStatus: acc.latestStatus,
      latestPreview: acc.latestPreview,
      // Latest inbound message still needs explicit handling unless already processed/rejected.
      needsReply:
        acc.latestDirection === "inbound" &&
        acc.latestStatus !== "processed" &&
        acc.latestStatus !== "rejected",
    }))

  return {
    totalThreads: threads.length,
    matchedMessages,
    returned: Math.min(limit, threads.length),
    threads: threads.slice(0, limit),
  }
}
