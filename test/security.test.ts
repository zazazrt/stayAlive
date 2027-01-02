import assert from "node:assert/strict"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { DatabaseSync } from "node:sqlite"
import { CollabError, CollabService } from "../src/collab.ts"
import { MemoryStore } from "../src/store.ts"
import { StorageSecurityError } from "../src/storage-security.ts"

function fileNode(dbPath: string, name: string, mailboxDir: string, now?: () => number): {
  store: MemoryStore
  service: CollabService
  nodeId: string
} {
  const store = new MemoryStore(dbPath)
  const service = new CollabService({
    store,
    nodeName: name,
    mailboxDir,
    maxDepth: 4,
    maxMessages: 60,
    maxLinks: 20,
    inviteTtlMs: 60_000,
    maxEnvelopeChars: 65536,
    ...(now ? { now } : {}),
  })
  const identity = service.ensureIdentity()
  return { store, service, nodeId: identity.nodeId }
}

function memoryNode(name: string, mailboxDir: string): { store: MemoryStore; service: CollabService; nodeId: string } {
  const store = new MemoryStore(":memory:")
  const service = new CollabService({
    store,
    nodeName: name,
    mailboxDir,
    maxDepth: 4,
    maxMessages: 60,
    maxLinks: 20,
    inviteTtlMs: 60_000,
    maxEnvelopeChars: 4096,
  })
  const identity = service.ensureIdentity()
  return { store, service, nodeId: identity.nodeId }
}

