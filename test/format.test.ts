import assert from "node:assert/strict"
import test from "node:test"
import { buildMemoryInjection } from "../src/format.ts"
import type { MemoryRecord } from "../src/store.ts"

function makeRecord(id: number, overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id,
    kind: "requirement",
    key: null,
    title: null,
    content: `Content ${id}`,
    description: null,
    trigger: null,
    goal: null,
    topic: null,
    category: null,
    tags: [],
    scope: "global",
    status: "active",
    importance: 3,
    pinned: false,
    source: "test",
    session_id: null,
    created_at: 0,
    updated_at: 0,
    last_read_at: null,
    read_count: 0,
    completed_at: null,
    ...overrides,
  }
}

test("injection respects maxChars when single record content exceeds budget", () => {
  const longRecord = makeRecord(1, {
    content: "中".repeat(2000),
    pinned: true,
    key: "long/key",
    title: "Long",
    tags: ["t"],
    importance: 5,
  })
  const block = buildMemoryInjection([longRecord], [], { maxChars: 600, maxPerMemory: 1200 })
  assert.ok(block)
  assert.ok((block ?? "").length <= 600)
  assert.match(block ?? "", /#1 \[requirement\]/)
  assert.match(block ?? "", /\.\.\./)
})

test("injection handles tight maxChars=500 with pinned records", () => {
  const pinned = makeRecord(1, { content: "Pinned rule " + "x".repeat(1000), pinned: true })
  const relevant = makeRecord(2, { content: "Relevant info " + "y".repeat(1000), key: "rel" })
  const block = buildMemoryInjection([pinned], [relevant], { maxChars: 500, maxPerMemory: 1200 })
  assert.ok(block)
  assert.ok((block ?? "").length <= 500)
})

test("injection accumulates multiple records without exceeding maxChars", () => {
  const records = Array.from({ length: 10 }, (_, i) =>
    makeRecord(i + 1, { content: `${i + 1}:` + "a".repeat(400), pinned: true }),
  )
  const block = buildMemoryInjection(records, [], { maxChars: 800 })
  assert.ok(block)
  assert.ok((block ?? "").length <= 800)
})

test("injection honors maxRecords and maxPerMemory limits", () => {
  const records = Array.from({ length: 10 }, (_, i) =>
    makeRecord(i + 1, { content: `${i + 1}:` + "b".repeat(500) }),
  )
  const blockByRecords = buildMemoryInjection([], records, { maxRecords: 2, maxChars: 6000 })
  assert.ok(blockByRecords)
  assert.equal((blockByRecords?.match(/^#\d+/gm) ?? []).length, 2)

  const blockByPerMemory = buildMemoryInjection([], records.slice(0, 1), {
    maxPerMemory: 100,
    maxChars: 6000,
  })
  assert.ok(blockByPerMemory)
  const contentLine = blockByPerMemory?.split("\n").slice(-2)[0] ?? ""
  assert.ok(contentLine.length <= 100)
})

test("injection returns undefined when budget cannot fit header or any record", () => {
  const record = makeRecord(1, { content: "hello" })
  assert.equal(buildMemoryInjection([record], [], { maxChars: 10 }), undefined)
  assert.equal(buildMemoryInjection([record], [], { maxChars: 0 }), undefined)
  assert.equal(buildMemoryInjection([], [], { maxChars: 600 }), undefined)
})
