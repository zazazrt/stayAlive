import assert from "node:assert/strict"
import test from "node:test"
import { applyAuditDecision } from "../src/curate.ts"
import { MemoryStore } from "../src/store.ts"

const context = {
  projectScope: "project:/apps/stayAlive",
  sessionScope: "session:ses_curate",
  sessionId: "ses_curate",
}

test("audit decisions cannot move a key across human tables", () => {
  const store = new MemoryStore(":memory:")
  const requirement = store.upsert({
    kind: "requirement",
    key: "req/x",
    title: "Original title",
    content: "Original requirement",
    status: "active",
  })
  store.upsert({ kind: "goal", key: "goal/x", content: "Original goal", status: "active" })
  store.upsert({ kind: "task", key: "task/x", title: "Original list", content: "- [ ] Keep me" })

  const summary = applyAuditDecision(
    store,
    {
      memories: [{ table: "preference", action: "upsert", key: "req/x", content: "Hijacked preference" }],
      goals: [{ action: "upsert", key: "req/x", objective: "Hijacked goal", status: "active" }],
      task_lists: [{ action: "upsert", key: "req/x", title: "Hijacked list", items: [{ text: "bad" }] }],
    },
    context,
  )
  assert.equal(summary.memoryUpserts, 0)
  assert.equal(summary.goalUpdates, 0)
  assert.equal(summary.taskListsUpserted, 0)
  assert.equal(summary.skipped, 3)

  const reread = store.getById(requirement.id)
  assert.equal(reread?.kind, "requirement")
  assert.equal(reread?.title, "Original title")
  assert.equal(reread?.content, "Original requirement")
  assert.equal(store.list({ kind: "preference", scope: "project:/apps/stayAlive" }).length, 0)
  assert.equal(store.getByKey("goal/x")?.content, "Original goal")
  assert.match(store.getByKey("task/x")?.content ?? "", /Keep me/)
  store.close()
})

test("audit fallback keys are deterministic and repeated extraction updates instead of duplicating", () => {
  const store = new MemoryStore(":memory:")
  const decision = {
    memories: [
      {
        table: "important_info",
        action: "upsert",
        content: "Node 24 is installed globally.",
        title: "Node version",
        topic: "environment",
        scope: "global",
        importance: 4,
      },
    ],
  }
  const first = applyAuditDecision(store, decision, context)
  assert.equal(first.memoryUpserts, 1)
  const second = applyAuditDecision(
    store,
    { memories: [{ ...decision.memories[0], content: "Node 24 is installed globally and used for builds." }] },
    context,
  )
  assert.equal(second.memoryUpserts, 1)
  const records = store.list({ kind: "important_info", scope: "global" })
  assert.equal(records.length, 1)
  assert.equal(records[0].source, "audit")
  assert.equal(records[0].title, "Node version")
  assert.equal(records[0].topic, "environment")
  assert.equal(records[0].importance, 4)
  assert.match(records[0].content, /used for builds/)
  store.close()
})

test("audit partial updates preserve existing fields and task_updates can match by text when index is omitted", () => {
  const store = new MemoryStore(":memory:")
  const req = store.upsert({
    kind: "requirement",
    key: "req/no-breaking",
    title: "No breaking changes",
    content: "Must not break public API.",
    status: "active",
    importance: 5,
    pinned: true,
  })
  applyAuditDecision(
    store,
    { memories: [{ table: "requirement", action: "upsert", key: "req/no-breaking", status: "fulfilled" }] },
    context,
  )
  const updatedReq = store.getById(req.id)
  assert.equal(updatedReq?.status, "fulfilled")
  assert.equal(updatedReq?.title, "No breaking changes")
  assert.equal(updatedReq?.content, "Must not break public API.")
  assert.equal(updatedReq?.importance, 5)
  assert.equal(updatedReq?.pinned, true)

  store.upsert({
    kind: "task",
    key: "task/match",
    title: "Match list",
    content: "- [ ] Run tests\n- [ ] Write notes",
    scope: context.projectScope,
  })
  const summary = applyAuditDecision(
    store,
    {
      task_updates: [{ list_key: "task/match", match: "Run tests", status: "completed" }],
    },
    context,
  )
  assert.equal(summary.taskItemUpdates, 1)
  const content = store.getByKey("task/match")?.content ?? ""
  assert.match(content, /\[x\] Run tests/)
  assert.match(content, /\[ \] Write notes/)
  store.close()
})

