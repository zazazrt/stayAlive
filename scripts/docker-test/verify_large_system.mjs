import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

const args = JSON.parse(process.argv[2])
const topologyFile = args.topologyFile ?? "/data/sim/topology.json"
const resultsDir = args.resultsDir ?? "/results"
const topology = JSON.parse(fs.readFileSync(topologyFile, "utf8"))
const rt = topology.runtime
const violations = []
const check = (condition, message) => {
  if (!condition) violations.push(message)
}
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(resultsDir, name), "utf8"))
const dbReport = (dbFile, label) => {
  const db = new DatabaseSync(dbFile)
  try {
    const integrityRows = db.prepare("PRAGMA integrity_check").all()
    const integrityOk = integrityRows.length === 1 && Object.values(integrityRows[0])[0] === "ok"
    const duplicateKeys = db.prepare("SELECT key, COUNT(*) AS c FROM memory_index WHERE key IS NOT NULL GROUP BY key HAVING c > 1").all()
    const k = Object.fromEntries(["requirement", "preference", "important_info", "key_memory", "skill", "task", "goal"].map((kind) => [kind, Number(db.prepare("SELECT COUNT(*) AS n FROM memory_index WHERE kind = ?").get(kind).n)]))
    const taskLists = Number(db.prepare("SELECT COUNT(*) AS n FROM task_lists").get().n)
    const itemsTotal = Number(db.prepare("SELECT COUNT(*) AS n FROM task_items").get().n)
    const itemsCompleted = Number(db.prepare("SELECT COUNT(*) AS n FROM task_items WHERE status = 'completed'").get().n)
    const itemStatuses = Object.fromEntries(db.prepare("SELECT status, COUNT(*) AS n FROM task_items GROUP BY status").all().map((row) => [row.status, Number(row.n)]))
    const taskStatuses = Object.fromEntries(db.prepare("SELECT status, COUNT(*) AS n FROM task_lists GROUP BY status").all().map((row) => [row.status, Number(row.n)]))
    const journalCount = Number(db.prepare("SELECT COUNT(*) AS n FROM work_journal").get().n)
    const journalKinds = Object.fromEntries(db.prepare("SELECT kind, COUNT(*) AS n FROM work_journal GROUP BY kind").all().map((row) => [row.kind, Number(row.n)]))
    const workerStateRows = db.prepare("SELECT session_id, heartbeat_count, tool_calls, status FROM worker_state").all()
    const metaRaw = db.prepare("SELECT value FROM meta WHERE key='collab.state.v1'").get()?.value ?? ""
    let collab = null
    try {
      const parsed = JSON.parse(metaRaw)
      const messageCounts = {}
      const hasNormalizedTable = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='collab_messages'").get())
      if (hasNormalizedTable) {
        for (const row of db.prepare("SELECT direction, type, COUNT(*) AS n FROM collab_messages GROUP BY direction, type").all()) {
          const key = `${row.direction}:${row.type}`
          messageCounts[key] = (messageCounts[key] ?? 0) + Number(row.n ?? 0)
        }
      }
      for (const message of parsed.messages ?? []) {
        const key = `${message.direction}:${message.type}`
        messageCounts[key] = (messageCounts[key] ?? 0) + 1
      }
      collab = {
        hasIdentity: Boolean(parsed.identity),
        stateChars: metaRaw.length,
        messages: messageCounts,
        activeLinks: (parsed.links ?? []).filter((link) => link.status === "active").length,
        acceptedTasks: (parsed.acceptedTasks ?? []).length,
      }
      check(metaRaw.includes("signingPrivate") && metaRaw.includes("encryptionPrivate"), `${label}: persisted identity private keys missing from local state`)
    } catch (error) {
      violations.push(`${label}: collab state parse failed ${error}`)
    }
    return {
      label,
      integrityOk,
      duplicateKeyGroups: duplicateKeys.length,
      kinds: k,
      memoryIndexTotal: Object.values(k).reduce((a, b) => a + b, 0),
      taskLists,
      itemsTotal,
      itemsCompleted,
      itemStatuses,
      taskStatuses,
      journalCount,
      journalKinds,
      workerStateRows,
      collab,
    }
  } finally {
    db.close()
  }
}

