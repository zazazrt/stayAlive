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