test("maxUpdates caps applied updates across batches in order and respects limit<=0", () => {
  const decision = {
    memories: [
      { table: "preference", key: "pref/m1", content: "m1" },
      { table: "preference", key: "pref/m2", content: "m2" },
    ],
    goals: [
      { key: "goal/g1", objective: "g1" },
      { key: "goal/g2", objective: "g2" },
    ],
    task_lists: [
      { key: "task/l1", title: "L1", items: [{ text: "i1" }] },
      { key: "task/l2", title: "L2", items: [{ text: "i2" }] },
    ],
    task_updates: [{ list_key: "task/l1", index: 0, status: "completed" }],
  }
  const store = new MemoryStore(":memory:")
  const summary = applyAuditDecision(store, decision, { ...context, maxUpdates: 5 })
  assert.equal(summary.memoryUpserts, 2)
  assert.equal(summary.goalUpdates, 2)
  assert.equal(summary.taskListsUpserted, 1)
  assert.equal(summary.taskItemUpdates, 0)
  assert.equal(summary.skipped, 0)
  assert.equal(summary.errors.length, 0)

  assert.ok(store.getByKey("pref/m1"))
  assert.ok(store.getByKey("pref/m2"))
  assert.ok(store.getByKey("goal/g1"))
  assert.ok(store.getByKey("goal/g2"))
  assert.ok(store.getByKey("task/l1"))
  assert.equal(store.getByKey("task/l2"), undefined)
  assert.match(store.getByKey("task/l1")?.content ?? "", /\[ \] i1/)

  const zeroStore = new MemoryStore(":memory:")
  const zero = applyAuditDecision(zeroStore, decision, { ...context, maxUpdates: 0 })
  assert.equal(zero.memoryUpserts + zero.goalUpdates + zero.taskListsUpserted + zero.taskItemUpdates, 0)
  assert.equal(zero.skipped, 0)
  assert.equal(zeroStore.list({ limit: 50 }).length, 0)

  const negativeStore = new MemoryStore(":memory:")
  const negative = applyAuditDecision(negativeStore, decision, { ...context, maxUpdates: -3 })
  assert.equal(negative.memoryUpserts + negative.goalUpdates + negative.taskListsUpserted + negative.taskItemUpdates, 0)
  assert.equal(negativeStore.list({ limit: 50 }).length, 0)
  store.close()
  zeroStore.close()
  negativeStore.close()
})

test("duplicate keys and duplicate task list updates do not create duplicate rows", () => {
  const store = new MemoryStore(":memory:")
  const summary = applyAuditDecision(
    store,
    {
      memories: [
        { table: "key_memory", key: "km/dup", content: "first", title: "First" },
        { table: "key_memory", key: "km/dup", content: "second", title: "Second" },
      ],
      goals: [
        { key: "goal/dup", objective: "first objective", status: "active" },
        { key: "goal/dup", objective: "second objective", status: "completed" },
      ],
      task_lists: [
        { key: "task/dup", title: "First list", items: [{ text: "a", status: "pending" }] },
        { key: "task/dup", title: "Second list", items: [{ text: "b", status: "completed" }, { text: "b", status: "completed" }] },
      ],
    },
    context,
  )
  assert.equal(summary.memoryUpserts, 2)
  assert.equal(summary.goalUpdates, 2)
  assert.equal(summary.taskListsUpserted, 2)
  assert.equal(summary.errors.length, 0)

  assert.equal(store.list({ kind: "key_memory", limit: 50 }).length, 1)
  assert.equal(store.getByKey("km/dup")?.content, "second")
  assert.equal(store.getByKey("km/dup")?.title, "Second")

  assert.equal(store.list({ kind: "goal", limit: 50 }).length, 1)
  assert.equal(store.getByKey("goal/dup")?.content, "second objective")
  assert.equal(store.getByKey("goal/dup")?.status, "completed")

  assert.equal(store.list({ kind: "task", limit: 50 }).length, 1)
  const list = store.getByKey("task/dup")
  assert.equal(list?.title, "Second list")
  assert.equal(list?.content, "- [x] b")
  store.close()
})