const rootResult = readJson("large-root.json")
const rootDb = dbReport(topology.root.dbFile, "root")
const allResults = [{ role: "root", result: rootResult }]
const managerReports = []
const workerReports = []
const perWorkerExpectedDirectives = []
for (const domain of topology.domains) {
  const managerResult = readJson(`large-manager-${domain.index}.json`)
  allResults.push({ role: `manager-${domain.index}`, result: managerResult })
  const managerDb = dbReport(domain.manager.dbFile, `manager-${domain.index}`)
  const directivesExpected = rt.directivesPerDomain
  check(managerDb.integrityOk, `manager ${domain.index}: integrity failed`)
  check(managerDb.duplicateKeyGroups === 0, `manager ${domain.index}: duplicate keys`)
  check(managerDb.taskLists === directivesExpected, `manager ${domain.index}: taskLists ${managerDb.taskLists} != ${directivesExpected}`)
  check(managerDb.itemsTotal === directivesExpected * rt.itemsPerDirective, `manager ${domain.index}: items ${managerDb.itemsTotal}`)
  check(managerDb.itemsCompleted === directivesExpected * rt.itemsPerDirective, `manager ${domain.index}: completed ${managerDb.itemsCompleted}/${managerDb.itemsTotal}`)
  check(Object.keys(managerDb.itemStatuses).length === 1 && managerDb.itemStatuses.completed === directivesExpected * rt.itemsPerDirective, `manager ${domain.index}: statuses ${JSON.stringify(managerDb.itemStatuses)}`)
  check(Object.keys(managerDb.taskStatuses).length === 1 && managerDb.taskStatuses.completed === directivesExpected, `manager ${domain.index}: task statuses ${JSON.stringify(managerDb.taskStatuses)}`)
  check(managerDb.collab?.messages["inbound:task_assign"] === directivesExpected, `manager ${domain.index}: inbound directives ${JSON.stringify(managerDb.collab?.messages)}`)
  check(managerDb.collab?.messages["inbound:task_report"] === directivesExpected * 2, `manager ${domain.index}: worker reports received mismatch ${JSON.stringify(managerDb.collab?.messages)}`)
  check(managerDb.collab?.messages["outbound:task_assign"] === directivesExpected, `manager ${domain.index}: forwarded directives mismatch`)
  check(managerDb.collab?.messages["outbound:task_report"] === 1, `manager ${domain.index}: upstream summary report mismatch ${JSON.stringify(managerDb.collab?.messages)}`)
  managerReports.push({ domain: domain.index, result: managerResult.stats, db: managerDb })
  for (const worker of domain.workers) {
    const workerResult = readJson(`large-worker-${domain.index}-${worker.index}.json`)
    allResults.push({ role: `worker-${domain.index}-${worker.index}`, result: workerResult })
    workerReports.push({ domain: domain.index, worker: worker.index, result: workerResult.stats })
    const workerDb = dbReport(worker.dbFile, `worker-${domain.index}-${worker.index}`)
    const distributedIndexes = Array.from({ length: directivesExpected }, (_, idx) => idx).filter((idx) => idx % domain.workers.length === worker.index)
    const expectedDirectives = distributedIndexes.length
    perWorkerExpectedDirectives.push(expectedDirectives)
    check(workerDb.integrityOk, `worker ${domain.index}/${worker.index}: integrity failed`)
    check(workerDb.duplicateKeyGroups === 0, `worker ${domain.index}/${worker.index}: duplicate keys`)
    check(workerDb.taskLists === expectedDirectives, `worker ${domain.index}/${worker.index}: taskLists ${workerDb.taskLists} != ${expectedDirectives}`)
    check(workerDb.itemsTotal === expectedDirectives * rt.itemsPerDirective, `worker ${domain.index}/${worker.index}: items ${workerDb.itemsTotal}`)
    check(workerDb.itemsCompleted === expectedDirectives * rt.itemsPerDirective, `worker ${domain.index}/${worker.index}: completed ${workerDb.itemsCompleted}/${workerDb.itemsTotal}`)
    check(Object.keys(workerDb.itemStatuses).length === 1 && workerDb.itemStatuses.completed === expectedDirectives * rt.itemsPerDirective, `worker ${domain.index}/${worker.index}: statuses ${JSON.stringify(workerDb.itemStatuses)}`)
    check(Object.keys(workerDb.taskStatuses).length === 1 && workerDb.taskStatuses.completed === expectedDirectives, `worker ${domain.index}/${worker.index}: task statuses ${JSON.stringify(workerDb.taskStatuses)}`)
    check(workerDb.collab?.messages["inbound:task_assign"] === expectedDirectives, `worker ${domain.index}/${worker.index}: directives ${JSON.stringify(workerDb.collab?.messages)}`)
    check(workerDb.collab?.messages["outbound:task_report"] === expectedDirectives * 2, `worker ${domain.index}/${worker.index}: reports ${JSON.stringify(workerDb.collab?.messages)}`)
    check(workerDb.journalCount >= expectedDirectives * rt.itemsPerDirective + expectedDirectives * 2, `worker ${domain.index}/${worker.index}: journal count ${workerDb.journalCount}`)
    check((workerDb.workerStateRows ?? []).some((row) => row.session_id?.includes("large-system") && Number(row.heartbeat_count) >= expectedDirectives * rt.itemsPerDirective), `worker ${domain.index}/${worker.index}: heartbeat ${JSON.stringify(workerDb.workerStateRows)}`)
  }
}
check(rootDb.integrityOk, "root integrity failed")
check(rootDb.duplicateKeyGroups === 0, "root duplicate keys")
check(rootDb.kinds.goal === topology.domains.length, `root goals ${rootDb.kinds.goal}`)
check(rootDb.kinds.requirement >= topology.domains.length * rt.directivesPerDomain, `root requirements ${rootDb.kinds.requirement}`)
check(rootDb.collab?.messages["outbound:task_assign"] === topology.domains.length * rt.directivesPerDomain, `root outbound directives ${JSON.stringify(rootDb.collab?.messages)}`)
check(rootDb.collab?.messages["inbound:task_report"] === topology.domains.length, `root inbound reports ${JSON.stringify(rootDb.collab?.messages)}`)
const rootGoalDb = new DatabaseSync(topology.root.dbFile)
try {
  const completedGoals = Number(rootGoalDb.prepare("SELECT COUNT(*) AS n FROM goals WHERE status = 'completed'").get().n)
  check(completedGoals === topology.domains.length, `root completed goals ${completedGoals}/${topology.domains.length}`)
} finally { rootGoalDb.close() }

