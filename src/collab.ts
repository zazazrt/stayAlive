import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from "node:crypto"
import { existsSync, lstatSync, opendirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { hostname } from "node:os"
import path from "node:path"
import type { CollabMessageStorageChanges, CollabMessageStorageRow } from "./store.ts"
import { summarizeCollabThreads, type CollabThreadDigestResult } from "./collab-summary.ts"
import {
  AtRestSecrets,
  ensurePrivateDirectory,
  ensurePrivateSubdirectory,
  hardenSqliteSidecars,
  readRegularFileNoFollow,
  removeUnsafeMailboxEntry,
  StorageSecurityError,
  TransientMailboxReadError,
  UnsafeMailboxEntryError,
} from "./storage-security.ts"

const COLLAB_META_KEY = "collab.state.v1"
const COLLAB_MESSAGES_META_KEY = "collab.messages.normalized.v1"
const COLLAB_STATE_VERSION = 1
const TOKEN_PREFIX = "sac1."
const ENVELOPE_TOKEN_PREFIX = "sae1."
const TOKEN_DOMAIN = "stayAlive-collab-token-v1"
const ENVELOPE_DOMAIN = "stayAlive-collab-envelope-v1"
const ENVELOPE_ENCRYPTION_V2 = "x25519-hkdf-transcript-aes256gcm-v2"
const ENVELOPE_KDF_SALT_V2 = "stayAlive-collab-envelope-kdf-salt-v2"
const MAX_MAILBOX_ARCHIVED_FILES = 500
const MAX_MAILBOX_SCAN_ENTRIES = 5000
const MAX_TOKEN_CHARS = 65536
const MAX_ENVELOPE_PLAINTEXT_RATIO = 0.55
const MAX_SEQ_WINDOW = 1024
const MAX_NAME_CHARS = 80
const MAX_INVITE_RECORDS = 500
const MAX_INVITES_LISTED = 10
const MAX_CAPS_PER_LIST = 16
const MAX_CAPABILITY_LIST_CHARS = 512
const LIB_VERSION = "stayAlive-collab-v1"
const COLLAB_IDENTITY_SIGNING_CONTEXT = "collab.identity.signingPrivate"
const COLLAB_IDENTITY_ENCRYPTION_CONTEXT = "collab.identity.encryptionPrivate"
function collabMessagePayloadContext(messageId: string, linkId: string): string {
  return `collab.message.payload:${messageId}:${linkId}`
}

export const COLLAB_CAPABILITY_CATALOG = [
  "message.send",
  "status.read",
  "status.share",
  "task.assign",
  "task.report",
  "memory.read",
  "memory.share",
  "auto.receive",
] as const
export type CollabCapability = (typeof COLLAB_CAPABILITY_CATALOG)[number]

export const COLLAB_MESSAGE_TYPES = [
  "message",
  "status_request",
  "status_report",
  "task_assign",
  "task_report",
  "memory_request",
  "memory_share",
] as const
export type CollabMessageType = (typeof COLLAB_MESSAGE_TYPES)[number]
export const COLLAB_MESSAGE_TYPE_CAPABILITY: Record<CollabMessageType, CollabCapability> = {
  message: "message.send",
  status_request: "status.read",
  status_report: "status.share",
  task_assign: "task.assign",
  task_report: "task.report",
  memory_request: "memory.read",
  memory_share: "memory.share",
}

export type CollabMode = "collab" | "management"
export type CollabManagementRole = "parent" | "child"
export type CollabLinkRole = "peer" | "parent" | "child"
export type CollabMessageStatus = "sent" | "pending" | "read" | "processed" | "rejected"

export interface CollabNodePublicInfo {
  readonly nodeId: string
  readonly name: string
  readonly signingPublic: string
  readonly encryptionPublic: string
}

interface CollabIdentityRecord extends CollabNodePublicInfo {
  readonly signingPrivate: string
  readonly encryptionPrivate: string
  readonly createdAt: number
}

interface CollabInviteRecord {
  readonly id: string
  readonly direction: "outgoing" | "incoming"
  status: "awaiting_response" | "awaiting_local_authorization" | "authorized" | "completed" | "rejected" | "expired"
  readonly mode: CollabMode
  readonly managementRole?: CollabManagementRole
  readonly requestedDepth?: number
  readonly targetNodeId?: string
  readonly requestedCapabilities: readonly CollabCapability[]
  readonly offeredCapabilities: readonly CollabCapability[]
  readonly tokenHash: string
  readonly initiator?: CollabNodePublicInfo
  readonly initiatorAncestorIds?: readonly string[]
  responder?: CollabNodePublicInfo | null
  readonly createdAt: number
  readonly expiresAt: number
  updatedAt: number
  reason?: string | null
  linkId?: string | null
  grantedRequestedCapabilities?: readonly CollabCapability[]
  grantedOfferedCapabilities?: readonly CollabCapability[]
  grantedDepth?: number | null
}

interface CollabLinkRecord {
  readonly id: string
  readonly inviteId: string
  readonly mode: CollabMode
  readonly localRole: CollabLinkRole
  readonly peer: CollabNodePublicInfo
  readonly localAncestorIds: readonly string[]
  readonly canCall: readonly CollabCapability[]
  readonly canBeCalled: readonly CollabCapability[]
  readonly delegationDepth: number | null
  status: "active" | "revoked"
  readonly createdAt: number
  readonly activatedAt: number
  revokedAt?: number | null
  revokedReason?: string | null
  outboundSeq: number
  inboundHighestSeq: number
  inboundSeenSeqs: number[]
  autoDeliveryTimes?: number[]
}

interface CollabMessageRecord {
  readonly id: string
  readonly linkId: string
  readonly peerNodeId: string
  readonly direction: "outbound" | "inbound"
  readonly seq: number
  readonly type: CollabMessageType
  readonly payloadText: string
  readonly sentAt: number
  readonly receivedAt?: number | null
  status: CollabMessageStatus
  note?: string | null
  readonly threadId?: string | null
  readonly replyTo?: string | null
  autoDeliveryPending?: boolean
}

interface CollabAcceptedTaskRecord {
  readonly messageId: string
  readonly linkId: string
  readonly peerNodeId: string
  readonly taskKey: string
  readonly taskMemoryId?: number | null
  readonly title: string
  readonly acceptedAt: number
}

interface CollabState {
  version: number
  identity?: CollabIdentityRecord
  invites: CollabInviteRecord[]
  links: CollabLinkRecord[]
  messages: CollabMessageRecord[]
  acceptedTasks?: CollabAcceptedTaskRecord[]
  messageRevision?: number
}

export interface CollabAcceptedTaskView {
  readonly messageId: string
  readonly linkId: string
  readonly peerNodeId: string
  readonly taskKey: string
  readonly taskMemoryId?: number | null
  readonly title: string
  readonly acceptedAt: number
}

interface SignedInvitePayload {
  protocol: typeof LIB_VERSION
  tokenType: "invite"
  inviteId: string
  initiator: CollabNodePublicInfo
  initiatorAncestorIds: string[]
  mode: CollabMode
  managementRole?: CollabManagementRole
  requestedDepth?: number
  targetNodeId?: string
  requestedCapabilities: CollabCapability[]
  offeredCapabilities: CollabCapability[]
  createdAt: number
  expiresAt: number
  nonce: string
}

interface SignedResponsePayload {
  protocol: typeof LIB_VERSION
  tokenType: "response"
  inviteId: string
  inviteTokenHash: string
  responder: CollabNodePublicInfo
  responderAncestorIds: string[]
  approvedRequestedCapabilities: CollabCapability[]
  approvedOfferedCapabilities: CollabCapability[]
  grantedDepth?: number
  respondedAt: number
  expiresAt: number
  nonce: string
}

interface CollabEnvelope {
  readonly enc?: typeof ENVELOPE_ENCRYPTION_V2
  v: typeof LIB_VERSION
  id: string
  sender: string
  recipient: string
  linkId: string
  seq: number
  sentAt: number
  ephemeralPublic: string
  nonce: string
  ciphertext: string
  tag: string
  signature: string
}

export interface CollabServiceOptions {
  readonly store: {
    readonly path: string
    getMeta(key: string): string | undefined
    setMeta(key: string, value: string): void
    withTransaction?: <T>(fn: () => T) => T
    collabMessagesLoad?: () => CollabMessageStorageRow[]
    collabMessagesReplaceAll?: (rows: readonly CollabMessageStorageRow[]) => void
    collabMessagesApply?: (changes: CollabMessageStorageChanges) => void
  }
  readonly nodeName?: string
  readonly mailboxDir?: string
  readonly maxDepth: number
  readonly maxMessages: number
  readonly maxLinks: number
  readonly inviteTtlMs: number
  readonly maxEnvelopeChars: number
  readonly now?: () => number
}

export interface CollabInviteCreateInput {
  readonly mode: CollabMode
  readonly managementRole?: CollabManagementRole
  readonly requestedCapabilities?: readonly string[]
  readonly offeredCapabilities?: readonly string[]
  readonly delegationDepth?: number
  readonly expiresInMs?: number
  readonly targetNodeId?: string
}

export interface CollabInviteView {
  readonly inviteId: string
  readonly direction?: "outgoing" | "incoming"
  readonly status?: string
  readonly mode?: CollabMode
  readonly managementRole?: CollabManagementRole
  readonly requestedDepth?: number
  readonly grantedDepth?: number | null
  readonly targetNodeId?: string | null
  readonly requestedCapabilities?: readonly CollabCapability[]
  readonly offeredCapabilities?: readonly CollabCapability[]
  readonly initiator?: CollabNodePublicInfo | null
  readonly peer?: CollabNodePublicInfo | null
  readonly expiresAt?: number
  readonly reason?: string | null
  readonly linkId?: string | null
}

export interface CollabLinkView {
  readonly linkId: string
  readonly inviteId: string
  readonly mode: CollabMode
  readonly localRole: CollabLinkRole
  readonly peer: CollabNodePublicInfo
  readonly canCall: readonly CollabCapability[]
  readonly canBeCalled: readonly CollabCapability[]
  readonly delegationDepth: number | null
  readonly status: "active" | "revoked"
  readonly createdAt: number
  readonly activatedAt: number
  readonly revokedAt?: number | null
  readonly revokedReason?: string | null
  readonly outboundSeq: number
  readonly inboundHighestSeq: number
}

export interface CollabMessageView {
  readonly messageId: string
  readonly linkId: string
  readonly peerNodeId: string
  readonly direction: "outbound" | "inbound"
  readonly seq: number
  readonly type: CollabMessageType
  readonly status: CollabMessageStatus
  readonly sentAt: number
  readonly receivedAt?: number | null
  readonly note?: string | null
  readonly threadId?: string | null
  readonly replyTo?: string | null
  readonly payloadPreview?: string
  readonly payload?: Record<string, unknown>
}

export interface CollabSendResult {
  readonly messageId: string
  readonly linkId: string
  readonly peerNodeId: string
  readonly seq: number
  readonly type: CollabMessageType
  readonly transport: "mailbox" | "token"
  readonly mailboxPath?: string
  readonly envelopeToken?: string
  readonly deliveryError?: string
  readonly threadId?: string | null
  readonly replyTo?: string | null
}

export interface CollabSyncResult {
  readonly processed: readonly CollabMessageView[]
  readonly rejectedFiles: readonly { readonly file: string; readonly reason: string }[]
  readonly remainingFiles: number
}

export class CollabError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CollabError"
  }
}

export function collabPreview(text: string | null | undefined, limit: number): string {
  const raw = text ?? ""
  const safeLimit = Math.max(1, Math.floor(limit))
  const scanLimit = Math.max(safeLimit * 4 + 256, 512)
  const source = raw.length > scanLimit ? raw.slice(0, scanLimit) : raw
  const clean = source.replace(/\s+/g, " ").trim()
  if (clean.length <= safeLimit) return clean
  return `${clean.slice(0, Math.max(0, safeLimit - 3)).trimEnd()}...`
}

function randomId(prefix: string): string {
  return `${prefix}_${randomBytes(15).toString("base64url")}`
}

function deriveLinkId(inviteId: string, inviteTokenHash: string): string {
  return `link_${sha256Base64Url(`stayAlive-link-v1:${inviteId}:${inviteTokenHash}`).slice(0, 22)}`
}

function sha256Base64Url(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("base64url")
}

function encodeBase64Url(buffer: Buffer): string {
  return buffer.toString("base64url")
}

function decodeBase64Url(value: unknown, maxBytes: number, label: string): Buffer {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maxBytes * 2 ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) {
    throw new CollabError(`invalid ${label}`)
  }
  const buffer = Buffer.from(value, "base64url")
  if (buffer.length === 0 || buffer.length > maxBytes || encodeBase64Url(buffer) !== value) {
    throw new CollabError(`invalid ${label}`)
  }
  return buffer
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  const parts: string[] = []
  for (const key of keys) {
    const item = record[key]
    if (item === undefined) continue
    parts.push(`${JSON.stringify(key)}:${stableStringify(item)}`)
  }
  return `{${parts.join(",")}}`
}