test("invalid entries are skipped without aborting the batch and non-array sections record errors", () => {
  const store = new MemoryStore(":memory:")
  store.upsert({ kind: "task", key: "task/invalid", title: "Invalid list", content: "- [ ] one\n- [ ] two", scope: context.projectScope })
  const summary = applyAuditDecision(
    store,
    {
      memories: [
        null,
        { table: "unknown_table", action: "upsert", key: "x/y", content: "ignored" },
        { table: "preference", action: "upsert", key: "pref/missing-content", content: 123 },
        { table: "preference", action: "upsert", key: "pref/bad-tags", content: "bad", tags: 42 },
        { table: "requirement", action: "upsert", key: "req/bad-status", content: "bad", status: "definitely-not-a-status" },
        { table: "preference", action: "upsert", key: "pref/good", content: "kept", tags: ["A", "b"] },
      ],
      goals: [
        { key: "goal/bad-status", objective: "bad", status: "definitely-not-a-status" },
        { key: "goal/missing-objective", status: "active" },
        { key: "goal/good", objective: "valid goal", status: "active" },
      ],
      task_lists: [
        { key: "task/bad-status", title: "Bad", items: [{ text: "x" }], status: "definitely-not-a-status" },
        { key: "task/no-title", items: [{ text: "no title on existing list shouldn't create" }] },
        { key: "task/bad-items", status: "active", items: "not-an-array" },
        { key: "task/good", title: "Good", items: [{ text: "ok", status: "pending" }, { text: "ok", status: "pending" }] },
      ],
      task_updates: [
        { list_key: "task/invalid", index: "zero", status: "completed" },
        { list_key: "task/invalid", index: 99, status: "completed" },
        { list_key: "task/invalid", match: "no-such-item", status: "completed" },
        { list_key: "task/invalid", index: 0, status: "definitely-not-a-status" },
        { list_key: "task/invalid", index: 0, status: "completed" },
        { list_key: "task/invalid", index: 0, remove: true },
      ],
    } as unknown as Parameters<typeof applyAuditDecision>[1],
    context,
  )
  assert.equal(summary.memoryUpserts, 1)
  assert.equal(summary.goalUpdates, 1)
  assert.equal(summary.taskListsUpserted, 3)
  assert.equal(summary.taskItemUpdates, 2)
  assert.equal(summary.errors.length, 0)

  assert.equal(store.getByKey("pref/good")?.content, "kept")
  assert.deepEqual(store.getByKey("pref/good")?.tags, ["a", "b"])
  assert.equal(store.getByKey("goal/good")?.content, "valid goal")
  assert.equal(store.getByKey("task/good")?.content, "- [ ] ok")
  assert.ok(store.getByKey("task/no-title"))
  assert.ok(store.getByKey("task/bad-items"))
  assert.equal(store.getByKey("task/invalid")?.content, "- [ ] two")

  // Patch existing entities with invalid fields must not partially mutate them.
  const invalidPatch = applyAuditDecision(
    store,
    {
      memories: [{ table: "preference", action: "upsert", key: "pref/good", content: "changed", tags: 7 }],
      goals: [{ key: "goal/good", objective: "changed", status: "definitely-not-a-status" }],
      task_lists: [{ key: "task/good", title: "changed", items: [{ text: "changed" }], status: "definitely-not-a-status" }],
    } as unknown as Parameters<typeof applyAuditDecision>[1],
    context,
  )
  assert.equal(invalidPatch.memoryUpserts + invalidPatch.goalUpdates + invalidPatch.taskListsUpserted, 0)
  assert.equal(invalidPatch.errors.length, 0)
  assert.equal(store.getByKey("pref/good")?.content, "kept")
  assert.equal(store.getByKey("goal/good")?.content, "valid goal")
  assert.equal(store.getByKey("task/good")?.content, "- [ ] ok")

  const badSections = applyAuditDecision(
    store,
    { memories: "not-an-array", goals: { key: "goal/x" } } as unknown as Parameters<typeof applyAuditDecision>[1],
    context,
  )
  assert.equal(badSections.errors.length, 2)
  assert.match(badSections.errors.join("\n"), /memory update failed/)
  assert.match(badSections.errors.join("\n"), /goal update failed/)

  // Errors thrown during persistence are captured per entry and later entries still apply.
  const throwingStore = {
    getByKey: () => undefined,
    upsert: () => {
      throw new Error("disk full")
    },
    update: () => undefined,
    delete: () => false,
    list: () => [],
    getById: () => undefined,
  } as unknown as MemoryStore
  const captured = applyAuditDecision(
    throwingStore,
    {
      memories: [
        { table: "preference", key: "pref/a", content: "a" },
        { table: "preference", key: "pref/b", content: "b" },
      ],
    },
    context,
  )
  assert.equal(captured.errors.length, 2)
  assert.equal(captured.skipped, 2)
  assert.match(captured.errors[0], /disk full/)
  store.close()
})

