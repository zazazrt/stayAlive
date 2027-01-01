import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const args = JSON.parse(process.argv[2])
const repoRoot = process.env.STAYALIVE_REPO || "/workspace/stayAlive"
const repoBaseUrl = pathToFileURL(repoRoot.endsWith("/") ? repoRoot : `${repoRoot}/`).href
const { MemoryStore } = await import(new URL("src/store.ts", repoBaseUrl).href)
const { CollabService } = await import(new URL("src/collab.ts", repoBaseUrl).href)
const sqliteMod = await import("node:sqlite")
const violations = []
const check = (condition, message) => {
  if (!condition) violations.push(message)
}
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"))
const setup = readJson(args.setupFile)
const receiver = readJson(args.receiverFile)
const agents = Number(args.agents)
const messagesPerAgent = Number(args.messagesPerAgent)
const totalMessages = agents * messagesPerAgent
const expectedSeq = Array.from({ length: totalMessages }, (_, i) => i + 1)
const senderResults = []
for (let id = 0; id < agents; id++) {
  const file = path.join(args.resultsDir, `collab-wave${args.wave}-sender${id}.json`)
  try {
    const parsed = readJson(file)
    if ((parsed.errors ?? []).length > 0) violations.push(`sender${id} errors: ${parsed.errors.slice(0, 2).join(" | ")}`)
    senderResults.push(parsed)
  } catch (error) {
    violations.push(`sender${id} result missing: ${error}`)
  }
}
const sentEntries = senderResults.flatMap((result) => result.sent ?? [])
const senderIds = sentEntries.map((entry) => entry.messageId)
const senderIdSet = new Set(senderIds)
const seqs = sentEntries.map((entry) => entry.seq).sort((a, b) => a - b)
const processedEntries = receiver.processed ?? []
const processedIds = processedEntries.map((entry) => entry.messageId)
const processedSeqSorted = processedEntries.map((entry) => entry.seq).sort((a, b) => a - b)
const deliveredIds = receiver.delivered ?? []
check(senderResults.length === agents && senderIds.length === totalMessages && senderIdSet.size === totalMessages, `sender unique IDs ${senderIdSet.size}/${totalMessages}`)
check(JSON.stringify(seqs) === JSON.stringify(expectedSeq), "sender seq not contiguous")
check((receiver.errors ?? []).length === 0, `receiver errors ${JSON.stringify(receiver.errors ?? [])}`)
check(processedIds.length === totalMessages && new Set(processedIds).size === totalMessages, `processed unique ${new Set(processedIds).size}/${totalMessages}`)
check(processedIds.every((id) => senderIdSet.has(id)), "processed IDs mismatch sender IDs")
check(JSON.stringify(processedSeqSorted) === JSON.stringify(expectedSeq), "processed seq not contiguous")
check(deliveredIds.length === totalMessages && new Set(deliveredIds).size === totalMessages, `delivered unique ${new Set(deliveredIds).size}/${totalMessages}`)
check(deliveredIds.every((id) => senderIdSet.has(id)), "delivered IDs mismatch sender IDs")
const spamInvalidCount = Number(setup.spamInvalid ?? 0)
const spamOversizeCount = Number(setup.spamOversize ?? 0)
const spamCount = spamInvalidCount + spamOversizeCount
check(receiver.rejectedCount >= spamCount, `rejected spam ${receiver.rejectedCount}/${spamCount}`)
check(receiver.rejectedCount === spamCount, `unexpected valid rejection count ${receiver.rejectedCount}/${spamCount}`)
const processedDir = path.join(setup.mailboxDir, "processed", setup.nodeIdB)
const processedFiles = fs.existsSync(processedDir) ? fs.readdirSync(processedDir).filter((name) => name.endsWith(".sac")) : []
let plaintextLeak = false
if (processedFiles.length > 0) {
  const raw = fs.readFileSync(path.join(processedDir, processedFiles[0]), "utf8")
  plaintextLeak = raw.includes("multiagent encrypted message") || raw.includes("payload payload")
  check(raw.startsWith("sae1."), "processed file not encrypted envelope")
}
const quarantineDir = path.join(setup.mailboxDir, "quarantine", setup.nodeIdB)
const quarantineFiles = fs.existsSync(quarantineDir) ? fs.readdirSync(quarantineDir).length : 0
// Oversized malicious files are removed at ingestion rather than archived to avoid disk-exhaustion amplification.
check(quarantineFiles === spamInvalidCount, `quarantine count ${quarantineFiles}/${spamInvalidCount}`)
const inboxDirRemaining = path.join(setup.mailboxDir, "inbox", setup.nodeIdB)
const oversizeStillPresent = fs.existsSync(inboxDirRemaining)
  ? fs.readdirSync(inboxDirRemaining).filter((name) => name.includes("oversize-spam")).length
  : 0
