import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const args = JSON.parse(process.argv[2])
const simRoot = args.simRoot ?? "/data/sim"
const nodesDir = path.join(simRoot, "nodes")
const mailboxDir = path.join(simRoot, "mailbox")
fs.mkdirSync(nodesDir, { recursive: true })
fs.mkdirSync(mailboxDir, { recursive: true })
const repoRoot = process.env.STAYALIVE_REPO || "/workspace/stayAlive"
const repoBaseUrl = pathToFileURL(repoRoot.endsWith("/") ? repoRoot : `${repoRoot}/`).href
const { MemoryStore } = await import(new URL("src/store.ts", repoBaseUrl).href)
const { CollabService } = await import(new URL("src/collab.ts", repoBaseUrl).href)

const domains = Number(args.domains ?? 6)
const workersPerDomain = Number(args.workersPerDomain ?? 3)
const directivesPerDomain = Number(args.directivesPerDomain ?? 8)
const itemsPerDirective = Number(args.itemsPerDirective ?? 15)
const servicesPerDomain = Number(args.servicesPerDomain ?? 8)
const maxDepth = Number(args.maxDepth ?? 4)
const maxMessages = Number(args.maxMessages ?? 320)
const maxEnvelopeChars = Number(args.maxEnvelopeChars ?? 65536)
const violations = []

function nodeConfig(dbFile, nodeName) {
  return {
    dbFile,
    store: new MemoryStore(dbFile),
    nodeName,
  }
}
function openService(node) {
  const service = new CollabService({
    store: node.store,
    nodeName: node.nodeName,
    mailboxDir,
    maxDepth,
    maxMessages,
    maxLinks: 200,
    inviteTtlMs: 86400000,
    maxEnvelopeChars,
  })
  const identity = service.ensureIdentity()
  return { service, nodeId: identity.nodeId }
}

const rootDb = path.join(nodesDir, "root.db")
const rootNode = nodeConfig(rootDb, "Aurora Root Architect Agent")
const rootOpen = openService(rootNode)
const rootService = rootOpen.service
const rootId = rootOpen.nodeId

const rootRequested = ["message.send", "status.read", "task.assign", "auto.receive"]
const rootOffered = ["message.send", "task.report", "status.share", "auto.receive"]
const managerRequested = ["message.send", "task.assign", "auto.receive"]
const managerOffered = ["message.send", "task.report", "status.share", "auto.receive"]

const domainRecords = []
const allStores = [rootNode.store]
const rootLinkIds = []
const managerWorkerLinks = []

