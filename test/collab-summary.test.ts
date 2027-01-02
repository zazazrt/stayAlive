import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { summarizeCollabThreads, type CollabDigestMessage } from "../src/collab-summary.ts"
import { CollabService } from "../src/collab.ts"
import { MemoryStore } from "../src/store.ts"

function digestMessage(input: Partial<CollabDigestMessage> & Pick<CollabDigestMessage, "messageId" | "linkId" | "peerNodeId" | "direction" | "type" | "status" | "sentAt">): CollabDigestMessage {
  return { seq: input.seq ?? input.sentAt, payloadPreview: input.payloadPreview ?? `${input.type}:${input.status}`, ...input }
}

test("thread summary groups explicit threads/reply chains, counts actions/pending/needsReply and sorts latest activity", () => {
  const messages: CollabDigestMessage[] = [
    digestMessage({ messageId: "msg_root00000001", linkId: "link_A", peerNodeId: "peer_A", direction: "inbound", type: "message", status: "pending", sentAt: 100 }),
    digestMessage({ messageId: "msg_reply0000002", linkId: "link_A", peerNodeId: "peer_A", direction: "outbound", type: "message", status: "sent", sentAt: 110, replyTo: "msg_root00000001", payloadPreview: "reply preview" }),
    digestMessage({ messageId: "msg_reply0000003", linkId: "link_A", peerNodeId: "peer_A", direction: "inbound", type: "message", status: "read", sentAt: 115, replyTo: "msg_reply0000002", payloadPreview: "nested reply" }),
    digestMessage({ messageId: "msg_threadA00004", linkId: "link_A", peerNodeId: "peer_A", direction: "inbound", type: "task_report", status: "processed", sentAt: 120, threadId: "thr_taskalpha01", payloadPreview: "report" }),
    digestMessage({ messageId: "msg_threadA00005", linkId: "link_A", peerNodeId: "peer_A", direction: "outbound", type: "task_report", status: "sent", sentAt: 130, threadId: "thr_taskalpha01", replyTo: "msg_threadA00004", payloadPreview: "latest outbound" }),
    digestMessage({ messageId: "msg_linkB0000006", linkId: "link_B", peerNodeId: "peer_B", direction: "inbound", type: "task_assign", status: "pending", sentAt: 140, threadId: "thr_taskalpha01", payloadPreview: "assign B" }),
    digestMessage({ messageId: "msg_done00000007", linkId: "link_A", peerNodeId: "peer_A", direction: "inbound", type: "message", status: "processed", sentAt: 90 }),
  ]
  const all = summarizeCollabThreads(messages)
  assert.equal(all.totalThreads, 4)
  assert.equal(all.matchedMessages, 7)
  assert.equal(all.returned, 4)
  assert.equal(all.threads[0].linkId, "link_B")
  const linkAAlpha = all.threads.find((thread) => thread.linkId === "link_A" && thread.threadId === "thr_taskalpha01")
  assert.ok(linkAAlpha)
  assert.equal(linkAAlpha.messageCount, 2)
  assert.equal(linkAAlpha.taskReportCount, 2)
  assert.equal(linkAAlpha.replyCount, 1)
  assert.equal(linkAAlpha.needsReply, false)
  assert.deepEqual(linkAAlpha.statusCounts, { processed: 1, sent: 1 })
  assert.equal(linkAAlpha.latestMessageId, "msg_threadA00005")
  assert.equal(linkAAlpha.latestPreview, "latest outbound")

  // Explicit thread_id msg_t is also resolved as reply-chain root for messages without threadId.
  const replyChainRoot = messages.find((message) => message.messageId === "msg_root00000001")!.messageId
  const rootThreadMessages = messages.map((message) =>
    message.messageId === "msg_root00000001"
      ? { ...message, threadId: replyChainRoot }
      : message.messageId === "msg_reply0000002"
        ? { ...message, threadId: replyChainRoot }
        : message.messageId === "msg_reply0000003"
          ? { ...message, threadId: replyChainRoot }
          : message,
  )
  const filteredChain = summarizeCollabThreads(rootThreadMessages, { linkId: "link_A", threadId: replyChainRoot })
  assert.equal(filteredChain.totalThreads, 1)
  assert.equal(filteredChain.matchedMessages, 3)
  assert.equal(filteredChain.threads[0].messageCount, 3)
  assert.equal(filteredChain.threads[0].replyCount, 2)
  assert.equal(filteredChain.threads[0].latestMessageId, "msg_reply0000003")
  assert.equal(filteredChain.threads[0].latestDirection, "inbound")
  assert.equal(filteredChain.threads[0].latestStatus, "read")
  assert.equal(filteredChain.threads[0].needsReply, true)
  assert.equal(filteredChain.threads[0].latestPreview, "nested reply")

  // Same explicit threadId on different links stays isolated by linkId.
  const alphaAllLinks = summarizeCollabThreads(messages, { threadId: "thr_taskalpha01" })
  assert.equal(alphaAllLinks.totalThreads, 2)
  const limited = summarizeCollabThreads(messages, { limit: 1 })
  assert.equal(limited.totalThreads, 4)
  assert.equal(limited.returned, 1)
  assert.equal(limited.threads.length, 1)
  assert.equal(summarizeCollabThreads([]).totalThreads, 0)
})