check(spamOversizeCount === 0 || oversizeStillPresent === 0, `oversized spam removed count remaining=${oversizeStillPresent}`)
const inboxDir = path.join(setup.mailboxDir, "inbox", setup.nodeIdB)
const inboxRemaining = fs.existsSync(inboxDir) ? fs.readdirSync(inboxDir).filter((name) => name.endsWith(".sac")).length : -1
check(inboxRemaining === 0 || inboxRemaining === 1, `inbox remaining ${inboxRemaining}`)
const dbVerify = (dbFile) => {
  const mod = new sqliteMod.DatabaseSync(dbFile)
  try {
    const rows = mod.prepare("PRAGMA integrity_check").all()
    return rows.length === 1 && Object.values(rows[0])[0] === "ok"
  } finally {
    mod.close()
  }
}
const integrityA = dbVerify(setup.dbA)
const integrityB = dbVerify(setup.dbB)
check(integrityA && integrityB, `sqlite integrity A=${integrityA} B=${integrityB}`)
const storeA = new MemoryStore(setup.dbA)
const serviceA = new CollabService({ store: storeA, nodeName: "verifyA", mailboxDir: setup.mailboxDir, maxDepth: 3, maxMessages: args.maxMessagesA ?? 80, maxLinks: 50, inviteTtlMs: 86400000, maxEnvelopeChars: args.maxEnvelopeChars ?? 32768 })
const senderLink = serviceA.listLinks()[0]
const senderStateChars = (storeA.getMeta("collab.state.v1") ?? "").length
storeA.close()
const storeB = new MemoryStore(setup.dbB)
const serviceB = new CollabService({ store: storeB, nodeName: "verifyB", mailboxDir: setup.mailboxDir, maxDepth: 3, maxMessages: args.maxMessagesB ?? 300, maxLinks: 50, inviteTtlMs: 86400000, maxEnvelopeChars: args.maxEnvelopeChars ?? 32768 })
const receiverLink = serviceB.listLinks()[0]
const receiverStateChars = (storeB.getMeta("collab.state.v1") ?? "").length
storeB.close()
check(senderLink?.outboundSeq === totalMessages, `persisted sender outboundSeq ${senderLink?.outboundSeq}/${totalMessages}`)
check(receiverLink?.inboundHighestSeq === totalMessages, `persisted receiver inboundHighestSeq ${receiverLink?.inboundHighestSeq}/${totalMessages}`)
check(senderStateChars < 400000 && receiverStateChars < 400000, `state chars sender=${senderStateChars} receiver=${receiverStateChars}`)
check(!plaintextLeak, "plaintext leak in processed mailbox file")
console.log(JSON.stringify({
  wave: args.wave,
  agents,
  messagesPerAgent,
  totalMessages,
  totalSenderElapsedMs: senderResults.reduce((sum, r) => sum + Number(r.elapsedMs ?? 0), 0),
  maxSenderLatencyMs: Math.max(...senderResults.map((r) => Number(r.maxLatencyMs ?? 0))),
  maxSenderP95Ms: Math.max(...senderResults.map((r) => Number(r.p95LatencyMs ?? 0))),
  senderUniqueIds: senderIdSet.size,
  senderSeqContiguous: JSON.stringify(seqs) === JSON.stringify(expectedSeq),
  receiverProcessedCount: processedIds.length,
  receiverProcessedSeqContiguous: JSON.stringify(processedSeqSorted) === JSON.stringify(expectedSeq),
  receiverDeliveredCount: deliveredIds.length,
  rejectedCount: receiver.rejectedCount,
  rejectedSample: (receiver.rejectedFiles ?? []).slice(0, 5),
  receiverLoops: { syncLoops: receiver.syncLoops, autoClaimLoops: receiver.autoClaimLoops },
  receiverMaxMs: { sync: receiver.maxSyncMs, claim: receiver.maxClaimMs },
  receiverElapsedMs: receiver.elapsedMs,
  persistedSenderOutboundSeq: senderLink?.outboundSeq,
  persistedReceiverInboundSeq: receiverLink?.inboundHighestSeq,
  stateChars: { sender: senderStateChars, receiver: receiverStateChars },
  mailboxFiles: { processed: processedFiles.length, quarantine: quarantineFiles, inboxRemaining },
  integrityA,
  integrityB,
  violations,
}, null, 2))
if (violations.length > 0) process.exitCode = 2
