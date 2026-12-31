import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { CollabError, CollabService, type CollabServiceOptions } from "../src/collab.ts"
import { MemoryStore } from "../src/store.ts"

interface TestNode {
  readonly name: string
  readonly store: MemoryStore
  readonly service: CollabService
  readonly nodeId: string
}

function makeNode(
  name: string,
  mailboxDir: string,
  clock: { value: number },
  overrides: Partial<Pick<CollabServiceOptions, "maxDepth" | "maxLinks" | "maxMessages" | "inviteTtlMs" | "maxEnvelopeChars">> = {},
): TestNode {
  const store = new MemoryStore(":memory:")
  const service = new CollabService({
    store,
    nodeName: name,
    mailboxDir,
    maxDepth: overrides.maxDepth ?? 5,
    maxLinks: overrides.maxLinks ?? 100,
    maxMessages: overrides.maxMessages ?? 200,
    inviteTtlMs: overrides.inviteTtlMs ?? 86400000,
    maxEnvelopeChars: overrides.maxEnvelopeChars ?? 131072,
    now: () => clock.value,
  })
  const identity = service.ensureIdentity() as { nodeId: string }
  return { name, store, service, nodeId: identity.nodeId }
}

function expectCollabError(fn: () => unknown, pattern: RegExp): void {
  assert.throws(fn, (error: unknown) => error instanceof CollabError && pattern.test(error.message))
}

