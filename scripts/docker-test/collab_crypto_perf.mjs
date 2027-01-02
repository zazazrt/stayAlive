import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { performance } from "node:perf_hooks"
import { pathToFileURL } from "node:url"

const repo = process.argv[2] ?? "/vol1/1000/smbshare/devwork/stayAlive_dev/stayAlive"
const base = pathToFileURL(repo.endsWith("/") ? repo : `${repo}/`).href
const { MemoryStore } = await import(new URL("src/store.ts", base).href)
const { CollabService } = await import(new URL("src/collab.ts", base).href)
const count = Number(process.argv[3] ?? process.env.PERF_MESSAGES ?? 120)
const payloadChars = Number(process.argv[4] ?? process.env.PERF_PAYLOAD_CHARS ?? 800)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stayalive-collab-perf-"))
const mailboxDir = path.join(dir, "mailbox")
const nodes = []
function node(name) {
  const dbPath = path.join(dir, `${name}.db`)
  const store = new MemoryStore(dbPath)
  const service = new CollabService({
    store,
    nodeName: name,
    mailboxDir,
    maxDepth: 4,
    maxMessages: Math.max(400, count + 50),
    maxLinks: 20,
    inviteTtlMs: 60000,
    maxEnvelopeChars: 65536,
  })
  const identity = service.ensureIdentity()
  nodes.push({ store, service })
  return { store, service, nodeId: identity.nodeId }
}
try {
  const A = node("perf-a")
  const B = node("perf-b")
  const invite = A.service.createInvite({
    mode: "collab",
    requestedCapabilities: ["message.send"],
    offeredCapabilities: ["message.send"],
  })
  const pending = B.service.acceptInvite(invite.token)
  const auth = B.service.authorizeInvite(pending.inviteId, { approve: true })
  const link = A.service.completeInvite(auth.responseToken)
  const bodyBase = "deep-optimization-performance-evidence-".repeat(Math.ceil(payloadChars / 40)).slice(0, payloadChars)
  const sendStart = performance.now()
  for (let i = 0; i < count; i++) {
    A.service.sendMessage({
      linkId: link.linkId,
      type: "message",
      payload: { index: i, text: `${String(i).padStart(4, "0")}:${bodyBase}` },
    })
  }
  const sendMs = performance.now() - sendStart
  const afterSendRaw = (A.store.getMeta("collab.state.v1") ?? "").length
  const syncStart = performance.now()
  const synced = B.service.syncInbox({ maxFiles: Math.min(500, count) })
  const syncMs = performance.now() - syncStart
  const firstId = synced.processed[0]?.messageId
  const readStart = performance.now()
  if (firstId) B.service.getMessage(firstId)
  const readMs = performance.now() - readStart
  const afterSyncRaw = (B.store.getMeta("collab.state.v1") ?? "").length
  const processedCount = synced.processed.length
  const rejectedCount = synced.rejectedFiles.length
  for (const item of nodes) item.store.close()
  nodes.length = 0
  console.log(JSON.stringify({
    count,
    payloadChars,
    sendMs: +sendMs.toFixed(1),
    syncMs: +syncMs.toFixed(1),
    readMs: +readMs.toFixed(1),
    totalMs: +(sendMs + syncMs + readMs).toFixed(1),
    processed: processedCount,
    rejected: rejectedCount,
    senderStateChars: afterSendRaw,
    receiverStateChars: afterSyncRaw,
    senderDbBytes: fs.statSync(path.join(dir, "perf-a.db")).size,
    receiverDbBytes: fs.statSync(path.join(dir, "perf-b.db")).size,
  }))
} finally {
  for (const item of nodes) {
    try {
      item.store.close()
    } catch {}
  }
  fs.rmSync(dir, { recursive: true, force: true })
}