for (const item of allResults) {
  check((item.result.violations ?? []).length === 0, `${item.role}: violations ${JSON.stringify(item.result.violations)}`)
  check((item.result.rejectedFiles ?? 0) === 0, `${item.role}: rejectedFiles ${item.result.rejectedFiles}`)
  check((item.result.warnings ?? []).length === 0, `${item.role}: warnings ${JSON.stringify(item.result.warnings)}`)
}
const rootStats = rootResult.stats
const expectedDirectivesTotal = topology.domains.length * rt.directivesPerDomain
const expectedItemsTotal = expectedDirectivesTotal * rt.itemsPerDirective
check(rootStats.directivesSent === expectedDirectivesTotal, `root directivesSent ${rootStats.directivesSent}/${expectedDirectivesTotal}`)
check(rootStats.workItemsSent === expectedItemsTotal, `root workItemsSent ${rootStats.workItemsSent}/${expectedItemsTotal}`)
check(rootStats.reportsReceived === topology.domains.length, `root reportsReceived ${rootStats.reportsReceived}`)
check(workerReports.reduce((sum, w) => sum + Number(w.result.itemsCompleted ?? 0), 0) === expectedItemsTotal, "worker aggregate itemsCompleted mismatch")
check(managerReports.reduce((sum, m) => sum + Number(m.result.itemsCompleted ?? 0), 0) === expectedItemsTotal, "manager aggregate itemsCompleted mismatch")
check(workerReports.reduce((sum, w) => sum + Number(w.result.reportsSent ?? 0), 0) === expectedDirectivesTotal * 2, "worker aggregate reportsSent mismatch")

