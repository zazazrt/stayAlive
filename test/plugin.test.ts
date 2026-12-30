import assert from "node:assert/strict"
import test from "node:test"
import pluginModule from "../src/index.ts"
const plugin = pluginModule as unknown as { id: string; setup: (ctx: any) => Promise<(() => void) | void> }

interface FakeTool {
  name: string
  description: string
  execute: (
    input: unknown,
    context: { sessionID: string },
  ) => Promise<{ content?: unknown; metadata?: Record<string, unknown> }>
}

function harness(options: Record<string, unknown> = {}) {
  const tools: FakeTool[] = []
  const hooks: Record<string, (event: any) => void | Promise<void>> = {}
  const commands: { name: string; execute: (input: { sessionID: string }) => Promise<void> }[] = []
  const prompts: unknown[] = []
  const synthetics: any[] = []
  const generateInputs: any[] = []
  const generateQueue: Array<{ text?: unknown } | ((input: any) => Promise<{ text?: unknown }> | { text?: unknown }) | undefined> =
    []
  const storageMap = new Map<string, unknown>()
  const skills = new Map<string, unknown>()
  const ctx: any = {
    options: { dbPath: ":memory:", ...options },
    location: { directory: "/apps/stayAlive" },
    storage: {
      async set(key: string, value: unknown) {
        storageMap.set(key, value)
      },
      async get(key: string) {
        return storageMap.get(key)
      },
      async remove(key: string) {
        storageMap.delete(key)
      },
      async scan() {
        return { entries: [] }
      },
    },
    tool: {
      transform: async (cb: any) => cb({ add: (tool: FakeTool) => tools.push(tool) }),
      hook: async (name: string, fn: any) => {
        hooks[`tool:${name}`] = fn
      },
    },
    skill: {
      transform: async (cb: any) =>
        cb({
          list: () => [...skills.values()],
          remove: (id: string) => skills.delete(id),
          add: (skill: any) => skills.set(skill.id, skill),
        }),
      reload: async () => {},
    },
    command: {
      transform: async (cb: any) => cb({ add: (command: any) => commands.push(command) }),
    },
    session: {
      hook: async (name: string, fn: any) => {
        hooks[`session:${name}`] = fn
      },
      prompt: async (input: unknown) => {
        prompts.push(input)
      },
      synthetic: async (input: unknown) => {
        synthetics.push(input)
        return {}
      },
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID }),
    },
  }
  if (options.__installGenerate === true) {
    ctx.session.generate = async (input: any) => {
      generateInputs.push(input)
      const next = generateQueue.shift()
      if (typeof next === "function") return await next(input)
      return next ?? { text: "{}" }
    }
  }
  const tool = (name: string): FakeTool => {
    const found = tools.find((item) => item.name === name)
    assert.ok(found, `missing tool ${name}`)
    return found!
  }
  return {
    ctx,
    tools,
    hooks,
    commands,
    prompts,
    synthetics,
    generateInputs,
    generateQueue,
    storageMap,
    skills,
    tool,
  }
}