function normalizeNodeName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : ""
  return collabPreview(name || hostname() || "stayAlive-node", MAX_NAME_CHARS)
}

function exportPublicKey(key: KeyObject): string {
  return encodeBase64Url(key.export({ type: "spki", format: "der" }) as Buffer)
}

function exportPrivateKey(key: KeyObject): string {
  return encodeBase64Url(key.export({ type: "pkcs8", format: "der" }) as Buffer)
}

function parsePublicKey(value: string, type: "ed25519" | "x25519", label: string): KeyObject {
  let key: KeyObject
  try {
    key = createPublicKey({ key: decodeBase64Url(value, 256, label), format: "der", type: "spki" })
  } catch {
    throw new CollabError(`invalid ${label}`)
  }
  if (key.asymmetricKeyType !== type) throw new CollabError(`invalid ${label}`)
  return key
}

function parsePrivateKey(value: string, type: "ed25519" | "x25519", label: string): KeyObject {
  let key: KeyObject
  try {
    key = createPrivateKey({ key: decodeBase64Url(value, 512, label), format: "der", type: "pkcs8" })
  } catch {
    throw new CollabError(`invalid ${label}`)
  }
  if (key.asymmetricKeyType !== type) throw new CollabError(`invalid ${label}`)
  return key
}

function deriveNodeId(signingPublic: string): string {
  const der = decodeBase64Url(signingPublic, 256, "signingPublic")
  return `node_${createHash("sha256").update("stayAlive-node-id-v1:").update(der).digest("base64url").slice(0, 22)}`
}

function validateNodeId(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^node_[A-Za-z0-9_-]{16,64}$/.test(value)) throw new CollabError(`invalid ${label}`)
  return value
}

function validateNodeInfo(raw: unknown, label: string): CollabNodePublicInfo {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new CollabError(`invalid ${label}`)
  const record = raw as Record<string, unknown>
  const nodeId = validateNodeId(record.nodeId, `${label}.nodeId`)
  const signingPublic = typeof record.signingPublic === "string" ? record.signingPublic : ""
  const encryptionPublic = typeof record.encryptionPublic === "string" ? record.encryptionPublic : ""
  parsePublicKey(signingPublic, "ed25519", `${label}.signingPublic`)
  parsePublicKey(encryptionPublic, "x25519", `${label}.encryptionPublic`)
  if (deriveNodeId(signingPublic) !== nodeId) throw new CollabError(`${label} nodeId does not match signing key`)
  return {
    nodeId,
    name: normalizeNodeName(record.name),
    signingPublic,
    encryptionPublic,
  }
}

function normalizeCapabilityList(
  raw: unknown,
  fallback?: readonly CollabCapability[],
  label = "capabilities",
): CollabCapability[] {
  if (raw === undefined && fallback !== undefined) return [...new Set(fallback)].sort()
  if (!Array.isArray(raw)) throw new CollabError(`${label} must be an array`)
  if (raw.length > MAX_CAPS_PER_LIST) throw new CollabError(`${label} has too many entries`)
  const values: CollabCapability[] = []
  for (const item of raw) {
    if (typeof item !== "string") throw new CollabError(`${label} entries must be strings`)
    const value = item.trim().toLowerCase()
    if (!COLLAB_CAPABILITY_CATALOG.includes(value as CollabCapability)) {
      throw new CollabError(`unknown capability: ${value}`)
    }
    if (!values.includes(value as CollabCapability)) values.push(value as CollabCapability)
  }
  if (JSON.stringify(values).length > MAX_CAPABILITY_LIST_CHARS) throw new CollabError(`${label} too large`)
  values.sort()
  return values
}

function normalizeAncestorIds(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw) || raw.length > 64) throw new CollabError("invalid ancestor node list")
  const values = raw.map((item) => validateNodeId(item, "ancestorNodeId"))
  return [...new Set(values)]
}

function signText(text: string, privateKeyB64: string): Buffer {
  const privateKey = parsePrivateKey(privateKeyB64, "ed25519", "signingPrivate")
  return sign(null, Buffer.from(text), privateKey)
}

function verifyTextSignature(text: string, signature: unknown, publicKeyB64: string): boolean {
  try {
    const sig = decodeBase64Url(signature, 256, "signature")
    const publicKey = parsePublicKey(publicKeyB64, "ed25519", "signingPublic")
    return verify(null, Buffer.from(text), publicKey, sig)
  } catch {
    return false
  }
}

function encodeSignedToken(payload: SignedInvitePayload | SignedResponsePayload, signingPrivate: string): string {
  const payloadText = stableStringify(payload)
  const signature = encodeBase64Url(signText(`${TOKEN_DOMAIN}\n${payloadText}`, signingPrivate))
  return `${TOKEN_PREFIX}${encodeBase64Url(Buffer.from(payloadText))}.${signature}`
}

function decodeSignedToken(token: unknown): SignedInvitePayload | SignedResponsePayload {
  if (typeof token !== "string" || token.length > MAX_TOKEN_CHARS || !token.startsWith(TOKEN_PREFIX)) {
    throw new CollabError("invalid authorization token format")
  }
  const body = token.slice(TOKEN_PREFIX.length)
  const dot = body.indexOf(".")
  if (dot <= 0 || dot !== body.lastIndexOf(".")) throw new CollabError("invalid authorization token format")
  const payloadB64 = body.slice(0, dot)
  const signature = body.slice(dot + 1)
  let raw: unknown
  try {
    raw = JSON.parse(decodeBase64Url(payloadB64, Math.floor((MAX_TOKEN_CHARS * 3) / 4), "token payload").toString("utf8"))
  } catch {
    throw new CollabError("invalid authorization token payload")
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new CollabError("invalid authorization token payload")
  const payload = raw as Record<string, unknown>
  if (payload.protocol !== LIB_VERSION) throw new CollabError("unsupported authorization token protocol")
  if (payload.tokenType !== "invite" && payload.tokenType !== "response") throw new CollabError("unsupported authorization token type")
  const signerRaw = payload.tokenType === "invite" ? payload.initiator : payload.responder
  const signer = validateNodeInfo(signerRaw, payload.tokenType === "invite" ? "initiator" : "responder")
  const payloadText = stableStringify(payload)
  if (!verifyTextSignature(`${TOKEN_DOMAIN}\n${payloadText}`, signature, signer.signingPublic)) {
    throw new CollabError("authorization token signature verification failed")
  }
  if (payload.tokenType === "invite") {
    const inviteId = typeof payload.inviteId === "string" ? payload.inviteId : ""
    if (!/^inv_[A-Za-z0-9_-]{12,64}$/.test(inviteId)) throw new CollabError("invalid inviteId")
    const mode = payload.mode === "collab" || payload.mode === "management" ? payload.mode : undefined
    if (!mode) throw new CollabError("invalid invite mode")
    const role =
      payload.managementRole === undefined
        ? undefined
        : payload.managementRole === "parent" || payload.managementRole === "child"
          ? payload.managementRole
          : undefined
    if (mode === "management" && !role) throw new CollabError("management invite requires managementRole")
    if (mode === "collab" && payload.managementRole !== undefined) throw new CollabError("collab invite must not have managementRole")
    let requestedDepth: number | undefined
    if (mode === "management") {
      requestedDepth = Number(payload.requestedDepth)
      if (!Number.isInteger(requestedDepth) || requestedDepth < 0 || requestedDepth > 64) {
        throw new CollabError("invalid requestedDepth")
      }
    } else if (payload.requestedDepth !== undefined) {
      throw new CollabError("collab invite must not request delegation depth")
    }
    const createdAt = Number(payload.createdAt)
    const expiresAt = Number(payload.expiresAt)
    if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt) || expiresAt <= createdAt) {
      throw new CollabError("invalid token timestamps")
    }
    if (expiresAt - createdAt > 604800000 + 60000) throw new CollabError("invite validity exceeds maximum")
    const targetNodeId =
      payload.targetNodeId === undefined || payload.targetNodeId === null
        ? undefined
        : validateNodeId(payload.targetNodeId, "targetNodeId")
    return {
      protocol: LIB_VERSION,
      tokenType: "invite",
      inviteId,
      initiator: signer,
      initiatorAncestorIds: normalizeAncestorIds(payload.initiatorAncestorIds),
      mode,
      managementRole: role,
      requestedDepth,
      targetNodeId,
      requestedCapabilities: normalizeCapabilityList(payload.requestedCapabilities, undefined, "requestedCapabilities"),
      offeredCapabilities: normalizeCapabilityList(payload.offeredCapabilities, undefined, "offeredCapabilities"),
      createdAt,
      expiresAt,
      nonce: typeof payload.nonce === "string" && payload.nonce.length <= 128 ? payload.nonce : "",
    }
  }
  const inviteId = typeof payload.inviteId === "string" ? payload.inviteId : ""
  const inviteTokenHash = typeof payload.inviteTokenHash === "string" ? payload.inviteTokenHash : ""
  if (!/^inv_[A-Za-z0-9_-]{12,64}$/.test(inviteId) || !/^[A-Za-z0-9_-]{20,128}$/.test(inviteTokenHash)) {
    throw new CollabError("invalid response invite reference")
  }
  const respondedAt = Number(payload.respondedAt)
  const expiresAt = Number(payload.expiresAt)
  if (!Number.isFinite(respondedAt) || !Number.isFinite(expiresAt) || expiresAt <= respondedAt) {
    throw new CollabError("invalid response timestamps")
  }
  let grantedDepth: number | undefined
  if (payload.grantedDepth !== undefined) {
    grantedDepth = Number(payload.grantedDepth)
    if (!Number.isInteger(grantedDepth) || grantedDepth < 0 || grantedDepth > 64) {
      throw new CollabError("invalid grantedDepth")
    }
  }
  return {
    protocol: LIB_VERSION,
    tokenType: "response",
    inviteId,
    inviteTokenHash,
    responder: signer,
    responderAncestorIds: normalizeAncestorIds(payload.responderAncestorIds),
    approvedRequestedCapabilities: normalizeCapabilityList(
      payload.approvedRequestedCapabilities,
      undefined,
      "approvedRequestedCapabilities",
    ),
    approvedOfferedCapabilities: normalizeCapabilityList(payload.approvedOfferedCapabilities, undefined, "approvedOfferedCapabilities"),
    grantedDepth,
    respondedAt,
    expiresAt,
    nonce: typeof payload.nonce === "string" && payload.nonce.length <= 128 ? payload.nonce : "",
  }
}

function envelopeAad(envelope: CollabEnvelope): Buffer {
  return Buffer.from(
    stableStringify({
      ...(envelope.enc ? { enc: envelope.enc } : {}),
      v: envelope.v,
      id: envelope.id,
      sender: envelope.sender,
      recipient: envelope.recipient,
      linkId: envelope.linkId,
      seq: envelope.seq,
      sentAt: envelope.sentAt,
      ephemeralPublic: envelope.ephemeralPublic,
      nonce: envelope.nonce,
    }),
  )
}

function envelopeSignInput(envelope: CollabEnvelope): string {
  return `${ENVELOPE_DOMAIN}\n${stableStringify({
    ...(envelope.enc ? { enc: envelope.enc } : {}),
    v: envelope.v,
    id: envelope.id,
    sender: envelope.sender,
    recipient: envelope.recipient,
    linkId: envelope.linkId,
    seq: envelope.seq,
    sentAt: envelope.sentAt,
    ephemeralPublic: envelope.ephemeralPublic,
    nonce: envelope.nonce,
    ciphertext: envelope.ciphertext,
    tag: envelope.tag,
  })}`
}

function encodeEnvelopeToken(envelope: CollabEnvelope): string {
  return `${ENVELOPE_TOKEN_PREFIX}${encodeBase64Url(Buffer.from(stableStringify(envelope)))}`
}

function assertNonZeroDhSecret(shared: Buffer, label: string): void {
  if (!Buffer.isBuffer(shared) || shared.length !== 32 || shared.every((byte) => byte === 0)) {
    throw new CollabError(`invalid ${label}: weak/zero Diffie-Hellman shared secret`)
  }
}

function deriveEnvelopeV2Material(input: {
  readonly shared: Buffer
  readonly senderEncryptionPublic: string
  readonly recipientEncryptionPublic: string
  readonly envelope: {
    readonly v: string
    readonly id: string
    readonly sender: string
    readonly recipient: string
    readonly linkId: string
    readonly seq: number
    readonly sentAt: number
    readonly ephemeralPublic: string
    readonly nonce: string
  }
}): { readonly key: Buffer; readonly iv: Buffer } {
  const { envelope } = input
  const transcript = stableStringify({
    protocol: envelope.v,
    encryption: ENVELOPE_ENCRYPTION_V2,
    sender: envelope.sender,
    recipient: envelope.recipient,
    senderEncryptionPublic: input.senderEncryptionPublic,
    recipientEncryptionPublic: input.recipientEncryptionPublic,
    linkId: envelope.linkId,
    messageId: envelope.id,
    seq: envelope.seq,
    sentAt: envelope.sentAt,
    ephemeralPublic: envelope.ephemeralPublic,
    nonceSeed: envelope.nonce,
  })
  const material = Buffer.from(
    hkdfSync(
      "sha256",
      input.shared,
      Buffer.from(ENVELOPE_KDF_SALT_V2),
      Buffer.from(`stayAlive-collab-envelope-kdf-v2\n${transcript}`),
      44,
    ),
  )
  return { key: material.subarray(0, 32), iv: material.subarray(32, 44) }
}

