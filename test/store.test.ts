import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { buildMemoryInjection, formatRecords } from "../src/format.ts"
import { MemoryStore } from "../src/store.ts"

test("memory store upsert/search/update/delete lifecycle", () => {
  const store = new MemoryStore(":memory:")
  const created = store.upsert({
    key: "user/lang",
    kind: "preference",
    content: "User prefers Chinese replies",
    tags: ["Style", "#lang"],
    scope: "global",
    importance: 4,
    pinned: true,
  })
  assert.equal(created.key, "user/lang")
  assert.deepEqual(created.tags, ["lang", "style"])
  assert.equal(created.pinned, true)

  const updated = store.upsert({ key: "user/lang", content: "User prefers concise Chinese replies", scope: "global" })
  assert.equal(updated.id, created.id)
  assert.equal(updated.content, "User prefers concise Chinese replies")

  const project = store.upsert({
    kind: "requirement",
    content: "Always run tests with bun test",
    tags: ["testing"],
    scope: "project:/apps/demo",
    importance: 5,
  })
  assert.equal(store.list({ scope: "global" }).length, 1)
  assert.equal(store.list({ query: "chinese", scope: "global" }).length, 1)
  assert.equal(store.list({ tag: "testing", scope: "project:/apps/demo" }).length, 1)
  assert.equal(store.list({ pinned: true }).length, 1)

  const marked = store.markRead(created.id, "ses_1")
  assert.equal(marked?.read_count, 1)
  assert.deepEqual(
    store.readSessionMemories("ses_1").map((record) => record.id),
    [created.id],
  )

  const edited = store.update(project.id, { importance: 1, pinned: true })
  assert.equal(edited?.importance, 1)
  assert.equal(edited?.pinned, true)

  assert.equal(store.delete(undefined, "user/lang"), true)
  assert.equal(store.getByKey("user/lang"), undefined)
  assert.equal(store.delete(project.id), true)
  assert.equal(store.stats().total, 0)
  store.close()
})