test("plugin registers tools, command and injects memories into context", async () => {
  assert.equal(plugin.id, "stayAlive")
  const h = harness()
  const cleanup = await plugin.setup(h.ctx)
  assert.equal(typeof cleanup, "function")
  assert.deepEqual(
    h.tools.map((tool) => tool.name),
    [
      "memory_save",
      "memory_list",
      "memory_read",
      "memory_update",
      "memory_delete",
      "memory_stats",
      "task_list",
      "task_set",
      "task_add",
      "task_update",
    ],
  )
  assert.equal(h.commands.length, 1)
  assert.equal(h.commands[0].name, "memory")

  await h.tool("memory_save").execute(
    {
      content: "Always run tests via node --test",
      kind: "requirement",
      key: "proj/test-cmd",
      tags: ["testing"],
      importance: 5,
      pinned: true,
    },
    { sessionID: "ses_test" },
  )
  await h.tool("memory_save").execute(
    { content: "# Deploy\nRun make deploy after tests", kind: "skill", key: "skill/deploy", scope: "global" },
    { sessionID: "ses_test" },
  )

  const listed = await h.tool("memory_list").execute({ query: "tests", include_content: false }, { sessionID: "ses_test" })
  assert.match(String(listed.content), /proj\/test-cmd/)
  assert.match(String(listed.content), /skill\/deploy/)

  const read = await h.tool("memory_read").execute({ key: "proj/test-cmd" }, { sessionID: "ses_test" })
  assert.match(String(read.content), /Always run tests/)

  const stats = await h.tool("memory_stats").execute({}, { sessionID: "ses_test" })
  assert.match(String(stats.content), /total: 2/)

  const contextEvent: any = {
    sessionID: "ses_test",
    prompt: { prompt: { text: "please deploy and run tests" } },
    system: [{ text: "BASE PROMPT" }],
    messages: [],
    tools: {},
  }
  await h.hooks["session:context"](contextEvent)
  const injected = String(contextEvent.system[0].text)
  assert.match(injected, /BASE PROMPT/)
  assert.match(injected, /=== stayAlive memory/)
  assert.match(injected, /Always run tests/)
  assert.match(injected, /Run make deploy/)

  const again: any = {
    sessionID: "ses_test",
    prompt: { prompt: { text: "please deploy and run tests" } },
    system: [{ text: "BASE PROMPT" }],
    messages: [],
    tools: {},
  }
  await h.hooks["session:context"](again)
  assert.equal(String(again.system[0].text).split("=== stayAlive memory").length, 2)

  assert.equal(h.hooks["session:experimental.step"], undefined, "step hook no longer persists stale synthetic memory blocks")

  await h.commands[0].execute({ sessionID: "ses_test" })
  assert.equal(h.prompts.length, 1)

  const removed = await h.tool("memory_delete").execute({ key: "skill/deploy" }, { sessionID: "ses_test" })
  assert.match(String(removed.content), /Deleted/)
  await cleanup?.()
})

test("skill memories register as OpenCode skills after saving", async () => {
  assert.equal(plugin.id, "stayAlive")
  const tools: FakeTool[] = []
  const hooks: Record<string, (event: any) => void | Promise<void>> = {}
  const skills = new Map<string, any>()
  let skillTransform: ((editor: any) => void) | undefined
  const skillEditor = {
    list: () => [...skills.values()],
    remove: (id: string) => skills.delete(id),
    add: (skill: any) => skills.set(skill.id, skill),
  }
  const ctx: any = {
    options: { dbPath: ":memory:", skills: true },
    location: { directory: "/apps/stayAlive" },
    storage: { async set() {} },
    tool: {
      transform: async (cb: any) => cb({ add: (tool: FakeTool) => tools.push(tool) }),
      hook: async (name: string, fn: any) => {
        hooks[`tool:${name}`] = fn
      },
    },
    skill: {
      transform: async (cb: any) => {
        skillTransform = cb
        cb(skillEditor)
      },
      reload: async () => skillTransform?.(skillEditor),
    },
    command: { transform: async () => {} },
    session: { hook: async () => {}, prompt: async () => {} },
  }
  const cleanup = await plugin.setup(ctx)
  const save = tools.find((tool) => tool.name === "memory_save")!
  await save.execute(
    { content: "# Release\nTag then publish", kind: "skill", key: "skill/release", scope: "global" },
    { sessionID: "ses_test" },
  )
  await hooks["tool:execute.after"]?.({ tool: "memory_save", status: "completed" })
  assert.equal(skills.size, 1)
  const skill = [...skills.values()][0]
  assert.equal(skill.id, "stayalive-memory-release")
  assert.match(skill.content, /Tag then publish/)
  assert.equal(skill.path, "skill://stayalive-memory-release")
  assert.ok(skill.description.includes("stayAlive memory"))

  await hooks["tool:execute.after"]?.({ tool: "memory_list", status: "completed" })
  await cleanup?.()
})

