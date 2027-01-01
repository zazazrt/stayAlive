import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto"
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  rmdirSync,
  rmSync,
  writeSync,
  type Stats,
} from "node:fs"
import path from "node:path"
import { deflateRawSync, inflateRawSync } from "node:zlib"

const ENCRYPTED_FIELD_PREFIX_V1 = "enc:v1:"
const ENCRYPTED_FIELD_PREFIX_V2 = "enc:v2:"
const COMPRESSION_THRESHOLD_BYTES = 256
const MAX_DECOMPRESSED_FIELD_BYTES = 4 * 1024 * 1024
const SECRET_KEY_BYTES = 32
const SECRET_FILE_SUFFIX = ".stayalive-key"
const AT_REST_SALT = Buffer.from("stayAlive-at-rest-salt-v1", "utf8")
const AT_REST_INFO = Buffer.from("stayAlive-at-rest-aes-256-gcm-field-v1", "utf8")
const AT_REST_AAD = Buffer.from("stayAlive-at-rest-field-v1", "utf8")
const NOFOLLOW_FLAG = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0
const NONBLOCK_FLAG = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0

export class StorageSecurityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "StorageSecurityError"
  }
}

export class UnsafeMailboxEntryError extends StorageSecurityError {
  constructor(message: string) {
    super(message)
    this.name = "UnsafeMailboxEntryError"
  }
}

export class TransientMailboxReadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TransientMailboxReadError"
  }
}

const memoryStoreKeys = new WeakMap<object, Buffer>()

export function isMemorySqliteLocation(rawPath: string): boolean {
  if (!rawPath || rawPath === ":memory:") return true
  if (!rawPath.startsWith("file:")) return false
  const rest = rawPath.slice("file:".length)
  if (rest.startsWith("//") || rest.includes("#")) return false
  const queryIndex = rest.indexOf("?")
  const uriPath = queryIndex >= 0 ? rest.slice(0, queryIndex) : rest
  if (uriPath.toLowerCase() === ":memory:") return true
  if (queryIndex >= 0) {
    for (const pair of rest.slice(queryIndex + 1).split("&")) {
      const equals = pair.indexOf("=")
      if (equals <= 0) continue
      const key = pair.slice(0, equals).toLowerCase()
      const value = pair.slice(equals + 1).toLowerCase()
      if (key === "mode" && value === "memory") return true
    }
  }
  return false
}

function physicalDatabasePath(rawPath: string): string | undefined {
  if (!rawPath || isMemorySqliteLocation(rawPath)) return undefined
  if (rawPath.startsWith("file:")) {
    const rest = rawPath.slice("file:".length)
    if (rest.startsWith("//")) {
      throw new StorageSecurityError("SQLite file URIs with authority components are rejected for secure hardening")
    }
    if (rest.includes("#")) {
      throw new StorageSecurityError("SQLite file URIs with fragments are rejected for secure hardening")
    }
    const queryIndex = rest.indexOf("?")
    const encodedPath = queryIndex >= 0 ? rest.slice(0, queryIndex) : rest
    if (!encodedPath) throw new StorageSecurityError("SQLite file URI path must not be empty")
    let decoded: string
    try {
      decoded = decodeURIComponent(encodedPath)
    } catch {
      throw new StorageSecurityError("SQLite file URI has invalid percent encoding")
    }
    if (decoded.includes("\0")) throw new StorageSecurityError("SQLite file URI path contains NUL byte")
    return path.resolve(decoded)
  }
  return path.resolve(rawPath)
}

function decodeConfiguredMasterKey(raw: string): Buffer {
  const trimmed = raw.trim()
  let buffer: Buffer
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) buffer = Buffer.from(trimmed, "hex")
  else if (/^[A-Za-z0-9_-]{43}=?$/.test(trimmed)) buffer = Buffer.from(trimmed.replace(/=+$/, ""), "base64url")
  else buffer = Buffer.from(trimmed, "base64")
  if (buffer.length !== SECRET_KEY_BYTES) {
    throw new StorageSecurityError("STAYALIVE_SECRET_KEY must encode exactly 32 bytes")
  }
  return Buffer.from(buffer)
}