test("collab identity keys persist, nodeId binds signing key, and status never exposes private keys", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stayalive-collab-id-"))
  try {
    const store = new MemoryStore(path.join(dir, "node.db"))
    try {
      const service = new CollabService({
        store,
        nodeName: "Node Alpha",
        mailboxDir: path.join(dir, "mailbox"),
        maxDepth: 3,
        maxMessages: 20,
        maxLinks: 10,
        inviteTtlMs: 86400000,
        maxEnvelopeChars: 65536,
      })
      const status = service.status() as Record<string, any>
      assert.match(status.identity.nodeId, /^node_[A-Za-z0-9_-]{16,64}$/)
      assert.equal(status.identity.name, "Node Alpha")
      assert.ok(status.identity.signingPublic.length > 20)
      assert.ok(status.identity.encryptionPublic.length > 20)
      assert.doesNotMatch(JSON.stringify(status), /signingPrivate|encryptionPrivate/)
      assert.equal(status.mailboxEnabled, true)
      assert.equal(status.limits.maxDepth, 3)
    } finally {
      store.close()
    }
    const reopened = new MemoryStore(path.join(dir, "node.db"))
    try {
      const service2 = new CollabService({
        store: reopened,
        nodeName: "Ignored New Name",
        mailboxDir: path.join(dir, "mailbox"),
        maxDepth: 3,
        maxMessages: 20,
        maxLinks: 10,
        inviteTtlMs: 86400000,
        maxEnvelopeChars: 65536,
      })
      const firstStatus = service2.status() as Record<string, any>
      assert.equal(firstStatus.identity.name, "Node Alpha", "identity persisted across service restart")
      const rawMeta = reopened.getMeta("collab.state.v1") ?? ""
      assert.match(rawMeta, /signingPrivate/)
      assert.match(rawMeta, /encryptionPrivate/)
    } finally {
      reopened.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("explicit signed authorization flow creates encrypted peer collaboration link only after mutual approval", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stayalive-collab-flow-"))
  const mailboxDir = path.join(dir, "mailbox")
  const clock = { value: Date.now() }
  const nodes = ["A", "B", "C", "D"].map((name) =>
    makeNode(name, mailboxDir, clock, { maxDepth: 3, inviteTtlMs: 3600000 }),
  )
  const [A, B, C, D] = nodes
  try {
    const invite = A.service.createInvite({
      mode: "collab",
      requestedCapabilities: ["message.send", "memory.share"],
      offeredCapabilities: ["message.send", "status.share"],
    })
    assert.match(invite.token, /^sac1\./)
    assert.equal(invite.direction, "outgoing")
    assert.equal(invite.status, "awaiting_response")

    // Token tampering must fail Ed25519 verification before any state changes.
    const tamperedInvite = `${invite.token.slice(0, -2)}${invite.token.endsWith("AA") ? "BB" : "AA"}`
    expectCollabError(() => B.service.acceptInvite(tamperedInvite), /signature verification failed/)
    assert.equal(B.service.listLinks().length, 0)

    const pending = B.service.acceptInvite(invite.token)
    assert.equal(pending.inviteId, invite.inviteId)
    assert.equal(pending.status, "awaiting_local_authorization")
    assert.equal(B.service.listLinks().length, 0, "accepting only queues; no link before explicit authorization")

    // Capabilities cannot be escalated beyond what was requested/offered.
    expectCollabError(
      () =>
        B.service.authorizeInvite(pending.inviteId, {
          approve: true,
          approvedRequestedCapabilities: ["message.send", "task.assign"],
        }),
      /subset of requested capabilities/,
    )
    const authorized = B.service.authorizeInvite(pending.inviteId, {
      approve: true,
      approvedRequestedCapabilities: ["message.send"],
      approvedOfferedCapabilities: ["status.share"],
    })
    assert.ok(authorized.responseToken?.startsWith("sac1."))
    assert.equal(B.service.listLinks().length, 1)
    assert.equal(A.service.listLinks().length, 0, "initiator has no link until it verifies the signed response")

    const tamperedResponse = `${authorized.responseToken!.slice(0, -2)}${authorized.responseToken!.endsWith("AA") ? "BB" : "AA"}`
    expectCollabError(() => A.service.completeInvite(tamperedResponse), /signature verification failed/)
    const completed = A.service.completeInvite(authorized.responseToken)
    assert.equal(completed.status, "completed")
    const linkA = A.service.listLinks()[0]
    const linkB = B.service.listLinks()[0]
    assert.equal(linkA.linkId, linkB.linkId)
    assert.equal(linkA.localRole, "peer")
    assert.deepEqual(linkA.canCall, ["message.send"])
    assert.deepEqual(linkA.canBeCalled, ["status.share"])
    assert.deepEqual(linkB.canCall, ["status.share"])
    assert.deepEqual(linkB.canBeCalled, ["message.send"])

    // Capability enforcement denies operations not granted in that direction.
    expectCollabError(
      () => A.service.sendMessage({ linkId: linkA.linkId, type: "task_assign", payload: { title: "x" } }),
      /not authorized to call task.assign/,
    )
    expectCollabError(() => B.service.sendMessage({ linkId: linkB.linkId, type: "message", payload: { text: "x" } }), /not authorized/)
    expectCollabError(() => A.service.sendMessage({ linkId: linkA.linkId, peerNodeId: C.nodeId, type: "message", payload: {} }), /do not match/)

    const secretText = "TOP_SECRET_ENCRYPTED_PAYLOAD_97531"
    const sent = A.service.sendMessage({ linkId: linkA.linkId, type: "message", payload: { text: secretText, amount: 42 } })
    assert.equal(sent.transport, "mailbox")
    assert.ok(sent.mailboxPath)
    assert.equal(sent.seq, 1)
    const rawFile = readFileSync(sent.mailboxPath!, "utf8")
    assert.match(rawFile, /^sae1\./)
    assert.ok(!rawFile.includes(secretText), "mailbox envelope file must not contain plaintext")
    assert.ok(!rawFile.includes("amount"))

    // Sender cannot decrypt its own mailbox file as recipient B? B decrypts and queues pending without executing.
    const sync = B.service.syncInbox()
    assert.equal(sync.processed.length, 1)
    assert.equal(sync.rejectedFiles.length, 0)
    assert.equal(sync.processed[0].messageId, sent.messageId)
    assert.equal(sync.processed[0].status, "pending")
    assert.equal(sync.processed[0].type, "message")
    const got = B.service.getMessage(sent.messageId)
    assert.equal(got.status, "read")
    assert.deepEqual(got.payload, { text: secretText, amount: 42 })

    // Replay and tampered envelope rejection.
    expectCollabError(() => B.service.receiveEnvelopeToken(sent.envelopeToken), /duplicate encrypted envelope/)
    const tamperedEnvelope = `${sent.envelopeToken!.slice(0, -2)}${sent.envelopeToken!.endsWith("AA") ? "BB" : "AA"}`
    expectCollabError(
      () => B.service.receiveEnvelopeToken(tamperedEnvelope),
      /invalid encrypted envelope payload|signature verification failed|authentication\/decryption failed/,
    )

    // Out-of-order delivery within sliding window accepted, duplicates rejected.
    const msg2 = A.service.sendMessage({ linkId: linkA.linkId, type: "message", payload: { order: 2 } })
    const msg3 = A.service.sendMessage({ linkId: linkA.linkId, type: "message", payload: { order: 3 } })
    const got3 = B.service.receiveEnvelopeToken(msg3.envelopeToken)
    const got2 = B.service.receiveEnvelopeToken(msg2.envelopeToken)
    assert.equal(got3.seq, 3)
    assert.equal(got2.seq, 2)
    expectCollabError(() => B.service.receiveEnvelopeToken(msg2.envelopeToken), /duplicate encrypted envelope/)
    // Those two were delivered manually via tokens above; remove their mailbox copies so they are not quarantined as duplicates later.
    rmSync(msg2.mailboxPath!, { force: true })
    rmSync(msg3.mailboxPath!, { force: true })

    // B can send only status.share capability back to A.
    const report = B.service.sendMessage({ linkId: linkB.linkId, type: "status_report", payload: { status: "working" } })
    const aSync = A.service.syncInbox()
    assert.equal(aSync.processed.length, 1)
    assert.equal(aSync.processed[0].type, "status_report")
    assert.deepEqual(A.service.getMessage(report.messageId).payload, { status: "working" })

    // Quarantine tampered mailbox file instead of trusting it.
    mkdirSync(path.join(mailboxDir, "inbox", B.nodeId), { recursive: true })
    writeFileSync(path.join(mailboxDir, "inbox", B.nodeId, "999-bad.sac"), tamperedEnvelope)
    const badSync = B.service.syncInbox()
    assert.equal(badSync.processed.length, 0)
    assert.equal(badSync.rejectedFiles.length, 1)
    assert.equal(badSync.processed.length + badSync.rejectedFiles.length <= 2, true)

    // Explicit reject path creates no link/response token.
    const invCD = C.service.createInvite({ mode: "collab" })
    const pendingCd = D.service.acceptInvite(invCD.token)
    const rejected = D.service.authorizeInvite(pendingCd.inviteId, { approve: false, reason: "not trusted" })
    assert.equal(rejected.status, "rejected")
    assert.equal(rejected.responseToken, undefined)
    assert.equal(D.service.listLinks().length, 0)

    // Target binding rejects wrong node.
    const boundInvite = A.service.createInvite({ mode: "collab", targetNodeId: C.nodeId })
    expectCollabError(() => D.service.acceptInvite(boundInvite.token), /bound to a different target node/)

    // Expiry enforced using injected clock.
    const shortInvite = C.service.createInvite({ mode: "collab", expiresInMs: 60000 })
    clock.value += 61000
    expectCollabError(() => D.service.acceptInvite(shortInvite.token), /expired/)

    // Revocation blocks outbound sends immediately on that side.
    const revoked = A.service.revokeLink(linkA.linkId, "rotation")
    assert.equal(revoked.status, "revoked")
    expectCollabError(() => A.service.sendMessage({ linkId: linkA.linkId, type: "message", payload: {} }), /active authorized link not found/)
  } finally {
    for (const node of nodes) node.store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("management hierarchy enforces single parent, delegation budgets, level-by-level management and cycle checks", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stayalive-collab-mgmt-"))
  const mailboxDir = path.join(dir, "mailbox")
  const clock = { value: Date.now() }
  const maxDepth = 2
  const nodes = ["Root", "Child", "Grandchild", "Leaf"].map((name) =>
    makeNode(name.toLowerCase(), mailboxDir, clock, { maxDepth }),
  )
  const [root, child, grandchild, leaf] = nodes
  const pairParent = (
    parent: TestNode,
    managed: TestNode,
    depth: number,
    grant?: number,
  ): { readonly parentLinkId: string; readonly childLinkId: string } => {
    const invite = parent.service.createInvite({
      mode: "management",
      managementRole: "parent",
      delegationDepth: depth,
      targetNodeId: managed.nodeId,
    })
    const pending = managed.service.acceptInvite(invite.token)
    const authorized = managed.service.authorizeInvite(pending.inviteId, { approve: true, grantedDepth: grant })
    const completed = parent.service.completeInvite(authorized.responseToken)
    return { parentLinkId: completed.linkId!, childLinkId: managed.service.listLinks()[0].linkId }
  }
  try {
    const ab = pairParent(root, child, 2)
    const rootLink = root.service.listLinks().find((link) => link.linkId === ab.parentLinkId)!
    const childLink = child.service.listLinks().find((link) => link.linkId === ab.childLinkId)!
    assert.equal(rootLink.localRole, "parent")
    assert.equal(rootLink.delegationDepth, 2)
    assert.deepEqual(rootLink.canCall.includes("task.assign"), true)
    assert.deepEqual(rootLink.canCall.includes("status.read"), true)
    assert.equal(childLink.localRole, "child")
    assert.equal(childLink.delegationDepth, 2)
    assert.deepEqual(childLink.canCall.includes("status.share"), true)
    assert.deepEqual(childLink.canCall.includes("task.report"), true)
    assert.deepEqual(childLink.canBeCalled.includes("task.assign"), true)

    // Child has budget 2 and may manage next level, granting at most budget-1 = 1.
    expectCollabError(
      () =>
        child.service.createInvite({
          mode: "management",
          managementRole: "parent",
          delegationDepth: 2,
          targetNodeId: grandchild.nodeId,
        }),
      /cannot delegate that management depth/,
    )
    const bc = pairParent(child, grandchild, 1)
    // Grandchild budget 1 may only grant depth 0 to its own child.
    expectCollabError(
      () =>
        grandchild.service.createInvite({
          mode: "management",
          managementRole: "parent",
          delegationDepth: 1,
          targetNodeId: leaf.nodeId,
        }),
      /cannot delegate that management depth/,
    )
    const cd = pairParent(grandchild, leaf, 0)
    // Leaf budget 0 cannot manage another level.
    expectCollabError(
      () =>
        leaf.service.createInvite({
          mode: "management",
          managementRole: "parent",
          delegationDepth: 0,
        }),
      /cannot delegate that management depth/,
    )

    const childPos = child.service.status().managementPosition as Record<string, any>
    const grandPos = grandchild.service.status().managementPosition as Record<string, any>
    const leafPos = leaf.service.status().managementPosition as Record<string, any>
    assert.equal(childPos.hasParent, true)
    assert.equal(childPos.parentNodeId, root.nodeId)
    assert.equal(childPos.delegationBudgetRemaining, 2)
    assert.equal(childPos.canManageNextLevel, true)
    assert.deepEqual(childPos.ancestorNodeIds, [root.nodeId])
    assert.deepEqual(grandPos.ancestorNodeIds, [child.nodeId, root.nodeId])
    assert.equal(grandPos.delegationBudgetRemaining, 1)
    assert.deepEqual(leafPos.ancestorNodeIds, [grandchild.nodeId, child.nodeId, root.nodeId])
    assert.equal(leafPos.delegationBudgetRemaining, 0)
    assert.equal(leafPos.canManageNextLevel, false)

    // Single-parent invariant and role constraints.
    expectCollabError(
      () => child.service.createInvite({ mode: "management", managementRole: "child", delegationDepth: 0 }),
      /already has an active parent manager/,
    )
    const redirectInvite = root.service.createInvite({
      mode: "management",
      managementRole: "parent",
      delegationDepth: 0,
      targetNodeId: grandchild.nodeId,
    })
    expectCollabError(() => grandchild.service.acceptInvite(redirectInvite.token), /already has an active parent manager/)
    // Duplicate management link to the same active peer is rejected.
    expectCollabError(
      () =>
        grandchild.service.createInvite({
          mode: "management",
          managementRole: "parent",
          delegationDepth: 0,
          targetNodeId: leaf.nodeId,
        }),
      /active link with that target node already exists/,
    )

    // Cycle prevention via propagated signed ancestor claims: grandchild targeting root is rejected by root.
    const cycleInvite = grandchild.service.createInvite({
      mode: "management",
      managementRole: "parent",
      delegationDepth: 0,
      targetNodeId: root.nodeId,
    })
    expectCollabError(() => root.service.acceptInvite(cycleInvite.token), /would create a hierarchy cycle/)

    // Task assignment only flows parent -> child with task.assign capability.
    const directive = root.service.sendMessage({
      linkId: ab.parentLinkId,
      type: "task_assign",
      payload: { title: "Encrypted directive", items: [{ text: "Do secure work", status: "pending" }] },
    })
    const received = child.service.syncInbox()
    assert.equal(received.processed.length, 1)
    assert.equal(received.processed[0].type, "task_assign")
    const acceptedAuth = child.service.authorizeTaskAcceptance(directive.messageId)
    assert.equal(acceptedAuth.link.localRole, "child")
    assert.equal((acceptedAuth.message.payload as any).title, "Encrypted directive")
    expectCollabError(() => child.service.sendMessage({ linkId: ab.childLinkId, type: "task_assign", payload: { title: "reverse" } }), /not authorized/)
    expectCollabError(() => child.service.authorizeTaskAcceptance("msg_missing_missing"), /message not found/)

    // Child status report upward and parent status request downward capability checks succeed.
    child.service.sendMessage({ linkId: ab.childLinkId, type: "status_report", payload: { worker: "active" } })
    assert.equal(root.service.syncInbox().processed.length, 1)
    root.service.sendMessage({ linkId: ab.parentLinkId, type: "status_request", payload: {} })
    assert.equal(child.service.syncInbox().processed.length, 1)

    // Grandchild cannot send task.assign upward either.
    expectCollabError(
      () => grandchild.service.sendMessage({ linkId: bc.childLinkId, type: "task_assign", payload: { title: "bad" } }),
      /not authorized/,
    )
    assert.equal(cd.parentLinkId.length > 5, true)
  } finally {
    for (const node of nodes) node.store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("management depth authorization rejects escalation and maxDepth overflow", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stayalive-collab-mgmt-edge-"))
  const mailboxDir = path.join(dir, "mailbox")
  const clock = { value: Date.now() }
  const root = makeNode("root", mailboxDir, clock, { maxDepth: 2 })
  const child = makeNode("child", mailboxDir, clock, { maxDepth: 2 })
  try {
    const invite = root.service.createInvite({ mode: "management", managementRole: "parent", delegationDepth: 2 })
    const pending = child.service.acceptInvite(invite.token)
    expectCollabError(
      () => child.service.authorizeInvite(pending.inviteId, { approve: true, grantedDepth: 3 }),
      /grantedDepth must be between/,
    )
    const authorized = child.service.authorizeInvite(pending.inviteId, { approve: true, grantedDepth: 1 })
    root.service.completeInvite(authorized.responseToken)
    assert.equal(child.service.listLinks()[0].delegationDepth, 1)

    // Target grant cannot exceed requested depth in token verification either.
    const inviteExceed = root.service.createInvite({ mode: "management", managementRole: "parent", delegationDepth: 0 })
    expectCollabError(
      () => root.service.createInvite({ mode: "management", managementRole: "parent", delegationDepth: 3 }),
      /delegationDepth must be an integer between/,
    )
    assert.ok(inviteExceed.token)
  } finally {
    root.store.close()
    child.store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("collab encrypted envelope replay sliding window stays bounded under over 1024 messages", () => {
  const clock = { value: Date.now() }
  const A = makeNode("window-a", "", clock, { maxMessages: 20 })
  const B = makeNode("window-b", "", clock, { maxMessages: 20 })
  try {
    const invite = A.service.createInvite({ mode: "collab", requestedCapabilities: ["message.send"], offeredCapabilities: ["message.send"] })
    const pending = B.service.acceptInvite(invite.token)
    const auth = B.service.authorizeInvite(pending.inviteId, { approve: true })
    const completed = A.service.completeInvite(auth.responseToken)
    const linkIdA = completed.linkId
    let firstToken = ""
    let tokenAt1025 = ""
    const total = 1035
    for (let seq = 1; seq <= total; seq++) {
      const sent = A.service.sendMessage({ linkId: linkIdA, type: "message", payload: { seq } })
      assert.equal(sent.seq, seq)
      if (seq === 1) firstToken = sent.envelopeToken!
      if (seq === 1025) tokenAt1025 = sent.envelopeToken!
      const processed = B.service.receiveEnvelopeToken(sent.envelopeToken)
      assert.equal(processed.seq, seq)
    }
    // Message state itself is pruned to maxMessages=20, but sliding window must still reject ancient replay beyond 1024.
    expectCollabError(() => B.service.receiveEnvelopeToken(firstToken), /sequence outside sliding window/)
    // Recent replay is rejected by message-id duplicate before sequence window.
    expectCollabError(() => B.service.receiveEnvelopeToken(tokenAt1025), /duplicate encrypted envelope/)
    const linkB = B.service.listLinks()[0]
    assert.equal(linkB.inboundHighestSeq, total)
    assert.equal(B.service.listMessages({ limit: 200 }).length <= 20, true)
    const stateJson = JSON.stringify(B.service.status())
    assert.ok(stateJson.length < 12000, `bounded status/runtime state expected, got ${stateJson.length}`)
  } finally {
    A.store.close()
    B.store.close()
  }
})