test("memory injection renders pinned and relevant records within budget", () => {
  const store = new MemoryStore(":memory:")
  const pinned = store.upsert({
    content: "Pinned rule",
    kind: "requirement",
    scope: "global",
    pinned: true,
    importance: 5,
    tags: ["rule"],
  })
  const skill = store.upsert({
    content: "# Deploy\nRun make deploy",
    kind: "skill",
    key: "skill/deploy",
    scope: "global",
    tags: ["deploy"],
  })
  const block = buildMemoryInjection([pinned], [skill], { maxChars: 2000 })
  assert.ok(block)
  assert.match(block ?? "", /Pinned rule/)
  assert.match(block ?? "", /Run make deploy/)
  assert.match(formatRecords([pinned], true), /#\d+ \[requirement\]/)
  store.close()
})

test("memory store persists to a file database", async () => {
  const fs = await import("node:fs/promises")
  const os = await import("node:os")
  const path = await import("node:path")
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stayalive-"))
  const file = path.join(dir, "memory.db")
  try {
    const first = new MemoryStore(file)
    first.upsert({ content: "Survives restart", kind: "fact", scope: "global" })
    first.close()
    const second = new MemoryStore(file)
    const records = second.list({ scope: "global" })
    assert.equal(records.length, 1)
    assert.equal(records[0].content, "Survives restart")
    second.close()
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("memory store expands ~ in explicit database path", async () => {
  const os = await import("node:os")
  const path = await import("node:path")
  const store = new MemoryStore("~/stayalive-tilde-check/memory.db")
  assert.equal(store.path, path.join(os.homedir(), "stayalive-tilde-check", "memory.db"))
  assert.ok(!store.path.split(path.sep).includes("~"))
})

test("memory store list finds matches beyond the prefetch window", () => {
  const store = new MemoryStore(":memory:")
  const target = store.upsert({
    kind: "important_info",
    content: "remember Needle-XYZ value",
    scope: "global",
    importance: 1,
  })
  for (let i = 0; i < 120; i++) {
    store.upsert({
      kind: "important_info",
      content: `unrelated record number ${i}`,
      scope: "global",
      importance: 5,
    })
  }
  const found = store.list({ kind: "important_info", scope: "global", query: "needle-xyz", limit: 10 })
  assert.equal(found.length, 1)
  assert.equal(found[0].id, target.id)
  assert.equal(found[0].content, "remember Needle-XYZ value")
  store.close()
})

test("memory store normalizes tags and filters tags with trimmed/cased/hashed input", () => {
  const store = new MemoryStore(":memory:")
  const deploy = store.upsert({
    kind: "requirement",
    content: "Deploy with the release pipeline",
    tags: [" #Deploy ", "#DEPLOY", "deploy ", "#", "   ", "", "Ops, Deploy"],
    scope: "global",
  })
  assert.deepEqual(deploy.tags, ["deploy", "ops"])

  const other = store.upsert({
    kind: "requirement",
    content: "Other rule",
    tags: ["style"],
    scope: "global",
  })

  assert.deepEqual(
    store.list({ tag: " #Deploy " }).map((r) => r.id),
    [deploy.id],
  )
  assert.deepEqual(
    store.list({ tag: "deploy" }).map((r) => r.id),
    [deploy.id],
  )
  assert.deepEqual(
    store.list({ tag: "DEPLOY" }).map((r) => r.id),
    [deploy.id],
  )
  assert.deepEqual(
    store.list({ tag: "#deploy" }).map((r) => r.id),
    [deploy.id],
  )

  const allIds = [deploy.id, other.id].sort((a, b) => a - b)
  for (const blank of ["", "   ", "#", " # ", "#   "]) {
    assert.deepEqual(
      store.list({ tag: blank }).map((r) => r.id).sort((a, b) => a - b),
      allIds,
      `tag ${JSON.stringify(blank)} should not filter out results`,
    )
  }

  assert.deepEqual(store.list({ tag: "missing" }), [])
  store.close()
})

test("memory store list finds task checklists by item text", () => {
  const store = new MemoryStore(":memory:")
  const task = store.upsert({
    kind: "task",
    key: "task/search-items",
    title: "Release checklist",
    content: "- [ ] Deploy to staging cluster\n- [x] Tag release",
    scope: "global",
  })
  assert.deepEqual(
    store.list({ kind: "task", scope: "global", query: "staging cluster", limit: 10 }).map((r) => r.id),
    [task.id],
  )
  assert.deepEqual(
    store.list({ kind: "task", scope: "global", query: "tag release", limit: 10 }).map((r) => r.id),
    [task.id],
  )
  store.close()
})

test("memory store list treats LIKE wildcards literally and matches tags and CJK", () => {
  const store = new MemoryStore(":memory:")
  const percent = store.upsert({
    kind: "important_info",
    content: "coverage is 100% guaranteed",
    scope: "global",
  })
  const underscore = store.upsert({
    kind: "important_info",
    content: "config uses snake_case_name",
    scope: "global",
  })
  const tagged = store.upsert({
    kind: "important_info",
    content: "ordinary body",
    tags: ["MagicTag"],
    scope: "global",
  })
  const chinese = store.upsert({
    kind: "important_info",
    content: "记忆检索包含中文关键词",
    scope: "global",
  })
  store.upsert({ kind: "important_info", content: "unrelated content", scope: "global" })

  assert.deepEqual(
    store.list({ kind: "important_info", scope: "global", query: "%", limit: 10 }).map((r) => r.id),
    [percent.id],
  )
  assert.deepEqual(
    store.list({ kind: "important_info", scope: "global", query: "_", limit: 10 }).map((r) => r.id),
    [underscore.id],
  )
  assert.deepEqual(
    store.list({ kind: "important_info", scope: "global", query: "%", limit: 10 }).map((r) => r.id),
    [percent.id],
  )
  assert.deepEqual(
    store.list({ kind: "important_info", scope: "global", query: "100%", limit: 10 }).map((r) => r.id),
    [percent.id],
  )
  assert.deepEqual(
    store.list({ kind: "important_info", scope: "global", query: "snake_case", limit: 10 }).map((r) => r.id),
    [underscore.id],
  )
  assert.deepEqual(
    store.list({ kind: "important_info", scope: "global", query: "magictag", limit: 10 }).map((r) => r.id),
    [tagged.id],
  )
  assert.deepEqual(
    store.list({ kind: "important_info", scope: "global", query: "中文关键词", limit: 10 }).map((r) => r.id),
    [chinese.id],
  )
  store.close()
})

test("memory store caches prepared statements per connection and clears them on close/reopen", async () => {
  const fs = await import("node:fs/promises")
  const os = await import("node:os")
  const path = await import("node:path")
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stayalive-cache-"))
  const file = path.join(dir, "memory.db")
  interface CachedStats {
    statements: Map<string, unknown>
  }
  const cachedSize = (store: MemoryStore): number =>
    (store as unknown as CachedStats).statements.size ?? 0
  try {
    const store = new MemoryStore(file)
    const task = store.upsert({
      kind: "task",
      key: "task/cache-checklist",
      title: "Cached checklist",
      content: "- [ ] First\n- [x] Second",
      scope: "global",
    })
    const note = store.upsert({
      kind: "key_memory",
      key: "memory/cached-note",
      content: "cached note",
      scope: "global",
      importance: 4,
    })

    store.list({ scope: "global", limit: 10 })
    store.getById(task.id)
    store.stats()
    const sizeAfterWarmup = cachedSize(store)
    assert.ok(sizeAfterWarmup > 0)
    for (let i = 0; i < 5; i++) {
      const listA = store.list({ scope: "global", limit: 10 })
      const listB = store.list({ scope: "global", limit: 10 })
      assert.deepEqual(
        listA.map((r) => r.id).sort((a, b) => a - b),
        listB.map((r) => r.id).sort((a, b) => a - b),
      )
      assert.equal(listA.length, 2)
      const getTaskA = store.getById(task.id)
      const getTaskB = store.getById(task.id)
      assert.deepEqual(getTaskA?.content, getTaskB?.content)
      assert.match(getTaskA?.content ?? "", /\[ \] First/)
      assert.match(getTaskA?.content ?? "", /\[x\] Second/)
      assert.deepEqual(store.stats(), store.stats())
      assert.equal(cachedSize(store), sizeAfterWarmup, "repeated calls must reuse cached statements")
    }

    const listA = store.list({ scope: "global", limit: 10 })
    ;(listA[0].tags as string[]).push("mutated")
    const listC = store.list({ scope: "global", limit: 10 })
    assert.ok(listC.every((record) => !record.tags.includes("mutated")), "list results must not share cached state")

    // Repeated updates through transaction-scoped cached statements.
    const updated = store.update(task.id, { content: "- [x] First\n- [x] Second", tags: ["fresh"] })
    assert.equal(updated?.status, "completed")
    assert.deepEqual(updated?.tags, ["fresh"])
    assert.match(store.getById(task.id)?.content ?? "", /\[x\] First/)
    assert.equal(store.stats().total, 2)

    // Upsert by existing key exercises cached update statements too.
    const upserted = store.upsert({ key: note.key ?? "", kind: "key_memory", content: "cached note updated", scope: "global" })
    assert.equal(upserted.id, note.id)
    assert.equal(store.getById(note.id)?.content, "cached note updated")

    store.close()
    assert.equal(cachedSize(store), 0, "close must clear cached statements")
    store.close() // closing twice must be safe

    // Reopen the same file: cache is rebuilt for the new connection and data persists.
    const reopened = new MemoryStore(file)
    assert.equal(reopened.stats().total, 2)
    const reopenedSizeAfterStats = cachedSize(reopened)
    assert.ok(reopenedSizeAfterStats > 0)
    assert.equal(reopened.stats().total, 2)
    assert.equal(cachedSize(reopened), reopenedSizeAfterStats)
    const reopenedTask = reopened.getById(task.id)
    assert.equal(reopenedTask?.status, "completed")
    assert.match(reopenedTask?.content ?? "", /\[x\] First/)
    assert.equal(reopened.getById(note.id)?.content, "cached note updated")
    assert.equal(reopened.list({ scope: "global", limit: 10 }).length, 2)

    const reopenedTaskUpdate = reopened.update(task.id, { content: "- [ ] First\n- [x] Second" })
    assert.equal(reopenedTaskUpdate?.status, "active")
    assert.match(reopened.getById(task.id)?.content ?? "", /\[ \] First/)
    reopened.close()
    assert.equal(cachedSize(reopened), 0)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("two MemoryStore instances sharing one file interleave writes without SQLITE_BUSY", async () => {
  const fs = await import("node:fs/promises")
  const os = await import("node:os")
  const path = await import("node:path")
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stayalive-concurrent-"))
  const file = path.join(dir, "memory.db")
  try {
    const first = new MemoryStore(file)
    const second = new MemoryStore(file)
    const created = first.upsert({
      key: "concurrent/shared",
      kind: "key_memory",
      content: "initial value",
      scope: "global",
      importance: 3,
    })
    assert.equal(created.content, "initial value")

    for (let i = 0; i < 5; i++) {
      const a = first.upsert({
        key: `concurrent/a-${i}`,
        kind: "important_info",
        content: `first instance record ${i}`,
        scope: "global",
      })
      const b = second.upsert({
        key: `concurrent/b-${i}`,
        kind: "important_info",
        content: `second instance record ${i}`,
        scope: "global",
      })
      assert.equal(first.getById(b.id)?.content, `second instance record ${i}`)
      assert.equal(second.getById(a.id)?.content, `first instance record ${i}`)
      const updated = second.update(a.id, { content: `first instance record ${i} edited` })
      assert.equal(updated?.content, `first instance record ${i} edited`)
      assert.equal(first.getById(a.id)?.content, `first instance record ${i} edited`)
      first.update(b.id, { importance: 5 })
      assert.equal(second.getById(b.id)?.importance, 5)
      assert.equal(first.list({ scope: "global", limit: 100 }).length, second.list({ scope: "global", limit: 100 }).length)
      assert.deepEqual(first.stats(), second.stats())
    }

    const expectedTotal = first.stats().total
    assert.equal(expectedTotal, 11)
    const editedShared = second.update(created.id, { content: "updated by second" })
    assert.equal(editedShared?.content, "updated by second")
    assert.equal(first.getById(created.id)?.content, "updated by second")

    first.close()
    second.close()

    const raw = new DatabaseSync(file)
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM memory_index").get()?.n, expectedTotal)
    assert.equal(raw.prepare("SELECT content FROM key_memories WHERE key = ?").get("concurrent/shared")?.content, "updated by second")
    assert.equal(raw.prepare("SELECT content FROM important_info WHERE key = ?").get("concurrent/a-0")?.content, "first instance record 0 edited")
    assert.equal(raw.prepare("SELECT importance FROM important_info WHERE key = ?").get("concurrent/b-0")?.importance, 5)
    raw.close()

    const third = new MemoryStore(file)
    assert.equal(third.stats().total, expectedTotal)
    assert.equal(third.getById(created.id)?.content, "updated by second")
    assert.equal(third.getByKey("concurrent/a-0")?.content, "first instance record 0 edited")
    assert.equal(third.getByKey("concurrent/b-0")?.importance, 5)
    third.close()
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("MemoryStore close is idempotent and auto-reconnects on reuse", async () => {
  const fs = await import("node:fs/promises")
  const os = await import("node:os")
  const path = await import("node:path")
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stayalive-reconnect-"))
  const file = path.join(dir, "memory.db")
  try {
    const store = new MemoryStore(file)
    store.upsert({ key: "reconnect/one", kind: "key_memory", content: "first", scope: "global" })
    store.close()
    store.close()
    store.close()

    assert.equal(store.list({ scope: "global" }).length, 1)
    assert.equal(store.stats().total, 1)
    store.close()
    store.close()

    const added = store.upsert({ key: "reconnect/two", kind: "key_memory", content: "second", scope: "global" })
    assert.equal(added.content, "second")
    assert.equal(store.list({ scope: "global" }).length, 2)
    assert.equal(store.stats().total, 2)
    store.close()

    const reopened = new MemoryStore(file)
    assert.equal(reopened.stats().total, 2)
    reopened.close()
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("constructing MemoryStore repeatedly against the same file keeps schema idempotent", async () => {
  const fs = await import("node:fs/promises")
  const os = await import("node:os")
  const path = await import("node:path")
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stayalive-idempotent-"))
  const file = path.join(dir, "memory.db")
  try {
    const seed = new MemoryStore(file)
    seed.upsert({ key: "idempotent/one", kind: "requirement", content: "keep schema stable", scope: "global" })
    seed.close()

    for (let i = 0; i < 3; i++) {
      const store = new MemoryStore(file)
      store.stats()
      store.close()
    }

    const store = new MemoryStore(file)
    assert.equal(store.stats().total, 1)
    assert.equal(store.getByKey("idempotent/one")?.content, "keep schema stable")
    store.close()

    const raw = new DatabaseSync(file)
    const versions = raw.prepare("SELECT value FROM meta WHERE key = 'schema_version'").all()
    assert.equal(versions.length, 1)
    assert.equal(String(versions[0].value), "2")
    raw.close()
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("task list status reconciles automatically when items complete, cancel or reopen", async () => {
  const store = new MemoryStore(":memory:")
  const list = store.upsert({
    kind: "task",
    key: "task/sync",
    title: "Sync status",
    content: "- [ ] Step one\n- [/] Step two",
    scope: "project:/apps/demo",
  })
  assert.equal(list.status, "active")
  assert.equal(list.completed_at, null)

  const doneOne = store.update(list.id, { content: "- [x] Step one\n- [/] Step two" })
  assert.equal(doneOne?.status, "active")

  const doneAll = store.update(list.id, { content: "- [x] Step one\n- [x] Step two" })
  assert.equal(doneAll?.status, "completed")
  assert.ok(typeof doneAll?.completed_at === "number")

  const reopened = store.update(list.id, { content: "- [x] Step one\n- [ ] Step two" })
  assert.equal(reopened?.status, "active")
  assert.equal(reopened?.completed_at, null)

  const cancelledOnly = store.update(list.id, { content: "- [-] Step one\n- [-] Step two" })
  assert.equal(cancelledOnly?.status, "cancelled")

  const goal = store.upsert({ kind: "goal", key: "goal/reopen", content: "Ship", status: "active" })
  const completedGoal = store.update(goal.id, { status: "completed" })
  assert.equal(completedGoal?.status, "completed")
  assert.ok(typeof completedGoal?.completed_at === "number")
  const reopenedGoal = store.update(goal.id, { status: "active" })
  assert.equal(reopenedGoal?.status, "active")
  assert.equal(reopenedGoal?.completed_at, null)
  store.close()
})

test("memory store list matches auxiliary fields and Unicode case-insensitively", () => {
  const store = new MemoryStore(":memory:")
  const info = store.upsert({
    kind: "important_info",
    content: "plain info body",
    topic: "TOPIC-NEEDLE",
    scope: "global",
  })
  const task = store.upsert({
    kind: "task",
    content: "- [ ] item",
    title: "Task title",
    goal: "GOAL-NEEDLE",
    scope: "global",
  })
  const skill = store.upsert({
    kind: "skill",
    content: "skill body",
    title: "skillname",
    description: "DESC-NEEDLE",
    trigger: "TRIGGER-NEEDLE",
    scope: "global",
  })
  const unicode = store.upsert({
    kind: "important_info",
    content: "ПРИВЕТ CAFÉ ΜΉΛΟ mixed ASCII Needle",
    scope: "global",
  })
  const ids = (kind: string, query: string) =>
    store.list({ kind: kind as never, scope: "global", query, limit: 10 }).map((r) => r.id)
  assert.deepEqual(ids("important_info", "TOPIC-NEEDLE"), [info.id])
  assert.deepEqual(ids("important_info", "topic-needle"), [info.id])
  assert.deepEqual(ids("task", "GOAL-NEEDLE"), [task.id])
  assert.deepEqual(ids("task", "goal-needle"), [task.id])
  assert.deepEqual(ids("skill", "TRIGGER-NEEDLE"), [skill.id])
  assert.deepEqual(ids("skill", "desc-needle"), [skill.id])
  assert.deepEqual(ids("important_info", "привет"), [unicode.id])
  assert.deepEqual(ids("important_info", "café"), [unicode.id])
  assert.deepEqual(ids("important_info", "μήλο"), [unicode.id])
  assert.deepEqual(ids("important_info", "ascii needle"), [unicode.id])
  store.close()
})

test("searchTokenGroups returns per-token-scope top groups with scope and ranking semantics", () => {
  const store = new MemoryStore(":memory:")
  const alphaTop = store.upsert({ kind: "preference", content: "alpha ranking top", scope: "global", importance: 5 })
  store.upsert({ kind: "preference", content: "alpha ranking low", scope: "global", importance: 1 })
  store.upsert({ kind: "preference", content: "alpha ranking mid", scope: "global", importance: 3 })
  const alphaProject = store.upsert({ kind: "key_memory", content: "alpha project note", scope: "project:/x", importance: 1 })
  store.upsert({ kind: "key_memory", content: "alpha other project", scope: "project:/y", importance: 5 })
  store.upsert({ kind: "key_memory", content: "alpha session only", scope: "session:s", importance: 5 })
  const betaTask = store.upsert({ kind: "task", content: "- [ ] beta task item", title: "Task", scope: "global" })
  const cyrillic = store.upsert({ kind: "important_info", content: "ПРИВЕТ мир", scope: "global" })
  const groups = store.searchTokenGroups(["alpha", "beta", "привет"], ["global", "project:/x"], 1)
  const keyed = new Map(groups.map((group) => [`${group.token}|${group.scope}`, group.records.map((r) => r.id)]))
  assert.deepEqual(keyed.get("alpha|global"), [alphaTop.id])
  assert.deepEqual(keyed.get("alpha|project:/x"), [alphaProject.id])
  assert.deepEqual(keyed.get("beta|global"), [betaTask.id])
  assert.deepEqual(keyed.get("привет|global"), [cyrillic.id])
  assert.equal(keyed.has("alpha|project:/y"), false)
  assert.equal(keyed.has("alpha|session:s"), false)
  assert.equal(groups.filter((group) => group.token === "alpha").length, 2)
  assert.equal(groups.some((group) => group.token === "beta" && group.scope === "project:/x"), false)
  store.close()
})

test("work journal prunes per project scope and worker state updates retain fields", () => {
  const store = new MemoryStore(":memory:")
  for (const project of ["project:/p", "project:/q"]) {
    for (let i = 0; i < 5; i++) {
      store.addJournal({
        session_id: `${project}-ses${i}`,
        project_scope: project,
        kind: "attempt",
        summary: `${project}-entry-${i}`,
        tags: ["Stress"],
        pruneLimit: 3,
      })
    }
  }
  const pEntries = store.listJournal({ projectScope: "project:/p", limit: 10 })
  assert.equal(pEntries.length, 3)
  assert.deepEqual(pEntries.map((entry) => entry.summary).sort(), ["project:/p-entry-2", "project:/p-entry-3", "project:/p-entry-4"])
  assert.equal(store.listJournal({ projectScope: "project:/q", limit: 10 }).length, 3)
  const filtered = store.listJournal({ projectScope: "project:/p", kind: "attempt", since: 1, limit: 2 })
  assert.equal(filtered.length, 2)
  assert.deepEqual(filtered[0].tags, ["stress"])

  const created = store.updateWorkerState("ses_w1", {
    project_scope: "project:/p",
    directory: "/apps/p",
    cycle_count: 2,
    stall_count: 1,
    heartbeat_count: 3,
    reflection_count: 4,
    plan_count: 5,
    tool_calls: 6,
    failures: 7,
    applied_updates: 8,
    estimated_chars: 9,
    loop_hash: "hash-1",
    automation_id: "aut_x",
    status: "paused",
    phase: "waiting",
    pause_reason: "test pause",
  })
  assert.equal(created.cycle_count, 2)
  assert.equal(created.automation_id, "aut_x")
  const updated = store.updateWorkerState("ses_w1", { status: "active", pause_reason: null })
  assert.equal(updated.project_scope, "project:/p")
  assert.equal(updated.applied_updates, 8)
  assert.equal(updated.loop_hash, "hash-1")
  assert.equal(updated.automation_id, "aut_x")
  assert.equal(updated.reflection_count, 4)
  assert.equal(updated.status, "active")
  assert.equal(store.getWorkerState("ses_w1")?.cycle_count, 2)
  assert.equal(store.listWorkerStates("active", 10).length, 1)
  store.close()
})

test("task checklist updates diff rows in place instead of deleting/reinserting unchanged items", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "stayalive-task-item-diff-"))
  const dbPath = join(dir, "tasks.db")
  const store = new MemoryStore(dbPath)
  try {
    const task = store.upsert({
      key: "task/diff-test",
      kind: "task",
      title: "Diff task",
      content: "- [ ] Alpha\n- [ ] Beta\n- [ ] Gamma",
      scope: "global",
    })
    const raw = new DatabaseSync(dbPath)
    try {
      const before = raw.prepare("SELECT id, position, title, status, created_at FROM task_items WHERE list_id = ? ORDER BY position").all(task.id)
      assert.equal(before.length, 3)
      await new Promise((resolve) => setTimeout(resolve, 5))
      store.update(task.id, { content: "- [/] Alpha\n- [ ] Beta\n- [ ] Gamma" })
      store.update(task.id, { content: "- [ ] Alpha\n- [x] Beta\n- [ ] Gamma" })
      const after = raw.prepare("SELECT id, position, title, status, created_at, completed_at FROM task_items WHERE list_id = ? ORDER BY position").all(task.id)
      assert.deepEqual(after.map((row) => row.id), before.map((row) => row.id), "unchanged checklist rows keep stable ids")
      assert.equal(after[0].title, "Alpha")
      assert.equal(after[1].status, "completed")
      assert.notEqual(after[1].completed_at, null)
      assert.deepEqual(after.map((row) => row.created_at), before.map((row) => row.created_at))
      store.update(task.id, { content: "- [x] Beta\n- [ ] Gamma" })
      const shifted = raw.prepare("SELECT id, position, title FROM task_items WHERE list_id = ? ORDER BY position").all(task.id)
      assert.equal(shifted.length, 2)
      assert.deepEqual(shifted.map((row) => row.title), ["Beta", "Gamma"])
      assert.deepEqual(shifted.map((row) => row.position), [0, 1])
    } finally {
      raw.close()
    }
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
