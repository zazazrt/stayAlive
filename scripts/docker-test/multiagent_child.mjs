import { performance } from "node:perf_hooks"
import { fileURLToPath, pathToFileURL } from "node:url"
const repoRoot = process.env.STAYALIVE_REPO || "/workspace/stayAlive"
const repoBaseUrl = pathToFileURL(repoRoot.endsWith("/") ? repoRoot : `${repoRoot}/`).href
const { MemoryStore } = await import(new URL("src/store.ts", repoBaseUrl).href)
const { CollabService } = await import(new URL("src/collab.ts", repoBaseUrl).href)

const args = JSON.parse(process.argv[2])
const childStart = performance.now()
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4))
const sleepSync = (ms) => Atomics.wait(sleepBuffer, 0, 0, ms)
const errors = []
const mode = args.mode

async function storeAgent() {
  const store = new MemoryStore(args.db)
  const agentId = String(args.agentId)
  const wave = String(args.wave)
  const rounds = Number(args.rounds)
  const kinds = ["important_info", "preference", "key_memory", "requirement"]
  const stats = { actions: 0, writes: 0, reads: 0, maxOpMs: 0, maxOp: "" }
  const timed = (name, fn, write = true) => {
    const started = performance.now()
    try {
      const result = fn()
      stats.actions += 1
      if (write) stats.writes += 1
      else stats.reads += 1
      return result
    } catch (error) {
      const details = error instanceof Error ? `${error.name}: ${error.message} code=${String(error.code ?? "")}` : String(error)
      const stackHead = error instanceof Error ? String(error.stack ?? "").split("\n").slice(0, 8).join(" <- ") : ""
      errors.push(`${name}: ${details} stack=${stackHead}`)
      return undefined
    } finally {
      const elapsed = performance.now() - started
      if (elapsed > stats.maxOpMs) {
        stats.maxOpMs = elapsed
        stats.maxOp = name
      }
    }
  }
  try {
    let lastId = null
    for (let round = 0; round < rounds; round++) {
      const slot = round % 8
      const kind = kinds[slot % kinds.length]
      const memKey = `agent/${wave}-${agentId}/mem/${slot}`
      const memory = timed("upsert-memory", () =>
        store.upsert({
          key: memKey,
          kind,
          title: `${kind} wave ${wave} agent ${agentId}`,
          content: `${memKey} round=${round} ${"content ".repeat(12)}`,
          tags: ["multiagent", `wave${wave}`, `agent${agentId}`],
          scope: `agent/${wave}-${agentId}`,
          importance: 1 + (round % 5),
          pinned: round % 7 === 0,
        }),
      )
      if (memory) {
        lastId = memory.id
        timed("update-memory", () =>
          store.update(memory.id, {
            content: `${memKey} round=${round} verified ${"payload ".repeat(10)}`,
            importance: 1 + ((round + 1) % 5),
          }),
        )
      }

      const taskKey = `agent/${wave}-${agentId}/task/${round % 4}`
      const taskContent = [
        `# Task ${taskKey}`,
        `Working state wave=${wave} agent=${agentId} round=${round}`,
        `- [${round % 3 === 0 ? "/" : " "}] step one round ${round}`,
        `- [${round % 2 === 0 ? "x" : " "}] step two round ${round}`,
        `- [ ] step three round ${round}`,
      ].join("\n")
      timed("upsert-task", () =>
        store.upsert({
          key: taskKey,
          kind: "task",
          title: `Agent task ${wave}-${agentId}-${round % 4}`,
          content: taskContent,
          tags: ["multiagent", "task"],
          scope: `agent/${wave}-${agentId}`,
        }),
      )

      const goalKey = `agent/${wave}-${agentId}/goal/${round % 3}`
      timed("upsert-goal", () =>
        store.upsert({
          key: goalKey,
          kind: "goal",
          title: `Goal ${goalKey}`,
          content: `Goal objective wave=${wave} agent=${agentId} round=${round} verify stable concurrent state`,
          tags: ["multiagent", "goal"],
          scope: `agent/${wave}-${agentId}`,
          status: round % 11 === 0 ? "paused" : "active",
        }),
      )

      const skillKey = `agent/${wave}-${agentId}/skill/${round % 6}`
      timed("upsert-skill", () =>
        store.upsert({
          key: skillKey,
          kind: "skill",
          title: `Skill ${skillKey}`,
          content: `Skill procedure wave=${wave} agent=${agentId} round=${round}\nsteps repeated safely`,
          tags: ["multiagent", "skill"],
          scope: `agent/${wave}-${agentId}`,
        }),
      )

      // Every agent also contends for one shared key; transactions must serialize without duplicates/lost failures.
      timed("upsert-shared-hot", () =>
        store.upsert({
          key: "shared/preference/hot",
          kind: "preference",
          title: "Shared hot preference",
          content: `last writer wave=${wave} agent=${agentId} round=${round}`,
          tags: ["multiagent", "shared"],
          scope: "global",
        }),
      )

      if (lastId !== null && memory?.kind !== undefined) {
        timed("mark-read", () => store.markRead(lastId, `ses_${wave}_${agentId}`))
        timed("get-by-id", () => store.getById(lastId), false)
      }
      timed("journal-add-prune", () =>
        store.addJournal({
          session_id: `ses_${wave}_${agentId}`,
          kind: round % 4 === 0 ? "attempt" : round % 3 === 0 ? "note" : "decision",
          summary: `Wave ${wave} agent ${agentId} round ${round}`,
          details: `Concurrent journal payload ${round} `.repeat(6),
          next_step: `next round ${round + 1}`,
          tags: ["multiagent", `wave${wave}`, `agent${agentId}`],
          pruneLimit: 30,
        }),
      )
      timed("worker-state", () =>
        store.updateWorkerState(`ses_${wave}_${agentId}`, {
          project_scope: "multiagent-stress",
          directory: `/virtual/${wave}/${agentId}`,
          status: round % rounds === rounds - 1 ? "active" : round % 17 === 0 ? "blocked" : round % 19 === 0 ? "paused" : "active",
          phase: round % 5 === 0 ? "plan" : round % 5 === 1 ? "observe" : round % 5 === 2 ? "execute" : round % 5 === 3 ? "verify" : "reflect",
          active_task_id: taskKey.length,
          cycle_count: round,
          stall_count: round % 3,
          heartbeat_count: round,
          reflection_count: Math.floor(round / 5),
          plan_count: Math.floor(round / 7),
          tool_calls: round * 3,
          failures: round % 4,
          applied_updates: round,
          estimated_chars: round * 100,
          loop_hash: `hash-${wave}-${agentId}-${round}`,
          last_progress_at: Date.now(),
          last_summary: `wave=${wave} agent=${agentId} round=${round}`,
          next_step: `continue round ${round + 1}`,
        }),
      )
      if (round % 5 === 0) {
        timed("list-memory", () => store.list({ query: `wave${wave}`, limit: 12 }), false)
        timed("journal-list", () => store.listJournal({ sessionId: `ses_${wave}_${agentId}`, limit: 10 }), false)
      }
      if (round % 10 === 0) timed("worker-state-read", () => store.getWorkerState(`ses_${wave}_${agentId}`), false)
    }
    timed("stats", () => store.stats(), false)
  } catch (error) {
    errors.push(`fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  } finally {
    try { store.close() } catch {}
  }
  return { mode, agentId: `${wave}-${agentId}`, elapsedMs: +(performance.now() - childStart).toFixed(1), stats, errors }
}

async function collabSender() {
  const store = new MemoryStore(args.db)
  const service = new CollabService({
    store,
    nodeName: args.nodeName,
    mailboxDir: args.mailboxDir,
    maxDepth: 3,
    maxMessages: args.maxMessages ?? 80,
    maxLinks: 50,
    inviteTtlMs: 86400000,
    maxEnvelopeChars: args.maxEnvelopeChars ?? 32768,
  })
  const agentId = String(args.agentId)
  const count = Number(args.messages)
  const sent = []
  const latencies = []
  try {
    for (let index = 0; index < count; index++) {
      const started = performance.now()
      try {
        const result = service.sendMessage({
          linkId: args.linkId,
          type: "message",
          payload: {
            agentId,
            index,
            text: `multiagent encrypted message agent=${agentId} index=${index} ${"payload ".repeat(8)}`,
            nonce_padding: `${agentId}:${index}:${index * 17}`,
          },
        })
        sent.push({ messageId: result.messageId, seq: result.seq, type: result.type, transport: result.transport })
      } catch (error) {
        errors.push(`send ${index}: ${error instanceof Error ? `${error.message} stack=${String(error.stack ?? "").split("\n").slice(0, 8).join(" <- ")}` : String(error)}`)
      }
      latencies.push(performance.now() - started)
    }
  } catch (error) {
    errors.push(`fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  } finally {
    try { store.close() } catch {}
  }
  latencies.sort((a, b) => a - b)
  return {
    mode,
    agentId,
    sent,
    errors,
    elapsedMs: +(performance.now() - childStart).toFixed(1),
    maxLatencyMs: +(latencies.at(-1) ?? 0).toFixed(2),
    p95LatencyMs: +(latencies[Math.floor(latencies.length * 0.95)] ?? 0).toFixed(2),
  }
}

async function collabReceiver() {
  const store = new MemoryStore(args.db)
  const service = new CollabService({
    store,
    nodeName: args.nodeName,
    mailboxDir: args.mailboxDir,
    maxDepth: 3,
    maxMessages: args.maxMessages ?? 300,
    maxLinks: 50,
    inviteTtlMs: 86400000,
    maxEnvelopeChars: args.maxEnvelopeChars ?? 32768,
  })
  const target = Number(args.target)
  const timeoutMs = Number(args.timeoutMs ?? 120000)
  const deadline = Date.now() + timeoutMs
  const processed = []
  const delivered = []
  const rejectedFiles = []
  let syncLoops = 0
  let autoClaimLoops = 0
  let maxSyncMs = 0
  let maxClaimMs = 0
  let maxSyncProcessed = 0
  try {
    while (delivered.length < target && Date.now() < deadline) {
      let progress = false
      const tSync = performance.now()
      try {
        const sync = service.syncInbox({ maxFiles: Number(args.maxFiles ?? 50) })
        syncLoops += 1
        const elapsed = performance.now() - tSync
        if (elapsed > maxSyncMs) maxSyncMs = elapsed
        if (sync.processed.length > maxSyncProcessed) maxSyncProcessed = sync.processed.length
        for (const message of sync.processed) processed.push({ messageId: message.messageId, seq: message.seq })
        for (const bad of sync.rejectedFiles) rejectedFiles.push(bad)
        if (sync.processed.length > 0 || sync.rejectedFiles.length > 0) progress = true
      } catch (error) {
        errors.push(`sync: ${error instanceof Error ? error.message : String(error)}`)
      }
      const tClaim = performance.now()
      try {
        const claimed = service.claimAutoDeliveries(Number(args.batch ?? 25), Number(args.perHour ?? 10000))
        autoClaimLoops += 1
        const elapsed = performance.now() - tClaim
        if (elapsed > maxClaimMs) maxClaimMs = elapsed
        for (const message of claimed) delivered.push(message.messageId)
        if (claimed.length > 0) progress = true
      } catch (error) {
        errors.push(`claim: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!progress) sleepSync(8)
    }
  } catch (error) {
    errors.push(`fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  } finally {
    try { store.close() } catch {}
  }
  const links = (() => {
    try {
      // reopen read-only state after close to report persisted counters
      const verifyStore = new MemoryStore(args.db)
      const verifyService = new CollabService({
        store: verifyStore,
        nodeName: args.nodeName,
        mailboxDir: args.mailboxDir,
        maxDepth: 3,
        maxMessages: args.maxMessages ?? 300,
        maxLinks: 50,
        inviteTtlMs: 86400000,
        maxEnvelopeChars: args.maxEnvelopeChars ?? 32768,
      })
      const view = verifyService.listLinks()[0]
      verifyStore.close()
      return view ? { linkId: view.linkId, outboundSeq: view.outboundSeq, inboundHighestSeq: view.inboundHighestSeq } : null
    } catch {
      return null
    }
  })()
  return {
    mode,
    processed,
    delivered,
    rejectedCount: rejectedFiles.length,
    rejectedFiles: rejectedFiles.slice(0, 60),
    errors,
    syncLoops,
    autoClaimLoops,
    maxSyncMs: +maxSyncMs.toFixed(2),
    maxClaimMs: +maxClaimMs.toFixed(2),
    maxSyncProcessed,
    elapsedMs: +(performance.now() - childStart).toFixed(1),
    link: links,
  }
}

let result
try {
  if (mode === "store") result = await storeAgent()
  else if (mode === "send") result = await collabSender()
  else if (mode === "receive") result = await collabReceiver()
  else throw new Error(`unknown mode ${mode}`)
} catch (error) {
  result = { mode, errors: [`outer fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}`], elapsedMs: +(performance.now() - childStart).toFixed(1) }
}
console.log(JSON.stringify(result))
