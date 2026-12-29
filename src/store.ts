import { mkdirSync } from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"

export type MemoryKind =
  | "fact"
  | "preference"
  | "requirement"
  | "skill"
  | "decision"
  | "task"
  | "note"

export const MEMORY_KINDS: readonly MemoryKind[] = [
  "fact",
  "preference",
  "requirement",
  "skill",
  "decision",
  "task",
  "note",
]

export interface MemoryRecord {
  readonly id: number
  readonly key: string | null
  readonly kind: MemoryKind
  readonly content: string
  readonly tags: readonly string[]
  readonly scope: string
  readonly session_id: string | null
  readonly importance: number
  readonly pinned: boolean
  readonly created_at: number
  readonly updated_at: number
  readonly last_read_at: number | null
  readonly read_count: number
}

export interface MemoryInput {
  readonly key?: string | null
  readonly kind?: MemoryKind
  readonly content: string
  readonly tags?: readonly string[]
  readonly scope?: string
  readonly session_id?: string | null
  readonly importance?: number
  readonly pinned?: boolean
}

export interface MemoryQuery {
  readonly kind?: MemoryKind
  readonly tag?: string
  readonly scope?: string | null
  readonly pinned?: boolean
  readonly query?: string
  readonly include_content?: boolean
  readonly limit?: number
  readonly max_chars?: number
}

export interface MemoryUpdate {
  readonly key?: string | null
  readonly kind?: MemoryKind
  readonly content?: string
  readonly tags?: readonly string[]
  readonly scope?: string
  readonly importance?: number
  readonly pinned?: boolean
  readonly touch?: boolean
}

interface SqliteStatement {
  run(...params: unknown[]): { changes?: number; lastInsertRowid?: number | bigint }
  get(...params: unknown[]): Record<string, unknown> | undefined
  all(...params: unknown[]): Record<string, unknown>[]
}

interface SqliteDatabase {
  exec(sql: string): void
  prepare(sql: string): SqliteStatement
  close(): void
}

interface SqliteModule {
  DatabaseSync: new (location: string, options?: Record<string, unknown>) => SqliteDatabase
}

const require = createRequire(import.meta.url)

let cachedModule: SqliteModule | undefined

