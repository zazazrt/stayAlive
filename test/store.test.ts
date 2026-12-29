import assert from "node:assert/strict"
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