function assertOwnedRegularFile(filePath: string, info: Stats, label: string): void {
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new StorageSecurityError(`${label} must be a regular non-symlink file`)
  }
  if (typeof process.getuid === "function" && typeof info.uid === "number") {
    if (info.uid !== process.getuid()) {
      throw new StorageSecurityError(`${label} is not owned by the current user`)
    }
  }
}

function assertPrivateMode(info: Stats, label: string): void {
  const permissions = info.mode & 0o777
  if ((permissions & 0o077) !== 0 || (permissions & 0o100) !== 0) {
    throw new StorageSecurityError(`${label} has insecure permissions ${permissions.toString(8)}; expected owner-only without execute`)
  }
}

function assertSafeParentDirectory(parentPath: string): void {
  let info: Stats
  try {
    info = lstatSync(parentPath)
  } catch {
    throw new StorageSecurityError(`cannot inspect parent directory ${parentPath}`)
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new StorageSecurityError(`parent path cannot be a symlink or non-directory: ${parentPath}`)
  }
  // Shared world-writable non-sticky parents allow another user to replace/unlink files.
  if ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0) {
    throw new StorageSecurityError(`parent directory is group/world writable: ${parentPath}`)
  }
}

function fsyncDirectoryBestEffort(dirPath: string): void {
  let fd: number | undefined
  try {
    fd = openSync(dirPath, constants.O_RDONLY)
    fsyncSync(fd)
  } catch {
    // Directory fsync is unsupported on some filesystems; file itself is already fsynced.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

/**
 * Prepare a file-backed SQLite database for safe opening:
 * create its parent with restrictive defaults, reject symlink/non-regular targets,
 * pre-create new DB files with mode 0600 (avoiding a world-readable creation window),
 * and harden any existing WAL/SHM/journal sidecars before SQLite writes.
 */
export function prepareSqliteDatabasePath(dbPath: string): void {
  const physical = physicalDatabasePath(dbPath)
  if (!physical) return
  const parent = path.dirname(physical)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  assertSafeParentDirectory(parent)
  let info: Stats | undefined
  try {
    info = lstatSync(physical)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  if (!info) {
    const fd = openSync(
      physical,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_FLAG,
      0o600,
    )
    closeSync(fd)
    info = lstatSync(physical)
  }
  assertOwnedRegularFile(physical, info, "SQLite database file")
  if ((info.mode & 0o777) !== 0o600) chmodSync(physical, 0o600)
  hardenSqliteSidecars(dbPath)
}

export function hardenSqliteSidecars(dbPath: string): void {
  const physical = physicalDatabasePath(dbPath)
  if (!physical) return
  for (const candidate of [physical, `${physical}-wal`, `${physical}-shm`, `${physical}-journal`]) {
    let info: Stats
    try {
      info = lstatSync(candidate)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
      throw error
    }
    assertOwnedRegularFile(candidate, info, "SQLite sidecar file")
    if ((info.mode & 0o777) !== 0o600) chmodSync(candidate, 0o600)
  }
}

/**
 * Create/open a private directory that we own for mailbox storage or archive targets.
 * Rejects symlink targets instead of following them.
 */
export function ensurePrivateDirectory(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 })
  let info: Stats
  try {
    info = lstatSync(dirPath)
  } catch {
    throw new StorageSecurityError(`cannot inspect private directory ${dirPath}`)
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new StorageSecurityError(`private directory cannot be a symlink or non-directory: ${dirPath}`)
  }
  if (typeof process.getuid === "function" && typeof info.uid === "number" && info.uid !== process.getuid()) {
    throw new StorageSecurityError(`private directory is not owned by current user: ${dirPath}`)
  }
  try {
    if ((info.mode & 0o777) !== 0o700) chmodSync(dirPath, 0o700)
  } catch {
    throw new StorageSecurityError(`cannot enforce owner-only permissions on ${dirPath}`)
  }
}

/**
 * Validate/create each directory segment beneath an already-trusted root without following symlinks.
 */
export function ensurePrivateSubdirectory(rootDir: string, ...segments: string[]): string {
  let current = path.resolve(rootDir)
  ensurePrivateDirectory(current)
  for (const segment of segments) {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.includes("/") ||
      segment.includes("\\") ||
      segment.includes("\0")
    ) {
      throw new StorageSecurityError(`invalid private directory segment: ${segment}`)
    }
    const nextPath = path.join(current, segment)
    if (path.dirname(nextPath) !== current) {
      throw new StorageSecurityError(`private directory escaped its root: ${segment}`)
    }
    ensurePrivateDirectory(nextPath)
    current = nextPath
  }
  return current
}

