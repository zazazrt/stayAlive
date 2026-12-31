import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const args = JSON.parse(process.argv[2])
const repoRoot = process.env.STAYALIVE_REPO || "/workspace/stayAlive"
const repoBaseUrl = pathToFileURL(repoRoot.endsWith("/") ? repoRoot : `${repoRoot}/`).href
const { MemoryStore } = await import(new URL("src/store.ts", repoBaseUrl).href)
const { CollabService } = await import(new URL("src/collab.ts", repoBaseUrl).href)
const caps = ["message.send", "auto.receive"]
function open(dbFile, nodeName, maxMessages) {
  const store = new MemoryStore(dbFile)
  const service = new CollabService({
    store,
    nodeName,
    mailboxDir: args.mailboxDir,
    maxDepth: 3,
    maxMessages,
    maxLinks: 50,
    inviteTtlMs: 86400000,
    maxEnvelopeChars: args.maxEnvelopeChars ?? 32768,
  })
  return { store, service }
}
const violations = []
let linkId = ""
let nodeIdA = ""
let nodeIdB = ""
const storeA = new MemoryStore(args.dbA)
const serviceA = new CollabService({ store: storeA, nodeName: args.nameA || `Shared Node A ${args.label}`, mailboxDir: args.mailboxDir, maxDepth: 3, maxMessages: args.maxMessagesA ?? 80, maxLinks: 50, inviteTtlMs: 86400000, maxEnvelopeChars: args.maxEnvelopeChars ?? 32768 })
const storeB = new MemoryStore(args.dbB)
const serviceB = new CollabService({ store: storeB, nodeName: args.nameB || `Worker Node B ${args.label}`, mailboxDir: args.mailboxDir, maxDepth: 3, maxMessages: args.maxMessagesB ?? 300, maxLinks: 50, inviteTtlMs: 86400000, maxEnvelopeChars: args.maxEnvelopeChars ?? 32768 })
try {
  const identityA = serviceA.ensureIdentity()
  const identityB = serviceB.ensureIdentity()
  nodeIdA = identityA.nodeId
  nodeIdB = identityB.nodeId
  const invite = serviceA.createInvite({ mode: "collab", requestedCapabilities: caps, offeredCapabilities: caps })
  const pending = serviceB.acceptInvite(invite.token)
  const auth = serviceB.authorizeInvite(pending.inviteId, {
    approve: true,
    approvedRequestedCapabilities: caps,
    approvedOfferedCapabilities: caps,
  })
  linkId = serviceA.completeInvite(auth.responseToken).linkId
} catch (error) {
  violations.push(`setup failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
} finally {
  storeA.close()
  storeB.close()
}
const inboxB = path.join(args.mailboxDir, "inbox", nodeIdB)
fs.mkdirSync(inboxB, { recursive: true })
for (let i = 0; i < Number(args.spamInvalid ?? 0); i++) {
  fs.writeFileSync(
    path.join(inboxB, `${String(i).padStart(20, "0")}-invalid-spam-${i}.sac`),
    i % 2 === 0 ? "not-a-token-at-all" : `sae1.${Buffer.from(`{"bad":${i}}`).toString("base64url")}`,
  )
}
for (let i = 0; i < Number(args.spamOversize ?? 0); i++) {
  fs.writeFileSync(
    path.join(inboxB, `${String(Number(args.spamInvalid ?? 0) + i).padStart(20, "0")}-oversize-spam-${i}.sac`),
    `sae1.${"Q".repeat(Math.max(34000, Number(args.maxEnvelopeChars ?? 32768) + 1000))}`,
  )
}
fs.writeFileSync(path.join(inboxB, ".partial-write.tmp"), "ignored hidden temp")
const output = { linkId, nodeIdA, nodeIdB, dbA: args.dbA, dbB: args.dbB, mailboxDir: args.mailboxDir, spamInvalid: args.spamInvalid ?? 0, spamOversize: args.spamOversize ?? 0, violations }
if (args.pairFile) fs.writeFileSync(args.pairFile, JSON.stringify(output, null, 2))
console.log(JSON.stringify(output))
if (violations.length > 0) process.exitCode = 2