function identityPublicForToken(identity: CollabIdentityRecord): CollabNodePublicInfo {
  return {
    nodeId: identity.nodeId,
    name: normalizeNodeName(identity.name),
    signingPublic: identity.signingPublic,
    encryptionPublic: identity.encryptionPublic,
  }
}

export class CollabService {
  private state: CollabState | undefined
  private stateRaw: string | undefined
  private normalizedMessageStorage = false
  private persistedMessageIds = new Set<string>()
  private persistedMessageRows = new Map<string, CollabMessageStorageRow>()
  private readonly encryptedFieldCache = new Map<string, { readonly plaintext: string; readonly ciphertext: string }>()
  private readonly options: CollabServiceOptions
  private readonly now: () => number
  private readonly secrets: AtRestSecrets

  constructor(options: CollabServiceOptions) {
    this.options = options
    this.now = options.now ?? Date.now
    this.secrets = new AtRestSecrets(options.store.path ?? "", options.store)
    this.secureDatabaseFiles()
  }

  private invalidateStateCache(): void {
    this.state = undefined
    this.stateRaw = undefined
    this.normalizedMessageStorage = false
    this.persistedMessageIds.clear()
    this.persistedMessageRows.clear()
    this.encryptedFieldCache.clear()
  }

  private supportsNormalizedMessageStorage(): boolean {
    const store = this.options.store
    return typeof store.collabMessagesLoad === "function" &&
      typeof store.collabMessagesReplaceAll === "function" &&
      typeof store.collabMessagesApply === "function"
  }

  private sameStorageRow(a: CollabMessageStorageRow | undefined, b: CollabMessageStorageRow): boolean {
    return (
      a !== undefined &&
      a.linkId === b.linkId &&
      a.peerNodeId === b.peerNodeId &&
      a.direction === b.direction &&
      a.seq === b.seq &&
      a.type === b.type &&
      a.sentAt === b.sentAt &&
      a.payloadText === b.payloadText &&
      a.status === b.status &&
      a.note === b.note &&
      a.receivedAt === b.receivedAt &&
      a.threadId === b.threadId &&
      a.replyTo === b.replyTo &&
      a.autoDeliveryPending === b.autoDeliveryPending
    )
  }

  private messageToStorageRow(message: CollabMessageRecord): CollabMessageStorageRow {
    return {
      id: message.id,
      linkId: message.linkId,
      peerNodeId: message.peerNodeId,
      direction: message.direction,
      seq: message.seq,
      type: message.type,
      sentAt: message.sentAt,
      payloadText: this.encryptFieldCached(
        collabMessagePayloadContext(message.id, message.linkId),
        message.payloadText,
      ),
      status: message.status,
      note: message.note ?? null,
      receivedAt: message.receivedAt ?? null,
      threadId: message.threadId ?? null,
      replyTo: message.replyTo ?? null,
      autoDeliveryPending: Boolean(message.autoDeliveryPending),
    }
  }

  private recordFromNormalizedRow(row: CollabMessageStorageRow): CollabMessageRecord {
    const payloadContext = collabMessagePayloadContext(row.id, row.linkId)
    const payloadText = this.secrets.decryptString(row.payloadText, payloadContext)
    if (this.secrets.isEncrypted(row.payloadText)) {
      this.cacheEncryptedField(payloadContext, payloadText, row.payloadText)
    }
    const record: CollabMessageRecord = {
      id: row.id,
      linkId: row.linkId,
      peerNodeId: row.peerNodeId,
      direction: row.direction,
      seq: row.seq,
      type: row.type as CollabMessageType,
      payloadText,
      sentAt: row.sentAt,
      receivedAt: row.receivedAt ?? null,
      status: row.status as CollabMessageStatus,
      note: row.note ?? null,
      threadId: row.threadId ?? null,
      replyTo: row.replyTo ?? null,
    }
    if (row.autoDeliveryPending) record.autoDeliveryPending = true
    return record
  }

  private cacheEncryptedField(context: string, plaintext: string, ciphertext: string): void {
    this.encryptedFieldCache.set(context, { plaintext, ciphertext })
  }

  private encryptFieldCached(context: string, plaintext: string): string {
    const cached = this.encryptedFieldCache.get(context)
    if (cached && cached.plaintext === plaintext) return cached.ciphertext
    const ciphertext = this.secrets.encryptString(plaintext, context)
    this.cacheEncryptedField(context, plaintext, ciphertext)
    return ciphertext
  }

  private pruneEncryptedFieldCache(state: CollabState): void {
    const maximumLiveEntries = state.messages.length + (state.identity ? 2 : 0)
    if (this.encryptedFieldCache.size <= maximumLiveEntries) return
    const activeContexts = new Set<string>()
    if (state.identity) {
      activeContexts.add(COLLAB_IDENTITY_SIGNING_CONTEXT)
      activeContexts.add(COLLAB_IDENTITY_ENCRYPTION_CONTEXT)
    }
    for (const message of state.messages) {
      activeContexts.add(collabMessagePayloadContext(message.id, message.linkId))
    }
    for (const context of this.encryptedFieldCache.keys()) {
      if (!activeContexts.has(context)) this.encryptedFieldCache.delete(context)
    }
  }

  private runExclusive<T>(fn: () => T): T {
    const store = this.options.store
    try {
      return typeof store.withTransaction === "function" ? store.withTransaction(fn) : fn()
    } catch (error) {
      // Any failed transaction may have mutated this.state in place before SQLite rolled back.
      // Drop the in-memory cache so the next operation reloads authoritative durable state.
      this.invalidateStateCache()
      throw error
    }
  }