/**
 * Bounded regular-file read resistant to symlink and FIFO/special-file tricks.
 * Opens with O_NOFOLLOW|O_NONBLOCK, verifies the opened fd is a regular file,
 * enforces maxBytes via fstat, and reads only from that same descriptor while detecting growth.
 */
export function readRegularFileNoFollow(filePath: string, maxBytes: number): Buffer {
  let fd: number
  try {
    fd = openSync(filePath, constants.O_RDONLY | NOFOLLOW_FLAG | NONBLOCK_FLAG)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ELOOP" || code === "ENOTDIR" || code === "EISDIR") {
      throw new UnsafeMailboxEntryError(`mailbox entry is a symlink/directory/non-regular path: ${code}`)
    }
    throw new TransientMailboxReadError(`cannot open mailbox entry safely: ${code ?? String(error)}`)
  }
  try {
    let info: Stats
    try {
      info = fstatSync(fd)
    } catch (error) {
      throw new TransientMailboxReadError(`cannot inspect opened mailbox entry: ${(error as Error).message}`)
    }
    if (!info.isFile()) throw new UnsafeMailboxEntryError("mailbox entry is not a regular file")
    if (info.size > maxBytes) throw new UnsafeMailboxEntryError("mailbox envelope file exceeds size limit")
    const capacity = Math.min(maxBytes + 1, Math.max(info.size + 1, 1))
    const buffer = Buffer.alloc(capacity)
    let offset = 0
    try {
      while (offset < capacity) {
        const read = readSync(fd, buffer, offset, capacity - offset, null)
        if (read <= 0) break
        offset += read
      }
    } catch (error) {
      throw new TransientMailboxReadError(`cannot read opened mailbox entry: ${(error as Error).message}`)
    }
    if (offset > info.size || offset > maxBytes) {
      throw new UnsafeMailboxEntryError("mailbox envelope file changed while reading or exceeds size limit")
    }
    return buffer.subarray(0, offset)
  } finally {
    try {
      closeSync(fd)
    } catch {}
  }
}

export function removeUnsafeMailboxEntry(filePath: string): void {
  try {
    const info = lstatSync(filePath)
    if (info.isSymbolicLink() || !info.isDirectory()) {
      rmSync(filePath, { force: true })
    } else {
      // Never recurse into attacker-controlled directories; remove only if empty.
      rmdirSync(filePath)
    }
  } catch {
    // Best-effort cleanup of malicious or racing entries.
  }
}

/**
 * Application-layer field encryption for collaboration identity keys/message payloads stored in SQLite.
 * A random 256-bit master key lives outside the database in an owner-only sidecar file
 * (<db>.stayalive-key), or is injected via STAYALIVE_SECRET_KEY / STAYALIVE_SECRET_KEY_FILE.
 * Copied SQLite/WAL backups alone therefore no longer expose private signing/encryption keys or payload plaintext.
 */
