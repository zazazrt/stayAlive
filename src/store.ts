import { mkdirSync } from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { parseTaskContent, renderTaskContent, type TaskStatus } from "./tasks.ts"
import { hardenSqliteSidecars, isMemorySqliteLocation, prepareSqliteDatabasePath } from "./storage-security.ts"

export type MemoryKind =
  | "requirement"
  | "preference"
  | "important_info"
  | "key_memory"
  | "skill"
  | "task"
  | "goal"

export const MEMORY_KINDS: readonly MemoryKind[] = [
  "requirement",
  "preference",
  "important_info",
  "key_memory",
  "skill",
  "task",
  "goal",
]

const KIND_ALIASES: Readonly<Record<string, MemoryKind>> = {
  requirement: "requirement",
  requirements: "requirement",
  preference: "preference",
  preferences: "preference",
  fact: "important_info",
  facts: "important_info",
  important_info: "important_info",
  important_information: "important_info",
  important: "important_info",
  info: "important_info",
  decision: "key_memory",
  decisions: "key_memory",
  note: "key_memory",
  notes: "key_memory",
  key_memory: "key_memory",
  key_memories: "key_memory",
  memory: "key_memory",
  skill: "skill",
  skills: "skill",
  task: "task",
  tasks: "task",
  task_list: "task",
  task_lists: "task",
  checklist: "task",
  goal: "goal",
  goals: "goal",
  objective: "goal",
}

export function normalizeKind(value: unknown): MemoryKind | undefined {
  if (typeof value !== "string") return undefined
  const key = value.trim().toLowerCase().replace(/[\s\-]+/g, "_")
  return KIND_ALIASES[key] ?? KIND_ALIASES[key.replace(/e?s$/, "")] ?? undefined
}

export interface MemoryRecord {
  readonly id: number
  readonly key: string | null
  readonly kind: MemoryKind
  readonly content: string
  readonly title: string | null
  readonly status: string | null
  readonly category: string | null
  readonly description: string | null
  readonly goal: string | null
  readonly topic: string | null
  readonly trigger: string | null
  readonly source: string
  readonly tags: readonly string[]
  readonly scope: string
  readonly session_id: string | null
  readonly importance: number
  readonly pinned: boolean
  readonly created_at: number
  readonly updated_at: number
  readonly last_read_at: number | null
  readonly read_count: number
  readonly completed_at: number | null
}

export interface MemoryInput {
  readonly key?: string | null
  readonly kind?: MemoryKind | string
  readonly content?: string
  readonly title?: string | null
  readonly status?: string | null
  readonly category?: string | null
  readonly description?: string | null
  readonly goal?: string | null
  readonly topic?: string | null
  readonly trigger?: string | null
  readonly source?: string | null
  readonly tags?: readonly string[]
  readonly scope?: string
  readonly session_id?: string | null
  readonly importance?: number
  readonly pinned?: boolean
}

export interface MemoryQuery {
  readonly kind?: MemoryKind | string
  readonly tag?: string
  readonly scope?: string | null
  readonly pinned?: boolean
  readonly query?: string
  readonly limit?: number
}

export interface MemoryUpdate extends Partial<MemoryInput> {
  readonly touch?: boolean
}