  private secureDatabaseFiles(): void {
    const dbPath = this.options.store.path
    if (!dbPath) return
    try {
      hardenSqliteSidecars(dbPath)
    } catch (error) {
      throw new CollabError(
        `could not secure collaboration database files: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  private loadState(): CollabState {
    const raw = this.options.store.getMeta(COLLAB_META_KEY)
    if (this.state && raw === this.stateRaw) return this.state
    if (!raw) {
      this.state = { version: COLLAB_STATE_VERSION, invites: [], links: [], messages: [], acceptedTasks: [] }
      this.stateRaw = undefined
      this.normalizedMessageStorage = false
      this.persistedMessageIds.clear()
      this.persistedMessageRows.clear()
      this.encryptedFieldCache.clear()
      return this.state
    }
    try {
      const parsed = JSON.parse(raw) as Partial<CollabState>
      if (
        !parsed ||
        parsed.version !== COLLAB_STATE_VERSION ||
        !Array.isArray(parsed.invites) ||
        !Array.isArray(parsed.links) ||
        !Array.isArray(parsed.messages)
      ) {
        throw new Error("bad shape")
      }
      let identity: CollabIdentityRecord | undefined
      if (parsed.identity !== undefined) {
        const rawIdentity = parsed.identity as Partial<CollabIdentityRecord> | null
        if (
          !rawIdentity ||
          typeof rawIdentity !== "object" ||
          typeof rawIdentity.signingPrivate !== "string" ||
          typeof rawIdentity.encryptionPrivate !== "string"
        ) {
          throw new Error("bad identity shape")
        }
        const signingPrivate = this.secrets.decryptString(rawIdentity.signingPrivate, COLLAB_IDENTITY_SIGNING_CONTEXT)
        const encryptionPrivate = this.secrets.decryptString(
          rawIdentity.encryptionPrivate,
          COLLAB_IDENTITY_ENCRYPTION_CONTEXT,
        )
        if (this.secrets.isEncrypted(rawIdentity.signingPrivate)) {
          this.cacheEncryptedField(COLLAB_IDENTITY_SIGNING_CONTEXT, signingPrivate, rawIdentity.signingPrivate)
        }
        if (this.secrets.isEncrypted(rawIdentity.encryptionPrivate)) {
          this.cacheEncryptedField(
            COLLAB_IDENTITY_ENCRYPTION_CONTEXT,
            encryptionPrivate,
            rawIdentity.encryptionPrivate,
          )
        }
        identity = {
          ...(rawIdentity as CollabIdentityRecord),
          signingPrivate,
          encryptionPrivate,
        }
      }
      const useNormalizedMessages =
        this.supportsNormalizedMessageStorage() &&
        this.options.store.getMeta(COLLAB_MESSAGES_META_KEY) === "1"
      let messages: CollabMessageRecord[]
      if (useNormalizedMessages && this.options.store.collabMessagesLoad) {
        const rows = this.options.store.collabMessagesLoad()
        messages = rows.map((row) => this.recordFromNormalizedRow(row))
        this.persistedMessageIds = new Set(rows.map((row) => row.id))
        this.persistedMessageRows = new Map(rows.map((row) => [row.id, row]))
        this.normalizedMessageStorage = true
      } else {
        messages = parsed.messages.map((rawMessage) => {
          if (
            !rawMessage ||
            typeof rawMessage !== "object" ||
            typeof rawMessage.payloadText !== "string" ||
            typeof rawMessage.id !== "string" ||
            typeof rawMessage.linkId !== "string"
          ) {
            throw new Error("bad message shape")
          }
          const payloadContext = collabMessagePayloadContext(rawMessage.id, rawMessage.linkId)
          const payloadText = this.secrets.decryptString(rawMessage.payloadText, payloadContext)
          if (this.secrets.isEncrypted(rawMessage.payloadText)) {
            this.cacheEncryptedField(payloadContext, payloadText, rawMessage.payloadText)
          }
          return {
            ...rawMessage,
            payloadText,
          }
        })
        this.persistedMessageIds.clear()
        this.persistedMessageRows.clear()
        this.normalizedMessageStorage = false
      }
      this.state = {
        version: COLLAB_STATE_VERSION,
        identity,
        invites: parsed.invites,
        links: parsed.links.map((link) => ({
          ...link,
          inboundSeenSeqs: Array.isArray(link.inboundSeenSeqs) ? link.inboundSeenSeqs : [],
          autoDeliveryTimes: Array.isArray(link.autoDeliveryTimes) ? link.autoDeliveryTimes : [],
        })),
        messages,
        messageRevision:
          typeof parsed.messageRevision === "number" && Number.isFinite(parsed.messageRevision)
            ? parsed.messageRevision
            : undefined,
        acceptedTasks: Array.isArray(parsed.acceptedTasks)
          ? parsed.acceptedTasks
              .filter(
                (item): item is CollabAcceptedTaskRecord =>
                  Boolean(item) &&
                  typeof item === "object" &&
                  typeof (item as CollabAcceptedTaskRecord).messageId === "string" &&
                  typeof (item as CollabAcceptedTaskRecord).linkId === "string" &&
                  typeof (item as CollabAcceptedTaskRecord).peerNodeId === "string" &&
                  typeof (item as CollabAcceptedTaskRecord).taskKey === "string" &&
                  typeof (item as CollabAcceptedTaskRecord).acceptedAt === "number",
              )
              .map((item) => ({
                messageId: item.messageId,
                linkId: item.linkId,
                peerNodeId: item.peerNodeId,
                taskKey: item.taskKey.slice(0, 180),
                taskMemoryId: typeof item.taskMemoryId === "number" ? item.taskMemoryId : null,
                title: typeof item.title === "string" ? item.title.slice(0, 200) : "",
                acceptedAt: item.acceptedAt,
              }))
          : [],
      }
      this.stateRaw = raw
      this.pruneEncryptedFieldCache(this.state)
      return this.state
    } catch (error) {
      this.invalidateStateCache()
      if (error instanceof StorageSecurityError) {
        throw new CollabError(`collaboration state secrets could not be unlocked: ${error.message}`)
      }
      throw new CollabError("collaboration state is corrupt; refusing to continue to avoid losing trust links")
    }
  }

  private encodeStateForStorage(state: CollabState, includeMessages = true): string {
    this.pruneEncryptedFieldCache(state)
    const identity = state.identity
      ? {
          ...state.identity,
          signingPrivate: this.encryptFieldCached(
            COLLAB_IDENTITY_SIGNING_CONTEXT,
            state.identity.signingPrivate,
          ),
          encryptionPrivate: this.encryptFieldCached(
            COLLAB_IDENTITY_ENCRYPTION_CONTEXT,
            state.identity.encryptionPrivate,
          ),
        }
      : undefined
    const messages = includeMessages
      ? state.messages.map((message) => ({
          ...message,
          payloadText: this.encryptFieldCached(
            collabMessagePayloadContext(message.id, message.linkId),
            message.payloadText,
          ),
        }))
      : []
    return JSON.stringify({ ...state, identity, messages })
  }

  private persistNormalizedMessages(state: CollabState): boolean {
    const store = this.options.store
    if (
      typeof store.collabMessagesLoad !== "function" ||
      typeof store.collabMessagesReplaceAll !== "function" ||
      typeof store.collabMessagesApply !== "function"
    ) {
      return false
    }
    const rows = state.messages.map((message) => this.messageToStorageRow(message))
    const nextIds = new Set(rows.map((row) => row.id))
    const nextRowsById = new Map<string, CollabMessageStorageRow>()
    for (const row of rows) nextRowsById.set(row.id, row)
    const forceReplace =
      !this.normalizedMessageStorage || store.getMeta(COLLAB_MESSAGES_META_KEY) !== "1"
    let semanticChanged = false
    if (forceReplace) {
      store.collabMessagesReplaceAll(rows)
      store.setMeta(COLLAB_MESSAGES_META_KEY, "1")
      semanticChanged = rows.length > 0
    } else {
      const upserts: CollabMessageStorageRow[] = []
      const deleteIds: string[] = []
      for (const row of rows) {
        if (!this.sameStorageRow(this.persistedMessageRows.get(row.id), row)) upserts.push(row)
      }
      for (const previousId of this.persistedMessageIds) {
        if (!nextIds.has(previousId)) deleteIds.push(previousId)
      }
      if (upserts.length > 0 || deleteIds.length > 0) {
        store.collabMessagesApply({ upserts, deleteIds })
        semanticChanged = true
      }
    }
    this.normalizedMessageStorage = true
    this.persistedMessageIds = nextIds
    this.persistedMessageRows = nextRowsById
    return semanticChanged
  }

  private saveState(): void {
    const state = this.loadState()
    this.pruneState(state)
    if (this.supportsNormalizedMessageStorage()) {
      const messagesChanged = this.persistNormalizedMessages(state)
      if (messagesChanged) state.messageRevision = (state.messageRevision ?? 0) + 1
      const encoded = this.encodeStateForStorage(state, false)
      this.options.store.setMeta(COLLAB_META_KEY, encoded)
      this.stateRaw = encoded
      this.normalizedMessageStorage = true
      this.secureDatabaseFiles()
      return
    }
    const encoded = this.encodeStateForStorage(state)
    this.options.store.setMeta(COLLAB_META_KEY, encoded)
    this.stateRaw = encoded
    this.secureDatabaseFiles()
  }

  private pruneState(state: CollabState): void {
    const now = this.now()
    for (const invite of state.invites) {
      if (
        (invite.status === "awaiting_response" ||
          invite.status === "awaiting_local_authorization" ||
          invite.status === "authorized") &&
        now > invite.expiresAt
      ) {
        invite.status = "expired"
      }
    }
    if (state.invites.length > MAX_INVITE_RECORDS) {
      state.invites.sort((a, b) => a.createdAt - b.createdAt)
      const removable = state.invites.filter(
        (invite) => invite.status !== "awaiting_response" && invite.status !== "awaiting_local_authorization",
      )
      while (state.invites.length > MAX_INVITE_RECORDS && removable.length > 0) {
        const victim = removable.shift()
        if (!victim) break
        const idx = state.invites.indexOf(victim)
        if (idx >= 0) state.invites.splice(idx, 1)
      }
    }
    if (state.links.length > this.options.maxLinks) {
      const revoked = state.links.filter((link) => link.status === "revoked").sort((a, b) => a.createdAt - b.createdAt)
      while (state.links.length > this.options.maxLinks && revoked.length > 0) {
        const victim = revoked.shift()
        if (!victim) break
        const idx = state.links.indexOf(victim)
        if (idx >= 0) state.links.splice(idx, 1)
      }
    }
    if (state.messages.length > this.options.maxMessages) {
      state.messages.sort((a, b) => a.sentAt - b.sentAt)
      state.messages.splice(0, state.messages.length - this.options.maxMessages)
    }
    // Bound total persisted message characters so large encrypted conversation histories cannot bloat state JSON writes forever.
    const maxStoredMessageChars = Math.max(65_536, this.options.maxMessages * 4096)
    let storedMessageChars = state.messages.reduce((total, message) => total + message.payloadText.length + message.type.length + message.peerNodeId.length + 160, 0)
    if (storedMessageChars > maxStoredMessageChars && state.messages.length > 1) {
      state.messages.sort((a, b) => a.sentAt - b.sentAt)
      while (state.messages.length > 1 && storedMessageChars > maxStoredMessageChars) {
        const removed = state.messages.shift()
        if (!removed) break
        storedMessageChars -= removed.payloadText.length + removed.type.length + removed.peerNodeId.length + 160
      }
    }
    if ((state.acceptedTasks?.length ?? 0) > MAX_INVITE_RECORDS) {
      state.acceptedTasks!.sort((a, b) => a.acceptedAt - b.acceptedAt)
      state.acceptedTasks!.splice(0, state.acceptedTasks!.length - MAX_INVITE_RECORDS)
    }
  }

  ensureIdentity(): CollabNodePublicInfo {
    return this.runExclusive(() => {

    const state = this.loadState()
    if (state.identity) return this.publicIdentity(state.identity)
    const signKeys = generateKeyPairSync("ed25519")
    const encKeys = generateKeyPairSync("x25519")
    const signingPublic = exportPublicKey(signKeys.publicKey)
    const encryptionPublic = exportPublicKey(encKeys.publicKey)
    const identity: CollabIdentityRecord = {
      nodeId: deriveNodeId(signingPublic),
      name: normalizeNodeName(this.options.nodeName),
      signingPublic,
      signingPrivate: exportPrivateKey(signKeys.privateKey),
      encryptionPublic,
      encryptionPrivate: exportPrivateKey(encKeys.privateKey),
      createdAt: this.now(),
    }
    state.identity = identity
    this.saveState()
    return this.publicIdentity(identity)

    })
  }

  private sanitizeStoredNodeInfo(info: CollabNodePublicInfo, label: string): CollabNodePublicInfo {
    const nodeId = validateNodeId(info.nodeId, `${label}.nodeId`)
    parsePublicKey(info.signingPublic, "ed25519", `${label}.signingPublic`)
    parsePublicKey(info.encryptionPublic, "x25519", `${label}.encryptionPublic`)
    if (deriveNodeId(info.signingPublic) !== nodeId) throw new CollabError(`${label} node identity mismatch`)
    return {
      nodeId,
      name: normalizeNodeName(info.name),
      signingPublic: info.signingPublic,
      encryptionPublic: info.encryptionPublic,
    }
  }

  private publicIdentity(identity: CollabIdentityRecord): CollabNodePublicInfo {
    return this.sanitizeStoredNodeInfo(
      {
        nodeId: identity.nodeId,
        name: identity.name,
        signingPublic: identity.signingPublic,
        encryptionPublic: identity.encryptionPublic,
      },
      "identity",
    )
  }

  private privateIdentity(): CollabIdentityRecord {
    const state = this.loadState()
    if (state.identity) {
      parsePrivateKey(state.identity.signingPrivate, "ed25519", "signingPrivate")
      parsePrivateKey(state.identity.encryptionPrivate, "x25519", "encryptionPrivate")
      return state.identity
    }
    this.ensureIdentity()
    return this.loadState().identity as CollabIdentityRecord
  }

  private activeParentLink(state = this.loadState()): CollabLinkRecord | undefined {
    return state.links.find((link) => link.status === "active" && link.mode === "management" && link.localRole === "child")
  }

  private localAncestorIds(state = this.loadState()): string[] {
    const parent = this.activeParentLink(state)
    return parent ? [...parent.localAncestorIds] : []
  }

  private localCanGrantChildDepth(depth: number): boolean {
    if (!Number.isInteger(depth) || depth < 0 || depth > this.options.maxDepth) return false
    const parent = this.activeParentLink()
    if (!parent) return true
    const budget = parent.delegationDepth ?? 0
    return budget >= 1 && depth <= budget - 1
  }

  private activeLinkByPeer(state: CollabState, nodeId: string): CollabLinkRecord | undefined {
    return state.links.find((link) => link.status === "active" && link.peer.nodeId === nodeId)
  }

  private inviteView(invite: CollabInviteRecord): CollabInviteView {
    const peer = invite.direction === "incoming" ? invite.initiator ?? null : invite.responder ?? null
    return {
      inviteId: invite.id,
      direction: invite.direction,
      status: invite.status,
      mode: invite.mode,
      managementRole: invite.managementRole,
      requestedDepth: invite.requestedDepth,
      grantedDepth: invite.grantedDepth ?? null,
      targetNodeId: invite.targetNodeId ?? null,
      requestedCapabilities: invite.requestedCapabilities,
      offeredCapabilities: invite.offeredCapabilities,
      initiator: invite.initiator ?? null,
      peer,
      expiresAt: invite.expiresAt,
      reason: invite.reason ?? null,
      linkId: invite.linkId ?? null,
    }
  }

  private linkView(link: CollabLinkRecord): CollabLinkView {
    return {
      linkId: link.id,
      inviteId: link.inviteId,
      mode: link.mode,
      localRole: link.localRole,
      peer: this.sanitizeStoredNodeInfo(link.peer, "link.peer"),
      canCall: link.canCall,
      canBeCalled: link.canBeCalled,
      delegationDepth: link.delegationDepth,
      status: link.status,
      createdAt: link.createdAt,
      activatedAt: link.activatedAt,
      revokedAt: link.revokedAt ?? null,
      revokedReason: link.revokedReason ?? null,
      outboundSeq: link.outboundSeq,
      inboundHighestSeq: link.inboundHighestSeq,
    }
  }

  private messageView(message: CollabMessageRecord, includePayload = false): CollabMessageView {
    const base: CollabMessageView = {
      messageId: message.id,
      linkId: message.linkId,
      peerNodeId: message.peerNodeId,
      direction: message.direction,
      seq: message.seq,
      type: message.type,
      status: message.status,
      sentAt: message.sentAt,
      receivedAt: message.receivedAt ?? null,
      note: message.note ?? null,
      threadId: message.threadId ?? null,
      replyTo: message.replyTo ?? null,
      payloadPreview: collabPreview(message.payloadText, includePayload ? 600 : 220),
    }
    if (!includePayload) return base
    let payload: Record<string, unknown>
    try {
      const parsed = JSON.parse(message.payloadText) as unknown
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>
      else payload = { value: parsed }
    } catch {
      payload = { raw: collabPreview(message.payloadText, 600) }
    }
    return { ...base, payload }
  }

  createInvite(input: CollabInviteCreateInput): CollabInviteView & { readonly token: string } {
    return this.runExclusive(() => {

    const identity = this.privateIdentity()
    const state = this.loadState()
    const now = this.now()
    const mode = input.mode === "collab" || input.mode === "management" ? input.mode : undefined
    if (!mode) throw new CollabError("mode must be collab or management")
    let managementRole: CollabManagementRole | undefined
    let requestedDepth: number | undefined
    if (mode === "management") {
      managementRole =
        input.managementRole === "parent" || input.managementRole === "child" ? input.managementRole : undefined
      if (!managementRole) throw new CollabError("management mode requires managementRole parent or child")
      requestedDepth = input.delegationDepth ?? 0
      if (!Number.isInteger(requestedDepth) || requestedDepth < 0 || requestedDepth > this.options.maxDepth) {
        throw new CollabError(`delegationDepth must be an integer between 0 and ${this.options.maxDepth}`)
      }
      if (managementRole === "parent") {
        if (!this.localCanGrantChildDepth(requestedDepth)) {
          throw new CollabError("local node cannot delegate that management depth under its current parent grant")
        }
      } else if (this.activeParentLink(state)) {
        throw new CollabError("local node already has an active parent manager; revoke it before requesting another")
      }
    } else if (input.managementRole !== undefined || input.delegationDepth !== undefined) {
      throw new CollabError("collab mode must not specify managementRole or delegationDepth")
    }
    const targetNodeId =
      input.targetNodeId === undefined || input.targetNodeId === ""
        ? undefined
        : validateNodeId(input.targetNodeId, "targetNodeId")
    if (targetNodeId === identity.nodeId) throw new CollabError("cannot invite the local node itself")
    if (targetNodeId && this.activeLinkByPeer(state, targetNodeId)) {
      throw new CollabError("an active link with that target node already exists")
    }
    let requestedDefaults: CollabCapability[]
    let offeredDefaults: CollabCapability[]
    if (mode === "collab") {
      const both: CollabCapability[] = ["message.send", "status.share", "task.report", "memory.share"]
      requestedDefaults = both
      offeredDefaults = both
    } else if (managementRole === "parent") {
      requestedDefaults = ["message.send", "status.read", "task.assign", "memory.read"]
      offeredDefaults = ["message.send", "status.share", "task.report", "memory.share"]
    } else {
      requestedDefaults = ["message.send", "status.share", "task.report", "memory.share"]
      offeredDefaults = ["message.send", "status.read", "task.assign", "memory.read"]
    }
    const requestedCapabilities = normalizeCapabilityList(input.requestedCapabilities, requestedDefaults, "requestedCapabilities")
    const offeredCapabilities = normalizeCapabilityList(input.offeredCapabilities, offeredDefaults, "offeredCapabilities")
    const expiresInMs = input.expiresInMs ?? this.options.inviteTtlMs
    if (!Number.isFinite(expiresInMs) || expiresInMs < 60000 || expiresInMs > 604800000) {
      throw new CollabError("invite expiry must be between 60000ms and 7 days")
    }
    const payload: SignedInvitePayload = {
      protocol: LIB_VERSION,
      tokenType: "invite",
      inviteId: randomId("inv"),
      initiator: identityPublicForToken(identity),
      initiatorAncestorIds: this.localAncestorIds(state),
      mode,
      managementRole,
      requestedDepth,
      targetNodeId,
      requestedCapabilities,
      offeredCapabilities,
      createdAt: now,
      expiresAt: now + Math.floor(expiresInMs),
      nonce: randomBytes(16).toString("base64url"),
    }
    const token = encodeSignedToken(payload, identity.signingPrivate)
    if (token.length > MAX_TOKEN_CHARS) throw new CollabError("invitation token too large")
    const record: CollabInviteRecord = {
      id: payload.inviteId,
      direction: "outgoing",
      status: "awaiting_response",
      mode,
      managementRole,
      requestedDepth,
      targetNodeId,
      requestedCapabilities,
      offeredCapabilities,
      tokenHash: sha256Base64Url(token),
      initiator: payload.initiator,
      initiatorAncestorIds: payload.initiatorAncestorIds,
      responder: null,
      createdAt: now,
      expiresAt: payload.expiresAt,
      updatedAt: now,
      reason: null,
      linkId: null,
    }
    state.invites.push(record)
    this.saveState()
    return { ...this.inviteView(record), token }

    })
  }

  acceptInvite(token: unknown): CollabInviteView {
    return this.runExclusive(() => {

    if (typeof token !== "string") throw new CollabError("invalid invite token")
    const identity = this.ensureIdentity()
    const state = this.loadState()
    const now = this.now()
    const decoded = decodeSignedToken(token)
    if (decoded.tokenType !== "invite") throw new CollabError("expected an invite token")
    const payload = decoded
    if (payload.initiator.nodeId === identity.nodeId) throw new CollabError("cannot accept invite from local node")
    if (payload.targetNodeId && payload.targetNodeId !== identity.nodeId) {
      throw new CollabError("invite is bound to a different target node")
    }
    if (now > payload.expiresAt) throw new CollabError("invite token has expired")
    if (payload.createdAt > now + 300000) throw new CollabError("invite token timestamp is in the future")
    if (payload.mode === "management") {
      const depth = payload.requestedDepth ?? 0
      if (depth > this.options.maxDepth) {
        throw new CollabError(`requested delegation depth exceeds local maximum ${this.options.maxDepth}`)
      }
      const initiatorChain = [payload.initiator.nodeId, ...payload.initiatorAncestorIds]
      if (initiatorChain.includes(identity.nodeId)) throw new CollabError("management invite would create a hierarchy cycle")
      if (payload.managementRole === "parent" && this.activeParentLink(state)) {
        throw new CollabError("local node already has an active parent manager")
      }
    }
    const tokenHash = sha256Base64Url(token)
    const existingById = state.invites.find((invite) => invite.id === payload.inviteId)
    if (existingById) {
      if (existingById.tokenHash !== tokenHash) throw new CollabError("inviteId reused with different token")
      if (existingById.status === "rejected" || existingById.status === "expired") {
        throw new CollabError(`invite already ${existingById.status}`)
      }
      if (existingById.status === "completed") throw new CollabError("invite already completed")
      if (existingById.direction === "incoming") return this.inviteView(existingById)
      throw new CollabError("inviteId collision")
    }
    if (this.activeLinkByPeer(state, payload.initiator.nodeId)) {
      throw new CollabError("an active link with this node already exists")
    }
    const record: CollabInviteRecord = {
      id: payload.inviteId,
      direction: "incoming",
      status: "awaiting_local_authorization",
      mode: payload.mode,
      managementRole: payload.managementRole,
      requestedDepth: payload.requestedDepth,
      targetNodeId: payload.targetNodeId,
      requestedCapabilities: payload.requestedCapabilities,
      offeredCapabilities: payload.offeredCapabilities,
      tokenHash,
      initiator: payload.initiator,
      initiatorAncestorIds: payload.initiatorAncestorIds,
      responder: identity,
      createdAt: payload.createdAt,
      expiresAt: payload.expiresAt,
      updatedAt: now,
      reason: null,
      linkId: null,
    }
    state.invites.push(record)
    this.saveState()
    return this.inviteView(record)

    })
  }

  private persistExpiredInvitation(inviteId: string): boolean {
    return this.runExclusive(() => {
      const state = this.loadState()
      const invite = state.invites.find((item) => item.id === inviteId)
      if (!invite || invite.direction !== "incoming") return false
      const now = this.now()
      if (invite.status !== "awaiting_local_authorization" || now <= invite.expiresAt) return false
      invite.status = "expired"
      invite.updatedAt = now
      this.saveState()
      return true
    })
  }

  authorizeInvite(
    inviteId: string,
    input: {
      readonly approve: boolean
      readonly approvedRequestedCapabilities?: readonly string[]
      readonly approvedOfferedCapabilities?: readonly string[]
      readonly grantedDepth?: number
      readonly reason?: string
    },
  ): CollabInviteView & { readonly responseToken?: string } {
    if (this.persistExpiredInvitation(inviteId)) throw new CollabError("collaboration request has expired")
    return this.runExclusive(() => {

    const identity = this.privateIdentity()
    const state = this.loadState()
    const now = this.now()
    const invite = state.invites.find((item) => item.id === inviteId)
    if (!invite || invite.direction !== "incoming") throw new CollabError("incoming collaboration request not found")
    if (invite.status !== "awaiting_local_authorization") {
      throw new CollabError(`request is not awaiting authorization (status=${invite.status})`)
    }
    if (now > invite.expiresAt) throw new CollabError("collaboration request has expired")
    if (!invite.initiator) throw new CollabError("collaboration request is missing initiator identity")
    const initiator = this.sanitizeStoredNodeInfo(invite.initiator, "initiator")
    if (!input.approve) {
      invite.status = "rejected"
      invite.reason = typeof input.reason === "string" ? collabPreview(input.reason, 300) : "rejected locally"
      invite.updatedAt = now
      this.saveState()
      return this.inviteView(invite)
    }
    // Dangerous relay capability requires explicit approval even when the caller approves the invite.
    // Omitting approved lists may default only ordinary requested capabilities; auto.receive never defaults on.
    const requestedDefaults = invite.requestedCapabilities.filter((capability) => capability !== "auto.receive")
    const offeredDefaults = invite.offeredCapabilities.filter((capability) => capability !== "auto.receive")
    const approvedRequested = normalizeCapabilityList(
      input.approvedRequestedCapabilities,
      requestedDefaults,
      "approvedRequestedCapabilities",
    )
    if (approvedRequested.some((cap) => !invite.requestedCapabilities.includes(cap))) {
      throw new CollabError("approved requested capabilities must be a subset of requested capabilities")
    }
    const approvedOffered = normalizeCapabilityList(
      input.approvedOfferedCapabilities,
      offeredDefaults,
      "approvedOfferedCapabilities",
    )
    if (approvedOffered.some((cap) => !invite.offeredCapabilities.includes(cap))) {
      throw new CollabError("approved offered capabilities must be a subset of offered capabilities")
    }
    let grantedDepth: number | undefined
    if (invite.mode === "management") {
      const requestedDepth = invite.requestedDepth ?? 0
      if (!Number.isInteger(requestedDepth) || requestedDepth < 0 || requestedDepth > this.options.maxDepth) {
        throw new CollabError("requested delegation depth is invalid or exceeds local maximum")
      }
      grantedDepth = input.grantedDepth ?? requestedDepth
      if (!Number.isInteger(grantedDepth) || grantedDepth < 0 || grantedDepth > requestedDepth) {
        throw new CollabError("grantedDepth must be between 0 and requestedDepth")
      }
      const initiatorChain = [initiator.nodeId, ...normalizeAncestorIds(invite.initiatorAncestorIds)]
      if (initiatorChain.includes(identity.nodeId)) throw new CollabError("management invite would create a hierarchy cycle")
      if (invite.managementRole === "parent") {
        if (this.activeParentLink(state)) throw new CollabError("local node already has an active parent manager")
      } else if (!this.localCanGrantChildDepth(grantedDepth)) {
        throw new CollabError("local node cannot grant that management depth under its current parent grant")
      }
    } else if (input.grantedDepth !== undefined || invite.requestedDepth !== undefined || invite.managementRole !== undefined) {
      throw new CollabError("collab link must not have management depth")
    }
    if (this.activeLinkByPeer(state, initiator.nodeId)) throw new CollabError("an active link with this node already exists")
    if (state.links.filter((link) => link.status === "active").length >= this.options.maxLinks) {
      throw new CollabError("maximum active link limit reached")
    }
    const responsePayload: SignedResponsePayload = {
      protocol: LIB_VERSION,
      tokenType: "response",
      inviteId: invite.id,
      inviteTokenHash: invite.tokenHash,
      responder: identityPublicForToken(identity),
      responderAncestorIds: this.localAncestorIds(state),
      approvedRequestedCapabilities: approvedRequested,
      approvedOfferedCapabilities: approvedOffered,
      grantedDepth,
      respondedAt: now,
      expiresAt: invite.expiresAt,
      nonce: randomBytes(16).toString("base64url"),
    }
    const responseToken = encodeSignedToken(responsePayload, identity.signingPrivate)
    if (responseToken.length > MAX_TOKEN_CHARS) throw new CollabError("response token too large")
    const localRole: CollabLinkRole =
      invite.mode === "collab" ? "peer" : invite.managementRole === "parent" ? "child" : "parent"
    const localAncestorIds =
      localRole === "child" ? [initiator.nodeId, ...normalizeAncestorIds(invite.initiatorAncestorIds)] : []
    const link = this.createLinkRecord(state, {
      id: deriveLinkId(invite.id, invite.tokenHash),
      inviteId: invite.id,
      mode: invite.mode,
      localRole,
      peer: initiator,
      localAncestorIds,
      canCall: approvedOffered,
      canBeCalled: approvedRequested,
      delegationDepth: grantedDepth ?? null,
      now,
    })
    invite.status = "authorized"
    invite.responder = identityPublicForToken(identity)
    invite.grantedRequestedCapabilities = approvedRequested
    invite.grantedOfferedCapabilities = approvedOffered
    invite.grantedDepth = grantedDepth ?? null
    invite.linkId = link.id
    invite.updatedAt = now
    invite.reason = typeof input.reason === "string" ? collabPreview(input.reason, 300) : invite.reason ?? null
    this.saveState()
    return { ...this.inviteView(invite), responseToken, linkId: link.id }

    })
  }

  completeInvite(responseToken: unknown): CollabInviteView & { readonly linkId: string } {
    return this.runExclusive(() => {

    const identity = this.ensureIdentity()
    const state = this.loadState()
    const now = this.now()
    const decoded = decodeSignedToken(responseToken)
    if (decoded.tokenType !== "response") throw new CollabError("expected a pair response token")
    const payload = decoded
    const invite = state.invites.find((item) => item.id === payload.inviteId)
    if (!invite || invite.direction !== "outgoing") throw new CollabError("outgoing collaboration request not found")
    if (invite.status !== "awaiting_response") {
      throw new CollabError(`request is not awaiting response (status=${invite.status})`)
    }
    if (now > invite.expiresAt || now > payload.expiresAt) throw new CollabError("collaboration request or response has expired")
    if (payload.expiresAt > invite.expiresAt + 5000) throw new CollabError("response token expiry exceeds invite expiry")
    if (payload.inviteTokenHash !== invite.tokenHash) throw new CollabError("response does not match invitation token hash")
    if (invite.targetNodeId && payload.responder.nodeId !== invite.targetNodeId) {
      throw new CollabError("response node does not match invite targetNodeId")
    }
    if (payload.responder.nodeId === identity.nodeId || invite.initiator?.nodeId !== identity.nodeId) {
      throw new CollabError("invalid response identity")
    }
    const responderChain = [payload.responder.nodeId, ...payload.responderAncestorIds]
    if (responderChain.includes(identity.nodeId)) throw new CollabError("management link would create a hierarchy cycle")
    if (payload.approvedRequestedCapabilities.some((cap) => !invite.requestedCapabilities.includes(cap))) {
      throw new CollabError("response approved unrequested requested-capabilities")
    }
    if (payload.approvedOfferedCapabilities.some((cap) => !invite.offeredCapabilities.includes(cap))) {
      throw new CollabError("response approved unrequested offered-capabilities")
    }
    let grantedDepth: number | undefined
    if (invite.mode === "management") {
      const requestedDepth = invite.requestedDepth ?? 0
      grantedDepth = payload.grantedDepth ?? requestedDepth
      if (!Number.isInteger(grantedDepth) || grantedDepth < 0 || grantedDepth > requestedDepth || grantedDepth > this.options.maxDepth) {
        throw new CollabError("response delegation depth is invalid")
      }
    } else if (payload.grantedDepth !== undefined) {
      throw new CollabError("collab response must not grant delegation depth")
    }
    if (this.activeLinkByPeer(state, payload.responder.nodeId)) throw new CollabError("an active link with this node already exists")
    if (state.links.filter((link) => link.status === "active").length >= this.options.maxLinks) {
      throw new CollabError("maximum active link limit reached")
    }
    const localRole: CollabLinkRole =
      invite.mode === "collab" ? "peer" : invite.managementRole === "parent" ? "parent" : "child"
    if (localRole === "child" && this.activeParentLink(state)) {
      throw new CollabError("local node already acquired an active parent manager")
    }
    if (localRole === "parent" && !this.localCanGrantChildDepth(grantedDepth ?? 0)) {
      throw new CollabError("local node no longer has enough delegated management depth to complete this parent link")
    }
    const localAncestorIds = localRole === "child" ? responderChain : []
    const link = this.createLinkRecord(state, {
      id: deriveLinkId(invite.id, invite.tokenHash),
      inviteId: invite.id,
      mode: invite.mode,
      localRole,
      peer: payload.responder,
      localAncestorIds,
      canCall: payload.approvedRequestedCapabilities,
      canBeCalled: payload.approvedOfferedCapabilities,
      delegationDepth: grantedDepth ?? null,
      now,
    })
    invite.status = "completed"
    invite.responder = payload.responder
    invite.grantedRequestedCapabilities = payload.approvedRequestedCapabilities
    invite.grantedOfferedCapabilities = payload.approvedOfferedCapabilities
    invite.grantedDepth = grantedDepth ?? null
    invite.linkId = link.id
    invite.updatedAt = now
    this.saveState()
    return { ...this.inviteView(invite), linkId: link.id }

    })
  }

  private createLinkRecord(
    state: CollabState,
    input: {
      readonly id: string
      readonly inviteId: string
      readonly mode: CollabMode
      readonly localRole: CollabLinkRole
      readonly peer: CollabNodePublicInfo
      readonly localAncestorIds: readonly string[]
      readonly canCall: readonly CollabCapability[]
      readonly canBeCalled: readonly CollabCapability[]
      readonly delegationDepth: number | null
      readonly now: number
    },
  ): CollabLinkRecord {
    const link: CollabLinkRecord = {
      id: input.id,
      inviteId: input.inviteId,
      mode: input.mode,
      localRole: input.localRole,
      peer: input.peer,
      localAncestorIds: [...input.localAncestorIds],
      canCall: [...input.canCall],
      canBeCalled: [...input.canBeCalled],
      delegationDepth: input.delegationDepth,
      status: "active",
      createdAt: input.now,
      activatedAt: input.now,
      revokedAt: null,
      revokedReason: null,
      outboundSeq: 0,
      inboundHighestSeq: 0,
      inboundSeenSeqs: [],
      autoDeliveryTimes: [],
    }
    state.links.push(link)
    return link
  }

  revokeLink(linkId: string, reason?: string): CollabLinkView {
    return this.runExclusive(() => {

    const state = this.loadState()
    const link = state.links.find((item) => item.id === linkId)
    if (!link) throw new CollabError("link not found")
    if (link.status === "active") {
      link.status = "revoked"
      link.revokedAt = this.now()
      link.revokedReason = typeof reason === "string" ? collabPreview(reason, 300) : "revoked locally"
      this.saveState()
    }
    return this.linkView(link)

    })
  }

  listLinks(includeRevoked = false): CollabLinkView[] {
    const state = this.loadState()
    return state.links.filter((link) => includeRevoked || link.status === "active").map((link) => this.linkView(link))
  }

  listInvites(): CollabInviteView[] {
    const state = this.loadState()
    this.pruneState(state)
    return [...state.invites]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, MAX_INVITES_LISTED)
      .map((invite) => this.inviteView(invite))
  }

  status(includeRevoked = false): Record<string, unknown> {
    const state = this.loadState()
    const identity = this.publicIdentity(this.privateIdentity())
    const parent = this.activeParentLink(state)
    const messageCounts: Record<string, number> = {}
    for (const message of state.messages) {
      const key = `${message.direction}:${message.status}`
      messageCounts[key] = (messageCounts[key] ?? 0) + 1
    }
    return {
      protocol: LIB_VERSION,
      identity,
      mailboxDir: this.options.mailboxDir ?? null,
      mailboxEnabled: Boolean(this.options.mailboxDir),
      limits: {
        maxDepth: this.options.maxDepth,
        maxMessages: this.options.maxMessages,
        maxLinks: this.options.maxLinks,
        inviteTtlMs: this.options.inviteTtlMs,
        maxEnvelopeChars: this.options.maxEnvelopeChars,
      },
      activeLinks: state.links.filter((link) => link.status === "active").length,
      managementPosition: {
        hasParent: Boolean(parent),
        parentNodeId: parent?.peer.nodeId ?? null,
        delegationBudgetRemaining: parent ? parent.delegationDepth ?? 0 : this.options.maxDepth,
        ancestorNodeIds: parent ? parent.localAncestorIds : [],
        canManageNextLevel: parent ? (parent.delegationDepth ?? 0) >= 1 : true,
      },
      links: this.listLinks(includeRevoked),
      invites: this.listInvites(),
      messageCounts,
      acceptedTaskCount: state.acceptedTasks?.length ?? 0,
      acceptedTasks: this.getAcceptedTasks().slice(0, 50),
    }
  }

  private requireActiveLink(state: CollabState, linkId?: string, peerNodeId?: string): CollabLinkRecord {
    let link: CollabLinkRecord | undefined
    if (linkId !== undefined && linkId !== "") {
      link = state.links.find((item) => item.id === linkId && item.status === "active")
    } else if (peerNodeId !== undefined && peerNodeId !== "") {
      link = state.links.find((item) => item.peer.nodeId === peerNodeId && item.status === "active")
    } else {
      throw new CollabError("linkId or peerNodeId is required")
    }
    if (!link) throw new CollabError("active authorized link not found")
    if (peerNodeId && link.peer.nodeId !== peerNodeId) throw new CollabError("linkId and peerNodeId do not match")
    return link
  }

  private buildEnvelope(
    identity: CollabIdentityRecord,
    link: CollabLinkRecord,
    messageId: string,
    seq: number,
    type: CollabMessageType,
    payloadText: string,
    now: number,
    threadId?: string | null,
    replyTo?: string | null,
  ): CollabEnvelope {
    const recipientKey = parsePublicKey(link.peer.encryptionPublic, "x25519", "peer encryption key")
    const ephemeral = generateKeyPairSync("x25519")
    const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipientKey })
    assertNonZeroDhSecret(shared, "recipient ephemeral Diffie-Hellman exchange")
    const nonceSeed = randomBytes(16)
    const nonceText = encodeBase64Url(nonceSeed)
    const ephemeralPublic = exportPublicKey(ephemeral.publicKey)
    const headerSeed: CollabEnvelope = {
      enc: ENVELOPE_ENCRYPTION_V2,
      v: LIB_VERSION,
      id: messageId,
      sender: identity.nodeId,
      recipient: link.peer.nodeId,
      linkId: link.id,
      seq,
      sentAt: now,
      ephemeralPublic,
      nonce: nonceText,
      ciphertext: "",
      tag: "",
      signature: "",
    }
    const { key, iv } = deriveEnvelopeV2Material({
      shared,
      senderEncryptionPublic: identity.encryptionPublic,
      recipientEncryptionPublic: link.peer.encryptionPublic,
      envelope: headerSeed,
    })
    const inner: Record<string, unknown> = { type, payload: JSON.parse(payloadText) as unknown }
    if (threadId) inner.threadId = threadId
    if (replyTo) inner.replyTo = replyTo
    const plaintext = Buffer.from(JSON.stringify(inner), "utf8")
    const cipher = createCipheriv("aes-256-gcm", key, iv)
    cipher.setAAD(envelopeAad(headerSeed))
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const tag = cipher.getAuthTag()
    const unsigned: CollabEnvelope = {
      ...headerSeed,
      ciphertext: encodeBase64Url(ciphertext),
      tag: encodeBase64Url(tag),
    }
    const signature = encodeBase64Url(signText(envelopeSignInput(unsigned), identity.signingPrivate))
    return { ...unsigned, signature }
  }

  private parseEnvelopeToken(token: unknown): CollabEnvelope {
    if (
      typeof token !== "string" ||
      token.length === 0 ||
      token.length > this.options.maxEnvelopeChars ||
      !token.startsWith(ENVELOPE_TOKEN_PREFIX)
    ) {
      throw new CollabError("invalid encrypted envelope format")
    }
    const body = token.slice(ENVELOPE_TOKEN_PREFIX.length)
    let raw: unknown
    try {
      raw = JSON.parse(decodeBase64Url(body, Math.floor((this.options.maxEnvelopeChars * 3) / 4), "envelope").toString("utf8"))
    } catch {
      throw new CollabError("invalid encrypted envelope payload")
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new CollabError("invalid encrypted envelope")
    const record = raw as Record<string, unknown>
    if (record.v !== LIB_VERSION) throw new CollabError("unsupported envelope protocol")
    if (record.enc !== undefined && record.enc !== ENVELOPE_ENCRYPTION_V2) {
      throw new CollabError("unsupported envelope encryption profile")
    }
    const enc = record.enc === ENVELOPE_ENCRYPTION_V2 ? ENVELOPE_ENCRYPTION_V2 : undefined
    const id = typeof record.id === "string" ? record.id : ""
    if (!/^msg_[A-Za-z0-9_-]{12,64}$/.test(id)) throw new CollabError("invalid envelope message id")
    const linkId = typeof record.linkId === "string" ? record.linkId : ""
    if (!/^link_[A-Za-z0-9_-]{12,64}$/.test(linkId)) throw new CollabError("invalid envelope link id")
    const sender = validateNodeId(record.sender, "envelope.sender")
    const recipient = validateNodeId(record.recipient, "envelope.recipient")
    const seq = Number(record.seq)
    const sentAt = Number(record.sentAt)
    if (!Number.isInteger(seq) || seq < 1 || seq > Number.MAX_SAFE_INTEGER) throw new CollabError("invalid envelope sequence")
    if (!Number.isFinite(sentAt) || sentAt <= 0) throw new CollabError("invalid envelope timestamp")
    const ephemeralPublic = typeof record.ephemeralPublic === "string" ? record.ephemeralPublic : ""
    const nonce = typeof record.nonce === "string" ? record.nonce : ""
    const ciphertext = typeof record.ciphertext === "string" ? record.ciphertext : ""
    const tag = typeof record.tag === "string" ? record.tag : ""
    const signature = typeof record.signature === "string" ? record.signature : ""
    parsePublicKey(ephemeralPublic, "x25519", "envelope ephemeral key")
    decodeBase64Url(nonce, 64, "envelope nonce")
    decodeBase64Url(ciphertext, Math.floor(this.options.maxEnvelopeChars * 0.8), "envelope ciphertext")
    decodeBase64Url(tag, 64, "envelope tag")
    decodeBase64Url(signature, 256, "envelope signature")
    return {
      ...(enc ? { enc } : {}),
      v: LIB_VERSION,
      id,
      sender,
      recipient,
      linkId,
      seq,
      sentAt,
      ephemeralPublic,
      nonce,
      ciphertext,
      tag,
      signature,
    }
  }

  private decryptEnvelope(envelope: CollabEnvelope): {
    readonly link: CollabLinkRecord
    readonly type: CollabMessageType
    readonly payloadText: string
    readonly threadId?: string | null
    readonly replyTo?: string | null
  } {
    const identity = this.privateIdentity()
    if (envelope.recipient !== identity.nodeId) throw new CollabError("envelope recipient does not match local node")
    const state = this.loadState()
    const link = state.links.find(
      (item) => item.id === envelope.linkId && item.status === "active" && item.peer.nodeId === envelope.sender,
    )
    if (!link) throw new CollabError("no active authorized link for envelope sender")
    if (!verifyTextSignature(envelopeSignInput(envelope), envelope.signature, link.peer.signingPublic)) {
      throw new CollabError("envelope signature verification failed")
    }
    if (state.messages.some((message) => message.id === envelope.id)) throw new CollabError("duplicate encrypted envelope")
    if ((link.inboundSeenSeqs ?? []).includes(envelope.seq)) throw new CollabError("replay detected: duplicate sequence")
    if (link.inboundHighestSeq > MAX_SEQ_WINDOW && envelope.seq <= link.inboundHighestSeq - MAX_SEQ_WINDOW) {
      throw new CollabError("replay detected: sequence outside sliding window")
    }
    let shared: Buffer
    try {
      const ephemeralKey = parsePublicKey(envelope.ephemeralPublic, "x25519", "ephemeral key")
      const privateKey = parsePrivateKey(identity.encryptionPrivate, "x25519", "encryptionPrivate")
      shared = diffieHellman({ privateKey, publicKey: ephemeralKey })
      assertNonZeroDhSecret(shared, "envelope Diffie-Hellman exchange")
    } catch {
      throw new CollabError("could not derive envelope decryption key")
    }
    let key: Buffer
    let encryptionIv: Buffer
    if (envelope.enc === ENVELOPE_ENCRYPTION_V2) {
      const nonceSeed = decodeBase64Url(envelope.nonce, 64, "nonce seed")
      if (nonceSeed.length !== 16) throw new CollabError("invalid encrypted envelope nonce seed")
      const material = deriveEnvelopeV2Material({
        shared,
        senderEncryptionPublic: link.peer.encryptionPublic,
        recipientEncryptionPublic: identity.encryptionPublic,
        envelope,
      })
      key = material.key
      encryptionIv = material.iv
    } else {
      // Legacy v1 envelopes remain decryptable for existing authorized links/databases.
      key = Buffer.from(
        hkdfSync(
          "sha256",
          shared,
          Buffer.from(`${link.id}:${envelope.id}`),
          Buffer.from(`${LIB_VERSION}|${envelope.sender}|${identity.nodeId}|${link.id}|${envelope.id}|${envelope.seq}`),
          32,
        ),
      )
      encryptionIv = decodeBase64Url(envelope.nonce, 64, "nonce")
    }
    let plaintext: Buffer
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, encryptionIv)
      decipher.setAAD(envelopeAad(envelope))
      decipher.setAuthTag(decodeBase64Url(envelope.tag, 64, "tag"))
      plaintext = Buffer.concat([
        decipher.update(decodeBase64Url(envelope.ciphertext, Math.floor(this.options.maxEnvelopeChars * 0.8), "ciphertext")),
        decipher.final(),
      ])
    } catch {
      throw new CollabError("envelope authentication/decryption failed")
    }
    let decoded: unknown
    try {
      decoded = JSON.parse(plaintext.toString("utf8"))
    } catch {
      throw new CollabError("decrypted envelope payload is not valid JSON")
    }
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
      throw new CollabError("invalid decrypted envelope payload")
    }
    const record = decoded as Record<string, unknown>
    const type = typeof record.type === "string" ? record.type : ""
    if (!COLLAB_MESSAGE_TYPES.includes(type as CollabMessageType)) throw new CollabError(`unsupported message type: ${type}`)
    const messageType = type as CollabMessageType
    if (!record.payload || typeof record.payload !== "object" || Array.isArray(record.payload)) {
      throw new CollabError("message payload must be a JSON object")
    }
    const required = COLLAB_MESSAGE_TYPE_CAPABILITY[messageType]
    if (!link.canBeCalled.includes(required)) throw new CollabError(`link is not authorized for ${required}`)
    const optionalId = (value: unknown, label: string): string | null => {
      if (value === undefined || value === null || value === "") return null
      if (typeof value !== "string" || !/^(?:msg|thr)_[A-Za-z0-9_-]{8,64}$/.test(value)) {
        throw new CollabError(`invalid envelope ${label}`)
      }
      return value
    }
    return {
      link,
      type: messageType,
      payloadText: JSON.stringify(record.payload),
      threadId: optionalId(record.threadId, "threadId"),
      replyTo: optionalId(record.replyTo, "replyTo"),
    }
  }

  private storeInbound(envelope: CollabEnvelope): CollabMessageView {
    this.ensureIdentity()
    // Cryptographic verification/decryption happens before taking the SQLite write lock;
    // replay/revocation invariants are re-checked atomically below before persisting.
    const decoded = this.decryptEnvelope(envelope)
    return this.runExclusive(() => {
      const state = this.loadState()
      const link = state.links.find(
        (item) =>
          item.id === decoded.link.id &&
          item.status === "active" &&
          item.peer.nodeId === envelope.sender,
      )
      if (!link) throw new CollabError("no active authorized link for envelope sender")
      if (state.messages.some((message) => message.id === envelope.id)) {
        throw new CollabError("duplicate encrypted envelope")
      }
      if ((link.inboundSeenSeqs ?? []).includes(envelope.seq)) {
        throw new CollabError("replay detected: duplicate sequence")
      }
      if (link.inboundHighestSeq > MAX_SEQ_WINDOW && envelope.seq <= link.inboundHighestSeq - MAX_SEQ_WINDOW) {
        throw new CollabError("replay detected: sequence outside sliding window")
      }
      const message: CollabMessageRecord = {
        id: envelope.id,
        linkId: link.id,
        peerNodeId: envelope.sender,
        direction: "inbound",
        seq: envelope.seq,
        type: decoded.type,
        payloadText: decoded.payloadText,
        sentAt: envelope.sentAt,
        receivedAt: this.now(),
        status: "pending",
        note: null,
        threadId: decoded.threadId ?? null,
        replyTo: decoded.replyTo ?? null,
      }
      state.messages.push(message)
      link.inboundSeenSeqs.push(envelope.seq)
      link.inboundHighestSeq = Math.max(link.inboundHighestSeq, envelope.seq)
      const cutoff = link.inboundHighestSeq - MAX_SEQ_WINDOW
      link.inboundSeenSeqs = link.inboundSeenSeqs.filter((seq) => seq > cutoff).sort((a, b) => a - b)
      this.saveState()
      return this.messageView(message)
    })
  }

  sendMessage(input: {
    readonly linkId?: string
    readonly peerNodeId?: string
    readonly type: CollabMessageType
    readonly payload: Record<string, unknown>
    readonly threadId?: string | null
    readonly replyTo?: string | null
  }): CollabSendResult {
    const prepared = this.runExclusive(() => {
      const identity = this.privateIdentity()
      const state = this.loadState()
      const link = this.requireActiveLink(state, input.linkId, input.peerNodeId)
      if (!COLLAB_MESSAGE_TYPES.includes(input.type)) throw new CollabError(`unsupported message type: ${input.type}`)
      const required = COLLAB_MESSAGE_TYPE_CAPABILITY[input.type]
      if (!link.canCall.includes(required)) throw new CollabError(`local link is not authorized to call ${required}`)
      if (!input.payload || typeof input.payload !== "object" || Array.isArray(input.payload)) {
        throw new CollabError("payload must be a JSON object")
      }
      let payloadText: string
      try {
        payloadText = JSON.stringify(input.payload)
      } catch {
        throw new CollabError("payload is not JSON serializable")
      }
      if (payloadText.length > Math.floor(this.options.maxEnvelopeChars * MAX_ENVELOPE_PLAINTEXT_RATIO)) {
        throw new CollabError("payload exceeds configured encrypted envelope size limit")
      }
      const seq = link.outboundSeq + 1
      const messageId = randomId("msg")
      const now = this.now()
      const referenceId = (value: string | null | undefined, label: string): string | null => {
        if (value === undefined || value === null || value === "") return null
        if (typeof value !== "string" || !/^(?:msg|thr)_[A-Za-z0-9_-]{8,64}$/.test(value)) {
          throw new CollabError(`invalid ${label}`)
        }
        return value
      }
      let replyTo = referenceId(input.replyTo, "reply_to")
      let threadId = referenceId(input.threadId, "thread_id")
      if (replyTo) {
        const target = state.messages.find((message) => message.id === replyTo && message.linkId === link.id)
        if (target) {
          const targetThread = target.threadId ?? target.id
          if (threadId && threadId !== targetThread) {
            throw new CollabError("thread_id does not match reply_to message thread")
          }
          threadId = targetThread
        } else if (!threadId || threadId !== replyTo) {
          throw new CollabError("reply_to message not found locally; pass thread_id equal to reply_to only when replying to an older directive")
        }
      }
      if (!threadId) threadId = messageId
      if (replyTo && threadId !== replyTo) {
        // Replies to existing messages inherit their thread; an explicit older-directive fallback uses reply_to as its own thread root.
        const target = state.messages.find((message) => message.id === replyTo && message.linkId === link.id)
        if (!target) threadId = replyTo
      }
      const envelope = this.buildEnvelope(identity, link, messageId, seq, input.type, payloadText, now, threadId, replyTo)
      const envelopeToken = encodeEnvelopeToken(envelope)
      if (envelopeToken.length > this.options.maxEnvelopeChars) {
        throw new CollabError("encrypted envelope exceeds configured size limit")
      }
      link.outboundSeq = seq
      const message: CollabMessageRecord = {
        id: messageId,
        linkId: link.id,
        peerNodeId: link.peer.nodeId,
        direction: "outbound",
        seq,
        type: input.type,
        payloadText,
        sentAt: now,
        receivedAt: null,
        status: "sent",
        note: null,
        threadId,
        replyTo,
      }
      state.messages.push(message)
      this.saveState()
      return {
        messageId,
        linkId: link.id,
        peerNodeId: link.peer.nodeId,
        seq,
        type: input.type,
        now,
        envelopeToken,
        threadId,
        replyTo,
      }
    })
    // Mailbox filesystem I/O occurs outside the SQLite write transaction. Local state is durable first;
    // if delivery fails the caller still gets the manual encrypted envelope token fallback.
    let transport: "mailbox" | "token" = "token"
    let mailboxPath: string | undefined
    let deliveryError: string | undefined
    if (this.options.mailboxDir) {
      try {
        const mailboxRoot = this.options.mailboxDir
        const inboxDir = ensurePrivateSubdirectory(mailboxRoot, "inbox", prepared.peerNodeId)
        const filename = `${String(prepared.now).padStart(16, "0")}-${String(prepared.seq).padStart(8, "0")}-${prepared.messageId}.sac`
        const tempPath = path.join(inboxDir, `.${prepared.messageId}.tmp`)
        mailboxPath = path.join(inboxDir, filename)
        writeFileSync(tempPath, prepared.envelopeToken, { encoding: "utf8", mode: 0o600, flag: "wx" })
        renameSync(tempPath, mailboxPath)
        transport = "mailbox"
      } catch (error) {
        deliveryError = collabPreview(error instanceof Error ? error.message : String(error), 200)
        transport = "token"
        mailboxPath = undefined
      }
    }
    return {
      messageId: prepared.messageId,
      linkId: prepared.linkId,
      peerNodeId: prepared.peerNodeId,
      seq: prepared.seq,
      type: prepared.type,
      transport,
      mailboxPath,
      envelopeToken: prepared.envelopeToken,
      deliveryError,
      threadId: prepared.threadId,
      replyTo: prepared.replyTo,
    }
  }

  receiveEnvelopeToken(token: unknown): CollabMessageView {
    const envelope = this.parseEnvelopeToken(token)
    return this.storeInbound(envelope)
  }

  private moveMailboxFile(source: string, targetKind: "processed" | "quarantine", nodeId: string): void {
    if (!this.options.mailboxDir) throw new CollabError("mailbox transport is not configured")
    const targetDir = ensurePrivateSubdirectory(this.options.mailboxDir, targetKind, nodeId)
    const base = path.basename(source)
    let target = path.join(targetDir, `${Date.now()}-${randomBytes(4).toString("hex")}-${base}`)
    if (existsSync(target)) target = `${target}.${randomBytes(4).toString("hex")}`
    renameSync(source, target)
  }

  private pruneMailboxArchiveDir(targetDir: string): void {
    try {
      const archived = readdirSync(targetDir)
        .filter((name) => name.endsWith(".sac"))
        .sort()
      for (const old of archived.slice(0, Math.max(0, archived.length - MAX_MAILBOX_ARCHIVED_FILES))) {
        rmSync(path.join(targetDir, old), { force: true })
      }
    } catch {
      // Archive retention cleanup is best-effort and must not invalidate an already accepted message.
    }
  }

  private secureMailboxDirectory(dirPath: string): void {
    try {
      ensurePrivateDirectory(dirPath)
    } catch (error) {
      throw new CollabError(
        `collaboration mailbox directory failed security checks: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  private secureMailboxSubdirectory(rootDir: string, ...segments: string[]): string {
    try {
      return ensurePrivateSubdirectory(rootDir, ...segments)
    } catch (error) {
      throw new CollabError(
        `collaboration mailbox directory failed security checks: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  syncInbox(input: { readonly maxFiles?: number } = {}): CollabSyncResult {
    if (!this.options.mailboxDir) {
      throw new CollabError("mailbox transport is not configured; use encrypted envelope tokens manually")
    }
    const identity = this.ensureIdentity()
    const mailboxRoot = this.options.mailboxDir
    this.secureMailboxDirectory(mailboxRoot)
    const inboxDir = path.join(mailboxRoot, "inbox", identity.nodeId)
    if (!existsSync(inboxDir)) return { processed: [], rejectedFiles: [], remainingFiles: 0 }
    this.secureMailboxSubdirectory(mailboxRoot, "inbox")
    this.secureMailboxDirectory(inboxDir)
    const maxFiles = Math.max(1, Math.min(500, Math.floor(input.maxFiles ?? 100)))
    const entries: string[] = []
    let seenEntries = 0
    let scanTruncated = false
    let directoryHandle: ReturnType<typeof opendirSync> | undefined
    try {
      directoryHandle = opendirSync(inboxDir)
      let rawEntriesScanned = 0
      for (;;) {
        const entry = directoryHandle.readSync()
        if (!entry) break
        if (rawEntriesScanned >= MAX_MAILBOX_SCAN_ENTRIES) {
          scanTruncated = true
          break
        }
        rawEntriesScanned += 1
        if (entry.name.startsWith(".") || !entry.name.endsWith(".sac")) continue
        seenEntries += 1
        entries.push(entry.name)
      }
    } catch {
      throw new CollabError("could not read collaboration inbox")
    } finally {
      try {
        directoryHandle?.closeSync()
      } catch {
        // ignore directory close failure after read completion/error
      }
    }
    entries.sort()
    const batch = entries.slice(0, maxFiles)
    const processed: CollabMessageView[] = []
    const rejectedFiles: { readonly file: string; readonly reason: string }[] = []
    const processedTargetDir = path.join(mailboxRoot, "processed", identity.nodeId)
    const quarantineTargetDir = path.join(mailboxRoot, "quarantine", identity.nodeId)
    let movedProcessed = false
    let movedRejected = false
    for (const name of batch) {
      const sourcePath = path.join(inboxDir, name)
      let preserveForQuarantine = true
      try {
        let linkInfo
        try {
          linkInfo = lstatSync(sourcePath)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === "ENOENT") {
            preserveForQuarantine = false
            throw new CollabError("mailbox entry disappeared before read")
          }
          throw new TransientMailboxReadError(`cannot inspect mailbox entry: ${code ?? String(error)}`)
        }
        if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
          preserveForQuarantine = false
          rejectedFiles.push({ file: name, reason: "unsafe non-regular mailbox entry rejected" })
          removeUnsafeMailboxEntry(sourcePath)
          continue
        }
        const maxBytes = this.options.maxEnvelopeChars + 1024
        if (linkInfo.size > maxBytes) {
          preserveForQuarantine = false
          rejectedFiles.push({ file: name, reason: "mailbox envelope file exceeds size limit; removed" })
          removeUnsafeMailboxEntry(sourcePath)
          continue
        }
        const token = readRegularFileNoFollow(sourcePath, maxBytes).toString("utf8").trim()
        const view = this.receiveEnvelopeToken(token)
        processed.push(view)
        this.moveMailboxFile(sourcePath, "processed", identity.nodeId)
        movedProcessed = true
      } catch (error) {
        if (error instanceof TransientMailboxReadError) {
          // Keep legitimate queued mail in place for retry instead of deleting/quarantining on transient fd/IO errors.
          continue
        }
        if (error instanceof UnsafeMailboxEntryError || error instanceof StorageSecurityError) preserveForQuarantine = false
        const reason = collabPreview(error instanceof Error ? error.message : String(error), 300)
        rejectedFiles.push({ file: name, reason })
        if (preserveForQuarantine) {
          try {
            this.moveMailboxFile(sourcePath, "quarantine", identity.nodeId)
            movedRejected = true
          } catch {
            // Leave file in place rather than silently trusting it.
          }
        } else {
          removeUnsafeMailboxEntry(sourcePath)
        }
      }
    }
    if (movedProcessed) this.pruneMailboxArchiveDir(processedTargetDir)
    if (movedRejected) this.pruneMailboxArchiveDir(quarantineTargetDir)
    return {
      processed,
      rejectedFiles,
      remainingFiles: scanTruncated
        ? Math.max(seenEntries - batch.length + 1, batch.length ? batch.length : 1)
        : Math.max(0, seenEntries - batch.length),
    }
  }

  listMessages(filter: {
    readonly status?: string
    readonly direction?: string
    readonly type?: string
    readonly linkId?: string
    readonly threadId?: string
    readonly limit?: number
    readonly includePayload?: boolean
  } = {}): CollabMessageView[] {
    const state = this.loadState()
    this.pruneState(state)
    const limit = Math.max(1, Math.min(200, Math.floor(filter.limit ?? 30)))
    return state.messages
      .map((message, insertionIndex) => ({ message, insertionIndex }))
      .filter(({ message }) => !filter.status || message.status === filter.status)
      .filter(({ message }) => !filter.direction || message.direction === filter.direction)
      .filter(({ message }) => !filter.type || message.type === filter.type)
      .filter(({ message }) => !filter.linkId || message.linkId === filter.linkId)
      .filter(
        ({ message }) =>
          !filter.threadId || message.threadId === filter.threadId || message.id === filter.threadId,
      )
      .sort((a, b) => b.message.sentAt - a.message.sentAt || b.insertionIndex - a.insertionIndex)
      .slice(0, limit)
      .map(({ message }) => this.messageView(message, Boolean(filter.includePayload)))
  }

  threadDigests(options: {
    readonly linkId?: string
    readonly threadId?: string
    readonly limit?: number
  } = {}): CollabThreadDigestResult {
    const state = this.loadState()
    this.pruneState(state)
    return summarizeCollabThreads(
      state.messages.map((message) => this.messageView(message, false)),
      options,
    )
  }

  hasAutoReceiveLinks(): boolean {
    const state = this.loadState()
    return state.links.some(
      (link) =>
        link.status === "active" &&
        link.canBeCalled.includes("auto.receive"),
    )
  }

  canClaimAutoDeliveries(maxPerHour = 60): boolean {
    const state = this.loadState()
    const now = this.now()
    const cutoff = now - 3_600_000
    const limit = Math.max(1, Math.min(10_000, Math.floor(maxPerHour)))
    return state.links.some((link) => {
      if (link.status !== "active" || !link.canBeCalled.includes("auto.receive")) return false
      const times = (link.autoDeliveryTimes ?? []).filter((time) => typeof time === "number" && time > cutoff)
      return times.length < limit
    })
  }

  claimAutoDeliveries(maxMessages = 2, maxPerHour = 60): CollabMessageView[] {
    return this.runExclusive(() => {

    const state = this.loadState()
    const now = this.now()
    let changed = false
    const delivered: CollabMessageView[] = []
    const candidates = state.messages
      .filter((message) => message.direction === "inbound" && message.status === "pending")
      .sort((a, b) => a.sentAt - b.sentAt)
    for (const message of candidates) {
      if (delivered.length >= Math.max(1, Math.min(20, Math.floor(maxMessages)))) break
      const link = state.links.find((item) => item.id === message.linkId && item.status === "active")
      if (!link) continue
      // Human-like automatic conversation delivery requires explicit mutual authorization of auto.receive.
      if (!link.canBeCalled.includes("auto.receive")) continue
      const cutoff = now - 3_600_000
      const times = (link.autoDeliveryTimes ?? []).filter((time) => typeof time === "number" && time > cutoff)
      if (times.length >= Math.max(1, Math.min(10_000, Math.floor(maxPerHour)))) {
        link.autoDeliveryTimes = times
        changed = true
        continue
      }
      times.push(now)
      link.autoDeliveryTimes = times
      message.status = "read"
      message.note = "auto-delivered to authorized session"
      message.autoDeliveryPending = true
      delivered.push(this.messageView(message, true))
      changed = true
    }
    if (changed) this.saveState()
    return delivered

    })
  }

  confirmAutoDeliveries(messageIds: readonly string[]): number {
    return this.runExclusive(() => {

    if (messageIds.length === 0) return 0
    const wanted = new Set(messageIds.slice(0, 20))
    const state = this.loadState()
    let confirmed = 0
    for (const message of state.messages) {
      if (
        wanted.has(message.id) &&
        message.direction === "inbound" &&
        message.status === "read" &&
        message.autoDeliveryPending === true
      ) {
        message.autoDeliveryPending = false
        confirmed += 1
      }
    }
    if (confirmed > 0) this.saveState()
    return confirmed

    })
  }

  restoreAutoDeliveries(messageIds: readonly string[]): number {
    return this.runExclusive(() => {

    if (messageIds.length === 0) return 0
    const wanted = new Set(messageIds.slice(0, 20))
    const state = this.loadState()
    let restored = 0
    for (const message of state.messages) {
      if (
        wanted.has(message.id) &&
        message.direction === "inbound" &&
        message.status === "read" &&
        message.note === "auto-delivered to authorized session" &&
        message.autoDeliveryPending === true
      ) {
        message.status = "pending"
        message.note = "auto-delivery failed before session injection; retry pending"
        message.autoDeliveryPending = false
        restored += 1
      }
    }
    if (restored > 0) this.saveState()
    return restored

    })
  }

  registerAcceptedTask(input: {
    readonly messageId: string
    readonly taskKey: string
    readonly taskMemoryId?: number | null
    readonly title?: string | null
  }): CollabAcceptedTaskView {
    return this.runExclusive(() => {

    const state = this.loadState()
    const message = state.messages.find((item) => item.id === input.messageId)
    if (!message && !state.acceptedTasks?.some((item) => item.messageId === input.messageId)) {
      throw new CollabError("accepted task directive message not found")
    }
    const linkId = message?.linkId ?? state.acceptedTasks!.find((item) => item.messageId === input.messageId)!.linkId
    const peerNodeId = message?.peerNodeId ?? state.acceptedTasks!.find((item) => item.messageId === input.messageId)!.peerNodeId
    const link = state.links.find((item) => item.id === linkId && item.status === "active")
    if (!link || link.localRole !== "child") throw new CollabError("authorized parent link is required to register accepted task")
    const key = typeof input.taskKey === "string" ? input.taskKey.trim().slice(0, 180) : ""
    if (!key.startsWith("task/collab/")) throw new CollabError("accepted collaboration task key is invalid")
    const existing = state.acceptedTasks!.find((item) => item.messageId === input.messageId)
    if (existing) return { ...existing }
    const record: CollabAcceptedTaskRecord = {
      messageId: input.messageId,
      linkId,
      peerNodeId,
      taskKey: key,
      taskMemoryId: typeof input.taskMemoryId === "number" ? input.taskMemoryId : null,
      title: collabPreview(input.title ?? "", 200),
      acceptedAt: this.now(),
    }
    state.acceptedTasks!.push(record)
    this.saveState()
    return { ...record }

    })
  }

  findAcceptedTask(input: { readonly taskKey?: string; readonly taskMemoryId?: number }): CollabAcceptedTaskView | null {
    const state = this.loadState()
    const match = state.acceptedTasks?.find(
      (item) =>
        (input.taskKey && item.taskKey === input.taskKey) ||
        (typeof input.taskMemoryId === "number" && item.taskMemoryId === input.taskMemoryId),
    )
    return match ? { ...match } : null
  }

  getAcceptedTasks(): CollabAcceptedTaskView[] {
    const state = this.loadState()
    return [...(state.acceptedTasks ?? [])].sort((a, b) => b.acceptedAt - a.acceptedAt).map((item) => ({ ...item }))
  }

  getMessage(messageId: string, status?: string, note?: string): CollabMessageView {
    return this.runExclusive(() => {

    const state = this.loadState()
    const message = state.messages.find((item) => item.id === messageId)
    if (!message) throw new CollabError("message not found")
    let changed = false
    if (status !== undefined) {
      if (!["read", "processed", "rejected"].includes(status)) {
        throw new CollabError("status must be read, processed or rejected")
      }
      if (message.direction !== "inbound") throw new CollabError("only inbound messages can change processing status")
      if (message.status === "processed" && status !== "processed") throw new CollabError("processed message status cannot regress")
      const nextNote = typeof note === "string" ? collabPreview(note, 300) : message.note ?? null
      if (message.status !== status || message.note !== nextNote || message.autoDeliveryPending === true) {
        message.status = status as CollabMessageStatus
        message.note = nextNote
        message.autoDeliveryPending = false
        changed = true
      }
    } else if (message.direction === "inbound" && message.status === "pending") {
      message.status = "read"
      message.autoDeliveryPending = false
      changed = true
    }
    if (changed) this.saveState()
    return this.messageView(message, true)

    })
  }

  authorizeTaskAcceptance(messageId: string): { readonly message: CollabMessageView; readonly link: CollabLinkView } {
    const state = this.loadState()
    const message = state.messages.find((item) => item.id === messageId)
    if (!message) throw new CollabError("message not found")
    if (message.direction !== "inbound") throw new CollabError("only inbound management directives can be accepted")
    if (message.type !== "task_assign") throw new CollabError(`message type is ${message.type}, not task_assign`)
    if (message.status !== "pending" && message.status !== "read") throw new CollabError(`message is already ${message.status}`)
    const link = state.links.find((item) => item.id === message.linkId && item.status === "active")
    if (!link) throw new CollabError("authorized management link is missing or revoked")
    if (link.mode !== "management" || link.localRole !== "child") {
      throw new CollabError("task directives are only accepted from an authorized parent manager")
    }
    if (!link.canBeCalled.includes("task.assign")) throw new CollabError("link does not grant task.assign")
    return { message: this.messageView(message, true), link: this.linkView(link) }
  }
}