export class AtRestSecrets {
  private readonly dbPath: string
  private readonly memoryScope: object
  private readonly derivedFieldKeys = new Map<string, Buffer>()
  private key: Buffer | undefined

  constructor(dbPath: string, memoryScope: object) {
    this.dbPath = dbPath
    this.memoryScope = memoryScope
    const envKey = process.env.STAYALIVE_SECRET_KEY
    if (envKey && envKey.trim().length > 0) this.key = decodeConfiguredMasterKey(envKey)
  }

  private keyFilePath(): string | undefined {
    const override = process.env.STAYALIVE_SECRET_KEY_FILE?.trim()
    if (override) return path.resolve(override)
    const physical = physicalDatabasePath(this.dbPath)
    return physical ? `${physical}${SECRET_FILE_SUFFIX}` : undefined
  }

  private loadOrCreateMasterKey(requiredExisting: boolean): Buffer {
    if (this.key) return this.key
    if (!process.env.STAYALIVE_SECRET_KEY_FILE?.trim() && !physicalDatabasePath(this.dbPath)) {
      const existing = memoryStoreKeys.get(this.memoryScope)
      if (existing) {
        this.key = existing
        return existing
      }
      if (requiredExisting) {
        throw new StorageSecurityError("secret key for in-memory encrypted collaboration state is unavailable")
      }
      const generated = randomBytes(SECRET_KEY_BYTES)
      memoryStoreKeys.set(this.memoryScope, generated)
      this.key = generated
      return generated
    }
    const keyPath = this.keyFilePath()
    if (!keyPath) throw new StorageSecurityError("cannot resolve secret key file path")
    let info: Stats | undefined
    try {
      info = lstatSync(keyPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    if (!info) {
      if (requiredExisting) {
        throw new StorageSecurityError("encrypted collaboration state exists but its secret key file is missing")
      }
      const parentDir = path.dirname(keyPath)
      mkdirSync(parentDir, { recursive: true, mode: 0o700 })
      assertSafeParentDirectory(parentDir)
      const fd = openSync(
        keyPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_FLAG,
        0o600,
      )
      try {
        const generated = randomBytes(SECRET_KEY_BYTES)
        let offset = 0
        while (offset < generated.length) offset += writeSync(fd, generated, offset, generated.length - offset)
        fchmodSync(fd, 0o600)
        fsyncSync(fd)
        this.key = generated
        return generated
      } finally {
        closeSync(fd)
        fsyncDirectoryBestEffort(parentDir)
      }
    }
    // Read through an O_NOFOLLOW descriptor and validate owner/mode/length via fstat on that same fd.
    let fd: number
    try {
      fd = openSync(keyPath, constants.O_RDONLY | NOFOLLOW_FLAG | NONBLOCK_FLAG)
    } catch (error) {
      throw new StorageSecurityError(`cannot safely open secret key file: ${(error as Error).message}`)
    }
    try {
      const openedInfo = fstatSync(fd)
      assertOwnedRegularFile(keyPath, openedInfo, "secret key file")
      assertPrivateMode(openedInfo, "secret key file")
      if (openedInfo.size !== SECRET_KEY_BYTES) throw new StorageSecurityError("secret key file has invalid length")
      const stored = Buffer.alloc(SECRET_KEY_BYTES)
      let offset = 0
      while (offset < stored.length) {
        const read = readSync(fd, stored, offset, stored.length - offset, null)
        if (read <= 0) throw new StorageSecurityError("secret key file ended unexpectedly")
        offset += read
      }
      const extra = Buffer.alloc(1)
      if (readSync(fd, extra, 0, 1, null) !== 0) throw new StorageSecurityError("secret key file grew unexpectedly")
      this.key = stored
      return stored
    } finally {
      closeSync(fd)
    }
  }

  private fieldKey(context: string, requiredExisting = false): Buffer {
    if (!context || context.length === 0 || context.length > 512) {
      throw new StorageSecurityError("encryption field context must be a non-empty bounded string")
    }
    const cached = this.derivedFieldKeys.get(context)
    if (cached) return cached
    const master = this.loadOrCreateMasterKey(requiredExisting)
    const info = Buffer.concat([AT_REST_INFO, Buffer.from([0]), Buffer.from(context, "utf8")])
    const derived = Buffer.from(hkdfSync("sha256", master, AT_REST_SALT, info, SECRET_KEY_BYTES))
    if (this.derivedFieldKeys.size >= 1024) {
      const oldest = this.derivedFieldKeys.keys().next().value
      if (oldest !== undefined) this.derivedFieldKeys.delete(oldest)
    }
    this.derivedFieldKeys.set(context, derived)
    return derived
  }

  private fieldAad(context: string): Buffer {
    return Buffer.concat([AT_REST_AAD, Buffer.from([0]), Buffer.from(context, "utf8")])
  }

  isEncrypted(stored: string): boolean {
    return (
      typeof stored === "string" &&
      (stored.startsWith(ENCRYPTED_FIELD_PREFIX_V1) || stored.startsWith(ENCRYPTED_FIELD_PREFIX_V2))
    )
  }

  encryptString(plaintext: string, context: string): string {
    const key = this.fieldKey(context, false)
    const raw = Buffer.from(plaintext, "utf8")
    if (raw.length > MAX_DECOMPRESSED_FIELD_BYTES) {
      throw new StorageSecurityError(`${context} exceeds maximum encrypted field size`)
    }
    let payload: Buffer = raw
    let version: "v1" | "v2" = "v1"
    if (raw.length >= COMPRESSION_THRESHOLD_BYTES) {
      const compressed = deflateRawSync(raw)
      if (compressed.length + 16 < raw.length) {
        payload = compressed
        version = "v2"
      }
    }
    const iv = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", key, iv)
    cipher.setAAD(this.fieldAad(context))
    const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()])
    const tag = cipher.getAuthTag()
    const prefix = version === "v2" ? ENCRYPTED_FIELD_PREFIX_V2 : ENCRYPTED_FIELD_PREFIX_V1
    return `${prefix}${iv.toString("base64url")}:${tag.toString("base64url")}:${ciphertext.toString("base64url")}`
  }