test("task_updates list resolution priority and fallbacks", () => {
  const store = new MemoryStore(":memory:")
  const alpha = store.upsert({
    kind: "task",
    key: "task/alpha",
    title: "Alpha List",
    content: "- [ ] write docs\n- [ ] run tests",
    scope: context.projectScope,
  })
  const beta = store.upsert({
    kind: "task",
    key: "task/beta",
    title: "Beta Docs",
    content: "- [ ] write docs\n- [ ] deploy",
    scope: context.sessionScope,
  })
  const globalList = store.upsert({
    kind: "task",
    key: "task/global",
    title: "Global List",
    content: "- [ ] global item",
    scope: "global",
  })
  const goal = store.upsert({ kind: "goal", key: "goal/not-task", content: "goal" })

  // memory_id takes precedence over list_key / list_title.
  let summary = applyAuditDecision(
    store,
    {
      task_updates: [
        { memory_id: beta.id, list_key: "task/alpha", list_title: "Alpha List", index: 0, status: "completed" },
      ],
    },
    context,
  )
  assert.equal(summary.taskItemUpdates, 1)
  assert.equal(store.getById(beta.id)?.content.split("\n")[0], "- [x] write docs")
  assert.equal(store.getById(alpha.id)?.content.split("\n")[0], "- [ ] write docs")

  // Non-task memory_id falls back to list_key.
  summary = applyAuditDecision(
    store,
    { task_updates: [{ memory_id: goal.id, list_key: "task/alpha", index: 1, status: "completed" }] },
    context,
  )
  assert.equal(summary.taskItemUpdates, 1)
  assert.match(store.getById(alpha.id)?.content ?? "", /\[x\] run tests/)

  // Missing/invalid memory_id falls back to list_title exact match before substring.
  summary = applyAuditDecision(
    store,
    { task_updates: [{ memory_id: 99999, list_title: "beta docs", index: 1, status: "completed" }] },
    context,
  )
  assert.equal(summary.taskItemUpdates, 1)
  assert.match(store.getById(beta.id)?.content ?? "", /\[x\] deploy/)

  // Substring list_title search reaches global scoped lists.
  summary = applyAuditDecision(
    store,
    { task_updates: [{ list_title: "global", index: 0, status: "completed" }] },
    context,
  )
  assert.equal(summary.taskItemUpdates, 1)
  assert.equal(store.getById(globalList.id)?.content, "- [x] global item")

  // match text supports exact then substring, case-insensitive.
  summary = applyAuditDecision(
    store,
    {
      task_updates: [
        { list_key: "task/alpha", match: "WRITE DOCS", status: "in_progress" },
        { list_key: "task/alpha", match: "run", status: "completed" },
      ],
    },
    context,
  )
  assert.equal(summary.taskItemUpdates, 2)
  assert.match(store.getById(alpha.id)?.content ?? "", /\[x\] run tests/)

  // Unresolvable lists and bad targets are skipped without throwing.
  summary = applyAuditDecision(
    store,
    {
      task_updates: [
        { list_title: "No Such List", index: 0, status: "completed" },
        { list_key: "task/missing", index: 0, status: "completed" },
        { memory_id: goal.id, index: 0, status: "completed" },
        {},
        { list_key: "task/alpha", index: 77, status: "completed" },
        { list_key: "task/alpha", index: -1, status: "completed" },
        { list_key: "task/alpha", match: "", status: "completed" },
        { list_key: "task/alpha", index: 0, status: "completed", match: "zzzz", text: "" },
      ],
    },
    context,
  )
  assert.equal(summary.taskItemUpdates, 1)
  assert.equal(summary.skipped, 7)
  assert.equal(summary.errors.length, 0)

  // remove deletes target item; text replacement works with index; text-only without match returns skipped.
  summary = applyAuditDecision(
    store,
    {
      task_updates: [
        { list_key: "task/alpha", index: 1, remove: true },
        { list_key: "task/alpha", index: 0, text: "write docs v2", status: "pending" },
      ],
    },
    context,
  )
  assert.equal(summary.taskItemUpdates, 2)
  assert.equal(store.getById(alpha.id)?.content, "- [ ] write docs v2")

  summary = applyAuditDecision(
    store,
    { task_updates: [{ list_key: "task/beta", index: 0 }] },
    context,
  )
  assert.equal(summary.taskItemUpdates, 0)
  assert.equal(summary.skipped, 1)
  assert.equal(store.getById(beta.id)?.content.split("\n")[0], "- [x] write docs")

  summary = applyAuditDecision(
    store,
    { task_updates: [{ list_key: "task/beta", match: "write docs", text: "renamed item" }] },
    context,
  )
  assert.equal(summary.taskItemUpdates, 1)
  assert.equal(store.getById(beta.id)?.content.split("\n")[0], "- [x] renamed item")
  store.close()
})