export interface LegacyMemoryRow {
  readonly id?: number
  readonly key?: string | null
  readonly kind?: string
  readonly content?: string
  readonly tags?: string | ReadonlyArray<string>
  readonly scope?: string
  readonly session_id?: string | null
  readonly importance?: number
  readonly pinned?: number | boolean
  readonly created_at?: number
  readonly updated_at?: number
  readonly last_read_at?: number | null
  readonly read_count?: number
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

export interface CollabMessageStorageRow {
  readonly id: string
  readonly linkId: string
  readonly peerNodeId: string
  readonly direction: "outbound" | "inbound"
  readonly seq: number
  readonly type: string
  readonly sentAt: number
  readonly payloadText: string
  readonly status: string
  readonly note: string | null
  readonly receivedAt: number | null
  readonly threadId: string | null
  readonly replyTo: string | null
  readonly autoDeliveryPending: boolean
}

export interface CollabMessageStorageChanges {
  readonly upserts: readonly CollabMessageStorageRow[]
  readonly deleteIds: readonly string[]
}

interface TaskRowItem {
  readonly position: number
  readonly title: string
  readonly status: TaskStatus
  readonly notes: string | null
}

interface FullRecord extends MemoryRecord {
  readonly readItems?: readonly TaskRowItem[]
}

const require = createRequire(import.meta.url)

let cachedModule: SqliteModule | undefined

function wrapBetterSqlite(mod: unknown): SqliteModule | undefined {
  const candidate = mod as { DatabaseSync?: unknown; Database?: unknown; default?: unknown }
  const Ctor =
    typeof candidate?.DatabaseSync === "function"
      ? candidate.DatabaseSync
      : typeof candidate?.Database === "function"
        ? candidate.Database
        : typeof candidate?.default === "function"
          ? candidate.default
          : typeof mod === "function"
            ? mod
            : undefined
  if (typeof Ctor !== "function") return undefined
  type RawStatement = {
    run(...params: unknown[]): { changes?: number; lastInsertRowid?: number | bigint }
    get(...params: unknown[]): Record<string, unknown> | undefined
    all(...params: unknown[]): Record<string, unknown>[]
  }
  type RawDatabase = {
    exec(sql: string): void
    prepare(sql: string): RawStatement
    close(): void
  }
  return {
    DatabaseSync: class {
      private db: RawDatabase
      constructor(location: string, options?: Record<string, unknown>) {
        this.db = new (Ctor as new (location: string, options?: Record<string, unknown>) => RawDatabase)(location, options)
      }
      exec(sql: string): void {
        this.db.exec(sql)
      }
      prepare(sql: string): SqliteStatement {
        const statement = this.db.prepare(sql)
        return {
          run: (...params: unknown[]) => statement.run(...params),
          get: (...params: unknown[]) => statement.get(...params),
          all: (...params: unknown[]) => statement.all(...params),
        }
      }
      close(): void {
        this.db.close()
      }
    },
  }
}

function loadSqlite(): SqliteModule {
  if (cachedModule) return cachedModule
  const names = ["node:sqlite", "better-sqlite3"]
  const errors: string[] = []
  for (const name of names) {
    try {
      const mod = require(name)
      if (mod && typeof mod === "object" && typeof (mod as SqliteModule).DatabaseSync === "function") {
        cachedModule = mod as SqliteModule
        return cachedModule
      }
      const wrapped = wrapBetterSqlite(mod)
      if (wrapped) {
        cachedModule = wrapped
        return wrapped
      }
      errors.push(`${name}: unsupported exports`)
    } catch (error) {
      errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new Error(
    `stayAlive needs SQLite support. Use Node.js >= 22 (built-in node:sqlite) or install better-sqlite3. Tried: ${errors.join("; ")}`,
  )
}

function expandHome(input: string): string {
  if (input === "~") return os.homedir()
  if (input.startsWith("~/") || input.startsWith("~\\")) return path.join(os.homedir(), input.slice(2))
  return input
}

export function defaultDatabasePath(): string {
  const explicit = process.env.STAYALIVE_DB ?? process.env.OPENCODE_STAYALIVE_DB
  if (explicit) return path.resolve(expandHome(explicit))
  const dataHome =
    process.env.XDG_DATA_HOME ??
    (process.platform === "linux"
      ? path.join(os.homedir(), ".local", "share")
      : process.platform === "darwin"
        ? path.join(os.homedir(), "Library", "Application Support")
        : process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"))
  return path.join(dataHome, "opencode", "stayalive", "memory.db")
}

const SCHEMA_VERSION = 3

const REQUIREMENT_STATUSES = ["active", "in_progress", "fulfilled", "superseded", "cancelled"] as const
const GOAL_STATUSES = ["active", "paused", "completed", "cancelled"] as const
const TASK_LIST_STATUSES = ["active", "paused", "completed", "archived", "cancelled"] as const

function normalizeStatus(kind: MemoryKind, value: unknown): string | null {
  if (value === undefined || value === null) return null
  const raw = String(value).trim().toLowerCase().replace(/[\s\-]+/g, "_")
  if (!raw) return null
  const alias =
    raw === "done"
      ? "completed"
      : raw === "fulfill"
        ? "fulfilled"
        : raw === "archive"
          ? "archived"
          : raw === "canceled"
            ? "cancelled"
            : raw
  if (kind === "requirement") {
    if ((REQUIREMENT_STATUSES as readonly string[]).includes(alias)) return alias
    if (alias === "completed") return "fulfilled"
    if (alias === "pending") return "active"
    return "active"
  }
  if (kind === "goal") {
    if ((GOAL_STATUSES as readonly string[]).includes(alias)) return alias
    if (alias === "fulfilled") return "completed"
    return alias === "in_progress" ? "active" : "active"
  }
  if (kind === "task") {
    if ((TASK_LIST_STATUSES as readonly string[]).includes(alias)) return alias
    if (alias === "in_progress") return "active"
    return "active"
  }
  return alias
}

function defaultStatus(kind: MemoryKind): string | null {
  if (kind === "requirement") return "active"
  if (kind === "task") return "active"
  if (kind === "goal") return "active"
  return null
}

function parseTags(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === "string")
  if (typeof raw !== "string") return []
  try {
    const value = JSON.parse(raw)
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
  } catch {
    return raw.split(",").map((item) => item.trim()).filter(Boolean)
  }
}

function normalizeTagValue(raw: string): string {
  return raw.trim().toLowerCase().replace(/^#/, "")
}

function normalizeTags(tags: readonly string[] | undefined): string[] {
  if (!tags) return []
  const seen = new Set<string>()
  for (const raw of tags) {
    for (const part of raw.split(",")) {
      const tag = normalizeTagValue(part)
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

function reconcileTaskState(
  kind: MemoryKind,
  status: string | null,
  items: readonly TaskRowItem[] | undefined,
  completedAt: number | null,
): { status: string | null; completed_at: number | null } {
  if (kind !== "task") return { status, completed_at: completedAt }
  if (!items || items.length === 0) return { status: status ?? "active", completed_at: completedAt }
  const terminal = items.every((item) => item.status === "completed" || item.status === "cancelled")
  if (terminal) {
    if (status === "archived" || status === "cancelled") return { status, completed_at: completedAt }
    const hasCompleted = items.some((item) => item.status === "completed")
    if (hasCompleted) return { status: "completed", completed_at: completedAt ?? Date.now() }
    return { status: status === "paused" ? "paused" : "cancelled", completed_at: null }
  }
  if (status === "completed") return { status: "active", completed_at: null }
  return { status: status ?? "active", completed_at: completedAt }
}

function asStringOrNull(value: unknown): string | null {
  if (value === undefined || value === null) return null
  const text = String(value)
  return text.length > 0 ? text : null
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value)
  return undefined
}

function hasKey(input: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(input, key)
}

function deriveHeadingTitle(content: string): string | undefined {
  const heading = /^\s*#{1,6}\s+(.+)$/m.exec(content)?.[1]?.trim()
  return heading ? heading.slice(0, 140) : undefined
}

function deriveTitle(content: string): string | undefined {
  const heading = deriveHeadingTitle(content)
  if (heading) return heading
  const firstLine = content.split("\n").map((line) => line.trim()).find((line) => line.length > 0)
  return firstLine ? firstLine.slice(0, 140) : undefined
}

function deriveSkillName(key: string | null, content: string): string {
  if (key) {
    const part = key.split("/").filter(Boolean).at(-1)
    if (part) return part.slice(0, 80)
  }
  return deriveTitle(content)?.slice(0, 80) ?? "unnamed-skill"
}

function deriveSkillDescription(content: string): string {
  const title = deriveTitle(content)
  if (title) return title.slice(0, 200)
  return content.replace(/\s+/g, " ").trim().slice(0, 200)
}

function tableExists(db: SqliteDatabase, name: string): boolean {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name)
  return Boolean(row)
}

function schemaReady(db: SqliteDatabase): boolean {
  try {
    if (!tableExists(db, "meta") || !tableExists(db, "worker_state") || !tableExists(db, "work_journal")) return false
    if (!tableExists(db, "task_lists") || !tableExists(db, "task_items")) return false
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get("schema_version")
    if (!row || Number(String(row.value ?? "0")) < SCHEMA_VERSION) return false
    // Legacy migration must still run if an old monolithic memories table survives.
    return !tableExists(db, "memories")
  } catch {
    return false
  }
}

const CREATE_META = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);`

const CREATE_CORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_index (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  key TEXT UNIQUE
);

CREATE TABLE IF NOT EXISTS requirements (
  id INTEGER PRIMARY KEY REFERENCES memory_index(id) ON DELETE CASCADE,
  key TEXT UNIQUE,
  title TEXT,
  content TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 3 CHECK(priority BETWEEN 1 AND 5),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','in_progress','fulfilled','superseded','cancelled')),
  scope TEXT NOT NULL DEFAULT 'global',
  tags TEXT NOT NULL DEFAULT '[]',
  session_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'manual',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_read_at INTEGER,
  read_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS preferences (
  id INTEGER PRIMARY KEY REFERENCES memory_index(id) ON DELETE CASCADE,
  key TEXT UNIQUE,
  content TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'general',
  strength INTEGER NOT NULL DEFAULT 3 CHECK(strength BETWEEN 1 AND 5),
  scope TEXT NOT NULL DEFAULT 'global',
  tags TEXT NOT NULL DEFAULT '[]',
  session_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'manual',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_read_at INTEGER,
  read_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS important_info (
  id INTEGER PRIMARY KEY REFERENCES memory_index(id) ON DELETE CASCADE,
  key TEXT UNIQUE,
  title TEXT,
  topic TEXT,
  content TEXT NOT NULL,
  importance INTEGER NOT NULL DEFAULT 3 CHECK(importance BETWEEN 1 AND 5),
  scope TEXT NOT NULL DEFAULT 'global',
  tags TEXT NOT NULL DEFAULT '[]',
  session_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'manual',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_read_at INTEGER,
  read_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS key_memories (
  id INTEGER PRIMARY KEY REFERENCES memory_index(id) ON DELETE CASCADE,
  key TEXT UNIQUE,
  title TEXT,
  content TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'general',
  importance INTEGER NOT NULL DEFAULT 3 CHECK(importance BETWEEN 1 AND 5),
  scope TEXT NOT NULL DEFAULT 'global',
  tags TEXT NOT NULL DEFAULT '[]',
  session_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'manual',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_read_at INTEGER,
  read_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS skills (
  id INTEGER PRIMARY KEY REFERENCES memory_index(id) ON DELETE CASCADE,
  key TEXT UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  trigger TEXT,
  importance INTEGER NOT NULL DEFAULT 3 CHECK(importance BETWEEN 1 AND 5),
  scope TEXT NOT NULL DEFAULT 'global',
  tags TEXT NOT NULL DEFAULT '[]',
  session_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  usage_count INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  source TEXT NOT NULL DEFAULT 'manual',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_read_at INTEGER,
  read_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS goals (
  id INTEGER PRIMARY KEY REFERENCES memory_index(id) ON DELETE CASCADE,
  key TEXT UNIQUE,
  title TEXT,
  objective TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','completed','cancelled')),
  priority INTEGER NOT NULL DEFAULT 3 CHECK(priority BETWEEN 1 AND 5),
  scope TEXT NOT NULL DEFAULT 'global',
  tags TEXT NOT NULL DEFAULT '[]',
  session_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'manual',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  last_read_at INTEGER,
  read_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS task_lists (
  id INTEGER PRIMARY KEY REFERENCES memory_index(id) ON DELETE CASCADE,
  key TEXT UNIQUE,
  title TEXT NOT NULL,
  description TEXT,
  goal TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','completed','archived','cancelled')),
  priority INTEGER NOT NULL DEFAULT 3 CHECK(priority BETWEEN 1 AND 5),
  scope TEXT NOT NULL DEFAULT 'global',
  tags TEXT NOT NULL DEFAULT '[]',
  session_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'manual',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  last_read_at INTEGER,
  read_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS task_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  list_id INTEGER NOT NULL REFERENCES task_lists(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','in_progress','completed','cancelled')),
  notes TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);`

const CREATE_READS_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_reads (
  memory_id INTEGER NOT NULL REFERENCES memory_index(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  read_at INTEGER NOT NULL,
  PRIMARY KEY (memory_id, session_id)
);

CREATE INDEX IF NOT EXISTS idx_reads_session ON memory_reads(session_id);
CREATE INDEX IF NOT EXISTS idx_index_kind ON memory_index(kind);
CREATE INDEX IF NOT EXISTS idx_index_key ON memory_index(key);
CREATE INDEX IF NOT EXISTS idx_req_scope ON requirements(scope);
CREATE INDEX IF NOT EXISTS idx_req_pinned ON requirements(pinned);
CREATE INDEX IF NOT EXISTS idx_pref_scope ON preferences(scope);
CREATE INDEX IF NOT EXISTS idx_pref_pinned ON preferences(pinned);
CREATE INDEX IF NOT EXISTS idx_info_scope ON important_info(scope);
CREATE INDEX IF NOT EXISTS idx_info_pinned ON important_info(pinned);
CREATE INDEX IF NOT EXISTS idx_keymem_scope ON key_memories(scope);
CREATE INDEX IF NOT EXISTS idx_keymem_pinned ON key_memories(pinned);
CREATE INDEX IF NOT EXISTS idx_skills_scope ON skills(scope);
CREATE INDEX IF NOT EXISTS idx_goals_scope ON goals(scope);
CREATE INDEX IF NOT EXISTS idx_tasklists_scope ON task_lists(scope);
CREATE INDEX IF NOT EXISTS idx_tasklists_status ON task_lists(status);
CREATE INDEX IF NOT EXISTS idx_taskitems_list ON task_items(list_id, position);`

const CREATE_WORKER_SCHEMA = `
CREATE TABLE IF NOT EXISTS work_journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT,
  project_scope TEXT,
  goal_id INTEGER,
  task_id INTEGER,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  details TEXT,
  next_step TEXT,
  evidence TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_journal_session ON work_journal(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_journal_project ON work_journal(project_scope, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_journal_project_id ON work_journal(project_scope, id DESC);

CREATE TABLE IF NOT EXISTS collab_messages (
  row_order INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  link_id TEXT NOT NULL,
  peer_node_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK(direction IN ('outbound','inbound')),
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  payload_text TEXT NOT NULL,
  status TEXT NOT NULL,
  note TEXT,
  received_at INTEGER,
  thread_id TEXT,
  reply_to TEXT,
  auto_delivery_pending INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS worker_state (
  session_id TEXT PRIMARY KEY,
  project_scope TEXT NOT NULL DEFAULT '',
  directory TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  phase TEXT NOT NULL DEFAULT 'observe',
  active_goal_id INTEGER,
  active_task_id INTEGER,
  cycle_count INTEGER NOT NULL DEFAULT 0,
  stall_count INTEGER NOT NULL DEFAULT 0,
  heartbeat_count INTEGER NOT NULL DEFAULT 0,
  reflection_count INTEGER NOT NULL DEFAULT 0,
  plan_count INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  applied_updates INTEGER NOT NULL DEFAULT 0,
  estimated_chars INTEGER NOT NULL DEFAULT 0,
  loop_hash TEXT,
  last_progress_at INTEGER,
  last_wake_at INTEGER,
  next_wake_at INTEGER,
  lease_until INTEGER,
  automation_id TEXT,
  last_error TEXT,
  last_summary TEXT,
  next_step TEXT,
  blocker_reason TEXT,
  pause_reason TEXT,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_worker_status ON worker_state(status);
CREATE INDEX IF NOT EXISTS idx_worker_project ON worker_state(project_scope);`

const TABLE_SELECT: Record<MemoryKind, string> = {
  requirement: "SELECT *, priority AS importance FROM requirements",
  preference: "SELECT *, strength AS importance FROM preferences",
  important_info: "SELECT *, importance FROM important_info",
  key_memory: "SELECT *, importance FROM key_memories",
  skill: "SELECT *, name AS title FROM skills",
  task: "SELECT *, priority AS importance FROM task_lists",
  goal: "SELECT *, objective AS content FROM goals",
}

const SEARCH_FIELDS: Readonly<Record<MemoryKind, readonly string[]>> = {
  requirement: ["content", "COALESCE(key,'')", "COALESCE(title,'')", "tags"],
  preference: ["content", "COALESCE(key,'')", "category", "tags"],
  important_info: ["content", "COALESCE(key,'')", "COALESCE(title,'')", "COALESCE(topic,'')", "tags"],
  key_memory: ["content", "COALESCE(key,'')", "COALESCE(title,'')", "category", "tags"],
  skill: ["content", "COALESCE(key,'')", "name", "description", "COALESCE(trigger,'')", "tags"],
  task: ["title", "COALESCE(description,'')", "COALESCE(goal,'')", "COALESCE(key,'')", "tags"],
  goal: ["objective", "COALESCE(title,'')", "COALESCE(key,'')", "tags"],
}

function escapeLikePattern(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_")
}

function needsUnicodeCaseFold(value: string): boolean {
  for (const char of value) {
    if (char.codePointAt(0)! > 127 && char.toLowerCase() !== char.toUpperCase()) return true
  }
  return false
}

function searchableText(record: MemoryRecord): string {
  return `${record.content}\n${record.key ?? ""}\n${record.title ?? ""}\n${record.description ?? ""}\n${record.category ?? ""}\n${record.topic ?? ""}\n${record.goal ?? ""}\n${record.trigger ?? ""}\n${record.tags.join(",")}`.toLowerCase()
}

const TABLE_NAME: Record<MemoryKind, string> = {
  requirement: "requirements",
  preference: "preferences",
  important_info: "important_info",
  key_memory: "key_memories",
  skill: "skills",
  task: "task_lists",
  goal: "goals",
}

const TABLE_ORDER: Record<MemoryKind, string> = {
  requirement: "priority",
  preference: "strength",
  important_info: "importance",
  key_memory: "importance",
  skill: "importance",
  task: "priority",
  goal: "priority",
}

export interface TokenSearchGroup {
  readonly token: string
  readonly scope: string
  readonly records: readonly MemoryRecord[]
}

export interface WorkJournalEntry {
  readonly id: number
  readonly session_id: string | null
  readonly project_scope: string | null
  readonly goal_id: number | null
  readonly task_id: number | null
  readonly kind: string
  readonly summary: string
  readonly details: string | null
  readonly next_step: string | null
  readonly evidence: string | null
  readonly tags: string[]
  readonly created_at: number
}

export interface WorkJournalInput {
  readonly session_id?: string | null
  readonly project_scope?: string | null
  readonly goal_id?: number | null
  readonly task_id?: number | null
  readonly kind: string
  readonly summary: string
  readonly details?: string | null
  readonly next_step?: string | null
  readonly evidence?: string | null
  readonly tags?: readonly string[]
  readonly created_at?: number
  readonly pruneLimit?: number
}

export interface WorkJournalQuery {
  readonly sessionId?: string | null
  readonly projectScope?: string | null
  readonly kind?: string | null
  readonly goalId?: number | null
  readonly taskId?: number | null
  readonly since?: number | null
  readonly query?: string | null
  readonly limit?: number
}

export type WorkerStatus = "active" | "idle" | "waiting_user" | "blocked" | "paused" | "completed"
export type WorkerPhase = "observe" | "plan" | "execute" | "verify" | "replan" | "waiting"

export interface WorkerState {
  readonly session_id: string
  readonly project_scope: string
  readonly directory: string | null
  readonly status: WorkerStatus
  readonly phase: WorkerPhase
  readonly active_goal_id: number | null
  readonly active_task_id: number | null
  readonly cycle_count: number
  readonly stall_count: number
  readonly heartbeat_count: number
  readonly reflection_count: number
  readonly plan_count: number
  readonly tool_calls: number
  readonly failures: number
  readonly applied_updates: number
  readonly estimated_chars: number
  readonly loop_hash: string | null
  readonly last_progress_at: number | null
  readonly last_wake_at: number | null
  readonly next_wake_at: number | null
  readonly lease_until: number | null
  readonly automation_id: string | null
  readonly last_error: string | null
  readonly last_summary: string | null
  readonly next_step: string | null
  readonly blocker_reason: string | null
  readonly pause_reason: string | null
  readonly started_at: number
  readonly updated_at: number
}

export type WorkerStatePatch = Partial<Omit<WorkerState, "session_id">>

const SQLITE_BUSY_RETRY_DEADLINE_MS = 10000
const sqliteRetryWaitCell = new Int32Array(new SharedArrayBuffer(4))

function isSqliteBusyError(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error)
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(text)
}

function retryWaitSync(ms: number): void {
  if (ms <= 0) return
  Atomics.wait(sqliteRetryWaitCell, 0, 0, ms)
}

function execWithBusyRetry(db: SqliteDatabase, sql: string): void {
  const acquiredAt = Date.now()
  let busyAttempt = 0
  for (;;) {
    try {
      db.exec(sql)
      return
    } catch (error) {
      if (!isSqliteBusyError(error) || Date.now() - acquiredAt >= SQLITE_BUSY_RETRY_DEADLINE_MS) throw error
      busyAttempt += 1
      // Randomized bounded backoff yields writer fairness across processes without long synchronized SQLite sleeps.
      const ceilingMs = Math.min(80, 2 + busyAttempt * busyAttempt * 2)
      retryWaitSync(Math.floor(Math.random() * ceilingMs) + 1)
    }
  }
}

function beginImmediateWithRetry(db: SqliteDatabase): void {
  execWithBusyRetry(db, "BEGIN IMMEDIATE")
}

export class MemoryStore {
  readonly path: string
  private db: SqliteDatabase | undefined
  private statements: Map<string, SqliteStatement> = new Map()
  private transactionDepth = 0

  constructor(databasePath?: string) {
    this.path = databasePath && databasePath.length > 0 ? this.resolvePath(databasePath) : defaultDatabasePath()
  }

  private resolvePath(input: string): string {
    if (input === ":memory:" || input.startsWith("file:")) return input
    const expanded = expandHome(input)
    return path.isAbsolute(expanded) ? expanded : path.resolve(expanded)
  }

  private connection(): SqliteDatabase {
    if (this.db) return this.db
    const sqlite = loadSqlite()
    const isMemory = isMemorySqliteLocation(this.path)
    if (!isMemory) prepareSqliteDatabasePath(this.path)
    const db = new sqlite.DatabaseSync(this.path)
    try {
      if (!isMemory) hardenSqliteSidecars(this.path)
      // Connection/setup PRAGMAs such as cache_size/journal_mode may need database locks while another container opens the same file.
      execWithBusyRetry(db, "PRAGMA busy_timeout = 50")
      execWithBusyRetry(db, "PRAGMA foreign_keys = ON")
      execWithBusyRetry(db, "PRAGMA temp_store = MEMORY")
      execWithBusyRetry(db, "PRAGMA cache_size = -8192")
      if (!isMemory) {
        execWithBusyRetry(db, "PRAGMA journal_mode = WAL")
        // WAL + synchronous=NORMAL keeps commits durable against process crashes while avoiding an fsync per write,
        // which is dramatically faster on NAS/overlay filesystems where stayAlive databases often live.
        execWithBusyRetry(db, "PRAGMA synchronous = NORMAL")
        execWithBusyRetry(db, "PRAGMA wal_autocheckpoint = 1000")
        hardenSqliteSidecars(this.path)
      }
      // Existing up-to-date databases skip DDL and avoid taking a write lock on every process/session open.
      if (!schemaReady(db)) {
        beginImmediateWithRetry(db)
        try {
          db.exec(CREATE_META)
          db.exec(CREATE_CORE_SCHEMA)
          this.migrateLegacy(db)
          db.exec(CREATE_READS_SCHEMA)
          db.exec(CREATE_WORKER_SCHEMA)
          const current = db.prepare("SELECT value FROM meta WHERE key = ?").get("schema_version")
          const version = current ? Number(String(current.value ?? "0")) : 0
          if (!current || version < SCHEMA_VERSION) {
            db.prepare(
              "INSERT INTO meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            ).run(String(SCHEMA_VERSION))
          }
          db.exec("COMMIT")
        } catch (error) {
          try {
            db.exec("ROLLBACK")
          } catch {
            // ignore rollback failures during failed initialization
          }
          throw error
        }
      }
    } catch (error) {
      try {
        db.close()
      } catch {
        // ignore close failures during failed initialization
      }
      throw error
    }
    this.db = db
    this.statements = new Map()
    if (!isMemory) hardenSqliteSidecars(this.path)
    return db
  }

  private cachedStatement(db: SqliteDatabase, sql: string): SqliteStatement {
    let statement = this.statements.get(sql)
    if (!statement) {
      // Bound the prepared-statement cache so dynamic query variants cannot grow memory forever.
      if (this.statements.size >= 256) {
        const oldest = this.statements.keys().next().value
        if (oldest !== undefined) this.statements.delete(oldest)
      }
      statement = db.prepare(sql)
      this.statements.set(sql, statement)
    }
    return statement
  }

  private queryAll(db: SqliteDatabase, sql: string, ...params: unknown[]): Record<string, unknown>[] {
    return this.cachedStatement(db, sql).all(...params)
  }

  private queryGet(db: SqliteDatabase, sql: string, ...params: unknown[]): Record<string, unknown> | undefined {
    return this.cachedStatement(db, sql).get(...params)
  }

  private execute(
    db: SqliteDatabase,
    sql: string,
    ...params: unknown[]
  ): { changes?: number; lastInsertRowid?: number | bigint } {
    return this.cachedStatement(db, sql).run(...params)
  }

  /**
   * Run synchronous work under one SQLite write lock. Re-entrant calls participate
   * in the outer transaction so compound store/collaboration mutations stay atomic
   * across concurrent sessions and processes sharing the same database file.
   */
  withTransaction<T>(fn: () => T): T {
    const db = this.connection()
    if (this.transactionDepth > 0) {
      this.transactionDepth += 1
      try {
        return fn()
      } finally {
        this.transactionDepth -= 1
      }
    }
    beginImmediateWithRetry(db)
    this.transactionDepth = 1
    try {
      const result = fn()
      db.exec("COMMIT")
      return result
    } catch (error) {
      try {
        db.exec("ROLLBACK")
      } catch {
        // ignore rollback failures
      }
      throw error
    } finally {
      this.transactionDepth = 0
    }
  }

  private transaction<T>(fn: () => T): T {
    return this.withTransaction(fn)
  }

  private migrateLegacy(db: SqliteDatabase): void {
    if (!tableExists(db, "memories")) return
    const rows = db.prepare("SELECT * FROM memories").all() as LegacyMemoryRow[]
    let reads: { memory_id?: number; session_id?: string; read_at?: number }[] = []
    if (tableExists(db, "memory_reads")) {
      reads = db.prepare("SELECT memory_id, session_id, read_at FROM memory_reads").all() as typeof reads
    }
    const migrate = () => {
      db.exec("DROP TABLE IF EXISTS memory_reads")
      db.exec("DROP TABLE IF EXISTS memories")
      db.exec("DELETE FROM meta WHERE key = 'schema_version'")
      db.exec(CREATE_READS_SCHEMA)
      for (const row of rows) {
        const oldId = asNumber(row.id)
        if (oldId === undefined) continue
        const kind = normalizeKind(row.kind ?? "note") ?? "key_memory"
        const now = asNumber(row.created_at) ?? Date.now()
        const updated = asNumber(row.updated_at) ?? now
        const content = typeof row.content === "string" ? row.content.trim() : ""
        const key = normalizeKey(row.key)
        try {
          db.prepare("INSERT INTO memory_index(id, kind, key) VALUES(?, ?, ?)").run(oldId, kind, key)
        } catch {
          continue
        }
        const full = this.buildLegacyRecord(oldId, kind, key, content, row, now, updated)
        this.insertRow(db, full)
      }
      for (const read of reads) {
        const memoryId = asNumber(read.memory_id)
        if (memoryId === undefined || !read.session_id || !asNumber(read.read_at)) continue
        const exists = db.prepare("SELECT id FROM memory_index WHERE id = ?").get(memoryId)
        if (!exists) continue
        db.prepare(
          "INSERT OR REPLACE INTO memory_reads(memory_id, session_id, read_at) VALUES(?, ?, ?)",
        ).run(memoryId, String(read.session_id), Number(read.read_at))
      }
    }
    // Statements are cached per connection; migrations rewrite tables so drop any cached ones first.
    this.statements.clear()
    try {
      migrate()
    } finally {
      this.statements.clear()
    }
  }

  private buildLegacyRecord(
    id: number,
    kind: MemoryKind,
    key: string | null,
    content: string,
    row: LegacyMemoryRow,
    now: number,
    updated: number,
  ): FullRecord {
    const tags = normalizeTags(parseTags(row.tags))
    const scope = typeof row.scope === "string" && row.scope.trim() ? row.scope.trim() : "global"
    const sessionId = typeof row.session_id === "string" && row.session_id ? row.session_id : null
    const importance = clampImportance(asNumber(row.importance))
    const pinned = asNumber(row.pinned) === 1 || row.pinned === true
    const titleFromContent = deriveTitle(content)
    const title =
      kind === "skill"
        ? deriveSkillName(key, content)
        : kind === "task"
          ? key ?? deriveHeadingTitle(content) ?? `Task list ${id}`
          : titleFromContent ?? null
    const full: FullRecord = {
      id,
      key,
      kind,
      content,
      title,
      status: kind === "requirement" || kind === "task" || kind === "goal" ? "active" : null,
      category: kind === "preference" || kind === "key_memory" ? "general" : null,
      description: kind === "skill" ? deriveSkillDescription(content) : null,
      goal: null,
      topic: null,
      trigger: null,
      source: "migrated",
      tags,
      scope,
      session_id: sessionId,
      importance,
      pinned,
      created_at: now,
      updated_at: updated,
      last_read_at: asNumber(row.last_read_at) ?? null,
      read_count: asNumber(row.read_count) ?? 0,
      completed_at: null,
    }
    if (kind === "task") return { ...full, readItems: this.taskItemsFromContent(content) }
    return full
  }

  private taskItemsFromContent(content: string): TaskRowItem[] {
    const parsed = parseTaskContent(content)
    return parsed.map((item) => ({
      position: item.index,
      title: item.text,
      status: item.status,
      notes: null,
    }))
  }

  close(): void {
    if (!this.db) {
      this.statements.clear()
      return
    }
    try {
      this.db.close()
    } finally {
      this.db = undefined
      this.statements.clear()
    }
  }

  private rowToFull(
    db: SqliteDatabase,
    kind: MemoryKind,
    row: Record<string, unknown>,
    presetItems?: readonly TaskRowItem[],
  ): FullRecord {
    const tags = parseTags(row.tags)
    let items: TaskRowItem[] | undefined
    let content = String(row.content ?? "")
    if (kind === "task") {
      if (presetItems !== undefined) {
        items = [...presetItems]
      } else {
        const itemRows = this.queryAll(
          db,
          "SELECT position, title, status, notes FROM task_items WHERE list_id = ? ORDER BY position ASC",
          Number(row.id),
        )
        items = itemRows.map((itemRow) => ({
          position: Number(itemRow.position ?? 0),
          title: String(itemRow.title ?? ""),
          status: String(itemRow.status ?? "pending") as TaskStatus,
          notes: asStringOrNull(itemRow.notes),
        }))
      }
      content = renderTaskContent(items.map((item) => ({ text: item.title, status: item.status })))
    }
    return {
      id: Number(row.id),
      key: row.key === null || row.key === undefined ? null : String(row.key),
      kind,
      content,
      title: asStringOrNull(row.title),
      status: asStringOrNull(row.status),
      category: asStringOrNull(row.category),
      description: asStringOrNull(row.description),
      goal: asStringOrNull(row.goal),
      topic: asStringOrNull(row.topic),
      trigger: asStringOrNull(row.trigger),
      source: typeof row.source === "string" && row.source ? row.source : "manual",
      tags,
      scope: typeof row.scope === "string" && row.scope ? row.scope : "global",
      session_id: row.session_id === null || row.session_id === undefined ? null : String(row.session_id),
      importance: clampImportance(asNumber(row.importance)),
      pinned: asNumber(row.pinned) === 1,
      created_at: asNumber(row.created_at) ?? 0,
      updated_at: asNumber(row.updated_at) ?? 0,
      last_read_at: asNumber(row.last_read_at) ?? null,
      read_count: asNumber(row.read_count) ?? 0,
      completed_at: asNumber(row.completed_at) ?? null,
      readItems: items,
    }
  }

  private readRows(db: SqliteDatabase, kind: MemoryKind, where?: string, params?: unknown[], limit?: number): FullRecord[] {
    const sqlBase = `${TABLE_SELECT[kind]}${where ? ` WHERE ${where}` : ""} ORDER BY pinned DESC, ${TABLE_ORDER[kind]} DESC, updated_at DESC${limit !== undefined ? " LIMIT ?" : ""}`
    const finalParams = limit !== undefined ? [...(params ?? []), limit] : [...(params ?? [])]
    const rows = this.queryAll(db, sqlBase, ...finalParams)
    if (kind !== "task" || rows.length === 0) return rows.map((row) => this.rowToFull(db, kind, row))
    // Batch-hydrate checklist items for every task row in one query instead of one child SELECT per row (N+1).
    const ids = rows.map((row) => Number(row.id)).filter((id) => Number.isFinite(id))
    const itemsByList = new Map<number, TaskRowItem[]>()
    if (ids.length > 0) {
      const itemRows = this.queryAll(
        db,
        "SELECT list_id, position, title, status, notes FROM task_items WHERE list_id IN (SELECT value FROM json_each(?)) ORDER BY list_id ASC, position ASC",
        JSON.stringify(ids),
      )
      for (const itemRow of itemRows) {
        const listId = Number(itemRow.list_id)
        let bucket = itemsByList.get(listId)
        if (!bucket) {
          bucket = []
          itemsByList.set(listId, bucket)
        }
        bucket.push({
          position: Number(itemRow.position ?? 0),
          title: String(itemRow.title ?? ""),
          status: String(itemRow.status ?? "pending") as TaskStatus,
          notes: asStringOrNull(itemRow.notes),
        })
      }
    }
    return rows.map((row) => this.rowToFull(db, kind, row, itemsByList.get(Number(row.id)) ?? []))
  }

  private insertRow(db: SqliteDatabase, record: FullRecord): void {
    const tags = JSON.stringify(record.tags)
    switch (record.kind) {
      case "requirement":
        this.execute(
          db,
          `INSERT INTO requirements(id,key,title,content,priority,status,scope,tags,session_id,pinned,source,created_at,updated_at,last_read_at,read_count)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          record.id,
          record.key,
          record.title,
          record.content,
          record.importance,
          record.status ?? "active",
          record.scope,
          tags,
          record.session_id,
          record.pinned ? 1 : 0,
          record.source,
          record.created_at,
          record.updated_at,
          record.last_read_at,
          record.read_count,
        )
        return
      case "preference":
        this.execute(
          db,
          `INSERT INTO preferences(id,key,content,category,strength,scope,tags,session_id,pinned,source,created_at,updated_at,last_read_at,read_count)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          record.id,
          record.key,
          record.content,
          record.category ?? "general",
          record.importance,
          record.scope,
          tags,
          record.session_id,
          record.pinned ? 1 : 0,
          record.source,
          record.created_at,
          record.updated_at,
          record.last_read_at,
          record.read_count,
        )
        return
      case "important_info":
        this.execute(
          db,
          `INSERT INTO important_info(id,key,title,topic,content,importance,scope,tags,session_id,pinned,source,created_at,updated_at,last_read_at,read_count)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          record.id,
          record.key,
          record.title,
          record.topic,
          record.content,
          record.importance,
          record.scope,
          tags,
          record.session_id,
          record.pinned ? 1 : 0,
          record.source,
          record.created_at,
          record.updated_at,
          record.last_read_at,
          record.read_count,
        )
        return
      case "key_memory":
        this.execute(
          db,
          `INSERT INTO key_memories(id,key,title,content,category,importance,scope,tags,session_id,pinned,source,created_at,updated_at,last_read_at,read_count)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          record.id,
          record.key,
          record.title,
          record.content,
          record.category ?? "general",
          record.importance,
          record.scope,
          tags,
          record.session_id,
          record.pinned ? 1 : 0,
          record.source,
          record.created_at,
          record.updated_at,
          record.last_read_at,
          record.read_count,
        )
        return
      case "skill":
        this.execute(
          db,
          `INSERT INTO skills(id,key,name,description,content,trigger,importance,scope,tags,session_id,pinned,source,created_at,updated_at,last_read_at,read_count)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          record.id,
          record.key,
          record.title ?? deriveSkillName(record.key, record.content),
          record.description ?? deriveSkillDescription(record.content),
          record.content,
          record.trigger,
          record.importance,
          record.scope,
          tags,
          record.session_id,
          record.pinned ? 1 : 0,
          record.source,
          record.created_at,
          record.updated_at,
          record.last_read_at,
          record.read_count,
        )
        return
      case "task":
        this.execute(
          db,
          `INSERT INTO task_lists(id,key,title,description,goal,status,priority,scope,tags,session_id,pinned,source,created_at,updated_at,completed_at,last_read_at,read_count)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          record.id,
          record.key,
          record.title ?? record.key ?? `Task list ${record.id}`,
          record.description,
          record.goal,
          record.status ?? "active",
          record.importance,
          record.scope,
          tags,
          record.session_id,
          record.pinned ? 1 : 0,
          record.source,
          record.created_at,
          record.updated_at,
          record.completed_at,
          record.last_read_at,
          record.read_count,
        )
        this.saveTaskItems(db, record.id, record.readItems ?? this.taskItemsFromContent(record.content), record.created_at)
        return
      case "goal":
        this.execute(
          db,
          `INSERT INTO goals(id,key,title,objective,status,priority,scope,tags,session_id,pinned,source,created_at,updated_at,completed_at,last_read_at,read_count)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          record.id,
          record.key,
          record.title,
          record.content,
          record.status ?? "active",
          record.importance,
          record.scope,
          tags,
          record.session_id,
          record.pinned ? 1 : 0,
          record.source,
          record.created_at,
          record.updated_at,
          record.completed_at,
          record.last_read_at,
          record.read_count,
        )
        return
    }
  }

  private updateRow(db: SqliteDatabase, record: FullRecord): void {
    const tags = JSON.stringify(record.tags)
    switch (record.kind) {
      case "requirement":
        this.execute(
          db,
          `UPDATE requirements SET key=?,title=?,content=?,priority=?,status=?,scope=?,tags=?,session_id=?,pinned=?,source=?,created_at=?,updated_at=?,last_read_at=?,read_count=? WHERE id=?`,
          record.key,
          record.title,
          record.content,
          record.importance,
          record.status ?? "active",
          record.scope,
          tags,
          record.session_id,
          record.pinned ? 1 : 0,
          record.source,
          record.created_at,
          record.updated_at,
          record.last_read_at,
          record.read_count,
          record.id,
        )
        return
      case "preference":
        this.execute(
          db,
          `UPDATE preferences SET key=?,content=?,category=?,strength=?,scope=?,tags=?,session_id=?,pinned=?,source=?,created_at=?,updated_at=?,last_read_at=?,read_count=? WHERE id=?`,
          record.key,
          record.content,
          record.category ?? "general",
          record.importance,
          record.scope,
          tags,
          record.session_id,
          record.pinned ? 1 : 0,
          record.source,
          record.created_at,
          record.updated_at,
          record.last_read_at,
          record.read_count,
          record.id,
        )
        return
      case "important_info":
        this.execute(
          db,
          `UPDATE important_info SET key=?,title=?,topic=?,content=?,importance=?,scope=?,tags=?,session_id=?,pinned=?,source=?,created_at=?,updated_at=?,last_read_at=?,read_count=? WHERE id=?`,
          record.key,
          record.title,
          record.topic,
          record.content,
          record.importance,
          record.scope,
          tags,
          record.session_id,
          record.pinned ? 1 : 0,
          record.source,
          record.created_at,
          record.updated_at,
          record.last_read_at,
          record.read_count,
          record.id,
        )
        return
      case "key_memory":
        this.execute(
          db,
          `UPDATE key_memories SET key=?,title=?,content=?,category=?,importance=?,scope=?,tags=?,session_id=?,pinned=?,source=?,created_at=?,updated_at=?,last_read_at=?,read_count=? WHERE id=?`,
          record.key,
          record.title,
          record.content,
          record.category ?? "general",
          record.importance,
          record.scope,
          tags,
          record.session_id,
          record.pinned ? 1 : 0,
          record.source,
          record.created_at,
          record.updated_at,
          record.last_read_at,
          record.read_count,
          record.id,
        )
        return
      case "skill":
        this.execute(
          db,
          `UPDATE skills SET key=?,name=?,description=?,content=?,trigger=?,importance=?,scope=?,tags=?,session_id=?,pinned=?,source=?,created_at=?,updated_at=?,last_read_at=?,read_count=? WHERE id=?`,
          record.key,
          record.title ?? deriveSkillName(record.key, record.content),
          record.description ?? deriveSkillDescription(record.content),
          record.content,
          record.trigger,
          record.importance,
          record.scope,
          tags,
          record.session_id,
          record.pinned ? 1 : 0,
          record.source,
          record.created_at,
          record.updated_at,
          record.last_read_at,
          record.read_count,
          record.id,
        )
        return
      case "task":
        this.execute(
          db,
          `UPDATE task_lists SET key=?,title=?,description=?,goal=?,status=?,priority=?,scope=?,tags=?,session_id=?,pinned=?,source=?,created_at=?,updated_at=?,completed_at=?,last_read_at=?,read_count=? WHERE id=?`,
          record.key,
          record.title ?? record.key ?? `Task list ${record.id}`,
          record.description,
          record.goal,
          record.status ?? "active",
          record.importance,
          record.scope,
          tags,
          record.session_id,
          record.pinned ? 1 : 0,
          record.source,
          record.created_at,
          record.updated_at,
          record.completed_at,
          record.last_read_at,
          record.read_count,
          record.id,
        )
        this.saveTaskItems(db, record.id, record.readItems ?? this.taskItemsFromContent(record.content), record.created_at)
        return
      case "goal":
        this.execute(
          db,
          `UPDATE goals SET key=?,title=?,objective=?,status=?,priority=?,scope=?,tags=?,session_id=?,pinned=?,source=?,created_at=?,updated_at=?,completed_at=?,last_read_at=?,read_count=? WHERE id=?`,
          record.key,
          record.title,
          record.content,
          record.status ?? "active",
          record.importance,
          record.scope,
          tags,
          record.session_id,
          record.pinned ? 1 : 0,
          record.source,
          record.created_at,
          record.updated_at,
          record.completed_at,
          record.last_read_at,
          record.read_count,
          record.id,
        )
        return
    }
  }

  private saveTaskItems(db: SqliteDatabase, listId: number, items: readonly TaskRowItem[], createdAt: number): void {
    // Diff by position instead of delete-all/reinsert-all. Agent checklist execution changes one item per update;
    // keeping row identities/idle rows avoids O(items^2) task_item writes on large checklists and preserves created_at.
    const existing = this.queryAll(
      db,
      "SELECT position, title, status, notes, created_at, completed_at FROM task_items WHERE list_id = ? ORDER BY position",
      listId,
    )
    const now = Date.now()
    for (let position = 0; position < items.length; position++) {
      const item = items[position]
      const current = existing[position]
      if (!current) {
        this.execute(
          db,
          "INSERT INTO task_items(list_id, position, title, status, notes, created_at, updated_at, completed_at) VALUES(?,?,?,?,?,?,?,?)",
          listId,
          position,
          item.title,
          item.status,
          item.notes,
          createdAt || now,
          now,
          item.status === "completed" ? now : null,
        )
        continue
      }
      const currentStatus = String(current.status ?? "pending")
      const currentNotes = current.notes === undefined ? null : current.notes
      const currentCompletedAt =
        current.completed_at === undefined || current.completed_at === null ? null : Number(current.completed_at)
      const desiredCompletedAt =
        item.status === "completed"
          ? currentStatus === "completed"
            ? currentCompletedAt ?? now
            : now
          : null
      if (
        String(current.title ?? "") !== item.title ||
        currentStatus !== item.status ||
        currentNotes !== item.notes ||
        currentCompletedAt !== desiredCompletedAt ||
        Number(current.position ?? position) !== position
      ) {
        this.execute(
          db,
          "UPDATE task_items SET position = ?, title = ?, status = ?, notes = ?, updated_at = ?, completed_at = ? WHERE list_id = ? AND position = ?",
          position,
          item.title,
          item.status,
          item.notes,
          now,
          desiredCompletedAt,
          listId,
          Number(current.position ?? position),
        )
      }
    }
    if (existing.length > items.length) {
      this.execute(db, "DELETE FROM task_items WHERE list_id = ? AND position >= ?", listId, items.length)
    }
  }

  private fullFromDefaults(input: MemoryInput, kind: MemoryKind): FullRecord {
    const now = Date.now()
    const key = normalizeKey(input.key)
    const content = typeof input.content === "string" ? input.content.trim() : ""
    if (!content && kind !== "task") throw new Error("Memory content must not be empty")
    const tags = normalizeTags(input.tags)
    const scope = typeof input.scope === "string" && input.scope.trim() ? input.scope.trim() : "global"
    const importance = clampImportance(input.importance)
    const title =
      input.title !== undefined && input.title !== null && String(input.title).trim() !== ""
        ? String(input.title).trim()
        : kind === "skill"
          ? deriveSkillName(key, content)
          : kind === "task"
            ? deriveHeadingTitle(content) ?? null
            : deriveTitle(content) ?? null
    const items = kind === "task" ? this.taskItemsFromContent(content) : undefined
    const statusRaw = normalizeStatus(kind, input.status ?? defaultStatus(kind))
    const reconciled = reconcileTaskState(kind, statusRaw, items, null)
    return {
      id: 0,
      key,
      kind,
      content,
      title,
      status: reconciled.status,
      category:
        input.category !== undefined && input.category !== null && String(input.category).trim() !== ""
          ? String(input.category).trim().toLowerCase()
          : kind === "preference" || kind === "key_memory"
            ? "general"
            : null,
      description:
        input.description !== undefined && input.description !== null && String(input.description).trim() !== ""
          ? String(input.description).trim()
          : kind === "skill"
            ? deriveSkillDescription(content)
            : null,
      goal: input.goal !== undefined && input.goal !== null && String(input.goal).trim() !== "" ? String(input.goal).trim() : null,
      topic: input.topic !== undefined && input.topic !== null && String(input.topic).trim() !== "" ? String(input.topic).trim() : null,
      trigger:
        input.trigger !== undefined && input.trigger !== null && String(input.trigger).trim() !== ""
          ? String(input.trigger).trim()
          : null,
      source:
        input.source !== undefined && input.source !== null && String(input.source).trim() !== ""
          ? String(input.source).trim()
          : "manual",
      tags,
      scope,
      session_id: input.session_id ?? null,
      importance,
      pinned: Boolean(input.pinned),
      created_at: now,
      updated_at: now,
      last_read_at: null,
      read_count: 0,
      completed_at: reconciled.completed_at,
      readItems: items,
    }
  }

  private mergeInput(existing: FullRecord, input: MemoryInput | MemoryUpdate): FullRecord {
    const kind = normalizeKind(input.kind) ?? existing.kind
    const now = Date.now()
    const content = input.content !== undefined ? String(input.content).trim() : existing.content
    if (!content && kind !== "task") throw new Error("Memory content must not be empty")
    const contentChanged = kind !== existing.kind || content !== existing.content
    const kindChanged = kind !== existing.kind

    let key = existing.key
    if (hasKey(input, "key")) key = normalizeKey(input.key)

    const titleValue = hasKey(input, "title") ? input.title : undefined
    let title =
      titleValue !== undefined
        ? titleValue !== null && String(titleValue).trim() !== ""
          ? String(titleValue).trim()
          : null
        : existing.title
    if (kind === "skill") title = title ?? deriveSkillName(key, content)
    if (kind === "task") title = title ?? key ?? existing.title ?? `Task list ${existing.id}`

    const statusValue = hasKey(input, "status") ? input.status : undefined
    let status =
      statusValue !== undefined
        ? normalizeStatus(kind, statusValue ?? defaultStatus(kind))
        : kindChanged
          ? normalizeStatus(kind, defaultStatus(kind))
          : existing.status ?? normalizeStatus(kind, defaultStatus(kind))
    if (kind === "requirement" && status === "completed") status = "fulfilled"
    if ((kind === "goal" || kind === "task") && status === "fulfilled") status = "completed"

    const terminalStatus = status === "completed" || status === "fulfilled"
    let completedAt = terminalStatus
      ? kind === existing.kind && existing.completed_at !== null
        ? existing.completed_at
        : now
      : null

    const tags = input.tags !== undefined ? normalizeTags(input.tags) : existing.tags
    const scope =
      input.scope !== undefined && String(input.scope).trim() !== ""
        ? String(input.scope).trim()
        : existing.scope
    const sessionId = hasKey(input, "session_id") ? input.session_id ?? null : existing.session_id
    const importance =
      input.importance !== undefined ? clampImportance(input.importance) : existing.importance
    const pinned =
      input.pinned !== undefined ? Boolean(input.pinned) : existing.pinned
    const source =
      input.source !== undefined && input.source !== null && String(input.source).trim() !== ""
        ? String(input.source).trim()
        : existing.source

    let items: readonly TaskRowItem[] | undefined
    if (kind === "task") {
      if (kindChanged || contentChanged) items = this.taskItemsFromContent(content)
      else items = existing.readItems ?? this.taskItemsFromContent(existing.content)
    }
    if (kind === "task") {
      const reconciled = reconcileTaskState(kind, status, items, completedAt)
      status = reconciled.status
      completedAt = reconciled.completed_at
    }

    let description = existing.description
    if (hasKey(input, "description")) {
      description =
        input.description !== undefined && input.description !== null && String(input.description).trim() !== ""
          ? String(input.description).trim()
          : null
    }
    if (kind === "skill") description = description ?? deriveSkillDescription(content)

    const goalValue = hasKey(input, "goal") ? input.goal : undefined
    const goal =
      goalValue !== undefined
        ? goalValue !== null && String(goalValue).trim() !== ""
          ? String(goalValue).trim()
          : null
        : existing.goal
    const topicValue = hasKey(input, "topic") ? input.topic : undefined
    const topic =
      topicValue !== undefined
        ? topicValue !== null && String(topicValue).trim() !== ""
          ? String(topicValue).trim()
          : null
        : existing.topic
    const triggerValue = hasKey(input, "trigger") ? input.trigger : undefined
    const trigger =
      triggerValue !== undefined
        ? triggerValue !== null && String(triggerValue).trim() !== ""
          ? String(triggerValue).trim()
          : null
        : existing.trigger
    const categoryValue = hasKey(input, "category") ? input.category : undefined
    let category =
      categoryValue !== undefined
        ? categoryValue !== null && String(categoryValue).trim() !== ""
          ? String(categoryValue).trim().toLowerCase()
          : null
        : existing.category
    if ((kind === "preference" || kind === "key_memory") && !category) category = "general"

    return {
      id: existing.id,
      key,
      kind,
      content,
      title,
      status,
      category,
      description,
      goal,
      topic,
      trigger,
      source,
      tags,
      scope,
      session_id: sessionId,
      importance,
      pinned,
      created_at: existing.created_at,
      updated_at: now,
      last_read_at: existing.last_read_at,
      read_count: existing.read_count,
      completed_at: completedAt,
      readItems: items,
    }
  }

  private checkKeyAvailable(db: SqliteDatabase, key: string | null, exceptId?: number): void {
    if (!key) return
    const clash = this.queryGet(db, "SELECT id FROM memory_index WHERE key = ?", key)
    if (clash && Number(clash.id) !== exceptId) throw new Error(`Memory key already exists: ${key}`)
  }

  private persistFull(db: SqliteDatabase, record: FullRecord, previousKind?: MemoryKind): void {
    this.checkKeyAvailable(db, record.key, record.id)
    if (previousKind !== undefined && previousKind !== record.kind) {
      this.execute(db, `DELETE FROM ${TABLE_NAME[previousKind]} WHERE id = ?`, record.id)
      this.execute(db, "UPDATE memory_index SET kind = ?, key = ? WHERE id = ?", record.kind, record.key, record.id)
      this.insertRow(db, record)
      return
    }
    if (previousKind === undefined) {
      this.execute(db, "INSERT INTO memory_index(kind, key) VALUES(?, ?)", record.kind, record.key)
      this.insertRow(db, { ...record, id: record.id })
      return
    }
    this.execute(db, "UPDATE memory_index SET kind = ?, key = ? WHERE id = ?", record.kind, record.key, record.id)
    this.updateRow(db, record)
  }

  upsert(input: MemoryInput): MemoryRecord {
    return this.withTransaction(() => {

    const db = this.connection()
    const kindFromInput = normalizeKind(input.kind)
    if (input.kind !== undefined && kindFromInput === undefined)
      throw new Error(`Unknown memory kind: ${String(input.kind)}`)
    const key = normalizeKey(input.key)

    if (key !== null) {
      const existing = this.getByKey(key)
      if (existing) {
        return (
          this.update(existing.id, {
            ...input,
            ...(kindFromInput !== undefined ? { kind: kindFromInput } : {}),
            key,
          }) ?? existing
        )
      }
    }

    const kind = kindFromInput ?? "key_memory"
    const draft = this.fullFromDefaults({ ...input, kind }, kind)
    const created = this.transaction(() => {
      const indexResult = this.execute(db, "INSERT INTO memory_index(kind, key) VALUES(?, ?)", kind, draft.key)
      const id = Number(indexResult.lastInsertRowid)
      const withId: FullRecord = { ...draft, id }
      if (kind === "task" && !withId.title) {
        ;(withId as { title: string | null }).title = withId.key ?? `Task list ${id}`
      }
      this.insertRow(db, withId)
      return withId.id
    })
    const saved = this.getFullById(db, created)
    if (!saved) throw new Error("failed to save memory")
    return this.toFacade(saved)

    })
  }

  private getIndex(db: SqliteDatabase, id?: number, key?: string): { id: number; kind: MemoryKind } | undefined {
    if (id !== undefined) {
      const row = this.queryGet(db, "SELECT id, kind FROM memory_index WHERE id = ?", id)
      if (!row) return undefined
      const kind = normalizeKind(row.kind)
      if (!kind) return undefined
      return { id: Number(row.id), kind }
    }
    if (key !== undefined) {
      const row = this.queryGet(db, "SELECT id, kind FROM memory_index WHERE key = ?", key)
      if (!row) return undefined
      const kind = normalizeKind(row.kind)
      if (!kind) return undefined
      return { id: Number(row.id), kind }
    }
    return undefined
  }

  private getFullById(db: SqliteDatabase, id: number): FullRecord | undefined {
    const index = this.getIndex(db, id)
    if (!index) return undefined
    const rows = this.readRows(db, index.kind, "id = ?", [id], undefined)
    return rows[0]
  }

  private getFull(id: number): FullRecord | undefined {
    return this.getFullById(this.connection(), id)
  }

  private toFacade(record: FullRecord): MemoryRecord {
    const { readItems: _items, ...facade } = record
    return facade
  }

  getMeta(key: string): string | undefined {
    const db = this.connection()
    const row = this.queryGet(db, "SELECT value FROM meta WHERE key = ?", key)
    return typeof row?.value === "string" ? row.value : undefined
  }

  setMeta(key: string, value: string): void {
    this.withTransaction(() => {
      const db = this.connection()
      this.execute(
        db,
        "INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        key,
        value,
      )
    })
  }

  collabMessagesLoad(): CollabMessageStorageRow[] {
    const db = this.connection()
    const rows = this.queryAll(
      db,
      `SELECT id,link_id,peer_node_id,direction,seq,type,sent_at,payload_text,status,note,received_at,thread_id,reply_to,auto_delivery_pending
       FROM collab_messages ORDER BY row_order ASC`,
    )
    return rows.map((row) => ({
      id: String(row.id),
      linkId: String(row.link_id),
      peerNodeId: String(row.peer_node_id),
      direction: String(row.direction) === "inbound" ? "inbound" : "outbound",
      seq: Number(row.seq ?? 0),
      type: String(row.type),
      sentAt: Number(row.sent_at ?? 0),
      payloadText: String(row.payload_text ?? ""),
      status: String(row.status ?? "pending"),
      note: row.note === null || row.note === undefined ? null : String(row.note),
      receivedAt: row.received_at === null || row.received_at === undefined ? null : Number(row.received_at),
      threadId: row.thread_id === null || row.thread_id === undefined ? null : String(row.thread_id),
      replyTo: row.reply_to === null || row.reply_to === undefined ? null : String(row.reply_to),
      autoDeliveryPending: Number(row.auto_delivery_pending ?? 0) === 1,
    }))
  }

  collabMessagesReplaceAll(rows: readonly CollabMessageStorageRow[]): void {
    this.withTransaction(() => {
      const db = this.connection()
      this.execute(db, "DELETE FROM collab_messages")
      const now = Date.now()
      for (const row of rows) {
        this.execute(
          db,
          `INSERT INTO collab_messages(
            id,link_id,peer_node_id,direction,seq,type,sent_at,payload_text,status,note,received_at,thread_id,reply_to,auto_delivery_pending,created_at,updated_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          row.id,
          row.linkId,
          row.peerNodeId,
          row.direction,
          row.seq,
          row.type,
          row.sentAt,
          row.payloadText,
          row.status,
          row.note,
          row.receivedAt,
          row.threadId,
          row.replyTo,
          row.autoDeliveryPending ? 1 : 0,
          now,
          now,
        )
      }
    })
  }

  collabMessagesApply(changes: CollabMessageStorageChanges): void {
    if (changes.upserts.length === 0 && changes.deleteIds.length === 0) return
    this.withTransaction(() => {
      const db = this.connection()
      const now = Date.now()
      for (const row of changes.upserts) {
        this.execute(
          db,
          `INSERT INTO collab_messages(
            id,link_id,peer_node_id,direction,seq,type,sent_at,payload_text,status,note,received_at,thread_id,reply_to,auto_delivery_pending,created_at,updated_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET
            link_id=excluded.link_id,
            peer_node_id=excluded.peer_node_id,
            direction=excluded.direction,
            seq=excluded.seq,
            type=excluded.type,
            sent_at=excluded.sent_at,
            payload_text=excluded.payload_text,
            status=excluded.status,
            note=excluded.note,
            received_at=excluded.received_at,
            thread_id=excluded.thread_id,
            reply_to=excluded.reply_to,
            auto_delivery_pending=excluded.auto_delivery_pending,
            updated_at=excluded.updated_at`,
          row.id,
          row.linkId,
          row.peerNodeId,
          row.direction,
          row.seq,
          row.type,
          row.sentAt,
          row.payloadText,
          row.status,
          row.note,
          row.receivedAt,
          row.threadId,
          row.replyTo,
          row.autoDeliveryPending ? 1 : 0,
          now,
          now,
        )
      }
      for (const id of changes.deleteIds) {
        this.execute(db, "DELETE FROM collab_messages WHERE id = ?", id)
      }
    })
  }

  getById(id: number): MemoryRecord | undefined {
    const record = this.getFull(id)
    return record ? this.toFacade({ ...record }) : undefined
  }

  getByKey(key: string): MemoryRecord | undefined {
    const db = this.connection()
    const normalized = normalizeKey(key)
    if (!normalized) return undefined
    const index = this.getIndex(db, undefined, normalized)
    if (!index) return undefined
    const record = this.getFullById(db, index.id)
    return record ? this.toFacade({ ...record }) : undefined
  }

  update(id: number, patch: MemoryUpdate): MemoryRecord | undefined {
    return this.withTransaction(() => {

    const db = this.connection()
    const createdId = this.transaction(() => {
      const existingFull = this.getFullById(db, id)
      if (!existingFull) return undefined
      const merged = this.mergeInput(existingFull, patch)
      this.persistFull(db, merged, existingFull.kind)
      if (patch.touch) {
        const now = Date.now()
        this.execute(
          db,
          `UPDATE ${TABLE_NAME[merged.kind]} SET last_read_at = ?, read_count = read_count + 1 WHERE id = ?`,
          now,
          id,
        )
      }
      return id
    })
    if (createdId === undefined) return undefined
    const updated = this.getById(createdId)
    return updated

    })
  }

  delete(id?: number, key?: string): boolean {
    return this.withTransaction(() => {
      const db = this.connection()
      if (id !== undefined) {
        const result = this.execute(db, "DELETE FROM memory_index WHERE id = ?", id)
        return Number(result.changes ?? 0) > 0
      }
      if (key !== undefined) {
        const normalized = normalizeKey(key)
        if (!normalized) return false
        const result = this.execute(db, "DELETE FROM memory_index WHERE key = ?", normalized)
        return Number(result.changes ?? 0) > 0
      }
      return false
    })
  }

  markRead(id: number, sessionId?: string): MemoryRecord | undefined {
    return this.withTransaction(() => {

    const db = this.connection()
    const index = this.getIndex(db, id)
    if (!index) return undefined
    const now = Date.now()
    this.execute(
      db,
      `UPDATE ${TABLE_NAME[index.kind]} SET last_read_at = ?, read_count = read_count + 1 WHERE id = ?`,
      now,
      id,
    )
    if (sessionId) {
      this.execute(
        db,
        "INSERT INTO memory_reads(memory_id, session_id, read_at) VALUES(?, ?, ?) ON CONFLICT(memory_id, session_id) DO UPDATE SET read_at = excluded.read_at",
        id,
        sessionId,
        now,
      )
    }
    return this.getById(id)

    })
  }

  list(query: MemoryQuery = {}): MemoryRecord[] {
    const db = this.connection()
    let kinds: MemoryKind[]
    if (query.kind !== undefined) {
      const normalized = normalizeKind(query.kind)
      if (!normalized) return []
      kinds = [normalized]
    } else {
      kinds = [...MEMORY_KINDS]
    }

    const limit = Math.max(1, Math.min(500, query.limit ?? 50))
    const needle = query.query?.trim().toLowerCase()
    const fetchLimit = needle ? undefined : limit
    const records: FullRecord[] = []

    for (const kind of kinds) {
      const clauses: string[] = []
      const params: unknown[] = []
      if (query.scope !== undefined && query.scope !== null) {
        clauses.push("scope = ?")
        params.push(query.scope)
      }
      if (query.pinned !== undefined) {
        clauses.push("pinned = ?")
        params.push(query.pinned ? 1 : 0)
      }
      if (query.tag !== undefined) {
        const tag = normalizeTagValue(query.tag)
        if (tag.length > 0) {
          clauses.push("EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)")
          params.push(tag)
        }
      }
      if (needle && !needsUnicodeCaseFold(needle)) {
        const pattern = `%${escapeLikePattern(needle)}%`
        const fields = SEARCH_FIELDS[kind]
        const fieldClauses = fields.map((field) => `${field} LIKE ? ESCAPE '\\'`)
        const searchParams: unknown[] = fields.map(() => pattern)
        if (kind === "task") {
          fieldClauses.push(
            `EXISTS (SELECT 1 FROM task_items WHERE task_items.list_id = task_lists.id AND task_items.title LIKE ? ESCAPE '\\')`,
          )
          searchParams.push(pattern)
        }
        clauses.push(`(${fieldClauses.join(" OR ")})`)
        params.push(...searchParams)
      }
      const where = clauses.length > 0 ? clauses.join(" AND ") : undefined
      records.push(...this.readRows(db, kind, where, params, fetchLimit))
    }

    if (needle) {
      // Score each candidate once before sorting; previously every comparator invocation
      // allocated facades and rescanned content/title/tags for both operands.
      const lowerNeedle = needle.toLowerCase()
      const scored = records
        .filter((record) => searchableText(record).includes(lowerNeedle))
        .map((record, insertionIndex) => {
          const facade = this.toFacade({ ...record })
          return { record, facade, score: this.score(facade, needle), insertionIndex }
        })
      scored.sort(
        (a, b) =>
          b.score - a.score ||
          Number(b.facade.pinned) - Number(a.facade.pinned) ||
          b.facade.importance - a.facade.importance ||
          b.facade.updated_at - a.facade.updated_at ||
          a.insertionIndex - b.insertionIndex,
      )
      return scored.slice(0, limit).map((item) => this.toFacade({ ...item.record }))
    }
    records.sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        b.importance - a.importance ||
        b.updated_at - a.updated_at,
    )
    return records.slice(0, limit).map((record) => this.toFacade({ ...record }))
  }

  searchTokenGroups(
    tokensInput: readonly string[],
    scopesInput: readonly string[],
    perGroupLimit: number,
  ): TokenSearchGroup[] {
    const tokens = [...new Set(tokensInput.map((token) => token.toLowerCase()).filter((token) => token.length > 0))]
    const scopes = [...new Set(scopesInput)]
    if (tokens.length === 0 || scopes.length === 0) return []
    const rawLimit = Math.floor(perGroupLimit)
    if (!Number.isFinite(rawLimit) || rawLimit <= 0) return []
    const limit = Math.min(500, rawLimit)
    const db = this.connection()
    const unicodeFallback = tokens.some((token) => needsUnicodeCaseFold(token))
    const groups = new Map<string, { token: string; scope: string; items: { record: MemoryRecord; score: number }[] }>()
    const scopeSql = scopes.map(() => "?").join(",")

    for (const kind of MEMORY_KINDS) {
      const clauses: string[] = [`scope IN (${scopeSql})`]
      const params: unknown[] = [...scopes]
      if (!unicodeFallback) {
        const fields = SEARCH_FIELDS[kind]
        const tokenClauses: string[] = []
        for (const token of tokens) {
          const pattern = `%${escapeLikePattern(token)}%`
          for (const field of fields) {
            tokenClauses.push(`${field} LIKE ? ESCAPE '\\'`)
            params.push(pattern)
          }
          if (kind === "task") {
            tokenClauses.push(
              `EXISTS (SELECT 1 FROM task_items WHERE task_items.list_id = task_lists.id AND task_items.title LIKE ? ESCAPE '\\')`,
            )
            params.push(pattern)
          }
        }
        clauses.push(`(${tokenClauses.join(" OR ")})`)
      }
      const rows = this.readRows(db, kind, clauses.join(" AND "), params, undefined)
      for (const row of rows) {
        const record = this.toFacade({ ...row })
        const haystack = searchableText(record)
        for (const token of tokens) {
          if (!haystack.includes(token)) continue
          const key = `${token}\u0000${record.scope}`
          let group = groups.get(key)
          if (!group) {
            group = { token, scope: record.scope, items: [] }
            groups.set(key, group)
          }
          group.items.push({ record, score: this.score(record, token) })
        }
      }
    }

    return [...groups.values()].map((group) => {
      group.items.sort(
        (a, b) =>
          b.score - a.score ||
          Number(b.record.pinned) - Number(a.record.pinned) ||
          b.record.importance - a.record.importance ||
          b.record.updated_at - a.record.updated_at,
      )
      return {
        token: group.token,
        scope: group.scope,
        records: group.items.slice(0, limit).map((item) => item.record),
      }
    })
  }

  private score(record: MemoryRecord, needle: string): number {
    let score = record.pinned ? 100 : record.importance * 10
    const lowerContent = record.content.toLowerCase()
    const lowerTitle = `${record.title ?? ""} ${record.description ?? ""}`.toLowerCase()
    if (record.key?.toLowerCase() === needle) score += 80
    else if (record.key?.toLowerCase().includes(needle)) score += 30
    if (record.tags.includes(needle)) score += 25
    if (lowerTitle.includes(needle)) score += 10
    score += countOccurrences(lowerContent, needle) * 4
    return score
  }

  readSessionMemories(sessionId: string, limit = 20): MemoryRecord[] {
    const db = this.connection()
    const rows = this.queryAll(
      db,
      "SELECT memory_id FROM memory_reads WHERE session_id = ? ORDER BY read_at DESC, memory_id DESC LIMIT ?",
      sessionId,
      limit,
    )
    const records: MemoryRecord[] = []
    for (const row of rows) {
      const id = asNumber(row.memory_id)
      if (id === undefined) continue
      const record = this.getById(id)
      if (record) records.push(record)
    }
    return records
  }

  pinnedRecords(): MemoryRecord[] {
    return this.list({ pinned: true, limit: 200 })
  }

  private rowToJournal(row: Record<string, unknown>): WorkJournalEntry {
    return {
      id: Number(row.id),
      session_id: asStringOrNull(row.session_id),
      project_scope: asStringOrNull(row.project_scope),
      goal_id: row.goal_id === null || row.goal_id === undefined ? null : Number(row.goal_id),
      task_id: row.task_id === null || row.task_id === undefined ? null : Number(row.task_id),
      kind: String(row.kind ?? "note"),
      summary: String(row.summary ?? ""),
      details: asStringOrNull(row.details),
      next_step: asStringOrNull(row.next_step),
      evidence: asStringOrNull(row.evidence),
      tags: parseTags(row.tags),
      created_at: Number(row.created_at ?? 0),
    }
  }

  addJournal(input: WorkJournalInput): WorkJournalEntry {
    return this.withTransaction(() => {

    const db = this.connection()
    const createdAt = input.created_at ?? Date.now()
    const tags = normalizeTags(input.tags)
    const result = this.execute(
      db,
      "INSERT INTO work_journal(session_id,project_scope,goal_id,task_id,kind,summary,details,next_step,evidence,tags,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      input.session_id ?? null,
      input.project_scope ?? null,
      input.goal_id ?? null,
      input.task_id ?? null,
      input.kind.trim().slice(0, 64),
      input.summary.trim().slice(0, 2000),
      input.details !== undefined && input.details !== null ? String(input.details).slice(0, 20000) : null,
      input.next_step !== undefined && input.next_step !== null ? String(input.next_step).slice(0, 2000) : null,
      input.evidence !== undefined && input.evidence !== null ? String(input.evidence).slice(0, 4000) : null,
      JSON.stringify(tags),
      createdAt,
    )
    const id = Number(result.lastInsertRowid ?? 0)
    const pruneLimit = input.pruneLimit ?? 0
    if (pruneLimit > 0) {
      if (input.project_scope !== undefined && input.project_scope !== null) {
        this.execute(
          db,
          "DELETE FROM work_journal WHERE project_scope IS ? AND id NOT IN (SELECT id FROM work_journal WHERE project_scope IS ? ORDER BY id DESC LIMIT ?)",
          input.project_scope,
          input.project_scope,
          Math.max(1, Math.floor(pruneLimit)),
        )
      } else if (input.session_id !== undefined && input.session_id !== null) {
        this.execute(
          db,
          "DELETE FROM work_journal WHERE project_scope IS NULL AND session_id IS ? AND id NOT IN (SELECT id FROM work_journal WHERE project_scope IS NULL AND session_id IS ? ORDER BY id DESC LIMIT ?)",
          input.session_id,
          input.session_id,
          Math.max(1, Math.floor(pruneLimit)),
        )
      }
    }
    const row = this.queryGet(db, "SELECT * FROM work_journal WHERE id = ?", id)
    return row ? this.rowToJournal(row) : {
      id,
      session_id: input.session_id ?? null,
      project_scope: input.project_scope ?? null,
      goal_id: input.goal_id ?? null,
      task_id: input.task_id ?? null,
      kind: input.kind,
      summary: input.summary,
      details: input.details ?? null,
      next_step: input.next_step ?? null,
      evidence: input.evidence ?? null,
      tags,
      created_at: createdAt,
    }

    })
  }

  listJournal(query: WorkJournalQuery = {}): WorkJournalEntry[] {
    const db = this.connection()
    const clauses: string[] = []
    const params: unknown[] = []
    if (query.sessionId !== undefined) {
      clauses.push("session_id IS ?")
      params.push(query.sessionId)
    }
    if (query.projectScope !== undefined) {
      clauses.push("project_scope IS ?")
      params.push(query.projectScope)
    }
    if (query.kind !== undefined && query.kind !== null && query.kind.trim() !== "") {
      clauses.push("kind = ?")
      params.push(query.kind.trim().toLowerCase())
    }
    if (query.goalId !== undefined && query.goalId !== null) {
      clauses.push("goal_id = ?")
      params.push(query.goalId)
    }
    if (query.taskId !== undefined && query.taskId !== null) {
      clauses.push("task_id = ?")
      params.push(query.taskId)
    }
    if (query.since !== undefined && query.since !== null) {
      clauses.push("created_at >= ?")
      params.push(query.since)
    }
    const rawQueryText = query.query?.trim()
    let unicodeFilterText: string | undefined
    if (rawQueryText) {
      if (needsUnicodeCaseFold(rawQueryText)) {
        unicodeFilterText = rawQueryText.toLowerCase()
      } else {
        const pattern = `%${escapeLikePattern(rawQueryText)}%`
        clauses.push(
          "(summary LIKE ? ESCAPE '\\' OR details LIKE ? ESCAPE '\\' OR next_step LIKE ? ESCAPE '\\' OR evidence LIKE ? ESCAPE '\\')",
        )
        params.push(pattern, pattern, pattern, pattern)
      }
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : ""
    const limit = Math.max(1, Math.min(500, Math.floor(query.limit ?? 50)))
    const rows = this.queryAll(db, `SELECT * FROM work_journal${where} ORDER BY id DESC LIMIT ?`, ...params, limit)
    let entries = rows.map((row) => this.rowToJournal(row))
    if (unicodeFilterText) {
      entries = entries.filter((entry) =>
        [entry.summary, entry.details ?? "", entry.next_step ?? "", entry.evidence ?? ""]
          .join("\n")
          .toLowerCase()
          .includes(unicodeFilterText),
      )
    }
    return entries
  }

  private rowToWorkerState(row: Record<string, unknown>): WorkerState {
    const numOrNull = (value: unknown): number | null => {
      if (value === null || value === undefined) return null
      const n = asNumber(value)
      return n === undefined ? null : n
    }
    return {
      session_id: String(row.session_id ?? ""),
      project_scope: typeof row.project_scope === "string" ? row.project_scope : "",
      directory: asStringOrNull(row.directory),
      status: String(row.status ?? "active") as WorkerStatus,
      phase: String(row.phase ?? "observe") as WorkerPhase,
      active_goal_id: numOrNull(row.active_goal_id),
      active_task_id: numOrNull(row.active_task_id),
      cycle_count: Math.max(0, Math.round(numOrNull(row.cycle_count) ?? 0)),
      stall_count: Math.max(0, Math.round(numOrNull(row.stall_count) ?? 0)),
      heartbeat_count: Math.max(0, Math.round(numOrNull(row.heartbeat_count) ?? 0)),
      reflection_count: Math.max(0, Math.round(numOrNull(row.reflection_count) ?? 0)),
      plan_count: Math.max(0, Math.round(numOrNull(row.plan_count) ?? 0)),
      tool_calls: Math.max(0, Math.round(numOrNull(row.tool_calls) ?? 0)),
      failures: Math.max(0, Math.round(numOrNull(row.failures) ?? 0)),
      applied_updates: Math.max(0, Math.round(numOrNull(row.applied_updates) ?? 0)),
      estimated_chars: Math.max(0, Math.round(numOrNull(row.estimated_chars) ?? 0)),
      loop_hash: asStringOrNull(row.loop_hash),
      last_progress_at: numOrNull(row.last_progress_at),
      last_wake_at: numOrNull(row.last_wake_at),
      next_wake_at: numOrNull(row.next_wake_at),
      lease_until: numOrNull(row.lease_until),
      automation_id: asStringOrNull(row.automation_id),
      last_error: asStringOrNull(row.last_error),
      last_summary: asStringOrNull(row.last_summary),
      next_step: asStringOrNull(row.next_step),
      blocker_reason: asStringOrNull(row.blocker_reason),
      pause_reason: asStringOrNull(row.pause_reason),
      started_at: numOrNull(row.started_at) ?? Date.now(),
      updated_at: numOrNull(row.updated_at) ?? Date.now(),
    }
  }

  getWorkerState(sessionId: string): WorkerState | undefined {
    const db = this.connection()
    const row = this.queryGet(db, "SELECT * FROM worker_state WHERE session_id = ?", sessionId)
    return row ? this.rowToWorkerState(row) : undefined
  }

  updateWorkerState(sessionId: string, patch: WorkerStatePatch): WorkerState {
    return this.withTransaction(() => {

    const db = this.connection()
    const existing = this.getWorkerState(sessionId)
    const now = Date.now()
    const base: WorkerState = existing ?? {
      session_id: sessionId,
      project_scope: patch.project_scope ?? "",
      directory: patch.directory ?? null,
      status: "active",
      phase: "observe",
      active_goal_id: null,
      active_task_id: null,
      cycle_count: 0,
      stall_count: 0,
      heartbeat_count: 0,
      reflection_count: 0,
      plan_count: 0,
      tool_calls: 0,
      failures: 0,
      applied_updates: 0,
      estimated_chars: 0,
      loop_hash: null,
      last_progress_at: null,
      last_wake_at: null,
      next_wake_at: null,
      lease_until: null,
      automation_id: null,
      last_error: null,
      last_summary: null,
      next_step: null,
      blocker_reason: null,
      pause_reason: null,
      started_at: now,
      updated_at: now,
    }
    const next: WorkerState = { ...base, ...patch, session_id: sessionId, updated_at: now }
    this.execute(
      db,
      `INSERT INTO worker_state(
        session_id,project_scope,directory,status,phase,active_goal_id,active_task_id,
        cycle_count,stall_count,heartbeat_count,reflection_count,plan_count,tool_calls,failures,applied_updates,estimated_chars,
        loop_hash,last_progress_at,last_wake_at,next_wake_at,lease_until,automation_id,
        last_error,last_summary,next_step,blocker_reason,pause_reason,started_at,updated_at
      ) VALUES(${new Array(29).fill("?").join(",")})
      ON CONFLICT(session_id) DO UPDATE SET
        project_scope=excluded.project_scope,directory=excluded.directory,status=excluded.status,phase=excluded.phase,
        active_goal_id=excluded.active_goal_id,active_task_id=excluded.active_task_id,
        cycle_count=excluded.cycle_count,stall_count=excluded.stall_count,heartbeat_count=excluded.heartbeat_count,
        reflection_count=excluded.reflection_count,plan_count=excluded.plan_count,tool_calls=excluded.tool_calls,
        failures=excluded.failures,applied_updates=excluded.applied_updates,estimated_chars=excluded.estimated_chars,loop_hash=excluded.loop_hash,
        last_progress_at=excluded.last_progress_at,last_wake_at=excluded.last_wake_at,next_wake_at=excluded.next_wake_at,
        lease_until=excluded.lease_until,automation_id=excluded.automation_id,last_error=excluded.last_error,
        last_summary=excluded.last_summary,next_step=excluded.next_step,blocker_reason=excluded.blocker_reason,
        pause_reason=excluded.pause_reason,started_at=excluded.started_at,updated_at=excluded.updated_at`,
      next.session_id,
      next.project_scope,
      next.directory,
      next.status,
      next.phase,
      next.active_goal_id,
      next.active_task_id,
      next.cycle_count,
      next.stall_count,
      next.heartbeat_count,
      next.reflection_count,
      next.plan_count,
      next.tool_calls,
      next.failures,
      next.applied_updates,
      next.estimated_chars,
      next.loop_hash,
      next.last_progress_at,
      next.last_wake_at,
      next.next_wake_at,
      next.lease_until,
      next.automation_id,
      next.last_error,
      next.last_summary,
      next.next_step,
      next.blocker_reason,
      next.pause_reason,
      next.started_at,
      next.updated_at,
    )
    return next

    })
  }

  listWorkerStates(status?: WorkerStatus, limit = 100): WorkerState[] {
    const db = this.connection()
    const rows = status
      ? this.queryAll(db, "SELECT * FROM worker_state WHERE status = ? ORDER BY updated_at DESC LIMIT ?", status, Math.max(1, Math.min(500, Math.floor(limit))))
      : this.queryAll(db, "SELECT * FROM worker_state ORDER BY updated_at DESC LIMIT ?", Math.max(1, Math.min(500, Math.floor(limit))))
    return rows.map((row) => this.rowToWorkerState(row))
  }

  stats(): {
    total: number
    pinned: number
    kinds: Record<string, number>
    scopes: Record<string, number>
    bytes: number
  } {
    const db = this.connection()
    let total = 0
    let pinned = 0
    let bytes = 0
    const kinds: Record<string, number> = {}
    const scopes: Record<string, number> = {}
    for (const kind of MEMORY_KINDS) {
      const table = TABLE_NAME[kind]
      const countRow = this.queryGet(db, `SELECT COUNT(*) AS n FROM ${table}`)
      const count = Number(countRow?.n ?? 0)
      total += count
      kinds[kind] = count
      const pinRow = this.queryGet(db, `SELECT COUNT(*) AS n FROM ${table} WHERE pinned = 1`)
      pinned += Number(pinRow?.n ?? 0)
      for (const row of this.queryAll(db, `SELECT scope, COUNT(*) AS n FROM ${table} GROUP BY scope`)) {
        const scope = String(row.scope)
        scopes[scope] = (scopes[scope] ?? 0) + Number(row.n ?? 0)
      }
      if (kind === "task") {
        const listBytes = this.queryGet(
          db,
          "SELECT COALESCE(SUM(length(title) + COALESCE(length(description),0) + COALESCE(length(goal),0)),0) AS n FROM task_lists",
        )
        const itemBytes = this.queryGet(
          db,
          "SELECT COALESCE(SUM(length(title) + COALESCE(length(notes),0)),0) AS n FROM task_items",
        )
        bytes += Number(listBytes?.n ?? 0) + Number(itemBytes?.n ?? 0)
      } else if (kind === "goal") {
        const row = this.queryGet(
          db,
          "SELECT COALESCE(SUM(length(objective)+COALESCE(length(title),0)),0) AS n FROM goals",
        )
        bytes += Number(row?.n ?? 0)
      } else if (kind === "skill") {
        const row = this.queryGet(
          db,
          "SELECT COALESCE(SUM(length(content)+length(name)+length(description)+COALESCE(length(trigger),0)),0) AS n FROM skills",
        )
        bytes += Number(row?.n ?? 0)
      } else if (kind === "preference") {
        const row = this.queryGet(db, "SELECT COALESCE(SUM(length(content)),0) AS n FROM preferences")
        bytes += Number(row?.n ?? 0)
      } else if (kind === "key_memory") {
        const row = this.queryGet(db, "SELECT COALESCE(SUM(length(content)+COALESCE(length(title),0)),0) AS n FROM key_memories")
        bytes += Number(row?.n ?? 0)
      } else {
        const row = this.queryGet(db, `SELECT COALESCE(SUM(length(content)+COALESCE(length(title),0)),0) AS n FROM ${table}`)
        bytes += Number(row?.n ?? 0)
      }
    }
    return { total, pinned, kinds, scopes, bytes }
  }

  clear(): number {
    return this.withTransaction(() => {
      const db = this.connection()
      const count = Number(this.queryGet(db, "SELECT COUNT(*) AS n FROM memory_index")?.n ?? 0)
      db.exec("DELETE FROM memory_index")
      return count
    })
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
