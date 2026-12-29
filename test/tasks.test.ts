import assert from "node:assert/strict"
import test from "node:test"
import { parseTaskContent, updateTaskItem } from "../src/tasks.ts"

test("parseTaskContent ignores tasks inside ``` fences", () => {
  const content = [
    "# Plan",
    "- [ ] real task",
    "```md",
    "- [ ] fake md task",
    "1. fake numbered task",
    "- fake bullet",
    "```",
    "```json",
    "{ \"items\": [\"- [x] fake json\"] }",
    "- [x] second fake",
    "```",
    "- [x] done task",
  ].join("\n")
  const items = parseTaskContent(content)
  assert.deepEqual(
    items.map((item) => ({ text: item.text, status: item.status, lineIndex: item.lineIndex })),
    [
      { text: "real task", status: "pending", lineIndex: 1 },
      { text: "done task", status: "completed", lineIndex: 11 },
    ],
  )
})

test("parseTaskContent ignores tasks inside ~~~ fences", () => {
  const content = ["~~~", "- [ ] fake", "* fake", "~~~", "- real bullet"].join("\n")
  const items = parseTaskContent(content)
  assert.equal(items.length, 1)
  assert.equal(items[0].text, "real bullet")
  assert.equal(items[0].status, "pending")
})

test("parseTaskContent treats escaped fences as normal content", () => {
  const content = ["\\```", "- [ ] after escaped fence"].join("\n")
  const items = parseTaskContent(content)
  assert.equal(items.length, 2)
  assert.equal(items[1].text, "after escaped fence")
})

test("parseTaskContent handles CRLF content without trailing carriage returns", () => {
  const content = ["# Heading", "- [ ] first", "1. numbered", "- bullet"].join("\r\n")
  const items = parseTaskContent(content)
  assert.deepEqual(
    items.map((item) => ({ text: item.text, status: item.status, lineIndex: item.lineIndex })),
    [
      { text: "first", status: "pending", lineIndex: 1 },
      { text: "numbered", status: "pending", lineIndex: 2 },
      { text: "bullet", status: "pending", lineIndex: 3 },
    ],
  )
})

test("updateTaskItem preserves CRLF line endings and line indexes", () => {
  const content = ["# Plan", "- [ ] first", "```", "- [ ] fake", "```", "- [ ] second"].join("\r\n")
  const updated = updateTaskItem(content, 1, { status: "completed", text: "updated second" })
  assert.equal(
    updated,
    ["# Plan", "- [ ] first", "```", "- [ ] fake", "```", "- [x] updated second"].join("\r\n"),
  )
})

test("parseTaskContent keeps existing heading and list behavior", () => {
  const content = ["# Title", "- [x] done", "- [/] doing", "- [-] cancelled", "* bullet", "1. numbered", "plain"].join("\n")
  const items = parseTaskContent(content)
  assert.deepEqual(
    items.map((item) => ({ text: item.text, status: item.status })),
    [
      { text: "done", status: "completed" },
      { text: "doing", status: "in_progress" },
      { text: "cancelled", status: "cancelled" },
      { text: "bullet", status: "pending" },
      { text: "numbered", status: "pending" },
      { text: "plain", status: "pending" },
    ],
  )
})