function loadSqlite(): SqliteModule {
  if (cachedModule) return cachedModule
  const names = ["node:sqlite", "better-sqlite3"]
  const errors: string[] = []
  for (const name of names) {
    try {
      const mod = require(name) as SqliteModule
      if (typeof mod.DatabaseSync === "function") {
        cachedModule = mod
        return mod
      }
      errors.push(`${name}: missing DatabaseSync`)
    } catch (error) {
      errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new Error(
    `stayAlive needs SQLite support. Use Node.js >= 22 (built-in node:sqlite) or install better-sqlite3. Tried: ${errors.join("; ")}`,
  )
}

export function defaultDatabasePath(): string {
  const explicit = process.env.STAYALIVE_DB ?? process.env.OPENCODE_STAYALIVE_DB
  if (explicit) return path.resolve(explicit)
  const dataHome =
    process.env.XDG_DATA_HOME ??
    (process.platform === "linux"
      ? path.join(os.homedir(), ".local", "share")
      : process.platform === "darwin"
        ? path.join(os.homedir(), "Library", "Application Support")
        : process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"))
  return path.join(dataHome, "opencode", "stayalive", "memory.db")
}

const SCHEMA_VERSION = 1

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT UNIQUE,
  kind TEXT NOT NULL DEFAULT 'note',
  content TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  scope TEXT NOT NULL DEFAULT 'global',
  session_id TEXT,
  importance INTEGER NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_read_at INTEGER,
  read_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_memories_kind ON memories(kind);
CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope);
CREATE INDEX IF NOT EXISTS idx_memories_pinned ON memories(pinned);
CREATE INDEX IF NOT EXISTS idx_memories_updated ON memories(updated_at DESC);

CREATE TABLE IF NOT EXISTS memory_reads (
  memory_id INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  read_at INTEGER NOT NULL,
  PRIMARY KEY (memory_id, session_id)
);

CREATE INDEX IF NOT EXISTS idx_memory_reads_session ON memory_reads(session_id);
`

function parseTags(raw: unknown): string[] {
  if (typeof raw !== "string") return []
  try {
    const value = JSON.parse(raw)
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
  } catch {
    return []
  }
}

function normalizeTags(tags: readonly string[] | undefined): string[] {
  if (!tags) return []
  const seen = new Set<string>()
  for (const raw of tags) {
    for (const part of raw.split(",")) {
      const tag = part.trim().toLowerCase().replace(/^#/, "")
      if (tag && !seen.has(tag)) seen.add(tag)
    }
  }
  return [...seen].sort()
}

function normalizeKey(key: string | null | undefined): string | null {
  if (key === undefined || key === null) return null
  const value = key.trim()
  return value ? value : null
}

function clampImportance(value: number | undefined): number {
  if (value === undefined || Number.isNaN(value)) return 3
  return Math.max(1, Math.min(5, Math.round(value)))
}

function rowToRecord(row: Record<string, unknown>): MemoryRecord {
  return {
    id: Number(row.id),
    key: row.key === null || row.key === undefined ? null : String(row.key),
    kind: String(row.kind ?? "note") as MemoryKind,
    content: String(row.content ?? ""),
    tags: parseTags(row.tags),
    scope: String(row.scope ?? "global"),
    session_id: row.session_id === null || row.session_id === undefined ? null : String(row.session_id),
    importance: Number(row.importance ?? 3),
    pinned: Number(row.pinned ?? 0) === 1,
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0),
    last_read_at:
      row.last_read_at === null || row.last_read_at === undefined ? null : Number(row.last_read_at),
    read_count: Number(row.read_count ?? 0),
  }
}

export class MemoryStore {
  readonly path: string
  private db: SqliteDatabase | undefined

  constructor(databasePath?: string) {
    this.path = databasePath && databasePath.length > 0 ? this.resolvePath(databasePath) : defaultDatabasePath()
  }

  private resolvePath(input: string): string {
    if (input === ":memory:" || input.startsWith("file:")) return input
    return path.isAbsolute(input) ? input : path.resolve(input)
  }

  private connection(): SqliteDatabase {
    if (this.db) return this.db
    const sqlite = loadSqlite()
    const isMemory = this.path === ":memory:" || this.path.startsWith("file:")
    if (!isMemory) mkdirSync(path.dirname(this.path), { recursive: true })
    const db = new sqlite.DatabaseSync(this.path)
    db.exec("PRAGMA foreign_keys = ON")
    db.exec("PRAGMA busy_timeout = 5000")
    if (!isMemory) db.exec("PRAGMA journal_mode = WAL")
    db.exec(SCHEMA)
    const current = db.prepare("SELECT value FROM meta WHERE key = ?").get("schema_version")
    if (!current) {
      db.prepare("INSERT INTO meta(key, value) VALUES(?, ?)").run("schema_version", String(SCHEMA_VERSION))
    }
    this.db = db
    return db
  }

  close(): void {
    if (!this.db) return
    try {
      this.db.close()
    } finally {
      this.db = undefined
    }
  }

  upsert(input: MemoryInput): MemoryRecord {
    const db = this.connection()
    const now = Date.now()
    const key = normalizeKey(input.key)
    const kind = input.kind ?? "note"
    const tags = normalizeTags(input.tags)
    const scope = (input.scope ?? "global").trim() || "global"
    const importance = clampImportance(input.importance)
    const pinned = input.pinned ? 1 : 0
    const content = input.content.trim()
    if (!content) throw new Error("Memory content must not be empty")

    if (key !== null) {
      const existingRow = db.prepare("SELECT * FROM memories WHERE key = ?").get(key)
      if (existingRow) {
        const existing = rowToRecord(existingRow)
        const mergedKind = input.kind ?? existing.kind
        const mergedTags = input.tags !== undefined ? tags : existing.tags
        const mergedScope = input.scope !== undefined && input.scope.trim() !== "" ? scope : existing.scope
        const mergedImportance =
          input.importance !== undefined ? importance : existing.importance
        const mergedPinned = input.pinned !== undefined ? pinned : existing.pinned ? 1 : 0
        db.prepare(
          `UPDATE memories SET kind = ?, content = ?, tags = ?, scope = ?, importance = ?, pinned = ?, updated_at = ?
           WHERE id = ?`,
        ).run(
          mergedKind,
          content,
          JSON.stringify(mergedTags),
          mergedScope,
          mergedImportance,
          mergedPinned,
          now,
          existing.id,
        )
        if (input.session_id !== undefined && input.session_id !== null) {
          db.prepare("UPDATE memories SET session_id = ? WHERE id = ?").run(input.session_id, existing.id)
        }
        return this.getById(existing.id)!
      }
    }

    const result = db
      .prepare(
        `INSERT INTO memories(key, kind, content, tags, scope, session_id, importance, pinned, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        key,
        kind,
        content,
        JSON.stringify(tags),
        scope,
        input.session_id ?? null,
        importance,
        pinned,
        now,
        now,
      )
    return this.getById(Number(result.lastInsertRowid))!
  }

  getById(id: number): MemoryRecord | undefined {
    const row = this.connection().prepare("SELECT * FROM memories WHERE id = ?").get(id)
    return row ? rowToRecord(row) : undefined
  }

  getByKey(key: string): MemoryRecord | undefined {
    const row = this.connection().prepare("SELECT * FROM memories WHERE key = ?").get(key)
    return row ? rowToRecord(row) : undefined
  }

  update(id: number, patch: MemoryUpdate): MemoryRecord | undefined {
    const db = this.connection()
    const existing = this.getById(id)
    if (!existing) return undefined
    const now = Date.now()

    let key = existing.key
    if ("key" in patch) {
      const nextKey = normalizeKey(patch.key)
      if (nextKey !== existing.key) {
        if (nextKey !== null) {
          const clash = db.prepare("SELECT id FROM memories WHERE key = ? AND id != ?").get(nextKey, id)
          if (clash) throw new Error(`Memory key already exists: ${nextKey}`)
        }
        key = nextKey
      }
    }

    const kind = patch.kind ?? existing.kind
    const content = patch.content !== undefined ? patch.content.trim() : existing.content
    if (!content) throw new Error("Memory content must not be empty")
    const tags = patch.tags !== undefined ? normalizeTags(patch.tags) : existing.tags
    const scope = patch.scope !== undefined ? patch.scope.trim() || "global" : existing.scope
    const importance = patch.importance !== undefined ? clampImportance(patch.importance) : existing.importance
    const pinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing.pinned ? 1 : 0

    db.prepare(
      `UPDATE memories SET key = ?, kind = ?, content = ?, tags = ?, scope = ?, importance = ?, pinned = ?, updated_at = ?
       WHERE id = ?`,
    ).run(key, kind, content, JSON.stringify(tags), scope, importance, pinned, now, id)

    if (patch.touch) this.markRead(id)
    return this.getById(id)
  }

  delete(id?: number, key?: string): boolean {
    const db = this.connection()
    if (id !== undefined) {
      const result = db.prepare("DELETE FROM memories WHERE id = ?").run(id)
      return Number(result.changes ?? 0) > 0
    }
    if (key !== undefined) {
      const result = db.prepare("DELETE FROM memories WHERE key = ?").run(key)
      return Number(result.changes ?? 0) > 0
    }
    return false
  }

  markRead(id: number, sessionId?: string): MemoryRecord | undefined {
    const db = this.connection()
    const now = Date.now()
    const record = this.getById(id)
    if (!record) return undefined
    db.prepare("UPDATE memories SET last_read_at = ?, read_count = read_count + 1 WHERE id = ?").run(now, id)
    if (sessionId) {
      db.prepare(
        `INSERT INTO memory_reads(memory_id, session_id, read_at) VALUES(?, ?, ?)
         ON CONFLICT(memory_id, session_id) DO UPDATE SET read_at = excluded.read_at`,
      ).run(id, sessionId, now)
    }
    return this.getById(id)
  }

  list(query: MemoryQuery = {}): MemoryRecord[] {
    const db = this.connection()
    const clauses: string[] = []
    const params: unknown[] = []

    if (query.kind !== undefined) {
      clauses.push("kind = ?")
      params.push(query.kind)
    }
    if (query.scope !== undefined && query.scope !== null) {
      clauses.push("scope = ?")
      params.push(query.scope)
    }
    if (query.pinned !== undefined) {
      clauses.push("pinned = ?")
      params.push(query.pinned ? 1 : 0)
    }
    if (query.tag !== undefined && query.tag.length > 0) {
      const tag = query.tag.toLowerCase().replace(/^#/, "")
      clauses.push("EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)")
      params.push(tag)
    }
    if (query.query !== undefined && query.query.trim().length > 0) {
      const text = `%${query.query.trim().toLowerCase()}%`
      clauses.push("(lower(content) LIKE ? OR lower(key) LIKE ? OR lower(tags) LIKE ?)")
      params.push(text, text, text)
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""
    const order =
      query.query !== undefined && query.query.trim().length > 0
        ? "ORDER BY pinned DESC, importance DESC, updated_at DESC"
        : "ORDER BY pinned DESC, importance DESC, updated_at DESC"
    const limit = Math.max(1, Math.min(500, query.limit ?? 50))
    const needle = query.query?.trim().toLowerCase()
    const fetchLimit = needle ? Math.max(limit * 4, 100) : limit
    const rows = db.prepare(`SELECT * FROM memories ${where} ${order} LIMIT ?`).all(...params, fetchLimit)
    let records = rows.map(rowToRecord)

    if (needle) {
      records = records
        .map((record) => ({ record, score: this.score(record, needle) }))
        .sort(
          (a, b) =>
            b.score - a.score ||
            Number(b.record.pinned) - Number(a.record.pinned) ||
            b.record.importance - a.record.importance ||
            b.record.updated_at - a.record.updated_at,
        )
        .map((item) => item.record)
        .slice(0, limit)
    }
    return records
  }

  private score(record: MemoryRecord, needle: string): number {
    let score = record.pinned ? 100 : record.importance * 10
    const lowerContent = record.content.toLowerCase()
    if (record.key?.toLowerCase() === needle) score += 80
    else if (record.key?.toLowerCase().includes(needle)) score += 30
    if (record.tags.includes(needle)) score += 25
    score += countOccurrences(lowerContent, needle) * 4
    return score
  }

  readSessionMemories(sessionId: string, limit = 20): MemoryRecord[] {
    const db = this.connection()
    const rows = db
      .prepare("SELECT * FROM memory_reads WHERE session_id = ? ORDER BY read_at DESC LIMIT ?")
      .all(sessionId, limit)
    const ids = rows.map((row) => Number(row.memory_id)).filter((id) => Number.isFinite(id))
    if (ids.length === 0) return []
    const placeholders = ids.map(() => "?").join(",")
    const records = db
      .prepare(`SELECT * FROM memories WHERE id IN (${placeholders})`)
      .all(...ids)
      .map(rowToRecord)
    const byId = new Map(records.map((record) => [record.id, record]))
    return ids.map((id) => byId.get(id)).filter((record): record is MemoryRecord => record !== undefined)
  }

  pinnedRecords(): MemoryRecord[] {
    return this.list({ pinned: true, limit: 200 })
  }

  stats(): { total: number; pinned: number; kinds: Record<string, number>; scopes: Record<string, number>; bytes: number } {
    const db = this.connection()
    const total = Number(db.prepare("SELECT COUNT(*) AS n FROM memories").get()?.n ?? 0)
    const pinned = Number(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE pinned = 1").get()?.n ?? 0)
    const bytes = Number(db.prepare("SELECT COALESCE(SUM(length(content)), 0) AS n FROM memories").get()?.n ?? 0)
    const kinds: Record<string, number> = {}
    for (const row of db.prepare("SELECT kind, COUNT(*) AS n FROM memories GROUP BY kind").all()) {
      kinds[String(row.kind)] = Number(row.n)
    }
    const scopes: Record<string, number> = {}
    for (const row of db.prepare("SELECT scope, COUNT(*) AS n FROM memories GROUP BY scope").all()) {
      scopes[String(row.scope)] = Number(row.n)
    }
    return { total, pinned, kinds, scopes, bytes }
  }

  clear(): number {
    const db = this.connection()
    const count = Number(db.prepare("SELECT COUNT(*) AS n FROM memories").get()?.n ?? 0)
    db.exec("DELETE FROM memory_reads")
    db.exec("DELETE FROM memories")
    return count
  }
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let index = haystack.indexOf(needle)
  while (index !== -1 && count < 10) {
    count++
    index = haystack.indexOf(needle, index + needle.length)
  }
  return count
}
