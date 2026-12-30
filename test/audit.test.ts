import assert from "node:assert/strict"
import test from "node:test"
import { buildAuditPrompt, parseAuditDecision } from "../src/audit.ts"

test("parseAuditDecision skips leading invalid brace fragments", () => {
  const text = 'Here is an example: {not json}. Final answer: {"verdict":{"status":"done","reason":"all done"}}'
  const decision = parseAuditDecision(text)
  assert.equal(decision?.verdict?.status, "done")
  assert.equal(decision?.verdict?.reason, "all done")
})

test("parseAuditDecision skips leading unrelated JSON and finds later audit structure", () => {
  const text = 'Context {"foo":"bar"} then {"memories":[{"table":"important_info","action":"upsert","key":"info/x","content":"value"}],"verdict":{"status":"continue","next_step":"next"}}'
  const decision = parseAuditDecision(text)
  assert.equal(decision?.verdict?.status, "continue")
  assert.equal(decision?.verdict?.next_step, "next")
  assert.equal(decision?.memories?.length, 1)
  assert.equal(decision?.memories?.[0].key, "info/x")
})

test("parseAuditDecision handles fenced json code blocks with BOM and surrounding whitespace", () => {
  const text = '\uFEFF  \n```json\n{"verdict":{"status":"blocked","reason":"need password"}}\n```\n'
  const decision = parseAuditDecision(text)
  assert.equal(decision?.verdict?.status, "blocked")
  assert.equal(decision?.verdict?.reason, "need password")
})

test("parseAuditDecision skips braces inside strings and escaped quotes", () => {
  const text =
    '{"memories":[{"table":"important_info","action":"upsert","key":"info/q","content":"contains } and \\"quote\\" and { brace"}],"verdict":{"status":"done","reason":"ok"} }'
  const decision = parseAuditDecision(text)
  assert.equal(decision?.verdict?.status, "done")
  assert.equal(decision?.memories?.[0].content, 'contains } and "quote" and { brace')
})

test("parseAuditDecision handles multiple JSON objects where first invalid or unrelated", () => {
  const text =
    '{broken} {"foo":"bar"} {"goals":[{"action":"upsert","key":"goal/x","objective":"Ship","status":"active"}],"verdict":{"status":"continue","reason":"goal active"}} {"foo":"ignored"}'
  const decision = parseAuditDecision(text)
  assert.equal(decision?.verdict?.status, "continue")
  assert.equal(decision?.goals?.[0].key, "goal/x")
})

test("parseAuditDecision preserves existing behavior for plain decision", () => {
  const decision = parseAuditDecision('{"verdict":{"status":"done","reason":"No active goals or tasks"}}')
  assert.equal(decision?.verdict?.status, "done")
  assert.equal(decision?.memories?.length, 0)
})

test("parseAuditDecision returns undefined when no valid JSON object exists", () => {
  assert.equal(parseAuditDecision("no json here {broken"), undefined)
})


test("parseAuditDecision bounds deeply nested adversarial brace output without quadratic candidate explosion", () => {
  const depth = 30000
  const adversarial = "{".repeat(depth) + '"verdict":'.repeat(1) + "{}" + "}".repeat(depth)
  const startedAt = performance.now()
  const decision = parseAuditDecision(adversarial)
  const elapsed = performance.now() - startedAt
  assert.equal(decision?.verdict?.status, undefined)
  assert.ok(elapsed < 2000, `deep brace parse should stay bounded, took ${Math.round(elapsed)}ms`)
})

test("parseAuditDecision still reads decisions inside shallow wrapper objects", () => {
  const decision = parseAuditDecision('{"result":{"verdict":{"status":"continue","reason":"wrapped"},"memories":[]}}')
  assert.equal(decision?.verdict?.status, "continue")
  assert.equal(decision?.verdict?.reason, "wrapped")
  const deeper = parseAuditDecision('{"data":{"result":{"verdict":{"status":"done","reason":"deep wrapped"},"memories":[]}}}')
  assert.equal(deeper?.verdict?.status, "done")
  assert.equal(deeper?.verdict?.reason, "deep wrapped")
})


test("buildAuditPrompt bounds adversarial multi-block task/goal/memory payload sizes", () => {
  const record: any = {
    id: 1,
    key: "K".repeat(2000),
    kind: "task",
    content: "",
    title: "T".repeat(2000),
    status: "active",
    scope: "project:/stress/" + "S".repeat(1000),
    goal: "G".repeat(2000),
    importance: 5,
    pinned: false,
    tags: [],
    session_id: null,
    created_at: 1,
    updated_at: 1,
    last_read_at: null,
    read_count: 0,
  }
  const blocks: any = Array.from({ length: 30 }, (_, b) => ({
    record: { ...record, id: b + 1 },
    items: Array.from({ length: 100 }, (_, i) => ({
      index: i,
      lineIndex: i,
      text: "item-" + b + "-" + i + " " + "X".repeat(1500),
      status: "pending",
      notes: null,
    })),
  }))
  const goals: any = Array.from({ length: 40 }, (_, i) => ({ ...record, id: 100 + i, kind: "goal", content: "GOAL".repeat(500) }))
  const memories: any = Array.from({ length: 80 }, (_, i) => ({ ...record, id: 200 + i, kind: "preference", content: "MEM".repeat(500) }))
  const prompt = buildAuditPrompt({
    projectScope: "project:/stress",
    sessionScope: "session:s",
    taskBlocks: blocks,
    goals,
    memories,
  })
  assert.ok(prompt.length < 45000, `audit prompt too large: ${prompt.length}`)
  assert.match(prompt, /more items/)
  assert.match(prompt, /more task lists omitted/)
  assert.match(prompt, /more goals omitted/)
  assert.match(prompt, /more memories omitted/)
})
