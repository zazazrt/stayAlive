import fs from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { performance } from "node:perf_hooks"
import { pathToFileURL } from "node:url"

const args = JSON.parse(process.argv[2])
const topologyFile = args.topologyFile ?? "/data/sim/topology.json"
const topology = JSON.parse(fs.readFileSync(topologyFile, "utf8"))
const rt = topology.runtime
const repoRoot = process.env.STAYALIVE_REPO || "/workspace/stayAlive"
const repoBaseUrl = pathToFileURL(repoRoot.endsWith("/") ? repoRoot : `${repoRoot}/`).href
const { MemoryStore } = await import(new URL("src/store.ts", repoBaseUrl).href)
const { CollabService } = await import(new URL("src/collab.ts", repoBaseUrl).href)
const startedAt = performance.now()
const cycle = Number(args.cycle ?? 1)
const violations = []
const warnings = []
const check = (condition, message) => {
  if (!condition) violations.push(message)
}

function resolveTarget() {
  if (args.role === "root") {
    return {
      nodeName: topology.root.name || "root",
      dbFile: topology.root.dbFile,
      sessionId: "ses/large-system/root",
      label: "root",
      kind: "root",
      scope: "project:aurora-root",
    }
  }
  if (args.role === "manager") {
    const domain = topology.domains.find((entry) => entry.index === Number(args.domainIndex))
    if (!domain) throw new Error(`manager domain ${args.domainIndex} missing`)
    const nodeName = `manager-${domain.name}`
    return {
      nodeName,
      dbFile: domain.manager.dbFile,
      sessionId: `ses/large-system/${nodeName}`,
      label: nodeName,
      kind: "manager",
      domain,
      scope: `project:aurora/${domain.name}`,
    }
  }
  if (args.role === "worker") {
    const domain = topology.domains.find((entry) => entry.index === Number(args.domainIndex))
    const worker = domain?.workers.find((entry) => entry.index === Number(args.workerIndex))
    if (!domain || !worker) throw new Error(`worker ${args.domainIndex}/${args.workerIndex} missing`)
    const nodeName = `worker-${worker.name}`
    return {
      nodeName,
      dbFile: worker.dbFile,
      sessionId: `ses/large-system/${nodeName}`,
      label: nodeName,
      kind: "worker",
      domain,
      worker,
      scope: `project:aurora/${domain.name}/${worker.name}`,
    }
  }
  throw new Error(`unknown lifecycle role ${args.role}`)
}

function rawCount(db, sql, ...params) {
  const row = db.prepare(sql).get(...params)
  return Number(row?.n ?? row?.heartbeat_count ?? row?.value ?? 0)
}