test("default scopes and project/session scope routing apply to memories, goals and task lists", () => {
  const store = new MemoryStore(":memory:")
  const summary = applyAuditDecision(
    store,
    {
      memories: [
        { table: "preference", key: "pref/default", content: "default scope" },
        { table: "important_info", key: "info/project", content: "project scope", scope: "project" },
        { table: "key_memory", key: "km/session", content: "session scope", scope: "session" },
        { table: "skill", key: "skill/global", content: "global scope", scope: "global" },
      ],
      goals: [
        { key: "goal/default", objective: "default goal" },
        { key: "goal/project", objective: "project goal", scope: "project" },
        { key: "goal/session", objective: "session goal", scope: "session" },
      ],
      task_lists: [
        { key: "task/default", title: "Default list", items: [{ text: "a" }] },
        { key: "task/project", title: "Project list", items: [{ text: "a" }], scope: "project" },
        { key: "task/session", title: "Session list", items: [{ text: "a" }], scope: "session" },
      ],
    },
    context,
  )
  assert.equal(summary.errors.length, 0)
  assert.equal(summary.memoryUpserts, 4)
  assert.equal(summary.goalUpdates, 3)
  assert.equal(summary.taskListsUpserted, 3)

  assert.equal(store.getByKey("pref/default")?.scope, context.projectScope)
  assert.equal(store.getByKey("info/project")?.scope, context.projectScope)
  assert.equal(store.getByKey("km/session")?.scope, context.sessionScope)
  assert.equal(store.getByKey("skill/global")?.scope, "global")

  assert.equal(store.getByKey("goal/default")?.scope, context.projectScope)
  assert.equal(store.getByKey("goal/project")?.scope, context.projectScope)
  assert.equal(store.getByKey("goal/session")?.scope, context.sessionScope)

  assert.equal(store.getByKey("task/default")?.scope, context.projectScope)
  assert.equal(store.getByKey("task/project")?.scope, context.projectScope)
  assert.equal(store.getByKey("task/session")?.scope, context.sessionScope)

  // Scope changes efficiently route existing records when scope is explicitly provided.
  applyAuditDecision(
    store,
    {
      memories: [{ table: "preference", key: "pref/default", scope: "session", content: "moved" }],
      goals: [{ key: "goal/default", scope: "session", objective: "moved goal" }],
      task_lists: [{ key: "task/default", scope: "session", title: "Moved list" }],
    },
    context,
  )
  assert.equal(store.getByKey("pref/default")?.scope, context.sessionScope)
  assert.equal(store.getByKey("goal/default")?.scope, context.sessionScope)
  assert.equal(store.getByKey("task/default")?.scope, context.sessionScope)
  store.close()
})

test("maxUpdates budget counts applied updates only", () => {
  const store = new MemoryStore(":memory:")
  const summary = applyAuditDecision(
    store,
    {
      memories: [
        { table: "not_a_real_table", action: "upsert", key: "bad/x", content: "bad" },
        null,
        { table: "preference", action: "upsert", key: "pref/applied", content: "must still apply" },
        { table: "preference", action: "upsert", key: "pref/beyond-limit", content: "should stop at limit" },
      ],
    } as unknown as Parameters<typeof applyAuditDecision>[1],
    { ...context, maxUpdates: 1 },
  )
  assert.equal(summary.memoryUpserts, 1)
  assert.equal(summary.skipped, 2)
  assert.equal(summary.errors.length, 0)
  assert.equal(store.getByKey("pref/applied")?.content, "must still apply")
  assert.equal(store.getByKey("pref/beyond-limit"), undefined)
  store.close()
})
