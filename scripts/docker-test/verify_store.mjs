import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const args = JSON.parse(process.argv[2])
const repoRoot = process.env.STAYALIVE_REPO || "/workspace/stayAlive"
const repoBaseUrl = pathToFileURL(repoRoot.endsWith("/") ? repoRoot : `${repoRoot}/`).href
const { MemoryStore } = await import(new URL("src/store.ts", repoBaseUrl).href)
const sqliteMod = await import("node:sqlite")
const violations = []
const check = (condition, message) => {
  if (!condition) violations.push(message)
}
const agents = Number(args.agents)
const waves = Number(args.waves)
const rounds = Number(args.rounds)
const resultsDir = args.resultsDir
const storeResults = []
for (let wave = 0; wave < waves; wave++) {
  let actions = 0
  for (let id = 0; id < agents; id++) {
    const file = path.join(resultsDir, `store-wave${wave}-agent${id}.json`)
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"))
      const errors = parsed.errors ?? []
      if (errors.length > 0) violations.push(`store wave${wave} agent${id} errors: ${errors.slice(0, 2).join(" | ")}`)
      actions += Number(parsed.stats?.actions ?? 0)
      storeResults.push({ wave, agent: id, actions: Number(parsed.stats?.actions ?? 0), maxOpMs: parsed.stats?.maxOpMs ?? null, maxOp: parsed.stats?.maxOp ?? null })
    } catch (error) {
      violations.push(`store result missing/invalid wave${wave} agent${id}: ${error}`)
    }
  }
  check(actions > 0, `store wave${wave} actions zero`)
}
const store = new MemoryStore(args.db)
const stats = store.stats()
const duplicateKeyGroups = []
const db = new sqliteMod.DatabaseSync(args.db)
let integrityRows = []
try {
  integrityRows = db.prepare("PRAGMA integrity_check").all()
  duplicateKeyGroups.push(...db.prepare("SELECT key, COUNT(*) AS c FROM memory_index WHERE key IS NOT NULL GROUP BY key HAVING c > 1").all())
  const tableCounts = {}
  for (const table of ["memory_index", "requirements", "preferences", "important_info", "key_memories", "skills", "goals", "task_lists", "task_items", "work_journal", "worker_state"]) {
    tableCounts[table] = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n)
  }
  var tableCountsOut = tableCounts
} finally {
  db.close()
}
const sampleMemory = store.getByKey("agent/0-0/mem/1")
const hotShared = store.getByKey("shared/preference/hot")
const journalRowsSample = store.listJournal({ sessionId: "ses_0_0", limit: 100 })
const workerStateSample = store.getWorkerState(`ses_${waves - 1}_${agents - 1}`)
store.close()
const integrityOk = integrityRows.length === 1 && Object.values(integrityRows[0])[0] === "ok"
const expectedKeys = agents * waves * 21 + 1
const kindsPerWaveAgent = { important_info: 2, preference: 2, key_memory: 2, requirement: 2, task: 4, goal: 3, skill: 6 }
check(integrityOk, "shared DB integrity_check failed")
check(duplicateKeyGroups.length === 0, `duplicate key groups ${duplicateKeyGroups.length}`)
check(stats.total === expectedKeys, `memory_index total ${stats.total} != ${expectedKeys}`)
for (const [kind, count] of Object.entries(kindsPerWaveAgent)) {
  const expected = agents * waves * count + (kind === "preference" ? 1 : 0)
  check(stats.kinds[kind] === expected, `${kind} ${stats.kinds[kind]} != ${expected}`)
}
check(journalRowsSample.length === Math.min(rounds, 30), `session journal prune ${journalRowsSample.length}`)
check(/round=\d+ verified/.test(sampleMemory?.content ?? ""), "sample memory content invalid")
check(/last writer wave=\d+ agent=\d+ round=\d+/.test(hotShared?.content ?? ""), "hot shared preference content invalid")
check(workerStateSample?.heartbeat_count === rounds - 1 || workerStateSample?.heartbeat_count !== undefined, "worker state missing")
check(tableCountsOut?.work_journal === agents * waves * Math.min(rounds, 30), `journal count ${tableCountsOut?.work_journal}`)
console.log(JSON.stringify({
  agents, waves, rounds,
  integrityRows, integrityOk, duplicateKeyGroups: duplicateKeyGroups.length,
  stats, tableCounts: tableCountsOut,
  journalSampleCount: journalRowsSample.length,
  sampleMemoryContent: sampleMemory?.content?.slice(0, 100),
  hotSharedContent: hotShared?.content,
  workerHeartbeat: workerStateSample?.heartbeat_count,
  perWaveActions: [0, 1, 2].map((w) => storeResults.filter((r) => r.wave === w).reduce((sum, r) => sum + r.actions, 0)),
  maxOpMs: Math.max(...storeResults.map((r) => Number(r.maxOpMs ?? 0))),
  violations,
}, null, 2))
if (violations.length > 0) process.exitCode = 2
