import assert from "node:assert/strict"
import test from "node:test"
import { parseAuditDecision } from "../src/audit.ts"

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