test("task tools manage structured checklists in session scope", async () => {
  assert.equal(plugin.id, "stayAlive")
  const h = harness()
  const cleanup = await plugin.setup(h.ctx)

  const created = await h.tool("task_set").execute(
    {
      items: [
        { text: "Write code", status: "completed" },
        { text: "Run tests", status: "pending" },
        { text: "Update docs", status: "in_progress" },
      ],
      key: "task/demo",
    },
    { sessionID: "ses_task" },
  )
  assert.match(String(created.content), /\[x\] Write code/)
  assert.match(String(created.content), /\[ \] Run tests/)
  assert.match(String(created.content), /\[\/\] Update docs/)

  const appended = await h.tool("task_add").execute(
    { key: "task/demo", items: [{ text: "Commit changes" }] },
    { sessionID: "ses_task" },
  )
  assert.match(String(appended.content), /Commit changes/)

  const listed = await h.tool("task_list").execute({}, { sessionID: "ses_task" })
  assert.match(String(listed.content), /#\d+:1 \[pending\] Run tests/)
  assert.match(String(listed.content), /#\d+:2 \[in_progress\] Update docs/)
  assert.match(String(listed.content), /Commit changes/)
  assert.match(String(listed.content), /Write code/)
  const pendingOnly = await h.tool("task_list").execute(
    { include_completed: false },
    { sessionID: "ses_task" },
  )
  assert.match(String(pendingOnly.content), /Run tests/)
  assert.doesNotMatch(String(pendingOnly.content), /Write code/)

  const memoryId = Number((listed.metadata as { id?: number })?.id ?? NaN)
  void memoryId
  // Derive memory id from created content "#<id>" via metadata is absent on task_list? it has items only; parse from output.
  const idMatch = /memory #(\d+)/.exec(String(listed.content))
  assert.ok(idMatch, "task_list should include memory id")
  const id = Number(idMatch![1])

  const updated = await h.tool("task_update").execute(
    { memory_id: id, index: 1, status: "completed" },
    { sessionID: "ses_task" },
  )
  assert.match(String(updated.content), /\[completed\] Run tests/)
  await cleanup?.()
})

test("idle hook continues OpenCode while task checklist has unfinished items using session synthetic input", async () => {
  assert.equal(plugin.id, "stayAlive")
  const h = harness({ maxTaskContinuations: 10, maxTaskStalls: 2 })
  const cleanup = await plugin.setup(h.ctx)

  const saved = await h.tool("task_set").execute(
    {
      items: [
        { text: "Step one already done", status: "completed" },
        { text: "Step two still missing", status: "pending" },
      ],
      key: "task/work",
    },
    { sessionID: "ses_idle" },
  )
  assert.match(String(saved.content), /Step two still missing/)

  const idleEvent = { sessionID: "ses_idle", background: [] }
  await h.hooks["session:experimental.idle"](idleEvent)
  assert.equal(h.synthetics.length, 1)
  assert.equal(h.synthetics[0].sessionID, "ses_idle")
  assert.match(String(h.synthetics[0].text), /=== stayAlive task reminder ===/)
  assert.match(String(h.synthetics[0].text), /Step two still missing/)
  assert.doesNotMatch(String(h.synthetics[0].text), /Step one already done/)
  assert.match(String(h.synthetics[0].text), /currently configured model/)
  assert.equal(h.synthetics[0].metadata.taskReminder, true)

  // No tool progress and no checklist change: one stall allowed, then stop before maxTaskStalls.
  await h.hooks["session:experimental.idle"](idleEvent)
  assert.equal(h.synthetics.length, 2)
  await h.hooks["session:experimental.idle"](idleEvent)
  assert.equal(h.synthetics.length, 2, "loop stops after reaching maxTaskStalls")

  // A user prompt resets the loop state.
  await h.hooks["session:prompt"]?.({ sessionID: "ses_idle", prompt: { prompt: { text: "continue please" } } })
  await h.hooks["session:experimental.idle"](idleEvent)
  assert.equal(h.synthetics.length, 3)
  assert.match(String(h.synthetics[2].text), /continuation 1\/10/)

  // Completing the task stops further reminders.
  const idMatch = /memory #(\d+)/.exec(String(saved.content))
  assert.ok(idMatch)
  const id = Number(idMatch![1])
  const completedEvent = {
    tool: "task_update",
    status: "completed",
    sessionID: "ses_idle",
  }
  await h.tool("task_update").execute({ memory_id: id, index: 1, status: "completed" }, { sessionID: "ses_idle" })
  await h.hooks["tool:execute.after"](completedEvent)
  await h.hooks["session:experimental.idle"](idleEvent)
  assert.equal(h.synthetics.length, 3, "no reminder when all tasks are completed")

  // Background work in progress defers reminders.
  await h.tool("task_update").execute({ memory_id: id, index: 1, status: "pending" }, { sessionID: "ses_idle" })
  await h.hooks["tool:execute.after"]?.({ ...completedEvent })
  await h.hooks["session:experimental.idle"]({ sessionID: "ses_idle", background: [{ kind: "shell", sessionID: "ses_idle", shellID: "s", command: "sleep" }] })
  assert.equal(h.synthetics.length, 3)

  await cleanup?.()
})

test("idle hook treats memory change as progress and stops at maxTaskContinuations", async () => {
  assert.equal(plugin.id, "stayAlive")
  const h = harness({ maxTaskContinuations: 2, maxTaskStalls: 5 })
  const cleanup = await plugin.setup(h.ctx)
  await h.tool("task_set").execute(
    { items: [{ text: "Task A", status: "pending" }], key: "task/progress" },
    { sessionID: "ses_p" },
  )
  await h.hooks["session:experimental.idle"]({ sessionID: "ses_p", background: [] })
  assert.equal(h.synthetics.length, 1)
  await h.hooks["session:experimental.idle"]({ sessionID: "ses_p", background: [] })
  assert.equal(h.synthetics.length, 2)
  await h.hooks["session:experimental.idle"]({ sessionID: "ses_p", background: [] })
  assert.equal(h.synthetics.length, 2, "stops at maxTaskContinuations")
  await cleanup?.()

  const h2 = harness({ maxTaskContinuations: 10, maxTaskStalls: 2 })
  const cleanup2 = await plugin.setup(h2.ctx)
  const saved2 = await h2.tool("task_set").execute(
    { items: [{ text: "Task B", status: "pending" }], key: "task/stallhash" },
    { sessionID: "ses_h2" },
  )
  await h2.hooks["session:experimental.idle"]({ sessionID: "ses_h2", background: [] })
  assert.equal(h2.synthetics.length, 1)
  await h2.hooks["session:experimental.idle"]({ sessionID: "ses_h2", background: [] })
  assert.equal(h2.synthetics.length, 2, "stall 1 still reminds")
  await h2.tool("task_add").execute(
    { key: "task/stallhash", items: [{ text: "Task B2", status: "pending" }] },
    { sessionID: "ses_h2" },
  )
  // No execute.after fired: the hash change itself counts as progress and resets stalls.
  await h2.hooks["session:experimental.idle"]({ sessionID: "ses_h2", background: [] })
  assert.equal(h2.synthetics.length, 3)
  assert.match(String(h2.synthetics[2].text), /Task B2/)
  await h2.hooks["session:experimental.idle"]({ sessionID: "ses_h2", background: [] })
  assert.equal(h2.synthetics.length, 4, "stall 1 after progress")
  await h2.hooks["session:experimental.idle"]({ sessionID: "ses_h2", background: [] })
  assert.equal(h2.synthetics.length, 4, "stops at maxTaskStalls after progress reset")
  void saved2
  await cleanup2?.()
})

test("idle hook ignores subagent child sessions and sessions with background work", async () => {
  assert.equal(plugin.id, "stayAlive")
  const h = harness()
  h.ctx.session.get = async ({ sessionID }: { sessionID: string }) =>
    sessionID === "ses_child" ? { id: sessionID, parentID: "ses_parent" } : { id: sessionID }
  const cleanup = await plugin.setup(h.ctx)
  await h.tool("task_set").execute(
    { items: [{ text: "Root task left", status: "pending" }], scope: "global", key: "task/root-global" },
    { sessionID: "ses_parent" },
  )
  await h.hooks["session:experimental.idle"]({ sessionID: "ses_child", background: [] })
  assert.equal(h.synthetics.length, 0)
  await h.hooks["session:experimental.idle"]({
    sessionID: "ses_parent",
    background: [{ kind: "subagent", sessionID: "ses_parent", childSessionID: "ses_child", agent: "x", description: "y" }],
  })
  assert.equal(h.synthetics.length, 0)
  await cleanup?.()
})

test("idle audit autonomously extracts human-table memories, maintains tasks/goals and continues with current session model", async () => {
  assert.equal(plugin.id, "stayAlive")
  const h = harness({ __installGenerate: true })
  const cleanup = await plugin.setup(h.ctx)
  h.generateQueue.push({
    text: JSON.stringify({
      verdict: { status: "continue", reason: "Run tests before release", next_step: "Run npm test and fix failures" },
      memories: [
        {
          table: "requirement",
          action: "upsert",
          key: "requirement/no-breaking-api",
          title: "No breaking API",
          content: "Do not break the existing public API when shipping releases.",
          status: "active",
          scope: "global",
          importance: 5,
          pinned: true,
          tags: ["api", "release"],
        },
        {
          table: "preference",
          action: "upsert",
          key: "user/language-preference",
          content: "User prefers concise replies in Chinese.",
          category: "communication",
          scope: "global",
          importance: 4,
        },
        {
          table: "important_info",
          action: "upsert",
          key: "info/release-channel",
          title: "Release channel",
          topic: "release",
          content: "Release artifacts are uploaded through npm publish in CI.",
          scope: "project:/apps/stayAlive",
        },
        {
          table: "key_memory",
          action: "upsert",
          key: "decision/stay-sqlite",
          content: "Decision: stayAlive persists memory in SQLite with human-readable tables.",
          category: "architecture",
          scope: "project:/apps/stayAlive",
        },
        {
          table: "skill",
          action: "upsert",
          key: "skill/release",
          content: "# Release process\nRun npm test then npm publish",
          description: "How to release stayAlive",
          trigger: "When user asks to release",
          scope: "project:/apps/stayAlive",
        },
      ],
      goals: [
        {
          action: "upsert",
          key: "goal/release-v2",
          title: "Release v2",
          objective: "Ship stayAlive v2 without breaking public API",
          status: "active",
          scope: "project:/apps/stayAlive",
        },
      ],
      task_lists: [
        {
          action: "upsert",
          key: "task/release-v2",
          title: "Release v2 checklist",
          goal: "Ship stayAlive v2",
          items: [
            { text: "Run tests", status: "pending" },
            { text: "Write release notes", status: "completed" },
          ],
          scope: "project:/apps/stayAlive",
        },
      ],
      task_updates: [{ list_key: "task/release-v2", index: 0, status: "in_progress" }],
    }),
  })

  await h.hooks["session:prompt"]?.({ sessionID: "ses_a", prompt: { prompt: { text: "Release v2 please." } } })
  await h.hooks["session:experimental.idle"]({ sessionID: "ses_a", background: [] })

  assert.equal(h.generateInputs.length, 1)
  assert.deepEqual(Object.keys(h.generateInputs[0]).sort(), ["prompt", "sessionID"])
  assert.equal(h.generateInputs[0].sessionID, "ses_a")
  assert.match(String(h.generateInputs[0].prompt), /autonomous memory curator and task auditor/)
  assert.match(String(h.generateInputs[0].prompt), /project:\/apps\/stayAlive/)
  assert.match(String(h.generateInputs[0].prompt), /session:ses_a/)

  const reqList = await h.tool("memory_list").execute({ kind: "requirement", query: "public API" }, { sessionID: "ses_a" })
  assert.match(String(reqList.content), /\[requirement\]/)
  assert.match(String(reqList.content), /key=requirement\/no-breaking-api/)
  assert.match(String(reqList.content), /title="No breaking API"/)
  assert.match(String(reqList.content), /status=active/)
  assert.match(String(reqList.content), /pinned/)

  const prefList = await h.tool("memory_list").execute({ kind: "preference", query: "Chinese" }, { sessionID: "ses_a" })
  assert.match(String(prefList.content), /category=communication/)
  assert.match(String(prefList.content), /User prefers concise replies/)

  const infoList = await h.tool("memory_list").execute({ kind: "important_info", query: "npm publish" }, { sessionID: "ses_a" })
  assert.match(String(infoList.content), /topic=release/)
  assert.match(String(infoList.content), /Release artifacts/)

  const keyList = await h.tool("memory_list").execute({ kind: "key_memory", query: "SQLite" }, { sessionID: "ses_a" })
  assert.match(String(keyList.content), /category=architecture/)
  assert.match(String(keyList.content), /human-readable tables/)

  const skillList = await h.tool("memory_list").execute({ kind: "skill", query: "Release process" }, { sessionID: "ses_a" })
  assert.match(String(skillList.content), /key=skill\/release/)
  assert.match(String(skillList.content), /How to release stayAlive/)
  assert.match(String(skillList.content), /When user asks to release/)

  const goals = await h.tool("memory_list").execute({ kind: "goal", scope: "project:/apps/stayAlive" }, { sessionID: "ses_a" })
  assert.match(String(goals.content), /\[goal\]/)
  assert.match(String(goals.content), /key=goal\/release-v2/)
  assert.match(String(goals.content), /status=active/)
  assert.match(String(goals.content), /Ship stayAlive v2 without breaking public API/)

  const tasks = await h.tool("task_list").execute({}, { sessionID: "ses_a" })
  assert.match(String(tasks.content), /key=task\/release-v2/)
  assert.match(String(tasks.content), /title="Release v2 checklist"/)
  assert.match(String(tasks.content), /goal="Ship stayAlive v2"/)
  assert.match(String(tasks.content), /\d+:0 \[in_progress\] Run tests/)
  assert.match(String(tasks.content), /\d+:1 \[completed\] Write release notes/)

  const stats = await h.tool("memory_stats").execute({}, { sessionID: "ses_a" })
  const kindsMatch = /kinds: (\{.*\})/.exec(String(stats.content))
  assert.ok(kindsMatch)
  const kinds = JSON.parse(kindsMatch![1])
  assert.equal(kinds.requirement, 1)
  assert.equal(kinds.preference, 1)
  assert.equal(kinds.important_info, 1)
  assert.equal(kinds.key_memory, 1)
  assert.equal(kinds.skill, 1)
  assert.equal(kinds.goal, 1)
  assert.equal(kinds.task, 1)

  assert.equal(h.synthetics.length, 1)
  const reminder = String(h.synthetics[0].text)
  assert.match(reminder, /Run tests/)
  assert.doesNotMatch(reminder, /Write release notes/)
  assert.match(reminder, /Active goals:/)
  assert.match(reminder, /Ship stayAlive v2 without breaking public API/)
  assert.match(reminder, /Audit verdict: continue/)
  assert.match(reminder, /Run npm test and fix failures/)
  assert.match(reminder, /currently configured model/)
  assert.equal(h.synthetics[0].metadata.auditStatus, "continue")
  assert.equal(h.synthetics[0].metadata.pendingGoals, 1)

  // The next idle sends conversation state (existing keys/tasks/goals) back to the auditor using the same session API.
  await h.hooks["tool:execute.after"]?.({ tool: "bash", status: "completed", sessionID: "ses_a" })
  h.generateQueue.push({
    text: JSON.stringify({
      verdict: { status: "done", reason: "Tests passed and release scope satisfied", next_step: null },
      memories: [
        {
          table: "requirement",
          action: "upsert",
          key: "requirement/no-breaking-api",
          status: "fulfilled",
        },
      ],
      goals: [
        {
          action: "upsert",
          key: "goal/release-v2",
          objective: "Ship stayAlive v2 without breaking public API",
          status: "completed",
          scope: "project:/apps/stayAlive",
        },
      ],
      task_updates: [{ list_key: "task/release-v2", index: 0, status: "completed" }],
    }),
  })
  await h.hooks["session:experimental.idle"]({ sessionID: "ses_a", background: [] })

  assert.equal(h.generateInputs.length, 2)
  const secondPrompt = String(h.generateInputs[1].prompt)
  assert.match(secondPrompt, /requirement\/no-breaking-api/)
  assert.match(secondPrompt, /key=task\/release-v2/)
  assert.match(secondPrompt, /goal\/release-v2/)
  assert.equal(h.synthetics.length, 1, "no continuation when audit completes tasks/goals")

  const reqAfter = await h.tool("memory_list").execute({ kind: "requirement", query: "public API" }, { sessionID: "ses_a" })
  assert.match(String(reqAfter.content), /status=fulfilled/)
  const goalAfter = await h.tool("memory_list").execute({ kind: "goal", scope: "project:/apps/stayAlive" }, { sessionID: "ses_a" })
  assert.match(String(goalAfter.content), /status=completed/)
  const taskAfter = await h.tool("task_list").execute({}, { sessionID: "ses_a" })
  assert.match(String(taskAfter.content), /\d+:0 \[completed\] Run tests/)

  await cleanup?.()
})

test("idle audit extracts memories without creating tasks and stays silent", async () => {
  assert.equal(plugin.id, "stayAlive")
  const h = harness({ __installGenerate: true })
  const cleanup = await plugin.setup(h.ctx)
  h.generateQueue.push({
    text:
      "```json\n" +
      JSON.stringify({
        verdict: { status: "done", reason: "Question answered; preference stored" },
        memories: [
          {
            table: "preference",
            action: "upsert",
            key: "user/timezone",
            content: "User works in UTC+8.",
            category: "workflow",
            scope: "global",
          },
        ],
      }) +
      "\n```",
  })
  await h.hooks["session:prompt"]?.({ sessionID: "ses_b", prompt: { prompt: { text: "Remember I am in UTC+8." } } })
  await h.hooks["session:experimental.idle"]({ sessionID: "ses_b", background: [] })
  assert.equal(h.generateInputs.length, 1)
  assert.equal(h.synthetics.length, 0)
  const prefs = await h.tool("memory_list").execute({ kind: "preference", query: "UTC+8" }, { sessionID: "ses_b" })
  assert.match(String(prefs.content), /User works in UTC\+8/)
  await cleanup?.()
})

test("idle audit respects blocked verdicts and inconsistent done claims", async () => {
  assert.equal(plugin.id, "stayAlive")
  const blockedHarness = harness({ __installGenerate: true })
  const cleanupBlocked = await plugin.setup(blockedHarness.ctx)
  await blockedHarness.tool("task_set").execute(
    { items: [{ text: "Deploy to production", status: "pending" }], key: "task/deploy" },
    { sessionID: "ses_block" },
  )
  blockedHarness.generateQueue.push({
    text: JSON.stringify({
      verdict: { status: "blocked", reason: "Needs production deploy credentials from user", next_step: null },
    }),
  })
  await blockedHarness.hooks["session:experimental.idle"]({ sessionID: "ses_block", background: [] })
  assert.equal(blockedHarness.generateInputs.length, 1)
  assert.equal(blockedHarness.synthetics.length, 0)
  assert.equal(blockedHarness.storageMap.has("stayAlive.taskLoop:ses_block"), false)
  await cleanupBlocked?.()

  const doneHarness = harness({ __installGenerate: true })
  const cleanupDone = await plugin.setup(doneHarness.ctx)
  const saved = await doneHarness.tool("task_set").execute(
    { items: [{ text: "Run tests", status: "pending" }], key: "task/verify" },
    { sessionID: "ses_done" },
  )
  doneHarness.generateQueue.push({
    text: JSON.stringify({
      verdict: { status: "done", reason: "Assistant said tests pass", next_step: null },
    }),
  })
  await doneHarness.hooks["session:experimental.idle"]({ sessionID: "ses_done", background: [] })
  assert.equal(doneHarness.generateInputs.length, 1)
  assert.equal(doneHarness.synthetics.length, 1, "audit done without updating pending checklist still reminds")
  const reminder = String(doneHarness.synthetics[0].text)
  assert.match(reminder, /Audit verdict: done/)
  assert.match(reminder, /still remain unfinished/)
  assert.match(reminder, /Run tests/)
  void saved
  await cleanupDone?.()
})

test("idle audit marks active goals completed when API verdict is done with no unfinished tasks", async () => {
  assert.equal(plugin.id, "stayAlive")
  const h = harness({ __installGenerate: true })
  const cleanup = await plugin.setup(h.ctx)
  await h.tool("memory_save").execute(
    {
      kind: "goal",
      key: "goal/docs",
      title: "Write docs",
      content: "Document the human-readable SQLite tables.",
      scope: "project:/apps/stayAlive",
    },
    { sessionID: "ses_g" },
  )
  h.generateQueue.push({
    text: JSON.stringify({
      verdict: { status: "done", reason: "README now documents every table with evidence" },
    }),
  })
  await h.hooks["session:experimental.idle"]({ sessionID: "ses_g", background: [] })
  assert.equal(h.generateInputs.length, 1)
  assert.match(String(h.generateInputs[0].prompt), /key=goal\/docs/)
  assert.equal(h.synthetics.length, 0)
  const goals = await h.tool("memory_list").execute({ kind: "goal", scope: "project:/apps/stayAlive" }, { sessionID: "ses_g" })
  assert.match(String(goals.content), /status=completed/)
  await cleanup?.()
})

test("context injection automatically retrieves Chinese memories by bigram keywords without spaces", async () => {
  const h = harness()
  const cleanup = await plugin.setup(h.ctx)
  await h.tool("memory_save").execute(
    {
      content: "用户偏好简洁中文回复，不要冗长解释。",
      kind: "preference",
      key: "user/chinese-style",
      scope: "global",
      pinned: false,
      tags: ["style"],
    },
    { sessionID: "ses_cn" },
  )
  await h.tool("memory_save").execute(
    {
      content: "部署流程需要先运行全部测试再发布。",
      kind: "requirement",
      key: "requirement/deploy-tests",
      scope: "global",
      tags: ["deploy"],
    },
    { sessionID: "ses_cn" },
  )
  const event: any = {
    sessionID: "ses_cn",
    prompt: { prompt: { text: "请帮我发布版本前确认测试" } },
    system: [{ text: "BASE" }],
    messages: [],
    tools: {},
  }
  await h.hooks["session:context"](event)
  const injected = String(event.system[0].text)
  assert.match(injected, /=== stayAlive memory/)
  assert.match(injected, /部署流程需要先运行全部测试再发布/)
  assert.doesNotMatch(injected, /用户偏好简洁中文回复/)
  await cleanup?.()
})

test("idle audit timeout aborts the generate request via AbortSignal and falls back to generic continuation", async () => {
  assert.equal(plugin.id, "stayAlive")
  const h = harness({ curateTimeoutMs: 50 })
  const cleanup = await plugin.setup(h.ctx)
  await h.tool("task_set").execute(
    { items: [{ text: "Timeout pending task", status: "pending" }], key: "task/timeout" },
    { sessionID: "ses_timeout" },
  )
  let sawSignal = false
  let aborted = false
  h.ctx.session.generate = async (_input: unknown, options?: { signal?: AbortSignal }) => {
    sawSignal = Boolean(options?.signal)
    return await new Promise<{ text?: string }>((resolve) => {
      if (!options?.signal) return resolve({ text: "" })
      options.signal.addEventListener("abort", () => {
        aborted = true
        resolve({ text: "" })
      })
    })
  }
  const startedAt = Date.now()
  await h.hooks["session:experimental.idle"]({ sessionID: "ses_timeout", background: [] })
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 2000, `audit idle hook should respect timeout, took ${elapsed}ms`)
  assert.equal(sawSignal, true)
  assert.equal(aborted, true)
  assert.equal(h.synthetics.length, 1)
  assert.match(String(h.synthetics[0].text), /Timeout pending task/)
  assert.doesNotMatch(String(h.synthetics[0].text), /Audit verdict:/)
  await cleanup?.()
})

test("pinned injection respects project/session scopes and task tools persist human fields", async () => {
  const h = harness()
  const cleanup = await plugin.setup(h.ctx)
  await h.tool("memory_save").execute(
    { content: "PINNED_CURRENT_PROJECT_RULE", kind: "requirement", key: "req/current", pinned: true },
    { sessionID: "ses_scope" },
  )
  await h.tool("memory_save").execute(
    {
      content: "PINNED_OTHER_PROJECT_SECRET",
      kind: "requirement",
      key: "req/other",
      pinned: true,
      scope: "project:/somewhere/else",
    },
    { sessionID: "ses_scope" },
  )
  const event: any = {
    sessionID: "ses_scope",
    prompt: { prompt: { text: "unrelated prompt" } },
    system: [{ text: "BASE" }],
    messages: [],
    tools: {},
  }
  await h.hooks["session:context"](event)
  const injected = String(event.system[0].text)
  assert.match(injected, /PINNED_CURRENT_PROJECT_RULE/)
  assert.doesNotMatch(injected, /PINNED_OTHER_PROJECT_SECRET/)

  const created = await h.tool("task_set").execute(
    {
      items: [{ text: "Task with metadata", status: "pending" }],
      key: "task/meta",
      title: "Release checklist",
      goal: "Ship safely",
      description: "Detailed steps",
    },
    { sessionID: "ses_scope" },
  )
  assert.match(String(created.content), /Release checklist/)
  const listed = await h.tool("task_list").execute({}, { sessionID: "ses_scope" })
  assert.match(String(listed.content), /title="Release checklist"/)
  assert.match(String(listed.content), /goal="Ship safely"/)
  await cleanup?.()
})

test("task reminder truncates huge checklists instead of dumping all items", async () => {
  const h = harness({ tasks: true, maxTaskContinuations: 5, maxTaskStalls: 5, curate: false, audit: false })
  const cleanup = await plugin.setup(h.ctx)
  const items = Array.from({ length: 400 }, (_, i) => ({ text: `item-${i} ${"x".repeat(600)}`, status: "pending" as const }))
  await h.tool("task_set").execute({ items }, { sessionID: "ses_big" })
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_big", background: [] })
  const text = String(h.synthetics[0]?.text ?? "")
  assert.ok(text.length < 30000, `reminder should be bounded, got ${text.length}`)
  assert.match(text, /item-0/)
  assert.match(text, /more unfinished items in this task list/)
  assert.match(text, /340 more unfinished items/)
  assert.ok(!text.includes("item-399"))
  assert.ok(!text.includes("x".repeat(300)), "long item text should be previewed")
  assert.match(text, /continuation 1\/5/)
  await cleanup?.()
})