  decryptString(stored: string, context: string): string {
    if (!this.isEncrypted(stored)) return stored
    const parts = stored.split(":")
    if (parts.length !== 5 || parts[0] !== "enc" || (parts[1] !== "v1" && parts[1] !== "v2")) {
      throw new StorageSecurityError(`invalid encrypted field format for ${context}`)
    }
    const version = parts[1]
    let iv: Buffer
    let tag: Buffer
    let ciphertext: Buffer
    try {
      iv = Buffer.from(parts[2], "base64url")
      tag = Buffer.from(parts[3], "base64url")
      ciphertext = Buffer.from(parts[4], "base64url")
    } catch {
      throw new StorageSecurityError(`invalid encrypted field encoding for ${context}`)
    }
    if (iv.length !== 12 || tag.length !== 16) throw new StorageSecurityError(`invalid encrypted field parameters for ${context}`)
    let key: Buffer
    try {
      key = this.fieldKey(context, true)
    } catch (error) {
      throw new StorageSecurityError(
        `${context} cannot be decrypted because its secret key is unavailable or invalid: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    let plaintextBytes: Buffer
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, iv)
      decipher.setAAD(this.fieldAad(context))
      decipher.setAuthTag(tag)
      plaintextBytes = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    } catch {
      throw new StorageSecurityError(`${context} authentication/decryption failed`)
    }
    if (version === "v1") return plaintextBytes.toString("utf8")
    try {
      return inflateRawSync(plaintextBytes, { maxOutputLength: MAX_DECOMPRESSED_FIELD_BYTES }).toString("utf8")
    } catch {
      throw new StorageSecurityError(`${context} authenticated compression payload could not be decompressed`)
    }
  }
}