try {
  for (let d = 0; d < domains; d++) {
    const domainName = `domain-${String(d).padStart(2, "0")}-${["compute", "storage", "network", "security", "dataplane", "observability", "controlplane", "identity", "billing", "messaging"][d % 10]}`
    const managerDb = path.join(nodesDir, `manager-${d}.db`)
    const managerNode = nodeConfig(managerDb, `Aurora Domain Manager ${domainName}`)
    const managerOpen = openService(managerNode)
    allStores.push(managerNode.store)
    const inviteRoot = rootService.createInvite({
      mode: "management",
      managementRole: "parent",
      delegationDepth: 2,
      requestedCapabilities: rootRequested,
      offeredCapabilities: rootOffered,
    })
    const pendingRoot = managerOpen.service.acceptInvite(inviteRoot.token)
    const authRoot = managerOpen.service.authorizeInvite(pendingRoot.inviteId, {
      approve: true,
      approvedRequestedCapabilities: rootRequested,
      approvedOfferedCapabilities: rootOffered,
      grantedDepth: 2,
    })
    const rootLink = rootService.completeInvite(authRoot.responseToken)
    rootLinkIds.push(rootLink.linkId)
    const workerRecords = []
    for (let w = 0; w < workersPerDomain; w++) {
      const workerName = `${domainName}-worker-${w}`
      const workerDb = path.join(nodesDir, `worker-${d}-${w}.db`)
      const workerNode = nodeConfig(workerDb, `Aurora Worker Agent ${workerName}`)
      const workerOpen = openService(workerNode)
      allStores.push(workerNode.store)
      const inviteWorker = managerOpen.service.createInvite({
        mode: "management",
        managementRole: "parent",
        delegationDepth: 1,
        requestedCapabilities: managerRequested,
        offeredCapabilities: managerOffered,
      })
      const pendingWorker = workerOpen.service.acceptInvite(inviteWorker.token)
      const authWorker = workerOpen.service.authorizeInvite(pendingWorker.inviteId, {
        approve: true,
        approvedRequestedCapabilities: managerRequested,
        approvedOfferedCapabilities: managerOffered,
        grantedDepth: 1,
      })
      const managerWorkerLink = managerOpen.service.completeInvite(authWorker.responseToken)
      const workerResult = {
        index: w,
        name: workerName,
        nodeId: workerOpen.nodeId,
        dbFile: workerDb,
        linkIdFromManager: managerWorkerLink.linkId,
      }
      workerRecords.push(workerResult)
      if (!managerWorkerLinks[d]) managerWorkerLinks[d] = []
      managerWorkerLinks[d][w] = managerWorkerLink.linkId
      workerOpen.service.status()
    }
    domainRecords.push({
      index: d,
      name: domainName,
      manager: {
        index: d,
        nodeId: managerOpen.nodeId,
        dbFile: managerDb,
        linkIdFromRoot: rootLink.linkId,
        linkIdsToWorkers: workerRecords.map((_, wi) => managerWorkerLinks[d][wi]),
        workers: workerRecords.map((worker) => ({ index: worker.index, nodeId: worker.nodeId })),
      },
      workers: workerRecords,
    })
    managerOpen.service.status()
  }
  const rootLinksToDomains = domainRecords.map((domain) => ({
    domainIndex: domain.index,
    managerNodeId: domain.manager.nodeId,
    linkId: domain.manager.linkIdFromRoot,
  }))
  const topology = {
    project: args.project ?? "Aurora Hyperscale Cloud Control Plane",
    generatedAt: Date.now(),
    root: {
      name: "root",
      nodeId: rootId,
      dbFile: rootDb,
      linksToDomains: rootLinksToDomains,
    },
    domains: domainRecords,
    runtime: {
      mailboxDir,
      nodesDir,
      domains,
      workersPerDomain,
      directivesPerDomain,
      itemsPerDirective,
      servicesPerDomain,
      maxDepth,
      maxMessages,
      maxEnvelopeChars,
    },
  }
  const topologyFile = args.topologyFile ?? path.join(simRoot, "topology.json")
  fs.writeFileSync(topologyFile, JSON.stringify(topology, null, 2))
  const spec = {
    project: topology.project,
    scale: topology.runtime,
    domains: domainRecords.map((domain) => ({
      name: domain.name,
      services: Array.from({ length: servicesPerDomain }, (_, serviceIndex) => ({
        name: `${domain.name}-svc-${serviceIndex}`,
        responsibilities: [
          `control-plane-api-${serviceIndex}`,
          `state-reconciler-${serviceIndex}`,
          `fault-isolation-${serviceIndex}`,
          `observability-pipeline-${serviceIndex}`,
        ],
        slo: { availability: "99.99%", p99LatencyMs: 50 + serviceIndex * 10, rpoSeconds: 30, rtoSeconds: 60 },
        contracts: [`grpc/${domain.name}/v${serviceIndex + 1}`, `event/${domain.name}/v${serviceIndex + 1}`],
      })),
      integrations: domainRecords.map((peer) => `${domain.name}<->${peer.name}`).filter((_, i) => i % 2 === 0),
    })),
    requirements: {
      functionalPerDomain: Number(args.rootRequirementsPerDomain ?? directivesPerDomain + 4),
      nonFunctionalGlobal: ["multi-region active-active", "zero-trust encryption", "tenant isolation", "crash-safe durable state", "observable audit trail", "deterministic recovery", "bounded blast radius"],
      deliverables: ["architecture decision records", "service contracts", "threat model", "implementation", "integration suite", "load test evidence", "chaos report", "runbooks", "migration plan", "capacity model", "release evidence", "operational handoff"],
    },
  }
  fs.writeFileSync(args.specFile ?? path.join(simRoot, "system_spec.json"), JSON.stringify(spec, null, 2))
  console.log(JSON.stringify({
    ok: violations.length === 0,
    topologyFile,
    specFile: args.specFile ?? path.join(simRoot, "system_spec.json"),
    rootNodeId: rootId,
    domains,
    managers: domains,
    workers: domains * workersPerDomain,
    directives:
      domains * directivesPerDomain,
    totalWorkItems: domains * directivesPerDomain * itemsPerDirective,
    mailboxDir,
    violations,
  }, null, 2))
} catch (error) {
  violations.push(`${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  console.log(JSON.stringify({ ok: false, violations }, null, 2))
  process.exitCode = 2
} finally {
  for (const store of allStores) {
    try { store.close() } catch {}
  }
}