let target
try {
  target = resolveTarget()
  const store = new MemoryStore(target.dbFile)
  const service = new CollabService({
    store,
    nodeName: target.nodeName,
    mailboxDir: rt.mailboxDir,
    maxDepth: rt.maxDepth,
    maxMessages: rt.maxMessages,
    maxLinks: 200,
    inviteTtlMs: 86400000,
    maxEnvelopeChars: rt.maxEnvelopeChars,
  })
  const rawBefore = new DatabaseSync(target.dbFile)
  let before
  try {
    const integrityRows = rawBefore.prepare("PRAGMA integrity_check").all()
    const integrityOk = integrityRows.length === 1 && Object.values(integrityRows[0])[0] === "ok"
    const stateRow = rawBefore.prepare("SELECT heartbeat_count, cycle_count, phase, status FROM worker_state WHERE session_id = ?").get(target.sessionId)
    before = {
      integrityOk,
      heartbeat: Number(stateRow?.heartbeat_count ?? -1),
      cycles: Number(stateRow?.cycle_count ?? 0),
      phase: stateRow?.phase ?? null,
      status: stateRow?.status ?? null,
      journalCount: rawCount(rawBefore, "SELECT COUNT(*) AS n FROM work_journal WHERE session_id = ?", target.sessionId),
      memoryCount: rawCount(rawBefore, "SELECT COUNT(*) AS n FROM memory_index"),
      tasks: rawCount(rawBefore, "SELECT COUNT(*) AS n FROM task_lists"),
      taskItems: rawCount(rawBefore, "SELECT COUNT(*) AS n FROM task_items"),
      completedGoals: rawCount(rawBefore, "SELECT COUNT(*) AS n FROM goals WHERE status = 'completed'"),
      activeLinks: rawCount(rawBefore, "SELECT COUNT(*) AS n FROM meta WHERE key='collab.state.v1'"),
    }
    check(integrityOk, "pre-wake sqlite integrity_check failed")
    check(stateRow !== undefined, `pre-wake worker_state missing for ${target.sessionId}`)
    check(before.journalCount > 0, `pre-wake journal missing for ${target.sessionId}`)
    check(before.memoryCount > 0, "pre-wake memory index empty")
  } finally {
    rawBefore.close()
  }
  const recalledMemories = store.list({ kind: "key_memory", limit: 5 })
  const recentJournalBefore = store.listJournal({ sessionId: target.sessionId, limit: 5 })
  const statsBefore = store.stats()
  check(recalledMemories.length > 0, "wake recall returned no key memories")
  check(recentJournalBefore.length > 0, "wake recall returned no recent journal entries")
  if (target.kind === "root") {
    check(before.completedGoals === topology.domains.length, `root persisted goals ${before.completedGoals}/${topology.domains.length}`)
  } else if (target.kind === "manager") {
    check(before.tasks === Number(rt.directivesPerDomain), `manager persisted task lists ${before.tasks}/${rt.directivesPerDomain}`)
    check(before.taskItems === Number(rt.directivesPerDomain) * Number(rt.itemsPerDirective), `manager persisted items ${before.taskItems}`)
  } else if (target.kind === "worker") {
    const workerIdx = target.worker.index
    const distributed = Array.from({ length: Number(rt.directivesPerDomain) }, (_, idx) => idx).filter((idx) => idx % Number(rt.workersPerDomain) === workerIdx).length
    check(before.tasks === distributed, `worker persisted task lists ${before.tasks}/${distributed}`)
    check(before.taskItems === distributed * Number(rt.itemsPerDirective), `worker persisted items ${before.taskItems}`)
  }
  const wakeKey = `aurora/lifecycle/${target.kind}/${target.domain?.index ?? 0}/${target.worker?.index ?? 0}/wake/${cycle}`
  store.upsert({
    key: wakeKey,
    kind: "key_memory",
    title: `${target.label} anthropomorphic wake diary cycle ${cycle}`,
    content: `Woke after isolated container restart cycle=${cycle}. Persisted state survived: memories=${before.memoryCount}, journal=${before.journalCount}, tasks=${before.tasks}, items=${before.taskItems}, heartbeat=${before.heartbeat}, phase=${before.phase}. Resume goal: continue Aurora delivery with verified evidence and handoff continuity.`,
    tags: ["aurora", "lifecycle", "anthropomorphic-wake", `cycle${cycle}`],
    scope: target.scope,
    importance: 4,
  })
  store.addJournal({
    session_id: target.sessionId,
    kind: "reflection",
    summary: `Anthropomorphic wake cycle ${cycle}: recalled ${recalledMemories.length} memories and ${recentJournalBefore.length} recent journal entries after process restart`,
    details: JSON.stringify({ before, wakeKey }),
    next_step: "Verify persisted obligations and continue autonomous delivery",
    tags: ["aurora", "lifecycle", "wake", `cycle${cycle}`],
  })
  store.addJournal({
    session_id: target.sessionId,
    kind: "handoff",
    summary: `Lifecycle sleep handoff cycle ${cycle}: durable state checkpointed for next wake`,
    details: `heartbeat=${before.heartbeat}->${before.heartbeat + 1}; memories=${before.memoryCount}->${before.memoryCount + 1}; journal=${before.journalCount}->${before.journalCount + 2}`,
    next_step: "Wake again on next scheduled life cycle without losing context",
    tags: ["aurora", "lifecycle", "sleep-handoff", `cycle${cycle}`],
  })
  const updatedState = store.updateWorkerState(target.sessionId, {
    project_scope: target.kind === "root" ? "project:aurora-root" : `project:aurora/${target.domain.name}`,
    directory: "/virtual/aurora",
    status: "active",
    phase: "reflect",
    active_task_id: null,
    cycle_count: before.cycles + 1,
    stall_count: 0,
    heartbeat_count: before.heartbeat + 1,
    reflection_count: cycle,
    plan_count: Number(target.kind === "root" ? topology.domains.length : rt.directivesPerDomain),
    tool_calls: before.memoryCount + before.journalCount + cycle,
    failures: violations.length,
    applied_updates: before.memoryCount + before.journalCount + cycle,
    estimated_chars: before.memoryCount * 80 + before.journalCount * 120,
    loop_hash: `lifecycle-wake-cycle-${cycle}`,
    last_progress_at: Date.now(),
    last_summary: `Wake cycle ${cycle}: recalled durable memories/journal/tasks and wrote wake diary`,
    next_step: cycle >= Number(args.totalCycles ?? cycle) ? "Sleep until future human/collaboration request or scheduled wake" : "Continue next survival cycle",
  })
  check(updatedState.heartbeat_count === before.heartbeat + 1, `heartbeat not incremented ${before.heartbeat}->${updatedState.heartbeat_count}`)
  const rawAfter = new DatabaseSync(target.dbFile)
  let after
  try {
    const integrityRows = rawAfter.prepare("PRAGMA integrity_check").all()
    const integrityOk = integrityRows.length === 1 && Object.values(integrityRows[0])[0] === "ok"
    const stateRow = rawAfter.prepare("SELECT heartbeat_count, cycle_count, phase, status FROM worker_state WHERE session_id = ?").get(target.sessionId)
    after = {
      integrityOk,
      heartbeat: Number(stateRow?.heartbeat_count ?? -1),
      cycles: Number(stateRow?.cycle_count ?? 0),
      phase: stateRow?.phase ?? null,
      status: stateRow?.status ?? null,
      journalCount: rawCount(rawAfter, "SELECT COUNT(*) AS n FROM work_journal WHERE session_id = ?", target.sessionId),
      memoryCount: rawCount(rawAfter, "SELECT COUNT(*) AS n FROM memory_index"),
      tasks: rawCount(rawAfter, "SELECT COUNT(*) AS n FROM task_lists"),
      taskItems: rawCount(rawAfter, "SELECT COUNT(*) AS n FROM task_items"),
      wakeDiaryExists: rawCount(rawAfter, "SELECT COUNT(*) AS n FROM memory_index WHERE key = ?", wakeKey),
      duplicateKeys: rawCount(rawAfter, "SELECT COUNT(*) AS n FROM (SELECT key FROM memory_index WHERE key IS NOT NULL GROUP BY key HAVING COUNT(*) > 1)"),
    }
    check(integrityOk, "post-wake sqlite integrity_check failed")
    check(after.heartbeat === before.heartbeat + 1, `post-wake heartbeat mismatch ${after.heartbeat}`)
    check(after.cycles === before.cycles + 1, `post-wake cycle mismatch ${after.cycles}`)
    check(after.journalCount === before.journalCount + 2, `post-wake journal delta ${after.journalCount - before.journalCount}`)
    check(after.memoryCount === before.memoryCount + 1, `post-wake memory delta ${after.memoryCount - before.memoryCount}`)
    check(after.tasks === before.tasks && after.taskItems === before.taskItems, "lifecycle wake mutated persisted tasks/items unexpectedly")
    check(after.wakeDiaryExists === 1, "wake diary memory missing")
    check(after.duplicateKeys === 0, "duplicate keys after wake")
    check(after.phase === "reflect" && after.status === "active", `post-wake state ${after.status}/${after.phase}`)
  } finally {
    rawAfter.close()
  }
  const identityStatus = service.status()
  store.close()
  console.log(JSON.stringify({
    mode: "lifecycle",
    role: target.kind,
    label: target.label,
    cycle,
    nodeId: identityStatus?.identity?.nodeId,
    before,
    after,
    recalledMemories: recalledMemories.length,
    recentJournalRecalled: recentJournalBefore.length,
    statsBeforeTotal: statsBefore.total,
    violations,
    warnings,
    elapsedMs: +(performance.now() - startedAt).toFixed(1),
  }, null, 2))
  if (violations.length > 0) process.exitCode = 2
} catch (error) {
  violations.push(`${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  console.log(JSON.stringify({ mode: "lifecycle", label: target?.label ?? args.role, cycle, violations, warnings, elapsedMs: +(performance.now() - startedAt).toFixed(1) }, null, 2))
  process.exitCode = 2
}
