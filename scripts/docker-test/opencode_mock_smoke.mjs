import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"
import { DatabaseSync } from "node:sqlite"

const args = JSON.parse(process.argv[2] ?? "{}")
const root = args.root ?? "/data/runtime-smoke"
const runId = args.runId ?? `run_${Date.now()}`
const pluginPath = args.pluginPath ?? "/workspace/stayAlive"
const opencodeBin = args.opencodeBin ?? "/opt/opencode"
const base = path.join(root, runId)
const projectDir = path.join(base, "project")
const xdgDir = path.join(base, "xdg")
const dbPath = args.dbPath ?? path.join(base, "runtime-smoke.db")
const mailboxDir = path.join(base, "collab-mailbox")
for (const dir of [projectDir, mailboxDir]) fs.mkdirSync(dir, { recursive: true })
for (const sub of ["data", "config", "cache", "state"]) fs.mkdirSync(path.join(xdgDir, sub), { recursive: true })

let normalCount = 0
let requestSeq = 0
const requests = []
const code = [
  'const status = await tools.collab_status({});',
  'const invite = await tools.collab_invite_create({mode:"collab", requested_capabilities:["message.send","auto.receive"], offered_capabilities:["message.send","auto.receive"]});',
  'const messages = await tools.collab_messages_list({limit:5});',
  'const saved = await tools.memory_save({kind:"important_info", title:"Container offline smoke", content:"OpenCode container runtime smoke verified."});',
  'const stats = await tools.memory_stats({});',
  'return {status, invite, messages, saved, stats};',
].join("\n")