const mailboxDir = rt.mailboxDir
const mailboxCounts = {}
for (const dirName of ["processed", "quarantine"]) {
  const dir = path.join(mailboxDir, dirName)
  mailboxCounts[dirName] = {}
  if (fs.existsSync(dir)) {
    for (const nodeDir of fs.readdirSync(dir)) {
      mailboxCounts[dirName][nodeDir] = fs.readdirSync(path.join(dir, nodeDir)).length
    }
  }
}
const totalProcessedMailboxFiles = Object.values(mailboxCounts.processed).reduce((a, b) => a + b, 0)
const totalQuarantineMailboxFiles = Object.values(mailboxCounts.quarantine).reduce((a, b) => a + b, 0)
const expectedMailboxMessages = expectedDirectivesTotal * 3 + topology.domains.length + topology.domains.length // root->manager + manager->worker + worker reports + manager reports = directivesTotal*3 + domains + domains? root directives60? formula directivesTotal(root->manager) + directivesTotal(manager->worker)+directivesTotal*2 worker reports+domains manager reports = directivesTotal*4+domains
const expectedMailboxFiles = expectedDirectivesTotal * 4 + topology.domains.length
check(totalProcessedMailboxFiles === expectedMailboxFiles, `mailbox processed files ${totalProcessedMailboxFiles}/${expectedMailboxFiles}`)
check(totalQuarantineMailboxFiles === 0, `mailbox quarantine files ${totalQuarantineMailboxFiles}`)

const dbReports = [rootDb]
console.log(JSON.stringify({
  project: topology.project,
  scale: {
    domains: topology.domains.length,
    managers: topology.domains.length,
    workers: topology.domains.length * rt.workersPerDomain,
    totalContainers: topology.domains.length + topology.domains.length * rt.workersPerDomain + 1,
    directivesTotal: expectedDirectivesTotal,
    itemsTotal: expectedItemsTotal,
    managerTaskLists: topology.domains.length * rt.directivesPerDomain,
    workerTaskLists: perWorkerExpectedDirectives.reduce((a, b) => a + b, 0),
    mailboxEncryptedFilesProcessed: totalProcessedMailboxFiles,
  },
  rootDb: { kinds: rootDb.kinds, totalRecords: rootDb.memoryIndexTotal, collab: rootDb.collab, journalCount: rootDb.journalCount },
  managers: managerReports.map((m) => ({ domain: m.domain, stats: m.result, db: { kinds: m.db.kinds, memoryIndexTotal: m.db.memoryIndexTotal, taskLists: m.db.taskLists, itemsCompleted: m.db.itemsCompleted, journalCount: m.db.journalCount, collab: m.db.collab } })),
  workersSummary: {
    count: workerReports.length,
    allTaskLists: perWorkerExpectedDirectives.reduce((a, b) => a + b, 0),
    allItemsCompleted: workerReports.reduce((sum, w) => sum + Number(w.result.itemsCompleted ?? 0), 0),
    allReportsSent: workerReports.reduce((sum, w) => sum + Number(w.result.reportsSent ?? 0), 0),
    elapsedMinMs: Math.min(...allResults.map((item) => Number(item.result.elapsedMs ?? 0))),
    elapsedMaxMs: Math.max(...allResults.map((item) => Number(item.result.elapsedMs ?? 0))),
    warningsTotal: allResults.reduce((sum, item) => sum + (item.result.warnings?.length ?? 0), 0),
  },
  mailboxCounts,
  violations,
}, null, 2))
if (violations.length > 0) process.exitCode = 2