test("thread summary resolves missing parents deterministically and handles reply cycles without hanging", () => {
  const messages: CollabDigestMessage[] = [
    digestMessage({ messageId: "msg_child0000001", linkId: "link_X", peerNodeId: "peer_X", direction: "outbound", type: "message", status: "sent", sentAt: 50, replyTo: "msg_missing00002" }),
    digestMessage({ messageId: "msg_cycle0000003", linkId: "link_X", peerNodeId: "peer_X", direction: "inbound", type: "message", status: "pending", sentAt: 60, replyTo: "msg_cycle0000004" }),
    digestMessage({ messageId: "msg_cycle0000004", linkId: "link_X", peerNodeId: "peer_X", direction: "inbound", type: "message", status: "pending", sentAt: 61, replyTo: "msg_cycle0000003" }),
  ]
  const result = summarizeCollabThreads(messages)
  assert.equal(result.totalThreads >= 2, true)
  assert.equal(result.matchedMessages, 3)
  const child = result.threads.find((thread) => thread.latestMessageId === "msg_child0000001")
  assert.equal(child?.threadId, "msg_missing00002")
})

test("collab service threadDigests summarizes encrypted conversation history without sending anything", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stayalive-thread-digest-"))
  const mailboxDir = path.join(dir, "mailbox")
  const createNode = (name: string) => {
    const store = new MemoryStore(":memory:")
    const service = new CollabService({
      store,
      nodeName: name,
      mailboxDir,
      maxDepth: 4,
      maxMessages: 80,
      maxLinks: 20,
      inviteTtlMs: 60_000,
      maxEnvelopeChars: 32768,
    })
    const identity = service.ensureIdentity()
    return { store, service, nodeId: identity.nodeId }
  }
  const A = createNode("digest-a")
  const B = createNode("digest-b")
  try {
    const invite = A.service.createInvite({
      mode: "collab",
      requestedCapabilities: ["message.send"],
      offeredCapabilities: ["message.send"],
    })
    const pending = B.service.acceptInvite(invite.token)
    const auth = B.service.authorizeInvite(pending.inviteId, { approve: true })
    const link = A.service.completeInvite(auth.responseToken)
    assert.equal(A.service.threadDigests().totalThreads, 0)
    const sent = A.service.sendMessage({ linkId: link.linkId, type: "message", payload: { text: "hello from A", secret: "not-for-digest-metadata" } })
    assert.equal(B.service.syncInbox().processed.length, 1)
    const beforeRead = B.service.threadDigests({ linkId: link.linkId })
    assert.equal(beforeRead.totalThreads, 1)
    assert.equal(beforeRead.matchedMessages, 1)
    assert.equal(beforeRead.threads[0].latestDirection, "inbound")
    assert.equal(beforeRead.threads[0].latestStatus, "pending")
    assert.equal(beforeRead.threads[0].needsReply, true)
    assert.equal(beforeRead.threads[0].pendingCount, 1)
    assert.equal(beforeRead.threads[0].latestPreview.includes("hello from A"), true)
    assert.equal(typeof beforeRead.threads[0].latestPreview, "string")

    const target = B.service.getMessage(sent.messageId)
    assert.equal(target.status, "read")
    assert.equal(B.service.threadDigests({ threadId: sent.messageId }).threads[0].needsReply, true)
    const reply = B.service.sendMessage({
      linkId: target.linkId,
      type: "message",
      payload: { text: "reply from B" },
      replyTo: target.messageId,
    })
    assert.equal(reply.threadId, sent.messageId)
    const afterReply = B.service.threadDigests()
    assert.equal(afterReply.totalThreads, 1)
    assert.equal(afterReply.threads[0].messageCount, 2)
    assert.equal(afterReply.threads[0].inboundCount, 1)
    assert.equal(afterReply.threads[0].outboundCount, 1)
    assert.equal(afterReply.threads[0].replyCount, 1)
    assert.equal(afterReply.threads[0].latestDirection, "outbound")
    assert.equal(afterReply.threads[0].latestMessageId, reply.messageId)
    assert.equal(afterReply.threads[0].needsReply, false)
    assert.equal(afterReply.threads[0].latestPreview.includes("reply from B"), true)

    assert.equal(A.service.syncInbox().processed.length, 1)
    const inboundOnA = A.service.threadDigests({ linkId: link.linkId })
    assert.equal(inboundOnA.totalThreads, 1)
    assert.equal(inboundOnA.threads[0].messageCount, 2)
    assert.equal(inboundOnA.threads[0].latestDirection, "inbound")
    assert.equal(inboundOnA.threads[0].latestStatus, "pending")
    assert.equal(inboundOnA.threads[0].needsReply, true)
    assert.equal(A.service.threadDigests({ linkId: "link_missing" }).totalThreads, 0)
  } finally {
    A.store.close()
    B.store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
