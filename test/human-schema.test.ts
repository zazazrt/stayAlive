import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { MemoryStore } from "../src/store.ts"

async function tempFile(name: string): Promise<{ dir: string; file: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stayalive-schema-"))
  return { dir, file: path.join(dir, name) }
}

test("SQLite schema uses human-readable dedicated tables for each memory type", async () => {
  const { dir, file } = await tempFile("memory.db")
  try {
    const store = new MemoryStore(file)
    store.upsert({
      kind: "requirement",
      key: "requirement/no-breaking-api",
      title: "No breaking API",
      content: "Never break existing public API.",
      status: "active",
      importance: 5,
      pinned: true,
      tags: ["api"],
      scope: "project:/apps/stayAlive",
    })
    store.upsert({
      kind: "preference",
      key: "user/lang-pref",
      content: "Prefer concise Chinese answers.",
      category: "communication",
      importance: 4,
      scope: "global",
    })
    store.upsert({
      kind: "important_info",
      key: "info/deploy-env",
      title: "Deploy environment",
      topic: "deploy",
      content: "Deployment uses node 24 and bun.",
      scope: "project:/apps/stayAlive",
    })
    store.upsert({
      kind: "key_memory",
      key: "decision/sqlite-store",
      title: "SQLite store",
      content: "Keep memories in SQLite human tables.",
      category: "architecture",
      scope: "project:/apps/stayAlive",
    })
    store.upsert({
      kind: "skill",
      key: "skill/release",
      title: "Release process",
      description: "How to cut a release",
      content: "# Release\nRun tests then publish.",
      trigger: "When user asks to release",
      scope: "project:/apps/stayAlive",
    })
    store.upsert({
      kind: "goal",
      key: "goal/v2",
      title: "Release v2",
      content: "Ship stayAlive v2 safely.",
      status: "active",
      importance: 4,
      scope: "project:/apps/stayAlive",
    })
    store.upsert({
      kind: "task",
      key: "task/v2-checklist",
      title: "Release checklist",
      description: "Steps for releasing v2",
      goal: "Ship stayAlive v2 safely.",
      content: "- [x] Write code\n- [/] Run tests\n- [ ] Publish package",
      importance: 2,
      scope: "project:/apps/stayAlive",
    })
    store.close()

    const raw = new DatabaseSync(file)
    const tables = raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => String(row.name))
    for (const expected of [
      "meta",
      "memory_index",
      "requirements",
      "preferences",
      "important_info",
      "key_memories",
      "skills",
      "goals",
      "task_lists",
      "task_items",
      "memory_reads",
    ])
      assert.ok(tables.includes(expected), `missing table ${expected}: ${tables.join(", ")}`)
    assert.ok(!tables.includes("memories"), "legacy generic memories table must not exist")

    const requirement = raw.prepare("SELECT * FROM requirements WHERE key = ?").get("requirement/no-breaking-api")
    assert.equal(requirement?.title, "No breaking API")
    assert.equal(requirement?.priority, 5)
    assert.equal(requirement?.status, "active")
    assert.equal(requirement?.source, "manual")
    assert.equal(requirement?.pinned, 1)

    const preference = raw.prepare("SELECT * FROM preferences WHERE key = ?").get("user/lang-pref")
    assert.equal(preference?.category, "communication")
    assert.equal(preference?.strength, 4)

    const info = raw.prepare("SELECT * FROM important_info WHERE key = ?").get("info/deploy-env")
    assert.equal(info?.topic, "deploy")
    assert.equal(info?.title, "Deploy environment")

    const keyMemory = raw.prepare("SELECT * FROM key_memories WHERE key = ?").get("decision/sqlite-store")
    assert.equal(keyMemory?.category, "architecture")

    const skill = raw.prepare("SELECT * FROM skills WHERE key = ?").get("skill/release")
    assert.equal(skill?.name, "Release process")
    assert.equal(skill?.description, "How to cut a release")
    assert.equal(skill?.trigger, "When user asks to release")

    const goal = raw.prepare("SELECT * FROM goals WHERE key = ?").get("goal/v2")
    assert.equal(goal?.title, "Release v2")
    assert.equal(goal?.objective, "Ship stayAlive v2 safely.")
    assert.equal(goal?.status, "active")
    assert.equal(goal?.priority, 4)

    const list = raw.prepare("SELECT * FROM task_lists WHERE key = ?").get("task/v2-checklist")
    assert.equal(list?.title, "Release checklist")
    assert.equal(list?.goal, "Ship stayAlive v2 safely.")
    assert.equal(list?.priority, 2)
    assert.equal(list?.status, "active")
    const items = raw.prepare("SELECT position,title,status FROM task_items WHERE list_id = ? ORDER BY position").all(
      Number(list?.id),
    )
    assert.deepEqual(
      items.map((item) => ({ position: item.position, title: item.title, status: item.status })),
      [
        { position: 0, title: "Write code", status: "completed" },
        { position: 1, title: "Run tests", status: "in_progress" },
        { position: 2, title: "Publish package", status: "pending" },
      ],
    )
    raw.close()

    const reopened = new MemoryStore(file)
    const stats = reopened.stats()
    assert.equal(stats.total, 7)
    assert.deepEqual(stats.kinds, {
      requirement: 1,
      preference: 1,
      important_info: 1,
      key_memory: 1,
      skill: 1,
      task: 1,
      goal: 1,
    })
    const tasks = reopened.list({ kind: "task" })
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].title, "Release checklist")
    assert.equal(tasks[0].goal, "Ship stayAlive v2 safely.")
    assert.match(tasks[0].content, /\[x\] Write code/)
    assert.match(tasks[0].content, /\[\/\] Run tests/)
    assert.match(tasks[0].content, /\[ \] Publish package/)
    const requirementFacade = reopened.getByKey("requirement/no-breaking-api")
    assert.equal(requirementFacade?.kind, "requirement")
    assert.equal(requirementFacade?.title, "No breaking API")
    assert.equal(requirementFacade?.status, "active")
    assert.equal(requirementFacade?.importance, 5)
    assert.deepEqual(requirementFacade?.tags, ["api"])
    reopened.close()
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("legacy v1 memories table migrates into human tables preserving ids and reads", async () => {
  const { dir, file } = await tempFile("legacy.db")
  try {
    const legacy = new DatabaseSync(file)
    legacy.exec(`
      CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE memories(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT UNIQUE, kind TEXT NOT NULL DEFAULT 'note', content TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]', scope TEXT NOT NULL DEFAULT 'global',
        session_id TEXT, importance INTEGER NOT NULL DEFAULT 3,
        pinned INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        last_read_at INTEGER, read_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE memory_reads(
        memory_id INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL, read_at INTEGER NOT NULL,
        PRIMARY KEY(memory_id, session_id)
      );
      INSERT INTO meta(key,value) VALUES('schema_version','1');
    `)
    const insert = legacy.prepare(
      `INSERT INTO memories(id,key,kind,content,tags,scope,session_id,importance,pinned,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    )
    insert.run(1, "req/old", "requirement", "Keep backwards compatibility", '["api"]', "global", null, 5, 1, 1000, 1000)
    insert.run(2, "pref/old", "preference", "User likes Chinese", '["style"]', "global", null, 4, 0, 1000, 1000)
    insert.run(3, "fact/old", "fact", "Node 24 is installed", "[]", "global", null, 3, 0, 1000, 1000)
    insert.run(4, "decision/old", "decision", "Use SQLite for memory", "[]", "global", null, 3, 0, 1000, 1000)
    insert.run(5, "skill/old", "skill", "# Deploy\nRun make deploy", '["deploy"]', "global", null, 3, 0, 1000, 1000)
    insert.run(
      6,
      "task/old",
      "task",
      "- [x] Step done\n- [ ] Step left",
      '["work"]',
      "session:ses_old",
      "ses_old",
      4,
      0,
      1000,
      1000,
    )
    insert.run(7, "note/old", "note", "Loose note", "[]", "global", null, 2, 0, 1000, 1000)
    legacy.prepare("INSERT INTO memory_reads(memory_id,session_id,read_at) VALUES(?,?,?)").run(1, "ses_read", 1234)
    legacy.close()

    const store = new MemoryStore(file)
    const records = store.list({ limit: 50 })
    assert.equal(records.length, 7)
    assert.equal(store.getById(1)?.kind, "requirement")
    assert.equal(store.getById(1)?.title, "Keep backwards compatibility")
    assert.equal(store.getById(1)?.importance, 5)
    assert.equal(store.getById(1)?.pinned, true)
    assert.deepEqual(store.getById(1)?.tags, ["api"])
    assert.equal(store.getById(2)?.kind, "preference")
    assert.equal(store.getById(3)?.kind, "important_info")
    assert.equal(store.getById(4)?.kind, "key_memory")
    assert.equal(store.getById(5)?.kind, "skill")
    assert.equal(store.getById(5)?.title, "old")
    assert.equal(store.getById(5)?.description, "Deploy")
    assert.equal(store.getById(6)?.kind, "task")
    assert.match(store.getById(6)?.content ?? "", /\[x\] Step done/)
    assert.match(store.getById(6)?.content ?? "", /\[ \] Step left/)
    assert.equal(store.getById(6)?.scope, "session:ses_old")
    assert.equal(store.getById(7)?.kind, "key_memory")
    assert.equal(store.getById(7)?.content, "Loose note")
    assert.deepEqual(
      store.readSessionMemories("ses_read").map((record) => record.id),
      [1],
    )
    assert.equal(store.stats().total, 7)
    store.close()

    const raw = new DatabaseSync(file)
    const tables = raw
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((row) => String(row.name))
    assert.ok(!tables.includes("memories"), "legacy memories table should be removed after migration")
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM requirements").get()?.n, 1)
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM preferences").get()?.n, 1)
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM important_info").get()?.n, 1)
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM key_memories").get()?.n, 2)
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM skills").get()?.n, 1)
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM task_lists").get()?.n, 1)
    const migratedItems = raw.prepare("SELECT position,title,status FROM task_items WHERE list_id=6 ORDER BY position").all()
    assert.deepEqual(
      migratedItems.map((item) => ({ position: item.position, title: item.title, status: item.status })),
      [
        { position: 0, title: "Step done", status: "completed" },
        { position: 1, title: "Step left", status: "pending" },
      ],
    )
    raw.close()
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