test("collaboration secrets are encrypted at rest, identity survives reopen, and missing key fails closed", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stayalive-security-at-rest-"))
  const dbA = path.join(dir, "node-a.db")
  const dbB = path.join(dir, "node-b.db")
  const mailboxDir = path.join(dir, "mailbox")
  let A: ReturnType<typeof fileNode> | undefined
  let B: ReturnType<typeof fileNode> | undefined
  try {
    A = fileNode(dbA, "secure-node-a", mailboxDir)
    B = fileNode(dbB, "secure-node-b", mailboxDir)
    const invite = A.service.createInvite({
      mode: "collab",
      requestedCapabilities: ["message.send"],
      offeredCapabilities: ["message.send"],
    })
    const pending = B.service.acceptInvite(invite.token)
    const auth = B.service.authorizeInvite(pending.inviteId, { approve: true })
    const link = A.service.completeInvite(auth.responseToken)

    const secretText = "AT_REST_SECRET_PAYLOAD_739153"
    const sent = A.service.sendMessage({ linkId: link.linkId, type: "message", payload: { text: secretText } })
    assert.equal(B.service.syncInbox().processed.length, 1)
    assert.deepEqual(B.service.getMessage(sent.messageId).payload, { text: secretText })

    const rawA = A.store.getMeta("collab.state.v1") ?? ""
    const rawB = B.store.getMeta("collab.state.v1") ?? ""
    assert.match(rawA, /signingPrivate/)
    assert.match(rawA, /encryptionPrivate/)
    assert.match(rawA, /enc:v1:/)
    assert.match(rawB, /enc:v1:/)
    const rowsAEncrypted = A.store.collabMessagesLoad()
    const rowsBEncrypted = B.store.collabMessagesLoad()
    assert.equal(rowsAEncrypted.length, 1)
    assert.equal(rowsBEncrypted.length, 1)
    assert.equal(rowsAEncrypted[0].payloadText.startsWith("enc:v1:"), true)
    assert.equal(rowsBEncrypted[0].payloadText.startsWith("enc:v1:"), true)
    assert.ok(!rawA.includes(secretText) && !JSON.stringify(rowsAEncrypted).includes(secretText), "outbound message payload plaintext must not appear in SQLite")
    assert.ok(!rawB.includes(secretText) && !JSON.stringify(rowsBEncrypted).includes(secretText), "inbound message payload plaintext must not appear in SQLite")

    // AES-GCM field context binding must reject ciphertext transplant between identity and message fields.
    const parsedIdentityState = JSON.parse(rawB) as Record<string, any>
    const transplantedRows = [{ ...rowsBEncrypted[0], payloadText: parsedIdentityState.identity.signingPrivate }]
    B.store.collabMessagesReplaceAll(transplantedRows)
    const tamperedService = new CollabService({
      store: B.store,
      nodeName: "transplant-check",
      mailboxDir,
      maxDepth: 4,
      maxMessages: 60,
      maxLinks: 20,
      inviteTtlMs: 60_000,
      maxEnvelopeChars: 65536,
    })
    assert.throws(
      () => tamperedService.status(),
      (error: unknown) =>
        error instanceof CollabError &&
        /secrets could not be unlocked|authentication\/decryption failed/.test(error.message),
    )
    B.store.collabMessagesReplaceAll(rowsBEncrypted)
    assert.equal(B.service.getMessage(sent.messageId).messageId, sent.messageId)

    const keyFileB = `${dbB}.stayalive-key`
    assert.equal(existsSync(keyFileB), true)
    assert.equal(statSync(dbB).mode & 0o777, 0o600)
    assert.equal(statSync(keyFileB).mode & 0o777, 0o600)
    assert.equal(readFileSync(keyFileB).length, 32)

    if (A) A.store.close()
    if (B) B.store.close()
    A = undefined
    B = undefined

    const reopenedB = fileNode(dbB, "ignored-name", mailboxDir)
    assert.equal(reopenedB.service.listMessages({ limit: 10 })[0].messageId, sent.messageId)
    assert.deepEqual(reopenedB.service.getMessage(sent.messageId).payload, { text: secretText })
    reopenedB.store.close()

    rmSync(keyFileB)
    const lockedStore = new MemoryStore(dbB)
    const lockedService = new CollabService({
      store: lockedStore,
      nodeName: "locked",
      mailboxDir,
      maxDepth: 4,
      maxMessages: 60,
      maxLinks: 20,
      inviteTtlMs: 60_000,
      maxEnvelopeChars: 65536,
    })
    assert.throws(
      () => lockedService.status(),
      (error: unknown) =>
        error instanceof CollabError &&
        /secrets could not be unlocked|secret key file is missing/.test(error.message),
    )
    assert.equal(existsSync(keyFileB), false, "failed decrypt must fail closed without creating a replacement key")
    lockedStore.close()

    // Legacy permissive key-file permissions are rejected instead of silently trusting them.
    writeFileSync(keyFileB, Buffer.alloc(32, 7), { mode: 0o644 })
    chmodSync(keyFileB, 0o644)
    const permissiveStore = new MemoryStore(dbB)
    const permissiveService = new CollabService({
      store: permissiveStore,
      nodeName: "permissive",
      mailboxDir,
      maxDepth: 4,
      maxMessages: 60,
      maxLinks: 20,
      inviteTtlMs: 60_000,
      maxEnvelopeChars: 65536,
    })
    assert.throws(
      () => permissiveService.status(),
      (error: unknown) =>
        error instanceof CollabError && /secrets could not be unlocked|insecure permissions|could not be decrypted/.test(error.message),
    )
    permissiveStore.close()
  } finally {
    try {
      A?.store.close()
      B?.store.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test("mailbox sync rejects symlink and oversized entries without following links or archiving malicious files", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stayalive-security-mailbox-"))
  const mailboxDir = path.join(dir, "mailbox")
  const targetSecret = path.join(dir, "outside-secret.txt")
  const secretBytes = "OUTSIDE_TARGET_SHOULD_NOT_BE_READ_OR_MOVED"
  writeFileSync(targetSecret, secretBytes)
  const A = memoryNode("symlink-a", mailboxDir)
  const B = memoryNode("symlink-b", mailboxDir)
  try {
    const invite = A.service.createInvite({ mode: "collab", requestedCapabilities: ["message.send"], offeredCapabilities: ["message.send"] })
    const pending = B.service.acceptInvite(invite.token)
    const auth = B.service.authorizeInvite(pending.inviteId, { approve: true })
    const link = A.service.completeInvite(auth.responseToken)
    const sent = A.service.sendMessage({ linkId: link.linkId, type: "message", payload: { text: "legitimate" } })
    assert.equal(B.service.syncInbox().processed.length, 1)
    assert.equal(B.service.getMessage(sent.messageId).status, "read")

    const inbox = path.join(mailboxDir, "inbox", B.nodeId)
    const symlinkEntry = path.join(inbox, "001-evil.sac")
    symlinkSync(targetSecret, symlinkEntry)
    const oversizedEntry = path.join(inbox, "002-huge.sac")
    writeFileSync(oversizedEntry, Buffer.alloc(8192, 0x41))

    const result = B.service.syncInbox()
    assert.equal(result.processed.length, 0)
    assert.equal(result.rejectedFiles.length, 2)
    assert.ok(result.rejectedFiles.some((entry) => entry.file === "001-evil.sac"))
    assert.ok(result.rejectedFiles.some((entry) => entry.file === "002-huge.sac"))
    assert.equal(existsSync(symlinkEntry), false, "symlink entry must be removed rather than archived")
    assert.equal(existsSync(oversizedEntry), false, "oversized entry must be removed rather than quarantined")
    assert.equal(readFileSync(targetSecret, "utf8"), secretBytes, "symlink target must remain untouched")
    assert.equal(existsSync(path.join(mailboxDir, "quarantine", B.nodeId)), false)
    assert.equal(existsSync(path.join(mailboxDir, "processed", B.nodeId)), true)
    assert.equal(lstatSync(targetSecret).isFile(), true)
  } finally {
    A.store.close()
    B.store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("authorization defaults never grant dangerous auto.receive capability implicitly", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stayalive-security-auto-deny-"))
  const mailboxDir = path.join(dir, "mailbox")
  const A = memoryNode("deny-a", mailboxDir)
  const B = memoryNode("deny-b", mailboxDir)
  try {
    const invite = A.service.createInvite({
      mode: "collab",
      requestedCapabilities: ["message.send", "auto.receive"],
      offeredCapabilities: ["message.send", "auto.receive"],
    })
    const pending = B.service.acceptInvite(invite.token)
    const auth = B.service.authorizeInvite(pending.inviteId, { approve: true })
    const linkA = A.service.completeInvite(auth.responseToken)
    assert.equal(A.service.hasAutoReceiveLinks(), false)
    assert.equal(B.service.hasAutoReceiveLinks(), false)
    const linkView = A.service.listLinks().find((link) => link.linkId === linkA.linkId)
    assert.deepEqual(linkView?.canCall, ["message.send"])
    assert.deepEqual(linkView?.canBeCalled, ["message.send"])
    const sent = A.service.sendMessage({ linkId: linkA.linkId, type: "message", payload: { text: "manual only" } })
    assert.equal(B.service.syncInbox().processed.length, 1)
    assert.deepEqual(B.service.claimAutoDeliveries(), [])
    assert.equal(
      B.service.listMessages({ status: "pending", limit: 10 }).some((message) => message.messageId === sent.messageId),
      true,
      "authorized link message remains pending until explicit manual read/get without auto.receive",
    )
    assert.equal(B.service.getMessage(sent.messageId).status, "read")
  } finally {
    A.store.close()
    B.store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("expired incoming authorization persists expired state and invalidates failed-transaction cache", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stayalive-security-expiry-"))
  const mailboxDir = path.join(dir, "mailbox")
  const dbA = path.join(dir, "exp-a.db")
  const dbB = path.join(dir, "exp-b.db")
  const clock = { value: Date.now() }
  const A = fileNode(dbA, "expiry-a", mailboxDir, () => clock.value)
  const B = fileNode(dbB, "expiry-b", mailboxDir, () => clock.value)
  try {
    const invite = A.service.createInvite({
      mode: "collab",
      requestedCapabilities: ["message.send"],
      offeredCapabilities: ["message.send"],
      expiresInMs: 60_000,
    })
    const pending = B.service.acceptInvite(invite.token)
    clock.value += 61_000
    assert.throws(
      () => B.service.authorizeInvite(pending.inviteId, { approve: true }),
      (error: unknown) => error instanceof CollabError && /expired/.test(error.message),
    )
    const storedInvite = B.service.listInvites().find((entry) => entry.inviteId === pending.inviteId)
    assert.equal(storedInvite?.status, "expired", "expiry must be committed before throwing")
    const rawB = B.store.getMeta("collab.state.v1") ?? ""
    assert.match(rawB, /"status":"expired"/)
  } finally {
    A.store.close()
    B.store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("SQLite file URI hardening rejects authority/fragment/malformed URIs instead of validating the wrong path", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stayalive-security-baduri-"))
  const dbFile = path.join(dir, "baduri.db")
  const badUris = [
    `file://localhost${dbFile}?mode=rwc`,
    `file:${encodeURI(dbFile)}#fragment`,
    `file:/tmp/stayalive_bad_percent_%ZZ.db`,
  ]
  try {
    for (const badUri of badUris) {
      assert.throws(
        () => {
          const store = new MemoryStore(badUri)
          try {
            store.stats()
          } finally {
            try {
              store.close()
            } catch {}
          }
        },
        (error: unknown) =>
          error instanceof StorageSecurityError || (error instanceof Error && /rejected|percent encoding/.test(error.message)),
        `bad URI must fail closed: ${badUri}`,
      )
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("plain filesystem paths containing mode=memory remain persistent hardened databases with sidecar keys", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stayalive-security-mode-substring-"))
  const subDir = path.join(dir, "mode=memory-store")
  const dbFile = path.join(subDir, "persistent.db")
  const mailboxDir = path.join(subDir, "mailbox")
  mkdirSync(subDir)
  writeFileSync(dbFile, Buffer.alloc(0), { mode: 0o644 })
  chmodSync(dbFile, 0o644)
  let node: ReturnType<typeof fileNode> | undefined
  try {
    node = fileNode(dbFile, "mode-substring-node", mailboxDir)
    assert.equal(statSync(dbFile).mode & 0o777, 0o600)
    assert.equal(existsSync(`${dbFile}.stayalive-key`), true, "persistent path must use durable sidecar key")
    assert.match(node.store.getMeta("collab.state.v1") ?? "", /enc:v1:/)
  } finally {
    node?.store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("relative mailbox directories work safely with per-segment symlink validation", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stayalive-security-relmailbox-"))
  const mailboxAbs = path.join(dir, "mailbox")
  const relativeMailbox = path.relative(process.cwd(), mailboxAbs)
  const A = memoryNode("rel-a", relativeMailbox)
  const B = memoryNode("rel-b", relativeMailbox)
  try {
    const invite = A.service.createInvite({ mode: "collab", requestedCapabilities: ["message.send"], offeredCapabilities: ["message.send"] })
    const pending = B.service.acceptInvite(invite.token)
    const auth = B.service.authorizeInvite(pending.inviteId, { approve: true })
    const link = A.service.completeInvite(auth.responseToken)
    const sent = A.service.sendMessage({ linkId: link.linkId, type: "message", payload: { text: "relative mailbox works" } })
    assert.equal(sent.transport, "mailbox")
    assert.equal(B.service.syncInbox().processed.length, 1)
    assert.deepEqual(B.service.getMessage(sent.messageId).payload, { text: "relative mailbox works" })
    assert.equal(existsSync(path.join(mailboxAbs, "processed", B.nodeId)), true)
  } finally {
    A.store.close()
    B.store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("SQLite database symlinks are rejected before open", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stayalive-security-dbsymlink-"))
  const targetDb = path.join(dir, "target.db")
  const linkDb = path.join(dir, "link.db")
  try {
    const target = new MemoryStore(targetDb)
    target.stats()
    target.close()
    symlinkSync(targetDb, linkDb)
    const linked = new MemoryStore(linkDb)
    assert.throws(
      () => linked.stats(),
      (error: unknown) =>
        error instanceof StorageSecurityError || (error instanceof Error && /regular|non-symlink/.test(error.message)),
    )
    try {
      linked.close()
    } catch {}
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


test("file-backed SQLite URI paths receive the same symlink/permission hardening as plain paths", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stayalive-security-fileuri-"))
  const dbFile = path.join(dir, "uri.db")
  writeFileSync(dbFile, Buffer.alloc(0), { mode: 0o644 })
  chmodSync(dbFile, 0o644)
  const uri = `file:${encodeURI(dbFile)}?mode=rwc`
  const store = new MemoryStore(uri)
  try {
    store.stats()
    assert.equal(statSync(dbFile).mode & 0o777, 0o600, "file URI database must be forced owner-only")
    const walPath = `${dbFile}-wal`
    if (existsSync(walPath)) assert.equal(statSync(walPath).mode & 0o077, 0)
    const shmPath = `${dbFile}-shm`
    if (existsSync(shmPath)) assert.equal(statSync(shmPath).mode & 0o077, 0)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("symlinked mailbox archive intermediate cannot redirect quarantine writes outside mailbox root", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stayalive-security-mailbox-linkdir-"))
  const mailboxDir = path.join(dir, "mailbox")
  const outside = path.join(dir, "outside-target")
  const B = memoryNode("linkdir-b", mailboxDir)
  try {
    mkdirSync(outside)
    mkdirSync(mailboxDir, { recursive: true })
    symlinkSync(outside, path.join(mailboxDir, "quarantine"))
    const inboxDir = path.join(mailboxDir, "inbox", B.nodeId)
    mkdirSync(inboxDir, { recursive: true })
    const corruptFile = path.join(inboxDir, "000-corrupt.sac")
    writeFileSync(corruptFile, "not-an-envelope")
    const result = B.service.syncInbox()
    assert.equal(result.processed.length, 0)
    assert.equal(result.rejectedFiles.length, 1)
    assert.deepEqual(readdirSyncSafe(outside), [], "archive symlink target must remain empty")
    assert.equal(existsSync(corruptFile), true, "corrupt file stays in inbox if safe quarantine redirect is unavailable")
  } finally {
    B.store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

function readdirSyncSafe(dirPath: string): string[] {
  try {
    return readdirSync(dirPath)
  } catch {
    return []
  }
}

test(
  "transient mailbox read permission errors retain legitimate queued files for retry",
  { skip: typeof process.getuid === "function" && process.getuid() === 0 },
  (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "stayalive-security-transient-read-"))
    const mailboxDir = path.join(dir, "mailbox")
    const B = memoryNode("transient-b", mailboxDir)
    try {
      const inboxDir = path.join(mailboxDir, "inbox", B.nodeId)
      mkdirSync(inboxDir, { recursive: true })
      const queuedFile = path.join(inboxDir, "000-unreadable.sac")
      writeFileSync(queuedFile, "legitimate-but-unreadable-for-now")
      chmodSync(queuedFile, 0o000)
      let modeEnforced = false
      try {
        readFileSync(queuedFile)
      } catch {
        modeEnforced = true
      }
      if (!modeEnforced) {
        t.skip("filesystem ACL does not deny owner read for mode000; cannot simulate EACCES reliably")
        return
      }
      const result = B.service.syncInbox()
      assert.equal(result.processed.length, 0)
      assert.equal(result.rejectedFiles.length, 0)
      assert.equal(existsSync(queuedFile), true, "transient open failure must not delete queued mail")
      chmodSync(queuedFile, 0o600)
    } finally {
      try {
        chmodSync(path.join(mailboxDir, "inbox", B.nodeId, "000-unreadable.sac"), 0o600)
      } catch {}
      B.store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)


test("large encrypted collaboration fields compress at rest and unchanged ciphertext is reused incrementally", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stayalive-security-compress-cache-"))
  const dbA = path.join(dir, "compress-a.db")
  const dbB = path.join(dir, "compress-b.db")
  const mailboxDir = path.join(dir, "mailbox")
  let A: ReturnType<typeof fileNode> | undefined
  let B: ReturnType<typeof fileNode> | undefined
  let reopened: ReturnType<typeof fileNode> | undefined
  try {
    A = fileNode(dbA, "compress-a", mailboxDir)
    B = fileNode(dbB, "compress-b", mailboxDir)
    const invite = A.service.createInvite({ mode: "collab", requestedCapabilities: ["message.send"], offeredCapabilities: ["message.send"] })
    const pending = B.service.acceptInvite(invite.token)
    const auth = B.service.authorizeInvite(pending.inviteId, { approve: true })
    const link = A.service.completeInvite(auth.responseToken)
    const bigPayload = "COMPRESSION_EVIDENCE_BLOCK_0123456789".repeat(180)
    assert.ok(bigPayload.length > 6000)
    const sentBig = A.service.sendMessage({ linkId: link.linkId, type: "message", payload: { text: bigPayload } })
    assert.equal(B.service.syncInbox().processed.length, 1)
    assert.deepEqual(B.service.getMessage(sentBig.messageId).payload, { text: bigPayload })

    const rawAfterRead = B.store.getMeta("collab.state.v1") ?? ""
    const normalizedRowsBefore = B.store.collabMessagesLoad()
    const storedBigBefore = String(
      normalizedRowsBefore.find((row) => row.id === sentBig.messageId)?.payloadText ?? "",
    )
    assert.equal(storedBigBefore.startsWith("enc:v2:"), true, "large repetitive payload should use authenticated compressed v2 field")
    assert.ok(!rawAfterRead.includes("COMPRESSION_EVIDENCE_BLOCK") && !storedBigBefore.includes("COMPRESSION_EVIDENCE_BLOCK"), "payload plaintext must stay encrypted")
    assert.ok(storedBigBefore.length < bigPayload.length, "compressed encrypted row should be smaller than raw repetitive payload")
    const parsedBefore = JSON.parse(rawAfterRead) as Record<string, any>
    const identityBefore = String(parsedBefore.identity.signingPrivate)

    const sentSmall = A.service.sendMessage({ linkId: link.linkId, type: "message", payload: { text: "second save unchanged big payload" } })
    assert.equal(B.service.syncInbox().processed.length, 1)
    const rawAfterSecondSave = B.store.getMeta("collab.state.v1") ?? ""
    const parsedAfter = JSON.parse(rawAfterSecondSave) as Record<string, any>
    const normalizedRowsAfter = B.store.collabMessagesLoad()
    assert.equal(
      normalizedRowsAfter.find((row) => row.id === sentBig.messageId)?.payloadText,
      storedBigBefore,
      "unchanged message ciphertext must be reused instead of re-encrypted with a fresh IV on every row update",
    )
    assert.equal(
      parsedAfter.identity.signingPrivate,
      identityBefore,
      "unchanged identity private-key ciphertext must also be reused across saves",
    )
    assert.equal(
      normalizedRowsAfter.find((row) => row.id === sentBig.messageId)?.payloadText.startsWith("enc:v2:"),
      true,
    )
    assert.ok(
      normalizedRowsAfter.some((row) => row.id === sentSmall.messageId && row.payloadText.startsWith("enc:v1:")),
      "new message must still be persisted alongside reused ciphertext",
    )
    assert.equal(
      parsedAfter.messageRevision,
      parsedBefore.messageRevision + 1,
      "normalized message-table writes must advance revision so other processes reload status/message updates",
    )

    B.store.close()
    B = undefined
    reopened = fileNode(dbB, "compress-b-reopen", mailboxDir)
    assert.deepEqual(reopened.service.getMessage(sentBig.messageId).payload, { text: bigPayload })
    assert.ok(reopened.service.listMessages({ limit: 10 }).some((message) => message.messageId === sentSmall.messageId))
    reopened.store.close()
    reopened = undefined
  } finally {
    reopened?.store.close()
    try {
      A?.store.close()
      B?.store.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})


test("legacy blob collaboration messages migrate atomically into normalized table and remain decryptable", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stayalive-security-legacy-migrate-"))
  const dbA = path.join(dir, "legacy-a.db")
  const dbB = path.join(dir, "legacy-b.db")
  const mailboxDir = path.join(dir, "mailbox")
  let A: ReturnType<typeof fileNode> | undefined
  let B: ReturnType<typeof fileNode> | undefined
  let reopened: ReturnType<typeof fileNode> | undefined
  try {
    A = fileNode(dbA, "legacy-a", mailboxDir)
    B = fileNode(dbB, "legacy-b", mailboxDir)
    const invite = A.service.createInvite({ mode: "collab", requestedCapabilities: ["message.send"], offeredCapabilities: ["message.send"] })
    const pending = B.service.acceptInvite(invite.token)
    const auth = B.service.authorizeInvite(pending.inviteId, { approve: true })
    const link = A.service.completeInvite(auth.responseToken)
    const secretText = "LEGACY_BLOB_MESSAGE_MIGRATION_9173"
    const sent = A.service.sendMessage({ linkId: link.linkId, type: "message", payload: { text: secretText } })
    assert.equal(B.service.syncInbox().processed.length, 1)
    assert.deepEqual(B.service.getMessage(sent.messageId).payload, { text: secretText })
    const normalizedRows = B.store.collabMessagesLoad()
    assert.equal(normalizedRows.length, 1)
    const rawMeta = JSON.parse(B.store.getMeta("collab.state.v1") ?? "{}") as Record<string, any>
    rawMeta.messages = normalizedRows.map((row) => ({
      id: row.id,
      linkId: row.linkId,
      peerNodeId: row.peerNodeId,
      direction: row.direction,
      seq: row.seq,
      type: row.type,
      payloadText: row.payloadText,
      sentAt: row.sentAt,
      receivedAt: row.receivedAt,
      status: row.status,
      note: row.note,
      threadId: row.threadId,
      replyTo: row.replyTo,
      ...(row.autoDeliveryPending ? { autoDeliveryPending: true } : {}),
    }))
    delete rawMeta.messageRevision
    B.store.close()
    B = undefined
    const raw = new DatabaseSync(dbB)
    try {
      raw.prepare("UPDATE meta SET value = ? WHERE key = 'collab.state.v1'").run(JSON.stringify(rawMeta))
      raw.prepare("DELETE FROM meta WHERE key = 'collab.messages.normalized.v1'").run()
      raw.exec("DELETE FROM collab_messages")
    } finally {
      raw.close()
    }
    reopened = fileNode(dbB, "legacy-b-legacy-read", mailboxDir)
    assert.deepEqual(reopened.service.getMessage(sent.messageId, "processed", "legacy migration trigger").payload, { text: secretText })
    assert.equal(reopened.service.listMessages({ limit: 10 }).length, 1)
    reopened.store.close()
    reopened = undefined
    const migratedRows = new MemoryStore(dbB)
    assert.equal(migratedRows.collabMessagesLoad().length, 1)
    assert.equal(migratedRows.collabMessagesLoad()[0].payloadText.startsWith("enc:"), true)
    assert.equal(migratedRows.getMeta("collab.messages.normalized.v1"), "1")
    const migratedMeta = JSON.parse(migratedRows.getMeta("collab.state.v1") ?? "{}") as Record<string, any>
    assert.deepEqual(migratedMeta.messages, [], "normalized state blob must no longer duplicate message history")
    migratedRows.close()
    reopened = fileNode(dbB, "legacy-b-final", mailboxDir)
    assert.deepEqual(reopened.service.getMessage(sent.messageId).payload, { text: secretText })
  } finally {
    reopened?.store.close()
    try {
      A?.store.close()
      B?.store.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test("normalized message table advances revision so another process reloads status changes", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stayalive-security-revision-reload-"))
  const dbA = path.join(dir, "rev-a.db")
  const dbB = path.join(dir, "rev-b.db")
  const mailboxDir = path.join(dir, "mailbox")
  let A: ReturnType<typeof fileNode> | undefined
  let B: ReturnType<typeof fileNode> | undefined
  let observerStore: MemoryStore | undefined
  try {
    A = fileNode(dbA, "rev-a", mailboxDir)
    B = fileNode(dbB, "rev-b", mailboxDir)
    const invite = A.service.createInvite({ mode: "collab", requestedCapabilities: ["message.send"], offeredCapabilities: ["message.send"] })
    const pending = B.service.acceptInvite(invite.token)
    const auth = B.service.authorizeInvite(pending.inviteId, { approve: true })
    const link = A.service.completeInvite(auth.responseToken)
    const sent = A.service.sendMessage({ linkId: link.linkId, type: "message", payload: { text: "pending before observer reads" } })
    assert.equal(B.service.syncInbox().processed.length, 1)
    observerStore = new MemoryStore(dbB)
    const observer = new CollabService({
      store: observerStore,
      nodeName: "observer",
      mailboxDir,
      maxDepth: 4,
      maxMessages: 60,
      maxLinks: 20,
      inviteTtlMs: 60_000,
      maxEnvelopeChars: 65536,
    })
    assert.equal(observer.listMessages({ status: "pending", limit: 10 }).some((message) => message.messageId === sent.messageId), true)
    assert.equal(B.service.getMessage(sent.messageId).status, "read")
    assert.equal(
      observer.listMessages({ status: "read", limit: 10 }).some((message) => message.messageId === sent.messageId),
      true,
      "observer must reload normalized message row changes after revision advance",
    )
    assert.equal(
      observer.listMessages({ status: "pending", limit: 10 }).some((message) => message.messageId === sent.messageId),
      false,
    )
  } finally {
    try {
      observerStore?.close()
      A?.store.close()
      B?.store.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})