function latestUserText(body) {
  const messages = body.messages ?? []
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== "user") continue
    const content = messages[i].content
    if (typeof content === "string") return content
    if (Array.isArray(content)) return content.map((x) => x?.text ?? "").join("\n")
    return ""
  }
  return ""
}
function classify(body) {
  const messages = body.messages ?? []
  const system = messages.length ? JSON.stringify(messages[0].content ?? "") : ""
  if (system.includes("You name conversations so the user can find them later")) return "title"
  const user = latestUserText(body)
  if (user.includes("stayAlive's autonomous memory curator")) return "audit"
  if (user.includes("stayAlive's autonomous task planner")) return "planning"
  if (user.includes("=== stayAlive heartbeat ===")) return "heartbeat"
  if (user.includes("=== stayAlive task reminder ===")) return "continuation"
  return "normal"
}
function chooseResponse(body) {
  const kind = classify(body)
  if (kind === "title") return { kind, type: "text", text: "Container runtime smoke" }
  if (kind === "audit") return { kind, type: "text", text: JSON.stringify({ verdict: { status: "done", reason: "runtime smoke complete" } }) }
  if (kind === "normal") {
    normalCount += 1
    if (normalCount === 1) {
      return { kind, type: "tool_calls", calls: [{ id: "call_runtime_smoke", name: "execute", arguments: JSON.stringify({ code }) }] }
    }
    return { kind, type: "text", text: "Container runtime smoke tool verification completed." }
  }
  return { kind, type: "text", text: "OK." }
}
function sendJson(res, status, payload) {
  const data = JSON.stringify(payload)
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) })
  res.end(data)
}
function makeCompletion(body, response) {
  const model = body.model ?? "mock-model"
  if (response.type === "tool_calls") {
    const toolCalls = response.calls.map((call, idx) => ({
      id: call.id ?? `call_${idx}_${Date.now()}`,
      type: "function",
      function: { name: call.name, arguments: typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments ?? {}) },
    }))
    return {
      id: "chatcmpl-mock", object: "chat.completion", created: Math.floor(Date.now() / 1000), model,
      choices: [{ index: 0, message: { role: "assistant", content: response.text ?? null, tool_calls: toolCalls }, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    }
  }
  return {
    id: "chatcmpl-mock", object: "chat.completion", created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, message: { role: "assistant", content: response.text ?? "" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  }
}
function ssePayload(completion) {
  const chunks = []
  const add = (obj) => chunks.push(`data: ${JSON.stringify(obj)}\n\n`)
  const msg = completion.choices[0].message
  add({ id: completion.id, object: "chat.completion.chunk", created: completion.created, model: completion.model, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })
  if (msg.content) add({ id: completion.id, object: "chat.completion.chunk", created: completion.created, model: completion.model, choices: [{ index: 0, delta: { content: msg.content }, finish_reason: null }] })
  if (msg.tool_calls) {
    add({ id: completion.id, object: "chat.completion.chunk", created: completion.created, model: completion.model, choices: [{ index: 0, delta: { tool_calls: msg.tool_calls.map((call, idx) => ({ index: idx, id: call.id, type: call.type ?? "function", function: call.function })) }, finish_reason: null }] })
  }
  add({ id: completion.id, object: "chat.completion.chunk", created: completion.created, model: completion.model, choices: [{ index: 0, delta: {}, finish_reason: completion.choices[0].finish_reason }] })
  chunks.push("data: [DONE]\n\n")
  return chunks.join("")
}

const server = http.createServer((req, res) => {
  if (req.method === "GET") {
    if (req.url && req.url.includes("/models")) {
      sendJson(res, 200, { object: "list", data: [{ id: "mock-model", object: "model", created: Math.floor(Date.now() / 1000), owned_by: "mock" }] })
      return
    }
    res.writeHead(404, { "Content-Length": 0 }); res.end(); return
  }
  if (req.method !== "POST") { res.writeHead(405); res.end(); return }
  let raw = ""
  req.on("data", (chunk) => { raw += chunk })
  req.on("end", () => {
    let body
    try { body = JSON.parse(raw || "{}") } catch { body = { raw } }
    requestSeq += 1
    const response = chooseResponse(body)
    requests.push({ seq: requestSeq, path: req.url, kind: response.kind })
    if (response.type === "tool_calls") console.error(`[mock-node] req#${requestSeq} kind=${response.kind} tool_calls`)
    const completion = makeCompletion(body, response)
    if (body.stream) {
      const payload = Buffer.from(ssePayload(completion), "utf8")
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Content-Length": payload.length })
      res.end(payload)
    } else {
      sendJson(res, 200, completion)
    }
  })
})

await new Promise((resolve, reject) => {
  server.once("error", reject)
  server.listen(8877, "127.0.0.1", resolve)
})

const violations = []
const config = {
  $schema: "https://opencode.ai/config.json",
  model: "mock/mock-model",
  plugins: [{
    package: pluginPath,
    options: {
      dbPath,
      collabMailboxDir: mailboxDir,
      collabNodeName: `Container Runtime Node ${runId}`,
      maxTaskContinuations: 2,
      maxTaskStalls: 2,
      planning: false,
      reflection: false,
      heartbeat: false,
      curateTimeoutMs: 20000,
    },
  }],
  providers: {
    mock: {
      name: "Mock Provider",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "http://127.0.0.1:8877/v1", apiKey: "mock-key" },
      models: { "mock-model": { name: "Mock Model", limit: { context: 128000, output: 4096 } } },
    },
  },
}
fs.writeFileSync(path.join(projectDir, "opencode.json"), JSON.stringify(config, null, 2))

const env = { ...process.env }
for (const [name, sub] of [["XDG_DATA_HOME", "data"], ["XDG_CONFIG_HOME", "config"], ["XDG_CACHE_HOME", "cache"], ["XDG_STATE_HOME", "state"]]) {
  env[name] = path.join(xdgDir, sub)
}
env.HOME = env.HOME || "/data/home"
const startedAt = Date.now()
const childResult = await new Promise((resolve) => {
  const child = spawn(opencodeBin, ["--standalone", "--print-logs", "--log-level", "info", "run", "--auto", "--format", "json", `Verify stayAlive container runtime tools cycle ${runId}.`], {
    cwd: projectDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL") }, Number(args.timeoutMs ?? 75000))
  child.stdout.on("data", (chunk) => { stdout += chunk })
  child.stderr.on("data", (chunk) => { stderr += chunk })
  child.on("close", (code, signal) => {
    clearTimeout(timer)
    resolve({ code, signal, stdout, stderr, timedOut })
  })
})
const elapsedMs = Date.now() - startedAt
const events = []
const toolStates = []
const texts = []
for (const line of childResult.stdout.split("\n")) {
  const trimmed = line.trim()
  if (!trimmed.startsWith("{")) continue
  try {
    const event = JSON.parse(trimmed)
    events.push(event.type)
    const part = event.part ?? {}
    if (event.type === "tool_use") toolStates.push(typeof part.state === "string" ? part.state : JSON.stringify(part.state ?? ""))
    if (event.type === "text") texts.push(String(part.text ?? ""))
  } catch {}
}
const joinedStates = toolStates.join("\n")
if (childResult.code !== 0 || childResult.timedOut) violations.push(`opencode exit=${childResult.code} signal=${childResult.signal} timedOut=${childResult.timedOut}`)
if (!joinedStates.includes("collab_status") || !joinedStates.includes("memory_stats")) violations.push("expected tools not observed in real OpenCode execute tool state")
if (!joinedStates.includes("stayAlive-collab-v1") || !joinedStates.includes("node_")) violations.push("collab status output missing")
if (!joinedStates.includes('"total"') && !joinedStates.includes("total")) violations.push("memory stats output missing")
if (!texts.length) violations.push("no final assistant text")
const warnings = childResult.stderr.split("\n").filter((line) => (/\[stayAlive\].*(failed|error)/i.test(line)) || /plugin load failed/i.test(line))
if (warnings.length) violations.push(`plugin warnings observed: ${warnings.slice(0, 3).join(" | ")}`)
let db = { exists: fs.existsSync(dbPath), collabStateChars: null, journalRows: null, memoryRows: null, integrity: null }
if (db.exists) {
  const sqlite = new DatabaseSync(dbPath)
  try {
    db.collabStateChars = sqlite.prepare("select length(value) as n from meta where key='collab.state.v1'").get()?.n ?? null
    db.journalRows = Number(sqlite.prepare("select count(*) as n from work_journal").get().n)
    db.memoryRows = Number(sqlite.prepare("select count(*) as n from memory_index").get().n)
    const rows = sqlite.prepare("pragma integrity_check").all()
    db.integrity = rows.length === 1 && Object.values(rows[0])[0] === "ok"
  } finally { sqlite.close() }
  if (!db.collabStateChars || db.collabStateChars < 100) violations.push(`collab state not persisted (${db.collabStateChars})`)
  if (!db.memoryRows || db.memoryRows < 1) violations.push(`memory rows missing (${db.memoryRows})`)
  if (!db.integrity) violations.push("sqlite integrity failed")
} else violations.push("sqlite database not created")
server.close()
console.log(JSON.stringify({
  runId, pluginPath, opencodeBin,
  run: { code: childResult.code, signal: childResult.signal, timedOut: childResult.timedOut, elapsedMs },
  requests: requests.length,
  normalRequests: normalCount,
  eventCounts: Object.fromEntries([...new Set(events)].map((type) => [type, events.filter((x) => x === type).length])),
  toolStatesCount: toolStates.length,
  toolStatesContainsCollab: joinedStates.includes("stayAlive-collab-v1"),
  toolStatesContainsMemory: joinedStates.includes("total"),
  textsCount: texts.length,
  warnings,
  db,
  violations,
}, null, 2))
if (violations.length > 0) process.exitCode = 2
