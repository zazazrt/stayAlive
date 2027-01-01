import fs from "node:fs"
import path from "node:path"
import { performance } from "node:perf_hooks"
import { pathToFileURL } from "node:url"

const args = JSON.parse(process.argv[2])
const topologyFile = args.topologyFile ?? "/data/sim/topology.json"
const topology = JSON.parse(fs.readFileSync(topologyFile, "utf8"))
const repoRoot = process.env.STAYALIVE_REPO || "/workspace/stayAlive"
const repoBaseUrl = pathToFileURL(repoRoot.endsWith("/") ? repoRoot : `${repoRoot}/`).href
const { MemoryStore } = await import(new URL("src/store.ts", repoBaseUrl).href)
const { CollabService } = await import(new URL("src/collab.ts", repoBaseUrl).href)
const { renderTaskContent } = await import(new URL("src/tasks.ts", repoBaseUrl).href)

const rt = topology.runtime
const startedAt = performance.now()
const violations = []
const warnings = []
const sleepCell = new Int32Array(new SharedArrayBuffer(4))
const sleepSync = (ms) => Atomics.wait(sleepCell, 0, 0, ms)
const mode = args.mode

function createNode(dbFile, nodeName) {
  const store = new MemoryStore(dbFile)
  const service = new CollabService({
    store,
    nodeName,
    mailboxDir: rt.mailboxDir,
    maxDepth: rt.maxDepth,
    maxMessages: rt.maxMessages,
    maxLinks: 200,
    inviteTtlMs: 86400000,
    maxEnvelopeChars: rt.maxEnvelopeChars,
  })
  const identity = service.ensureIdentity()
  return { store, service, nodeId: identity.nodeId }
}
function log(nodeName, store, sessionId, kind, summary, details = "", tags = [], pruneLimit) {
  try {
    return store.addJournal({
      session_id: sessionId,
      kind,
      summary: String(summary).slice(0, 600),
      details: String(details).slice(0, 2000),
      tags: ["large-system", nodeName, ...tags],
      pruneLimit,
    })
  } catch (error) {
    warnings.push(`journal ${nodeName}: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}
function markWorker(store, sessionId, patch) {
  try {
    const existing = store.getWorkerState(sessionId)
    const base = existing ?? {}
    return store.updateWorkerState(sessionId, {
      project_scope: "project:aurora",
      directory: "/virtual/aurora",
      status: patch.status ?? base.status ?? "active",
      phase: patch.phase ?? base.phase ?? "execute",
      active_task_id: patch.active_task_id ?? base.active_task_id ?? null,
      cycle_count: patch.cycle_count ?? base.cycle_count ?? 0,
      stall_count: patch.stall_count ?? base.stall_count ?? 0,
      heartbeat_count: patch.heartbeat_count ?? base.heartbeat_count ?? 0,
      reflection_count: base.reflection_count ?? 0,
      plan_count: patch.plan_count ?? base.plan_count ?? 0,
      tool_calls: patch.tool_calls ?? base.tool_calls ?? 0,
      failures: base.failures ?? 0,
      applied_updates: patch.applied_updates ?? base.applied_updates ?? 0,
      estimated_chars: patch.estimated_chars ?? base.estimated_chars ?? 0,
      loop_hash: patch.loop_hash ?? base.loop_hash ?? null,
      last_progress_at: Date.now(),
      last_summary: patch.last_summary ?? base.last_summary ?? null,
      next_step: patch.next_step ?? base.next_step ?? null,
    })
  } catch (error) {
    warnings.push(`worker ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}
function renderItems(items) {
  return renderTaskContent(items.map((item) => ({ text: item.text, status: item.status ?? "pending" })))
}
function createTaskFromDirective(nodeName, node, directive, sessionId, tagsExtra = []) {
  const payload = directive.payload ?? {}
  const items = Array.isArray(payload.items)
    ? payload.items.slice(0, 100).map((item) => ({
        text: String(item?.text ?? "").trim().slice(0, 1000),
        status: item?.status === "completed" || item?.status === "in_progress" || item?.status === "cancelled" ? item.status : "pending",
      }))
    : []
  const title = String(payload.title ?? `Directive ${directive.messageId}`).slice(0, 300)
  const goal = String(payload.goal ?? "").slice(0, 300)
  const key = `task/collab/${directive.messageId}`
  const content = `${goal ? `Goal: ${goal}\n\n` : ""}${renderItems(items)}`
  const record = node.store.upsert({
    key,
    kind: "task",
    title,
    content,
    tags: ["collab-task", nodeName, ...tagsExtra],
    scope: `project:aurora/${nodeName}`,
  })
  node.service.registerAcceptedTask({ messageId: directive.messageId, taskKey: key, taskMemoryId: record.id, title })
  node.service.getMessage(directive.messageId, "processed", `accepted as task #${record.id} key=${key}`)
  log(nodeName, node.store, sessionId, "decision", `Accepted collaboration directive ${directive.messageId}: ${title}`, `task_id=${record.id} items=${items.length}`, ["task-accept"])
  return { record: node.store.getById(record.id), key, title, goal, items }
}
function collectMessages(nodeName, node, targetCountFn, timeoutMs) {
  const pool = []
  const ids = new Set()
  const rejected = []
  const deadline = Date.now() + timeoutMs
  let loops = 0
  while (!targetCountFn(pool) && Date.now() < deadline) {
    loops += 1
    let progressed = false
    try {
      const sync = node.service.syncInbox({ maxFiles: 50 })
      for (const bad of sync.rejectedFiles) rejected.push(bad)
      if (sync.processed.length > 0 || sync.rejectedFiles.length > 0) progressed = true
    } catch (error) {
      violations.push(`${nodeName}: sync failed ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      const claimed = node.service.claimAutoDeliveries(50, 10000)
      for (const message of claimed) {
        if (!ids.has(message.messageId)) {
          ids.add(message.messageId)
          pool.push(message)
        }
      }
      if (claimed.length > 0) progressed = true
    } catch (error) {
      violations.push(`${nodeName}: claim failed ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!progressed) sleepSync(6)
  }
  if (!targetCountFn(pool)) violations.push(`${nodeName}: collect timeout loops=${loops} messages=${pool.length} rejected=${rejected.length}`)
  return { messages: pool, rejected, loops }
}

async function runRoot() {
  const domainRecords = topology.domains
  const rootNode = createNode(topology.root.dbFile, topology.root.name || "root")
  const sessionId = "ses/large-system/root"
  const stats = { seededRecords: 0, directivesSent: 0, workItemsSent: 0, reportsReceived: 0 }
  try {
    const projectScope = "project:aurora-root"
    rootNode.store.upsert({
      key: "aurora/project/charter",
      kind: "important_info",
      title: "Aurora Hyperscale Cloud Control Plane Charter",
      content: `${topology.project}: ${rt.domains} domains, ${rt.workersPerDomain} workers per domain, ${rt.directivesPerDomain} work packages per domain, ${rt.itemsPerDirective} items per package. Deliver secure multi-region control plane with durable state, encryption, isolation and observability.`,
      tags: ["aurora", "charter", "large-system"],
      scope: projectScope,
      pinned: true,
      importance: 5,
    })
    stats.seededRecords += 1
    const requirementsPerDomain = Number(args.rootRequirementsPerDomain ?? rt.directivesPerDomain + 4)
    const goalKeys = []
    for (const domain of domainRecords) {
      for (let r = 0; r < requirementsPerDomain; r++) {
        rootNode.store.upsert({
          key: `aurora/root/${domain.name}/requirement/${r}`,
          kind: "requirement",
          title: `${domain.name} functional/non-functional requirement ${r}`,
          content: `${domain.name} must implement capability ${r}: durable API contract, policy enforcement, fault isolation, capacity target ${1000 + r * 125}rps, p99<=${30 + r}ms and audit evidence.`,
          tags: ["aurora", domain.name, "requirement"],
          scope: projectScope,
          priority: 1 + (r % 5),
        })
        stats.seededRecords += 1
      }
      for (let k = 0; k < 4; k++) {
        rootNode.store.upsert({
          key: `aurora/root/${domain.name}/decision/${k}`,
          kind: "key_memory",
          title: `Architecture decision ${domain.name} ${k}`,
          content: `ADR ${domain.name}/${k}: use encrypted event-sourced contracts, idempotent reconciliation, explicit failure domains and bounded queues.`,
          tags: ["aurora", domain.name, "adr"],
          scope: projectScope,
          importance: 5,
        })
        stats.seededRecords += 1
      }
      for (let s = 0; s < 2; s++) {
        rootNode.store.upsert({
          key: `aurora/root/${domain.name}/skill/${s}`,
          kind: "skill",
          title: `Delivery playbook ${domain.name} ${s}`,
          content: `Procedure for ${domain.name}: design contracts -> implement -> verify invariants -> load test -> publish evidence package ${s}.`,
          tags: ["aurora", domain.name, "playbook"],
          scope: projectScope,
        })
        stats.seededRecords += 1
      }
      const goalKey = `aurora/goal/${domain.name}/delivery`
      rootNode.store.upsert({
        key: goalKey,
        kind: "goal",
        title: `Deliver Aurora ${domain.name}`,
        content: `Complete ${rt.directivesPerDomain} delegated work packages (${rt.directivesPerDomain * rt.itemsPerDirective} items) for ${domain.name} with verified manager reports.`,
        tags: ["aurora", domain.name, "goal"],
        scope: projectScope,
        status: "active",
        priority: 2,
      })
      goalKeys.push({ domainIndex: domain.index, domainName: domain.name, key: goalKey })
      stats.seededRecords += 1
    }
    markWorker(rootNode.store, sessionId, {
      phase: "plan",
      plan_count: domainRecords.length,
      heartbeat_count: 1,
      tool_calls: stats.seededRecords,
      applied_updates: stats.seededRecords,
      estimated_chars: stats.seededRecords * 180,
      last_summary: "Seeded Aurora architecture charter, requirements, ADRs, playbooks, goals",
      next_step: "Delegate work packages to domain managers",
    })
    log(rootNode.name || "root", rootNode.store, sessionId, "plan", `Planned Aurora system across ${domainRecords.length} domains`, JSON.stringify({ stats, requirementsPerDomain }), ["planning", "root"])

    const linksByDomain = new Map(topology.root.linksToDomains.map((entry) => [entry.domainIndex, entry.linkId]))
    for (const domain of domainRecords) {
      const linkId = linksByDomain.get(domain.index)
      const phases = [
        "architecture-design",
        "interface-contracts",
        "core-implementation",
        "state-durability",
        "security-threat-model",
        "fault-isolation",
        "horizontal-scaling",
        "observability",
        "performance-benchmark",
        "migration-plan",
        "disaster-recovery",
        "release-readiness",
        "acceptance-testing",
        "capacity-model",
        "operability-runbook",
        "cost-governance",
      ]
      const servicesPerDomain = Number(rt.servicesPerDomain ?? 8)
      for (let wp = 0; wp < rt.directivesPerDomain; wp++) {
        const phase = phases[(wp + domain.index) % phases.length]
        const items = Array.from({ length: rt.itemsPerDirective }, (_, itemIndex) => ({
          text: `${domain.name}/WP${String(wp).padStart(2, "0")}/item${String(itemIndex).padStart(2, "0")}: ${phase} for ${domain.name}-svc-${String(itemIndex % servicesPerDomain).padStart(2, "0")} / ${["contract", "reconciler", "security-policy", "telemetry", "capacity-test", "migration-runbook", "failure-injection", "evidence-bundle"][itemIndex % 8]}; deliver verified artifact, metrics, rollback plan and signed evidence`,
          status: "pending",
        }))
        const sent = rootNode.service.sendMessage({
          linkId,
          type: "task_assign",
          payload: {
            title: `${domain.name} work package ${wp}`,
            goal: `aurora/${domain.name}/wp${wp}`,
            items,
            difficulty: 1 + ((wp + domain.index) % 5),
            phase,
            services_involved: Array.from({ length: Math.min(servicesPerDomain, Math.min(6, rt.itemsPerDirective)) }, (_, idx) => `${domain.name}-svc-${String(idx % servicesPerDomain).padStart(2, "0")}`),
            architecture_ref: `aurora/${domain.name}/requirement/${wp % requirementsPerDomain}`,
            acceptance_gate: ["contract-review", "unit-and-integration-green", "security-check", "performance-budget", "rollback-rehearsed", "evidence-recorded"][wp % 6],
          },
        })
        stats.directivesSent += 1
        stats.workItemsSent += items.length
        if (sent.seq % 4 === 0) {
          log(rootNode.name || "root", rootNode.store, sessionId, "attempt", `Delegated ${sent.seq}/${domainRecords.length * rt.directivesPerDomain} work packages`, `last=${domain.name}/wp${wp} message=${sent.messageId} thread=${sent.threadId}`, ["delegate", "encrypted-outbound"])
        }
      }
    }
    markWorker(rootNode.store, sessionId, {
      phase: "observe",
      heartbeat_count: 2,
      tool_calls: stats.seededRecords + stats.directivesSent,
      applied_updates: stats.seededRecords + stats.directivesSent,
      estimated_chars: stats.seededRecords * 180 + stats.directivesSent * 400,
      last_summary: `Sent ${stats.directivesSent} encrypted directives covering ${stats.workItemsSent} work items`,
      next_step: "Wait for encrypted manager reports",
    })
    const expectedReports = domainRecords.length
    const collected = collectMessages(rootNode.name || "root", rootNode, (pool) => pool.filter((message) => message.type === "task_report").length >= expectedReports, Number(args.timeoutMs ?? 240000))
    const reports = collected.messages.filter((message) => message.type === "task_report")
    stats.reportsReceived = reports.length
    for (const report of reports) {
      const payload = report.payload ?? {}
      const domainEntry = domainRecords.find((domain) => domain.index === payload.domain_index || domain.name === payload.domain_name)
      if (!domainEntry) {
        violations.push(`root received report for unknown domain ${payload.domain_name}`)
        continue
      }
      const goalKey = goalKeys.find((goal) => goal.domainIndex === domainEntry.index)?.key
      if (goalKey) {
        const goal = rootNode.store.getByKey(goalKey)
        if (goal) rootNode.store.update(goal.id, { status: "completed", source: "audit" })
      }
      log(rootNode.name || "root", rootNode.store, sessionId, "verification", `Manager report accepted for ${domainEntry.name}: ${payload.total_items ?? 0} items`, JSON.stringify(payload).slice(0, 1200), ["report", "manager"])
    }
    markWorker(rootNode.store, sessionId, {
      phase: "verify",
      status: reports.length === expectedReports ? "active" : "blocked",
      heartbeat_count: 3,
      tool_calls: stats.seededRecords + stats.directivesSent + reports.length,
      applied_updates: stats.seededRecords + stats.directivesSent + reports.length,
      estimated_chars: stats.seededRecords * 180 + stats.directivesSent * 400 + reports.length * 250,
      last_summary: `Aurora program reported ${reports.length}/${expectedReports} domains complete`,
      next_step: reports.length === expectedReports ? "Program delivery evidence ready" : "Wait for missing reports",
    })
    rootNode.store.upsert({
      key: "aurora/project/completion-summary",
      kind: "important_info",
      title: "Aurora simulated program completion summary",
      content: `Delegated ${stats.directivesSent} encrypted work packages across ${domainRecords.length} domains covering ${stats.workItemsSent} checklist items; received ${stats.reportsReceived} manager completion reports; violations=${violations.length}.`,
      tags: ["aurora", "completion", "large-system"],
      scope: projectScope,
      pinned: true,
      importance: 5,
    })
    log(rootNode.name || "root", rootNode.store, sessionId, "handoff", `Aurora program simulation complete reports=${stats.reportsReceived}/${expectedReports}`, JSON.stringify(stats), ["complete", "root"])
    return {
      mode: "root",
      stats,
      violations,
      warnings,
      rejectedFiles: collected.rejected.length,
      elapsedMs: +(performance.now() - startedAt).toFixed(1),
      stateChars: (rootNode.store.getMeta("collab.state.v1") ?? "").length,
    }
  } finally {
    rootNode.store.close()
  }
}

async function runManager() {
  const domainIndex = Number(args.domainIndex)
  const domain = topology.domains.find((entry) => entry.index === domainIndex)
  if (!domain) throw new Error(`domain index ${domainIndex} missing`)
  const managerNode = createNode(domain.manager.dbFile, domain.name)
  const nodeName = `manager-${domain.name}`
  const sessionId = `ses/large-system/${nodeName}`
  const stats = {
    directivesReceived: 0,
    directivesDelegated: 0,
    reportsReceived: 0,
    itemsCompleted: 0,
    seededRecords: 0,
    forwardedWorkerCounts: {},
  }
  try {
    const scope = `project:aurora/${domain.name}`
    const reqCount = Number(args.managerRequirementsPerDomain ?? rt.directivesPerDomain)
    for (let r = 0; r < reqCount; r++) {
      managerNode.store.upsert({
        key: `aurora/${domain.name}/requirement/${r}`,
        kind: "requirement",
        title: `${domain.name} manager decomposition rule ${r}`,
        content: `Domain implementation invariant ${r}: explicit ownership boundary, bounded queues, retry idempotency, audit correlation id, recovery checkpoint and deterministic tests.`,
        tags: ["aurora", domain.name, "domain-plan"],
        scope,
        priority: 2,
      })
      stats.seededRecords += 1
    }
    for (let k = 0; k < 4; k++) {
      managerNode.store.upsert({
        key: `aurora/${domain.name}/architecture/${k}`,
        kind: "key_memory",
        title: `${domain.name} subsystem topology ${k}`,
        content: `Subsystem ${k} for ${domain.name}: control API -> durable queue -> reconciler -> state store -> verifier -> metrics exporter.`,
        tags: ["aurora", domain.name, "topology"],
        scope,
        importance: 5,
      })
      stats.seededRecords += 1
    }
    for (let s = 0; s < 2; s++) {
      managerNode.store.upsert({
        key: `aurora/${domain.name}/skill/${s}`,
        kind: "skill",
        title: `${domain.name} execution skill ${s}`,
        content: `Worker execution procedure ${s}: claim package -> inspect contracts -> implement item -> verify evidence -> encrypted report -> reconcile.`,
        tags: ["aurora", domain.name, "skill"],
        scope,
      })
      stats.seededRecords += 1
    }
    managerNode.store.upsert({
      key: `aurora/${domain.name}/goal/delivery`,
      kind: "goal",
      title: `Deliver ${domain.name} domain`,
      content: `Coordinate ${rt.directivesPerDomain} packages through ${rt.workersPerDomain} autonomous workers and report verified completion upstream.`,
      tags: ["aurora", domain.name, "goal"],
      scope,
      status: "active",
      priority: 2,
    })
    stats.seededRecords += 1
    markWorker(managerNode.store, sessionId, {
      phase: "plan",
      plan_count: rt.directivesPerDomain,
      heartbeat_count: 1,
      tool_calls: stats.seededRecords,
      applied_updates: stats.seededRecords,
      estimated_chars: stats.seededRecords * 220,
      last_summary: `Prepared ${domain.name} decomposition metadata`,
      next_step: "Receive root directives",
    })
    const directivesExpected = Number(args.directivesPerDomain ?? rt.directivesPerDomain)
    const reportsExpected = directivesExpected * 2
    const poolState = { messages: [], ids: new Set(), rejected: [] }
    function collectUntil(predicate, maxWaitMs) {
      const deadline = Date.now() + maxWaitMs
      let loops = 0
      while (!predicate(poolState.messages) && Date.now() < deadline) {
        loops += 1
        let progressed = false
        const sync = managerNode.service.syncInbox({ maxFiles: 50 })
        poolState.rejected.push(...sync.rejectedFiles)
        if (sync.processed.length > 0 || sync.rejectedFiles.length > 0) progressed = true
        const claimed = managerNode.service.claimAutoDeliveries(50, 10000)
        for (const message of claimed) {
          if (!poolState.ids.has(message.messageId)) {
            poolState.ids.add(message.messageId)
            poolState.messages.push(message)
          }
        }
        if (claimed.length > 0) progressed = true
        if (!progressed) sleepSync(6)
      }
      if (!predicate(poolState.messages)) violations.push(`${nodeName}: timeout waiting messages=${poolState.messages.length} loops=${loops}`)
    }
    collectUntil((messages) => messages.filter((message) => message.type === "task_assign").length >= directivesExpected, Number(args.timeoutMs ?? 240000))
    const directives = poolState.messages.filter((message) => message.type === "task_assign")
    stats.directivesReceived = directives.length
    const localTasksByRootMessage = new Map()
    directives.forEach((directive, index) => {
      const accepted = createTaskFromDirective(nodeName, managerNode, directive, sessionId, ["manager"])
      localTasksByRootMessage.set(directive.messageId, {
        taskId: accepted.record.id,
        key: accepted.key,
        title: accepted.title,
        items: accepted.items.map((item) => ({ ...item })),
        directiveId: directive.messageId,
      })
      const workerIndex = index % domain.workers.length
      const worker = domain.workers[workerIndex]
      const linkId = domain.manager.linkIdsToWorkers[workerIndex]
      const forward = managerNode.service.sendMessage({
        linkId,
        type: "task_assign",
        payload: {
          title: `${accepted.title} -> worker ${workerIndex}`,
          goal: accepted.goal,
          items: accepted.items,
          root_message_id: directive.messageId,
          delegated_by: domain.name,
          worker_index: workerIndex,
        },
      })
      stats.directivesDelegated += 1
      stats.forwardedWorkerCounts[String(workerIndex)] = (stats.forwardedWorkerCounts[String(workerIndex)] ?? 0) + 1
      if (stats.directivesDelegated % 2 === 0) {
        log(nodeName, managerNode.store, sessionId, "attempt", `Delegated ${stats.directivesDelegated}/${directivesExpected} packages across workers`, `message=${forward.messageId} worker=${workerIndex} root=${directive.messageId}`, ["delegate", "encrypted-outbound"])
      }
    })
    markWorker(managerNode.store, sessionId, {
      phase: "execute",
      heartbeat_count: 2,
      tool_calls: stats.seededRecords + directives.length * 2,
      applied_updates: stats.seededRecords + directives.length,
      estimated_chars: stats.seededRecords * 220 + directives.length * 350,
      last_summary: `Delegated ${stats.directivesDelegated}/${directivesExpected} packages`,
      next_step: "Collect worker evidence reports",
    })
    collectUntil((messages) => messages.filter((message) => message.type === "task_report").length >= reportsExpected, Number(args.timeoutMs ?? 240000))
    const reports = poolState.messages.filter((message) => message.type === "task_report")
    stats.reportsReceived = reports.length
    for (const report of reports) {
      const payload = report.payload ?? {}
      const rootMessageId = String(payload.root_message_id ?? "")
      const localTask = localTasksByRootMessage.get(rootMessageId)
      if (!localTask) {
        violations.push(`${nodeName}: report references unknown directive ${rootMessageId}`)
        continue
      }
      const completedSet = new Set(Array.isArray(payload.completed_indexes) ? payload.completed_indexes.map(Number) : [])
      localTask.items.forEach((item, itemIndex) => {
        if (completedSet.has(itemIndex)) item.status = "completed"
        else if (item.status !== "completed") item.status = payload.status === "completed" ? item.status : "in_progress"
      })
      const completedCount = localTask.items.filter((item) => item.status === "completed").length
      const terminal = completedCount === localTask.items.length && payload.status === "completed"
      const patch = { content: renderItems(localTask.items) }
      if (terminal) patch.status = "completed"
      managerNode.store.update(localTask.taskId, patch)
      log(nodeName, managerNode.store, sessionId, "verification", `Worker report ${payload.status}/${payload.progress_percent}% for ${localTask.title.slice(0, 120)}`, `completed=${completedCount}/${localTask.items.length} report=${report.messageId}`, ["report", "worker"])
      if (terminal) stats.itemsCompleted += localTask.items.length
      markWorker(managerNode.store, sessionId, {
        phase: "verify",
        heartbeat_count: 2 + Math.min(999, stats.reportsReceived),
        tool_calls: stats.seededRecords + directives.length * 2 + stats.reportsReceived,
        applied_updates: stats.seededRecords + directives.length * 2 + stats.reportsReceived,
        estimated_chars: stats.seededRecords * 220 + directives.length * 350 + stats.reportsReceived * 180,
        last_summary: `${domain.name}: ${stats.reportsReceived}/${reportsExpected} worker reports reconciled`,
        next_step: stats.reportsReceived >= reportsExpected ? "Report domain completion upstream" : "Continue collecting worker reports",
      })
    }
    for (const localTask of localTasksByRootMessage.values()) {
      const completedCount = localTask.items.filter((item) => item.status === "completed").length
      const allDone = completedCount === localTask.items.length
      const goalKey = `aurora/${domain.name}/goal/delivery`
      if (allDone) {
        const goal = managerNode.store.getByKey(goalKey)
        if (goal) managerNode.store.update(goal.id, { status: "completed", source: "audit" })
      }
      log(nodeName, managerNode.store, sessionId, "handoff", `Domain task finalized ${localTask.key} completed=${completedCount}/${localTask.items.length}`, "", ["domain-reconcile"])
    }
    const rootLinkId = domain.manager.linkIdFromRoot
    const totalItems = directivesExpected * rt.itemsPerDirective
    const summaryPayload = {
      domain_index: domain.index,
      domain_name: domain.name,
      status: stats.reportsReceived >= reportsExpected ? "completed" : "incomplete",
      directives_received: stats.directivesReceived,
      directives_delegated: stats.directivesDelegated,
      worker_reports_received: stats.reportsReceived,
      total_items: totalItems,
      completed_items: stats.itemsCompleted,
      progress_percent: totalItems > 0 ? Math.round((stats.itemsCompleted / totalItems) * 100) : 0,
      workers: domain.workers.length,
      generated_at: Date.now(),
      note: `${domain.name} autonomous domain completed with encrypted worker reports`,
    }
    const upstream = managerNode.service.sendMessage({
      linkId: rootLinkId,
      type: "task_report",
      payload: summaryPayload,
    })
    markWorker(managerNode.store, sessionId, {
      phase: "execute",
      heartbeat_count: 3,
      tool_calls: stats.seededRecords + directives.length * 2 + stats.reportsReceived + 1,
      applied_updates: stats.seededRecords + directives.length * 2 + stats.reportsReceived,
      estimated_chars: stats.seededRecords * 220 + directives.length * 350 + stats.reportsReceived * 180,
      last_summary: `Sent upstream domain report ${upstream.messageId}`,
      next_step: "Domain simulation finished",
    })
    log(nodeName, managerNode.store, sessionId, "attempt", `Sent encrypted domain completion report upstream message=${upstream.messageId}`, JSON.stringify(summaryPayload).slice(0, 1200), ["report-upstream", "encrypted-outbound"])
    return {
      mode: "manager",
      domainIndex,
      domainName: domain.name,
      stats,
      violations,
      warnings,
      rejectedFiles: poolState.rejected.length,
      elapsedMs: +(performance.now() - startedAt).toFixed(1),
      stateChars: (managerNode.store.getMeta("collab.state.v1") ?? "").length,
    }
  } finally {
    managerNode.store.close()
  }
}

async function runWorker() {
  const domainIndex = Number(args.domainIndex)
  const workerIndex = Number(args.workerIndex)
  const domain = topology.domains.find((entry) => entry.index === domainIndex)
  if (!domain) throw new Error(`domain ${domainIndex} missing`)
  const worker = domain.workers.find((entry) => entry.index === workerIndex)
  if (!worker) throw new Error(`worker ${workerIndex} missing`)
  const workerNode = createNode(worker.dbFile, worker.name)
  const nodeName = `worker-${worker.name}`
  const sessionId = `ses/large-system/${nodeName}`
  const stats = {
    directivesReceived: 0,
    tasksAccepted: 0,
    itemsCompleted: 0,
    reportsSent: 0,
    seededRecords: 0,
    seeds: {},
  }
  try {
    const scope = `project:aurora/${domain.name}/${worker.name}`
    const seedNotes = Number(args.workerMemories ?? 10)
    for (let n = 0; n < seedNotes; n++) {
      const kind = n % 3 === 0 ? "key_memory" : n % 3 === 1 ? "important_info" : "preference"
      workerNode.store.upsert({
        key: `aurora/${domain.name}/${worker.name}/note/${n}`,
        kind,
        title: `${worker.name} implementation note ${n}`,
        content: `Worker local knowledge ${n}: verify contract boundary, write deterministic evidence, keep state idempotent, escalate blockers through encrypted task_report.`,
        tags: ["aurora", domain.name, worker.name],
        scope,
        importance: n % 5 === 0 ? 5 : 3,
      })
      stats.seededRecords += 1
      stats.seeds[kind] = (stats.seeds[kind] ?? 0) + 1
    }
    for (let s = 0; s < 2; s++) {
      workerNode.store.upsert({
        key: `aurora/${domain.name}/${worker.name}/skill/${s}`,
        kind: "skill",
        title: `${worker.name} autonomous execution skill ${s}`,
        content: `Step ${s}: read directive -> mark item in_progress -> implement -> verify evidence -> mark completed -> checkpoint journal -> encrypted report every milestone.`,
        tags: ["aurora", domain.name, worker.name, "skill"],
        scope,
      })
      stats.seededRecords += 1
      stats.seeds.skill = (stats.seeds.skill ?? 0) + 1
    }
    markWorker(workerNode.store, sessionId, {
      phase: "observe",
      heartbeat_count: 0,
      tool_calls: stats.seededRecords,
      applied_updates: stats.seededRecords,
      estimated_chars: stats.seededRecords * 160,
      last_summary: `${worker.name} initialized local knowledge`,
      next_step: "Wait for encrypted work directives",
    })
    const directivesExpected = Number(args.expectedDirectives ?? Math.floor(rt.directivesPerDomain / rt.workersPerDomain))
    const collected = collectMessages(nodeName, workerNode, (pool) => pool.filter((message) => message.type === "task_assign").length >= directivesExpected, Number(args.timeoutMs ?? 240000))
    const directives = collected.messages.filter((message) => message.type === "task_assign")
    directives.sort((a, b) => String(a.payload?.root_message_id ?? "").localeCompare(String(b.payload?.root_message_id ?? "")))
    stats.directivesReceived = directives.length
    let heartbeat = 0
    let toolCalls = stats.seededRecords
    for (const directive of directives) {
      const accepted = createTaskFromDirective(nodeName, workerNode, directive, sessionId, ["worker"])
      stats.tasksAccepted += 1
      toolCalls += 1
      const items = accepted.items.map((item) => ({ ...item }))
      const reportTaskKey = accepted.key
      const rootMessageId = String(directive.payload?.root_message_id ?? "")
      const sendProgressReport = (status, progressPercent, completedIndexes, note) => {
        const reportPayload = {
          generated_at: Date.now(),
          task_key: reportTaskKey,
          directive_message_id: directive.messageId,
          root_message_id: rootMessageId,
          task_id: accepted.record.id,
          title: accepted.title,
          worker_name: worker.name,
          status,
          total_items: items.length,
          completed_items: items.filter((item) => item.status === "completed").length,
          pending_items: items.filter((item) => item.status === "pending").length,
          progress_percent: progressPercent,
          completed_indexes: completedIndexes,
          items_summary: items.slice(-3).map((item, offset) => ({ index: Math.max(0, items.length - 3 + offset), status: item.status, text: item.text.slice(0, 120) })),
          note,
        }
        const sent = workerNode.service.sendMessage({
          linkId: worker.linkIdFromManager,
          type: "task_report",
          payload: reportPayload,
          replyTo: directive.messageId,
        })
        stats.reportsSent += 1
        return sent
      }
      const halfIndex = Math.max(0, Math.floor(items.length / 2) - 1)
      for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
        items[itemIndex].status = "in_progress"
        workerNode.store.update(accepted.record.id, { content: renderItems(items), status: "in_progress" })
        items[itemIndex].status = "completed"
        workerNode.store.update(accepted.record.id, { content: renderItems(items) })
        heartbeat += 1
        toolCalls += 2
        stats.itemsCompleted += 1
        log(nodeName, workerNode.store, sessionId, "attempt", `Completed ${accepted.title.slice(0, 120)} item ${itemIndex + 1}/${items.length}`, `evidence=${items[itemIndex].text.slice(0, 220)} task_key=${accepted.key}`, ["execute", "evidence"])
        if (itemIndex === halfIndex && itemIndex < items.length - 1) {
          const completedIndexes = items.map((item, idx) => (item.status === "completed" ? idx : -1)).filter((idx) => idx >= 0)
          sendProgressReport("in_progress", Math.round((completedIndexes.length / items.length) * 100), completedIndexes, `${worker.name}: midpoint evidence checkpoint`)
        }
      }
      const finalReport = sendProgressReport("completed", 100, items.map((_, idx) => idx), `${worker.name}: all ${items.length} checklist items verified`)
      workerNode.store.update(accepted.record.id, { content: renderItems(items), status: "completed" })
      markWorker(workerNode.store, sessionId, {
        phase: "verify",
        active_task_id: accepted.record.id,
        heartbeat_count: heartbeat,
        tool_calls: toolCalls,
        applied_updates: stats.itemsCompleted,
        estimated_chars: stats.seededRecords * 160 + stats.itemsCompleted * 180,
        last_summary: `${worker.name}: completed ${accepted.key} and sent report ${finalReport.messageId}`,
        next_step: "Next delegated package",
      })
      log(nodeName, workerNode.store, sessionId, "handoff", `Finalized directive ${accepted.key} items=${items.length} report=${finalReport.messageId}`, "", ["task-complete", "encrypted-outbound"])
    }
    markWorker(workerNode.store, sessionId, {
      phase: "reflect",
      status: "active",
      heartbeat_count: heartbeat,
      tool_calls: toolCalls,
      applied_updates: stats.itemsCompleted,
      estimated_chars: stats.seededRecords * 160 + stats.itemsCompleted * 180,
      last_summary: `${worker.name}: finished ${stats.tasksAccepted} directives, ${stats.itemsCompleted} items`,
      next_step: "Await next autonomous work directive",
    })
    return {
      mode: "worker",
      domainIndex,
      workerIndex,
      nodeName: worker.name,
      stats,
      violations,
      warnings,
      rejectedFiles: collected.rejected.length,
      elapsedMs: +(performance.now() - startedAt).toFixed(1),
      stateChars: (workerNode.store.getMeta("collab.state.v1") ?? "").length,
    }
  } finally {
    workerNode.store.close()
  }
}

let result
try {
  if (mode === "root") result = await runRoot()
  else if (mode === "manager") result = await runManager()
  else if (mode === "worker") result = await runWorker()
  else throw new Error(`unknown mode ${mode}`)
} catch (error) {
  result = { mode, violations: [...violations, `${error instanceof Error ? error.stack ?? error.message : String(error)}`], warnings, elapsedMs: +(performance.now() - startedAt).toFixed(1) }
}
console.log(JSON.stringify(result))
if ((result.violations ?? []).length > 0) process.exitCode = 2
