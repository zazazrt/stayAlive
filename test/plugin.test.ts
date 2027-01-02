import assert from "node:assert/strict"
import test from "node:test"
import pluginModule from "../src/index.ts"
const plugin = pluginModule as unknown as { id: string; setup: (ctx: any) => Promise<(() => void) | void> }

const HEARTBEAT_MARKER_FOR_TEST = "=== stayAlive heartbeat ==="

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
  const automations = new Map<string, any>()
  let automationSeq = 0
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
    experimental: {
      automation: {
        create: async (input: any) => {
          const id = `aut_test_${++automationSeq}`
          const info = { id, ...input }
          automations.set(id, info)
          return info
        },
        list: async () => [...automations.values()],
        delete: async ({ automationID }: { automationID?: string }) => {
          if (!automationID || !automations.has(automationID)) return { deleted: false }
          automations.delete(automationID)
          return { deleted: true }
        },
      },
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
    automations,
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
      "work_log_add",
      "work_log_list",
      "work_status",
      "work_pause",
      "work_resume",
      "collab_status",
      "collab_invite_create",
      "collab_invite_accept",
      "collab_pair_authorize",
      "collab_pair_complete",
      "collab_link_revoke",
      "collab_message_send",
      "collab_message_reply",
      "collab_messages_list",
      "collab_thread_summary",
      "collab_inbox_sync",
      "collab_message_get",
      "collab_task_assign",
      "collab_task_accept",
      "collab_task_report",
      "collab_status_report",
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

  const digestTool = await h.tool("collab_thread_summary").execute({ limit: 5 }, { sessionID: "ses_test" })
  assert.match(String(digestTool.content), /No matching collaboration conversation threads/)
  assert.equal(digestTool.metadata?.totalThreads, 0)
  assert.equal(digestTool.metadata?.latestThreadId, null)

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

test("work journal tools persist entries and expose worker status", async () => {
  const h = harness()
  const cleanup = await plugin.setup(h.ctx)
  const added = await h.tool("work_log_add").execute(
    {
      kind: "failure",
      summary: "Attempt A failed because the fixture API changed",
      details: "Expected field id but fixture now returns uuid",
      next_step: "Switch fixture helper to uuid",
      evidence: "npm test output: TypeError undefined id",
      tags: ["attempt-a", "fixture"],
    },
    { sessionID: "ses_journal" },
  )
  assert.match(String(added.content), /Work journal entry #\d+ \[failure\]/)
  await h.tool("work_log_add").execute({ kind: "handoff", summary: "Next try approach B", next_step: "Implement B" }, { sessionID: "ses_journal" })
  const listed = await h.tool("work_log_list").execute({ kind: "failure", limit: 5 }, { sessionID: "ses_journal" })
  assert.match(String(listed.content), /Work journal entries: 1/)
  assert.match(String(listed.content), /Attempt A failed because the fixture API changed/)
  assert.match(String(listed.content), /next_step=Switch fixture helper to uuid/)
  const status = await h.tool("work_status").execute({}, { sessionID: "ses_journal" })
  assert.match(String(status.content), /Worker state:/)
  assert.match(String(status.content), /Budget limits:/)
  assert.match(String(status.content), /Next try approach B/)
  await cleanup?.()
})

test("planning decomposes an active goal into actionable checklist tasks", async () => {
  const h = harness({ __installGenerate: true, maxTaskContinuations: 5, maxTaskStalls: 5, curate: false, audit: false })
  const cleanup = await plugin.setup(h.ctx)
  await h.tool("memory_save").execute(
    {
      kind: "goal",
      key: "goal/build-planner",
      title: "Add planner",
      content: "Automatically decompose active goals into executable task checklists.",
      scope: "project:/apps/stayAlive",
    },
    { sessionID: "ses_plan" },
  )
  h.generateQueue.push({
    text: JSON.stringify({
      verdict: { status: "continue", reason: "Planned goal into concrete steps", next_step: "Implement writePlanner()" },
      task_lists: [
        {
          action: "upsert",
          key: "task/planner",
          title: "Planner implementation",
          goal: "goal/build-planner",
          status: "active",
          scope: "project:/apps/stayAlive",
          items: [
            { text: "Implement writePlanner()", status: "pending" },
            { text: "Add unit tests for planner output", status: "pending" },
          ],
        },
      ],
    }),
  })
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_plan", background: [] })
  assert.equal(h.generateInputs.length, 1)
  assert.match(String(h.generateInputs[0].prompt), /stayAlive's autonomous task planner/)
  assert.match(String(h.generateInputs[0].prompt), /goal\/build-planner/)
  const tasks = await h.tool("task_list").execute({}, { sessionID: "ses_plan" })
  assert.match(String(tasks.content), /Implement writePlanner\(\)/)
  assert.match(String(tasks.content), /Add unit tests for planner output/)
  assert.equal(h.synthetics.length, 1)
  assert.match(String(h.synthetics[0].text), /Implement writePlanner\(\)/)
  assert.match(String(h.synthetics[0].text), /Audit verdict: continue/)
  const journal = await h.tool("work_log_list").execute({ kind: "plan", limit: 10 }, { sessionID: "ses_plan" })
  assert.match(String(journal.content), /\[plan\]/)
  assert.match(String(journal.content), /planning:/)
  const status = await h.tool("work_status").execute({}, { sessionID: "ses_plan" })
  assert.match(String(status.content), /plans=1/)
  await cleanup?.()
})

test("reflection triggers after stalls and feeds the revised strategy plus journal handoff to the next continuation", async () => {
  const h = harness({
    __installGenerate: true,
    maxTaskContinuations: 10,
    maxTaskStalls: 1,
    curate: false,
    audit: false,
    planning: false,
  })
  const cleanup = await plugin.setup(h.ctx)
  await h.tool("task_set").execute(
    { items: [{ text: "Original approach that stalls", status: "pending" }], key: "task/refl" },
    { sessionID: "ses_refl" },
  )
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_refl", background: [] })
  assert.equal(h.generateInputs.length, 0)
  assert.equal(h.synthetics.length, 1)
  assert.match(String(h.synthetics[0].text), /continuation 1\/10/)

  h.generateQueue.push({
    text: JSON.stringify({
      verdict: { status: "continue", reason: "Switch to approach B because A lacks fixtures", next_step: "Rewrite task using approach B" },
      task_updates: [
        { list_key: "task/refl", index: 0, status: "in_progress", text: "Rewrite task using approach B" },
      ],
    }),
  })
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_refl", background: [] })
  assert.equal(h.generateInputs.length, 1)
  const reflectionPrompt = String(h.generateInputs[0].prompt)
  assert.match(reflectionPrompt, /stayAlive's autonomous reflection and replanning agent/)
  assert.match(reflectionPrompt, /gone 1 idle round/)
  assert.match(reflectionPrompt, /Original approach that stalls/)
  assert.match(reflectionPrompt, /Recent work journal/)
  assert.match(reflectionPrompt, /Continuation 1\/10/)
  assert.equal(h.synthetics.length, 2)
  const reminder = String(h.synthetics[1].text)
  assert.match(reminder, /Audit verdict: continue — Switch to approach B/)
  assert.match(reminder, /Next step: Rewrite task using approach B/)
  assert.match(reminder, /Rewrite task using approach B/)
  assert.match(reminder, /Recent work journal \/ handoff notes/)
  assert.match(reminder, /reflection:/)
  assert.match(String(h.synthetics[1].metadata?.auditStatus), /continue/)
  const tasks = await h.tool("task_list").execute({}, { sessionID: "ses_refl" })
  assert.match(String(tasks.content), /Rewrite task using approach B/)
  const status = await h.tool("work_status").execute({}, { sessionID: "ses_refl" })
  assert.match(String(status.content), /reflections=1/)
  await cleanup?.()
})

test("progress evidence ignores read-only commands but counts meaningful changes", async () => {
  const hReadOnly = harness({
    tasks: true,
    maxTaskContinuations: 5,
    maxTaskStalls: 1,
    curate: false,
    audit: false,
    reflection: false,
  })
  const cleanupRead = await plugin.setup(hReadOnly.ctx)
  await hReadOnly.tool("task_set").execute(
    { items: [{ text: "Read-only stall task", status: "pending" }], key: "task/readonly" },
    { sessionID: "ses_readonly" },
  )
  await hReadOnly.hooks["session:experimental.idle"]?.({ sessionID: "ses_readonly", background: [] })
  assert.equal(hReadOnly.synthetics.length, 1)
  await hReadOnly.hooks["tool:execute.after"]?.({ tool: "bash", status: "completed", sessionID: "ses_readonly", input: { command: "ls -la" } })
  await hReadOnly.hooks["session:experimental.idle"]?.({ sessionID: "ses_readonly", background: [] })
  assert.equal(hReadOnly.synthetics.length, 1, "read-only ls must not count as progress")
  const journRead = await hReadOnly.tool("work_log_list").execute({ kind: "progress", limit: 5 }, { sessionID: "ses_readonly" })
  assert.doesNotMatch(String(journRead.content), /Verified meaningful tool progress/)
  await cleanupRead?.()

  const hMeaningful = harness({
    tasks: true,
    maxTaskContinuations: 5,
    maxTaskStalls: 1,
    curate: false,
    audit: false,
    reflection: false,
  })
  const cleanupMean = await plugin.setup(hMeaningful.ctx)
  await hMeaningful.tool("task_set").execute(
    { items: [{ text: "Meaningful progress task", status: "pending" }], key: "task/meaningful" },
    { sessionID: "ses_meaningful" },
  )
  await hMeaningful.hooks["session:experimental.idle"]?.({ sessionID: "ses_meaningful", background: [] })
  await hMeaningful.hooks["tool:execute.after"]?.({ tool: "bash", status: "completed", sessionID: "ses_meaningful", input: { command: "npm test" } })
  await hMeaningful.hooks["session:experimental.idle"]?.({ sessionID: "ses_meaningful", background: [] })
  assert.equal(hMeaningful.synthetics.length, 2, "meaningful test command resets stall counter and continues")
  assert.equal(hMeaningful.synthetics[1].metadata?.continuation, 2)
  assert.match(String(hMeaningful.synthetics[1].text), /continuation 2\/5/)
  assert.match(String(hMeaningful.synthetics[1].text), /Recent work journal \/ handoff notes/)
  assert.match(String(hMeaningful.synthetics[1].text), /Verified meaningful tool progress/)
  const journMean = await hMeaningful.tool("work_log_list").execute({ kind: "progress", limit: 5 }, { sessionID: "ses_meaningful" })
  assert.match(String(journMean.content), /Verified meaningful tool progress/)
  assert.match(String(journMean.content), /npm test/)
  const status = await hMeaningful.tool("work_status").execute({}, { sessionID: "ses_meaningful" })
  assert.match(String(status.content), /tool_calls=1/)
  await cleanupMean?.()
})

test("consecutive audit generation failures hit the budget and pause instead of looping", async () => {
  const h = harness({
    __installGenerate: true,
    maxConsecutiveFailures: 1,
    maxTaskContinuations: 5,
    maxTaskStalls: 5,
    curate: false,
    audit: true,
    reflection: false,
  })
  const cleanup = await plugin.setup(h.ctx)
  await h.tool("task_set").execute(
    { items: [{ text: "Audit budget pending task", status: "pending" }], key: "task/budget" },
    { sessionID: "ses_budget" },
  )
  h.generateQueue.push(async () => undefined as any)
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_budget", background: [] })
  assert.equal(h.generateInputs.length, 1)
  assert.equal(h.synthetics.length, 0, "worker pauses instead of synthetic-looping after failure budget")
  const status = await h.tool("work_status").execute({}, { sessionID: "ses_budget" })
  assert.match(String(status.content), /status: paused/)
  assert.match(String(status.content), /consecutive failure budget exhausted/)
  const journal = await h.tool("work_log_list").execute({ kind: "budget", limit: 5 }, { sessionID: "ses_budget" }).catch(() => ({ content: "" }))
  assert.match(String(journal.content), /budget/)
  assert.equal(h.automations.size, 0)
  await cleanup?.()
})

test("heartbeat automation survives idle stop, resumes on wakeup prompt and is removed when work completes", async () => {
  const h = harness({ maxTaskContinuations: 1, maxTaskStalls: 5, curate: false, audit: false })
  const cleanup = await plugin.setup(h.ctx)
  const createdHb = await h.tool("task_set").execute(
    { items: [{ text: "Heartbeat pending task", status: "pending" }], key: "task/heartbeat" },
    { sessionID: "ses_hb" },
  )
  const hbMemoryId = Number(createdHb.metadata?.id)
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_hb", background: [] })
  assert.equal(h.synthetics.length, 1)
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_hb", background: [] })
  assert.equal(h.synthetics.length, 1)
  assert.equal(h.automations.size, 1)
  const automation = [...h.automations.values()][0]
  assert.equal(automation.sessionID, "ses_hb")
  assert.equal(automation.trigger.type, "every")
  assert.match(String(automation.trigger.every), /minute/)
  assert.match(String(automation.action.prompt), /=== stayAlive heartbeat ===/)
  assert.match(String(automation.action.prompt), /Heartbeat pending task/)
  assert.match(String(automation.action.prompt), /Recent work journal/)
  let status = await h.tool("work_status").execute({}, { sessionID: "ses_hb" })
  assert.match(String(status.content), /status: idle phase=waiting/)
  assert.match(String(status.content), /aut_test_1/)

  await h.hooks["session:prompt"]?.({
    sessionID: "ses_hb",
    prompt: { prompt: { text: `${automation.action.prompt}\n` } },
  })
  assert.equal(h.automations.size, 0, "heartbeat wakeup consumes the old automation while work runs")
  status = await h.tool("work_status").execute({}, { sessionID: "ses_hb" })
  assert.match(String(status.content), /status: active/)
  assert.match(String(status.content), /heartbeats=1/)
  assert.match(String(status.content), /Heartbeat wakeup #1/)
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_hb", background: [] })
  assert.equal(h.synthetics.length, 2, "heartbeat wakeup resumes continuation loop with fresh cycle")
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_hb", background: [] })
  assert.equal(h.automations.size, 1)
  const refreshed = [...h.automations.values()][0]
  assert.notEqual(refreshed.id, automation.id, "next stop creates a fresh automation with updated state")
  assert.match(String(refreshed.action.prompt), /Heartbeat #2/)
  assert.match(String(refreshed.action.prompt), /Heartbeat wakeup #1/)
  assert.match(String(refreshed.action.prompt), /Continuation 1\/1/)
  await h.hooks["session:prompt"]?.({ sessionID: "ses_hb", prompt: { prompt: { text: `${refreshed.action.prompt}\n` } } })
  assert.equal(h.automations.size, 0)
  status = await h.tool("work_status").execute({}, { sessionID: "ses_hb" })
  assert.match(String(status.content), /heartbeats=2/)
  await h.tool("task_update").execute({ memory_id: hbMemoryId, index: 0, status: "completed" }, { sessionID: "ses_hb" })
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_hb", background: [] })
  assert.equal(h.automations.size, 0, "completed work deletes heartbeat automation")
  status = await h.tool("work_status").execute({}, { sessionID: "ses_hb" })
  assert.match(String(status.content), /status: completed/)
  await cleanup?.()
})

test("worker loop state persists in SQLite and resumes cycle count after plugin restart", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "stayalive-worker-"))
  const dbPath = join(dir, "memory.db")
  try {
    const h1 = harness({ dbPath, maxTaskContinuations: 5, maxTaskStalls: 5, curate: false, audit: false })
    const cleanup1 = await plugin.setup(h1.ctx)
    await h1.tool("task_set").execute(
      { items: [{ text: "Persistent recovery task", status: "pending" }], key: "task/persist" },
      { sessionID: "ses_persist" },
    )
    await h1.hooks["session:experimental.idle"]?.({ sessionID: "ses_persist", background: [] })
    assert.equal(h1.synthetics.length, 1)
    assert.equal(h1.synthetics[0].metadata?.continuation, 1)
    await cleanup1?.()

    const h2 = harness({ dbPath, maxTaskContinuations: 5, maxTaskStalls: 5, curate: false, audit: false })
    const cleanup2 = await plugin.setup(h2.ctx)
    assert.equal(h2.storageMap.size, 0, "simulated restart has fresh plugin storage")
    await h2.hooks["session:experimental.idle"]?.({ sessionID: "ses_persist", background: [] })
    assert.equal(h2.synthetics.length, 1)
    assert.equal(h2.synthetics[0].metadata?.continuation, 2, "cycle count restored from SQLite worker_state")
    assert.match(String(h2.synthetics[0].text), /continuation 2\/5/)
    const status = await h2.tool("work_status").execute({}, { sessionID: "ses_persist" })
    assert.match(String(status.content), /cycles=2/)
    await cleanup2?.()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("reflection blocked verdict stops the loop, records blocker and clears automation", async () => {
  const h = harness({
    __installGenerate: true,
    maxTaskContinuations: 10,
    maxTaskStalls: 1,
    curate: false,
    audit: false,
    planning: false,
  })
  const cleanup = await plugin.setup(h.ctx)
  await h.tool("task_set").execute(
    { items: [{ text: "Needs credential task", status: "pending" }], key: "task/blocked-refl" },
    { sessionID: "ses_refl_block" },
  )
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_refl_block", background: [] })
  assert.equal(h.synthetics.length, 1)
  h.generateQueue.push({
    text: JSON.stringify({
      verdict: { status: "blocked", reason: "Needs API credential from user", next_step: "Ask user for token" },
    }),
  })
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_refl_block", background: [] })
  assert.equal(h.generateInputs.length, 1)
  assert.match(String(h.generateInputs[0].prompt), /autonomous reflection and replanning agent/)
  assert.equal(h.synthetics.length, 1, "blocked reflection must not schedule another synthetic reminder")
  const status = await h.tool("work_status").execute({}, { sessionID: "ses_refl_block" })
  assert.match(String(status.content), /status: blocked/)
  assert.match(String(status.content), /blocker=Needs API credential from user/)
  assert.match(String(status.content), /Next step: Ask user for token/)
  const journal = await h.tool("work_log_list").execute({ kind: "blocker", limit: 5 }, { sessionID: "ses_refl_block" })
  assert.match(String(journal.content), /reflection:/)
  assert.equal(h.automations.size, 0)
  await cleanup?.()
})

test("run-time, heartbeat and estimated-context budgets pause the worker with explicit reasons", async () => {
  const realNow = Date.now
  const hTime = harness({
    maxRunMs: 60000,
    maxTaskContinuations: 5,
    maxTaskStalls: 5,
    curate: false,
    audit: false,
    reflection: false,
  })
  const cleanupTime = await plugin.setup(hTime.ctx)
  await hTime.tool("task_set").execute(
    { items: [{ text: "Time budget task", status: "pending" }], key: "task/time-budget" },
    { sessionID: "ses_time_budget" },
  )
  try {
    const shifted = realNow() - 120000
    Date.now = () => shifted
    await hTime.hooks["session:prompt"]?.({ sessionID: "ses_time_budget", prompt: { text: "start work" } })
  } finally {
    Date.now = realNow
  }
  await hTime.hooks["session:experimental.idle"]?.({ sessionID: "ses_time_budget", background: [] })
  assert.equal(hTime.synthetics.length, 0)
  let status = await hTime.tool("work_status").execute({}, { sessionID: "ses_time_budget" })
  assert.match(String(status.content), /status: paused/)
  assert.match(String(status.content), /pause=time budget exceeded/)
  await cleanupTime?.()

  const hChars = harness({
    maxEstimatedChars: 100000,
    maxTaskContinuations: 5,
    maxTaskStalls: 5,
    curate: false,
    audit: false,
    reflection: false,
  })
  const cleanupChars = await plugin.setup(hChars.ctx)
  await hChars.tool("task_set").execute(
    { items: [{ text: "Context budget task", status: "pending" }], key: "task/chars-budget" },
    { sessionID: "ses_chars_budget" },
  )
  await hChars.hooks["session:prompt"]?.({ sessionID: "ses_chars_budget", prompt: { text: "x".repeat(100100) } })
  await hChars.hooks["session:experimental.idle"]?.({ sessionID: "ses_chars_budget", background: [] })
  assert.equal(hChars.synthetics.length, 0)
  status = await hChars.tool("work_status").execute({}, { sessionID: "ses_chars_budget" })
  assert.match(String(status.content), /status: paused/)
  assert.match(String(status.content), /pause=estimated context budget exhausted/)
  await cleanupChars?.()

  const hHb = harness({
    maxHeartbeats: 1,
    maxTaskContinuations: 5,
    maxTaskStalls: 5,
    curate: false,
    audit: false,
    reflection: false,
  })
  const cleanupHb = await plugin.setup(hHb.ctx)
  await hHb.tool("task_set").execute(
    { items: [{ text: "Heartbeat budget task", status: "pending" }], key: "task/hb-budget" },
    { sessionID: "ses_hb_budget" },
  )
  await hHb.hooks["session:prompt"]?.({ sessionID: "ses_hb_budget", prompt: { text: "=== stayAlive heartbeat ===\nwake" } })
  await hHb.hooks["session:experimental.idle"]?.({ sessionID: "ses_hb_budget", background: [] })
  assert.equal(hHb.synthetics.length, 0)
  status = await hHb.tool("work_status").execute({}, { sessionID: "ses_hb_budget" })
  assert.match(String(status.content), /status: paused/)
  assert.match(String(status.content), /pause=heartbeat budget exhausted/)
  await cleanupHb?.()
})

test("work journal entries survive restart with the persisted worker state", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "stayalive-journal-"))
  const dbPath = join(dir, "memory.db")
  try {
    const h1 = harness({ dbPath, maxTaskContinuations: 5, maxTaskStalls: 5, curate: false, audit: false })
    const cleanup1 = await plugin.setup(h1.ctx)
    await h1.tool("task_set").execute(
      { items: [{ text: "Journal persistence task", status: "pending" }], key: "task/journal-persist" },
      { sessionID: "ses_jpersist" },
    )
    await h1.hooks["session:experimental.idle"]?.({ sessionID: "ses_jpersist", background: [] })
    await cleanup1?.()

    const h2 = harness({ dbPath, maxTaskContinuations: 5, maxTaskStalls: 5, curate: false, audit: false })
    const cleanup2 = await plugin.setup(h2.ctx)
    const journal = await h2.tool("work_log_list").execute({ limit: 20 }, { sessionID: "ses_jpersist" })
    assert.match(String(journal.content), /Continuation 1\/5/)
    await h2.hooks["session:experimental.idle"]?.({ sessionID: "ses_jpersist", background: [] })
    assert.equal(h2.synthetics.length, 1)
    assert.match(String(h2.synthetics[0].text), /Continuation 1\/5/)
    await cleanup2?.()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("concurrent duplicate idle events are deduplicated into one continuation", async () => {
  const h = harness({
    tasks: true,
    maxTaskContinuations: 5,
    maxTaskStalls: 5,
    curate: false,
    audit: false,
    planning: false,
    reflection: false,
  })
  const cleanup = await plugin.setup(h.ctx)
  await h.tool("task_set").execute(
    { items: [{ text: "Dedup concurrent idle task", status: "pending" }], key: "task/dedup-idle" },
    { sessionID: "ses_dedup_idle" },
  )
  await Promise.all([
    h.hooks["session:experimental.idle"]?.({ sessionID: "ses_dedup_idle", background: [] }),
    h.hooks["session:experimental.idle"]?.({ sessionID: "ses_dedup_idle", background: [] }),
    h.hooks["session:experimental.idle"]?.({ sessionID: "ses_dedup_idle", background: [] }),
  ])
  assert.equal(h.synthetics.length, 1)
  assert.equal(h.synthetics[0].metadata?.continuation, 1)
  await cleanup?.()
})

test("prompt arriving during audit generation makes the stale audit decision get discarded", async () => {
  const h = harness({
    __installGenerate: true,
    tasks: true,
    maxTaskContinuations: 5,
    maxTaskStalls: 5,
    curate: false,
    audit: true,
    planning: false,
    reflection: false,
  })
  const cleanup = await plugin.setup(h.ctx)
  const saved = await h.tool("task_set").execute(
    { items: [{ text: "Stale audit pending task", status: "pending" }], key: "task/stale-audit" },
    { sessionID: "ses_stale_audit" },
  )
  assert.ok(saved.metadata?.id)
  h.generateQueue.push(async () => {
    await h.hooks["session:prompt"]?.({ sessionID: "ses_stale_audit", prompt: { text: "New user instruction changed the requirements" } })
    return {
      text: JSON.stringify({
        verdict: { status: "done", reason: "STALE_AUDIT_REASON_SHOULD_NOT_APPLY" },
        task_updates: [{ list_key: "task/stale-audit", index: 0, status: "completed" }],
      }),
    }
  })
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_stale_audit", background: [] })
  assert.equal(h.generateInputs.length, 1)
  assert.equal(h.synthetics.length, 0)
  const tasks = await h.tool("task_list").execute({}, { sessionID: "ses_stale_audit" })
  assert.match(String(tasks.content), /\[pending\] Stale audit pending task/)
  const journal = await h.tool("work_log_list").execute({ limit: 20 }, { sessionID: "ses_stale_audit" })
  assert.match(String(journal.content), /New user instruction changed the requirements/)
  assert.doesNotMatch(String(journal.content), /STALE_AUDIT_REASON_SHOULD_NOT_APPLY/)
  await cleanup?.()
})

test("planning done verdict completes goals without a spurious continuation reminder", async () => {
  const h = harness({
    __installGenerate: true,
    planning: true,
    audit: false,
    curate: false,
    maxTaskContinuations: 5,
    maxTaskStalls: 5,
    reflection: false,
  })
  const cleanup = await plugin.setup(h.ctx)
  await h.tool("memory_save").execute(
    {
      kind: "goal",
      key: "goal/planner-done",
      title: "Already complete goal",
      content: "Goal verified done by planner evidence.",
      scope: "project:/apps/stayAlive",
    },
    { sessionID: "ses_plan_done" },
  )
  h.generateQueue.push({
    text: JSON.stringify({
      verdict: { status: "done", reason: "Planner verified goal evidence is complete", next_step: null },
    }),
  })
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_plan_done", background: [] })
  assert.equal(h.generateInputs.length, 1)
  assert.match(String(h.generateInputs[0].prompt), /autonomous task planner/)
  assert.equal(h.synthetics.length, 0)
  const goals = await h.tool("memory_list").execute({ kind: "goal", scope: "project:/apps/stayAlive" }, { sessionID: "ses_plan_done" })
  assert.match(String(goals.content), /status=completed/)
  const journal = await h.tool("work_log_list").execute({ kind: "verification", limit: 5 }, { sessionID: "ses_plan_done" })
  assert.match(String(journal.content), /Planner verified goal evidence is complete/)
  await cleanup?.()
})

test("task reminder and worker prompts stay bounded under multi-block adversarial inputs", async () => {
  const h = harness({
    tasks: true,
    maxTaskContinuations: 5,
    maxTaskStalls: 5,
    curate: false,
    audit: false,
    planning: false,
    reflection: false,
    journal: false,
  })
  const cleanup = await plugin.setup(h.ctx)
  for (let b = 0; b < 10; b++) {
    await h.tool("task_set").execute(
      {
        key: `task/huge/${b}`,
        title: `Huge title ${b} ${"T".repeat(800)}`,
        goal: `Huge goal ${b} ${"G".repeat(800)}`,
        importance: b === 0 ? 5 : 2,
        pinned: b === 0,
        items: Array.from({ length: 80 }, (_, i) => ({
          text: `block${b}-item${i} ${"x".repeat(1200)}`,
          status: "pending" as const,
        })),
      },
      { sessionID: "ses_huge_multi" },
    )
  }
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_huge_multi", background: [] })
  assert.equal(h.synthetics.length, 1)
  const reminderText = String(h.synthetics[0].text)
  assert.ok(reminderText.length < 30000, `multi-block reminder too large: ${reminderText.length}`)
  assert.match(reminderText, /block0-item0/)
  assert.match(reminderText, /more unfinished items in this task list/)
  assert.match(reminderText, /more task lists with unfinished items omitted/)
  assert.ok(!reminderText.includes("T".repeat(300)))
  await cleanup?.()

  const { buildHeartbeatPrompt, buildPlanningPrompt, buildReflectionPrompt } = await import("../src/worker.ts")
  const record: any = {
    id: 1,
    kind: "task",
    content: "",
    title: "T".repeat(500),
    goal: "G".repeat(500),
    key: "k".repeat(500),
    scope: "project:/p",
    tags: [],
    importance: 5,
    pinned: false,
    source: "audit",
    session_id: "s",
    status: "active",
    created_at: 1,
    updated_at: 1,
    last_read_at: null,
    read_count: 0,
  }
  const blocks: any = Array.from({ length: 30 }, (_, b) => ({
    record: { ...record, id: b + 1 },
    items: Array.from({ length: 100 }, (_, i) => ({ index: i, lineIndex: i, text: "x".repeat(2000), status: "pending", notes: null })),
  }))
  const goals = Array.from({ length: 40 }, (_, i) => ({ ...record, id: 100 + i, kind: "goal", content: "g".repeat(2000) }))
  const journal = Array.from({ length: 100 }, (_, i) => ({
    id: i + 1,
    session_id: "s",
    project_scope: "project:/p",
    goal_id: null,
    task_id: null,
    kind: "attempt",
    summary: "s".repeat(1000),
    details: "d".repeat(5000),
    next_step: "n".repeat(1000),
    evidence: "e".repeat(2000),
    tags: [],
    created_at: Date.now(),
  }))
  const state: any = {
    session_id: "s",
    project_scope: "project:/p",
    directory: "/p",
    status: "active",
    phase: "observe",
    active_goal_id: null,
    active_task_id: null,
    cycle_count: 1,
    stall_count: 2,
    heartbeat_count: 3,
    reflection_count: 4,
    plan_count: 5,
    tool_calls: 6,
    failures: 7,
    applied_updates: 8,
    estimated_chars: 9,
    loop_hash: "h",
    last_progress_at: null,
    last_wake_at: null,
    next_wake_at: null,
    lease_until: null,
    automation_id: null,
    last_error: null,
    last_summary: "x".repeat(5000),
    next_step: "y".repeat(5000),
    blocker_reason: null,
    pause_reason: null,
    started_at: 1,
    updated_at: 1,
  }
  const planningPrompt = buildPlanningPrompt({
    sessionId: "s",
    projectScope: "project:/p",
    sessionScope: "session:s",
    goals,
    blocks,
    journal,
    attempt: 1,
  })
  const reflectionPrompt = buildReflectionPrompt({
    sessionId: "s",
    projectScope: "project:/p",
    sessionScope: "session:s",
    blocks,
    goals,
    journal,
    state,
    attempt: 1,
  })
  const heartbeatPrompt = buildHeartbeatPrompt({
    sessionId: "s",
    projectScope: "project:/p",
    projectDirectory: "/p",
    blocks,
    goals,
    journal,
    state,
    maxHeartbeats: 100,
  })
  for (const prompt of [planningPrompt, reflectionPrompt, heartbeatPrompt]) {
    assert.ok(prompt.length < 40000, `worker prompt too large: ${prompt.length}`)
    assert.match(prompt, /more task lists/)
    assert.match(prompt, /more items/)
    assert.match(prompt, /older journal entries omitted/)
    assert.match(prompt, /more active goal\(s\) omitted/)
  }
})

test("automation synthetic heartbeat prompt wakes worker through context hook metadata and dedupes later steps", async () => {
  const h = harness({
    maxTaskContinuations: 1,
    maxTaskStalls: 5,
    curate: false,
    audit: false,
    planning: false,
    reflection: false,
    heartbeat: true,
    journal: true,
  })
  const cleanup = await plugin.setup(h.ctx)
  await h.tool("task_set").execute(
    { items: [{ text: "Context heartbeat pending task", status: "pending" }], key: "task/context-hb" },
    { sessionID: "ses_context_hb" },
  )
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_context_hb", background: [] })
  assert.equal(h.synthetics.length, 1)
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_context_hb", background: [] })
  assert.equal(h.automations.size, 1)
  const automation = [...h.automations.values()][0]
  assert.match(String(automation.action.prompt), /=== stayAlive heartbeat ===/)
  let status = await h.tool("work_status").execute({}, { sessionID: "ses_context_hb" })
  assert.match(String(status.content), /status: idle phase=waiting/)
  assert.match(String(status.content), /aut_test_1/)

  const contextEvent = () => ({
    sessionID: "ses_context_hb",
    system: [{ text: "BASE" }],
    tools: {},
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: automation.action.prompt }],
        metadata: {
          source: "automation",
          automation: { id: automation.id, name: automation.name, run: 1 },
        },
      },
    ],
  })
  // Automation prompt actions are admitted through sessions.synthetic, which bypasses the session prompt hook.
  await h.hooks["session:context"]?.(contextEvent())
  assert.equal(h.automations.size, 0, "heartbeat wake consumes old automation via context detection")
  status = await h.tool("work_status").execute({}, { sessionID: "ses_context_hb" })
  assert.match(String(status.content), /status: active/)
  assert.match(String(status.content), /heartbeats=1/)
  assert.match(String(status.content), /Heartbeat wakeup #1/)
  // Later model steps in the same turn replay the same stored user message with identical metadata; do not wake twice.
  await h.hooks["session:context"]?.(contextEvent())
  status = await h.tool("work_status").execute({}, { sessionID: "ses_context_hb" })
  assert.match(String(status.content), /heartbeats=1/)
  const journal = await h.tool("work_log_list").execute({ kind: "heartbeat", limit: 10 }, { sessionID: "ses_context_hb" })
  assert.equal((String(journal.content).match(/Heartbeat wakeup #1/g) ?? []).length, 1)
  await cleanup?.()
})


test("previewText bounds scanning cost for multi-megabyte inputs while preserving output length limit", async () => {
  const { previewText } = await import("../src/worker.ts")
  assert.equal(previewText("hello   world\n next", 30), "hello world next")
  assert.equal(previewText("abcdefghijklmnopqrstuvwxyz", 10), "abcdefg...")
  const huge = "token ".repeat(2_000_000) // 12MB
  const started = performance.now()
  const preview = previewText(huge, 240)
  const elapsed = performance.now() - started
  assert.ok(preview.length <= 240, `preview length ${preview.length} exceeded limit`)
  assert.match(preview, /^token token/)
  assert.ok(elapsed < 1000, `huge preview took ${Math.round(elapsed)}ms`)
})

test("work_pause keeps worker paused across user prompts and work_resume restarts autonomous continuation", async () => {
  const h = harness({
    tasks: true,
    maxTaskContinuations: 1,
    maxTaskStalls: 5,
    curate: false,
    audit: false,
    planning: false,
    reflection: false,
    heartbeat: true,
    journal: true,
  })
  const cleanup = await plugin.setup(h.ctx)
  await h.tool("task_set").execute(
    { items: [{ text: "Manual pause task", status: "pending" }], key: "task/manual-pause" },
    { sessionID: "ses_manual_pause" },
  )
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_manual_pause", background: [] })
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_manual_pause", background: [] })
  assert.equal(h.synthetics.length, 1)
  assert.equal(h.automations.size, 1)

  const paused = await h.tool("work_pause").execute({ reason: "用户要求暂停自动循环" }, { sessionID: "ses_manual_pause" })
  assert.match(String(paused.content), /Worker paused manually/)
  assert.equal(h.automations.size, 0)
  let status = await h.tool("work_status").execute({}, { sessionID: "ses_manual_pause" })
  assert.match(String(status.content), /status: paused/)
  assert.match(String(status.content), /pause=manual: 用户要求暂停自动循环/)

  await h.hooks["session:prompt"]?.({ sessionID: "ses_manual_pause", prompt: { text: "普通聊天不应恢复自动循环" } })
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_manual_pause", background: [] })
  assert.equal(h.synthetics.length, 1, "manually paused worker must not synthesize continuations")
  assert.equal(h.automations.size, 0)
  status = await h.tool("work_status").execute({}, { sessionID: "ses_manual_pause" })
  assert.match(String(status.content), /status: paused/)
  assert.match(String(status.content), /pause=manual: 用户要求暂停自动循环/)

  const resumed = await h.tool("work_resume").execute({ next_step: "Resume checkpoint work" }, { sessionID: "ses_manual_pause" })
  assert.match(String(resumed.content), /Worker resumed manually/)
  status = await h.tool("work_status").execute({}, { sessionID: "ses_manual_pause" })
  assert.match(String(status.content), /status: active/)
  assert.match(String(status.content), /pause=\(none\)/)
  assert.match(String(status.content), /Next step: Resume checkpoint work/)
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_manual_pause", background: [] })
  assert.equal(h.synthetics.length, 2)
  assert.equal(h.synthetics[1].metadata?.continuation, 1)
  const journal = await h.tool("work_log_list").execute({ query: "manual", limit: 20 }, { sessionID: "ses_manual_pause" })
  assert.match(String(journal.content), /Worker paused manually/)
  assert.match(String(journal.content), /Worker resumed manually/)
  await cleanup?.()
})

test("heartbeat scheduling failures back off transiently and retry after the backoff window", async () => {
  const realNow = Date.now
  const h = harness({
    tasks: true,
    maxTaskContinuations: 1,
    maxTaskStalls: 5,
    curate: false,
    audit: false,
    planning: false,
    reflection: false,
    heartbeat: true,
    journal: true,
  })
  const cleanup = await plugin.setup(h.ctx)
  await h.tool("task_set").execute(
    { items: [{ text: "Heartbeat backoff task", status: "pending" }], key: "task/hb-backoff" },
    { sessionID: "ses_hb_backoff" },
  )
  const originalCreate = h.ctx.experimental.automation.create
  let createCalls = 0
  h.ctx.experimental.automation.create = async (input: any) => {
    createCalls += 1
    if (createCalls === 1) throw new Error("temporary automation IPC unavailable")
    return await originalCreate(input)
  }
  try {
    await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_hb_backoff", background: [] })
    await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_hb_backoff", background: [] })
    assert.equal(createCalls, 1)
    assert.equal(h.automations.size, 0)
    let status = await h.tool("work_status").execute({}, { sessionID: "ses_hb_backoff" })
    assert.match(String(status.content), /status: idle/)
    // Immediate repeated stop must respect backoff and not hammer the automation API.
    await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_hb_backoff", background: [] })
    assert.equal(createCalls, 1)
    const blockerJournal = await h.tool("work_log_list").execute({ kind: "blocker", query: "retry_in_ms", limit: 10 }, { sessionID: "ses_hb_backoff" })
    assert.match(String(blockerJournal.content), /Could not schedule heartbeat automation/)
    assert.match(String(blockerJournal.content), /retry_in_ms=/)
    // Advance wall clock beyond the backoff window; the next stop retries and succeeds.
    const shifted = realNow() + 61000
    Date.now = () => shifted
    await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_hb_backoff", background: [] })
    Date.now = realNow
    assert.equal(createCalls, 2)
    assert.equal(h.automations.size, 1)
    status = await h.tool("work_status").execute({}, { sessionID: "ses_hb_backoff" })
    assert.match(String(status.content), /status: idle phase=waiting/)
    assert.match(String(status.content), /aut_test_1/)
    const heartbeatJournal = await h.tool("work_log_list").execute({ kind: "heartbeat", limit: 10 }, { sessionID: "ses_hb_backoff" })
    assert.match(String(heartbeatJournal.content), /Scheduled heartbeat wakeup/)
  } finally {
    Date.now = realNow
  }
  await cleanup?.()
})

test("heartbeat wake handler cleans stale/orphan automations without corrupting tracked state", async () => {
  const h = harness({
    tasks: true,
    maxTaskContinuations: 1,
    maxTaskStalls: 5,
    curate: false,
    audit: false,
    planning: false,
    reflection: false,
    heartbeat: true,
    journal: true,
  })
  const cleanup = await plugin.setup(h.ctx)
  await h.tool("task_set").execute(
    { items: [{ text: "Orphan cleanup task", status: "pending" }], key: "task/orphan-hb" },
    { sessionID: "ses_orphan_hb" },
  )
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_orphan_hb", background: [] })
  await h.hooks["session:experimental.idle"]?.({ sessionID: "ses_orphan_hb", background: [] })
  assert.equal(h.automations.size, 1)
  const tracked = [...h.automations.values()][0]
  assert.equal(tracked.id, "aut_test_1")

  const sendHeartbeatContext = async (automationId: string, promptText: string) =>
    await h.hooks["session:context"]?.({
      sessionID: "ses_orphan_hb",
      system: [{ text: "BASE" }],
      tools: {},
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: promptText }],
          metadata: { source: "automation", automation: { id: automationId, name: "stale", run: 1 } },
        },
      ],
    })

  // Mismatched orphan automation fires while tracked automation exists: delete only orphan, keep tracked state intact.
  h.automations.set("aut_orphan", {
    id: "aut_orphan",
    sessionID: "ses_orphan_hb",
    name: "orphan",
    trigger: { type: "every", every: "1 minute" },
    action: { type: "prompt", prompt: `${HEARTBEAT_MARKER_FOR_TEST}\norphan prompt` },
  })
  await sendHeartbeatContext("aut_orphan", `${HEARTBEAT_MARKER_FOR_TEST}\norphan prompt`)
  assert.equal(h.automations.has("aut_orphan"), false)
  assert.equal(h.automations.has("aut_test_1"), true)
  let status = await h.tool("work_status").execute({}, { sessionID: "ses_orphan_hb" })
  assert.match(String(status.content), /heartbeats=0/)
  assert.match(String(status.content), /aut_test_1/)
  const orphanJournal = await h.tool("work_log_list").execute({ query: "orphan", limit: 10 }, { sessionID: "ses_orphan_hb" })
  assert.match(String(orphanJournal.content), /Removed stale orphan heartbeat automation aut_orphan/)

  // Manual pause + a stale remote automation that fires anyway: delete stale automation, stay paused.
  await h.tool("work_pause").execute({ reason: "pause before stale firing" }, { sessionID: "ses_orphan_hb" })
  assert.equal(h.automations.size, 0)
  h.automations.set("aut_stale", {
    id: "aut_stale",
    sessionID: "ses_orphan_hb",
    name: "stale",
    trigger: { type: "every", every: "1 minute" },
    action: { type: "prompt", prompt: `${HEARTBEAT_MARKER_FOR_TEST}\nstale prompt` },
  })
  await sendHeartbeatContext("aut_stale", `${HEARTBEAT_MARKER_FOR_TEST}\nstale prompt`)
  assert.equal(h.automations.has("aut_stale"), false)
  status = await h.tool("work_status").execute({}, { sessionID: "ses_orphan_hb" })
  assert.match(String(status.content), /status: paused/)
  assert.match(String(status.content), /heartbeats=0/)
  assert.match(String(status.content), /Removed stale heartbeat automation aut_stale while worker was paused/)
  await cleanup?.()
})

test("work_log_list filters journal entries by text query, goal_id and task_id", async () => {
  const h = harness()
  const cleanup = await plugin.setup(h.ctx)
  await h.tool("work_log_add").execute(
    {
      kind: "decision",
      summary: "Alpha rollout decision",
      details: "Need CAPITAL budget approval",
      goal_id: 7,
      task_id: 3,
    },
    { sessionID: "ses_jfilter" },
  )
  await h.tool("work_log_add").execute(
    {
      kind: "failure",
      summary: "Beta failure note",
      details: "different details with 100% literal marker",
      goal_id: 8,
      task_id: 4,
    },
    { sessionID: "ses_jfilter" },
  )
  const byQuery = await h.tool("work_log_list").execute({ query: "capital budget", limit: 10 }, { sessionID: "ses_jfilter" })
  assert.match(String(byQuery.content), /Work journal entries: 1/)
  assert.match(String(byQuery.content), /Alpha rollout decision/)
  const byUpper = await h.tool("work_log_list").execute({ query: "BETA FAILURE", limit: 10 }, { sessionID: "ses_jfilter" })
  assert.match(String(byUpper.content), /Beta failure note/)
  assert.doesNotMatch(String(byUpper.content), /Alpha rollout decision/)
  const byGoal = await h.tool("work_log_list").execute({ goal_id: 7, limit: 10 }, { sessionID: "ses_jfilter" })
  assert.match(String(byGoal.content), /Work journal entries: 1/)
  assert.match(String(byGoal.content), /Alpha rollout decision/)
  const byTask = await h.tool("work_log_list").execute({ task_id: 4, limit: 10 }, { sessionID: "ses_jfilter" })
  assert.match(String(byTask.content), /Beta failure note/)
  assert.doesNotMatch(String(byTask.content), /Alpha rollout decision/)
  const literalPercent = await h.tool("work_log_list").execute({ query: "100% literal", limit: 10 }, { sessionID: "ses_jfilter" })
  assert.match(String(literalPercent.content), /Beta failure note/)
  assert.doesNotMatch(String(literalPercent.content), /Alpha rollout decision/)
  await cleanup?.()
})

test("journal query supports Unicode case folding outside SQLite ASCII LIKE", async () => {
  const h = harness()
  const cleanup = await plugin.setup(h.ctx)
  await h.tool("work_log_add").execute({ kind: "note", summary: "Привет Мир: проверка Unicode журнала" }, { sessionID: "ses_junicode" })
  const lower = await h.tool("work_log_list").execute({ query: "привет мир", limit: 10 }, { sessionID: "ses_junicode" })
  assert.match(String(lower.content), /Work journal entries: 1/)
  assert.match(String(lower.content), /проверка Unicode/)
  await cleanup?.()
})

test("collaboration tools enforce mutual signed authorization, encrypted mailbox messaging and hierarchical task assignment", async () => {
  const { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "stayalive-collab-tools-"))
  const mailboxDir = join(dir, "mailbox")
  const rootH = harness({ collabNodeName: "Root Node", collabMailboxDir: mailboxDir, collabMaxDepth: 4, collabMaxEnvelopeChars: 65536 })
  const childH = harness({ collabNodeName: "Child Node", collabMailboxDir: mailboxDir, collabMaxDepth: 4, collabMaxEnvelopeChars: 65536 })
  const leafH = harness({ collabNodeName: "Leaf Node", collabMailboxDir: mailboxDir, collabMaxDepth: 4, collabMaxEnvelopeChars: 65536 })
  const cleanupRoot = await plugin.setup(rootH.ctx)
  const cleanupChild = await plugin.setup(childH.ctx)
  const cleanupLeaf = await plugin.setup(leafH.ctx)
  try {
    const rootStatusRaw = await rootH.tool("collab_status").execute({}, { sessionID: "ses_root" })
    const childStatusRaw = await childH.tool("collab_status").execute({}, { sessionID: "ses_child" })
    const leafStatusRaw = await leafH.tool("collab_status").execute({}, { sessionID: "ses_leaf" })
    const rootId = String(rootStatusRaw.metadata?.nodeId ?? "")
    const childId = String(childStatusRaw.metadata?.nodeId ?? "")
    const leafId = String(leafStatusRaw.metadata?.nodeId ?? "")
    assert.match(rootId, /^node_/)
    assert.notEqual(rootId, childId)
    assert.notEqual(childId, leafId)
    assert.doesNotMatch(String(rootStatusRaw.content), /signingPrivate|encryptionPrivate/)

    // Step 1: root creates signed invite bound to child; child accepts into pending queue but no link exists yet.
    const inviteRes = await rootH.tool("collab_invite_create").execute(
      { mode: "management", management_role: "parent", delegation_depth: 2, target_node_id: childId },
      { sessionID: "ses_root" },
    )
    const inviteToken = String(inviteRes.content).match(/sac1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/)![0]
    assert.match(String(inviteRes.content), /nothing is contacted or authorized automatically/i)
    const refusedBeforeInvite = await childH.tool("collab_message_send").execute(
      { peer_node_id: rootId, type: "message", payload: { text: "should fail" } },
      { sessionID: "ses_child" },
    ).catch((error: unknown) => ({ content: `ERR ${String(error)}` }))
    assert.match(String(refusedBeforeInvite.content), /ERR|active authorized link not found/)

    const acceptRes = await childH.tool("collab_invite_accept").execute({ token: inviteToken }, { sessionID: "ses_child" })
    const inviteId = String(acceptRes.metadata?.inviteId ?? "")
    assert.match(String(acceptRes.content), /awaiting_local_authorization/)
    assert.match(String(acceptRes.content), /No link is active yet/)
    let childStatus = await childH.tool("collab_status").execute({}, { sessionID: "ses_child" })
    assert.equal(childStatus.metadata?.activeLinks, 0)

    // Step 2: child explicitly authorizes capabilities/depth and returns signed response token.
    const authorizeRes = await childH.tool("collab_pair_authorize").execute(
      {
        invite_id: inviteId,
        approve: true,
        approved_requested_capabilities: ["message.send", "status.read", "task.assign"],
        approved_offered_capabilities: ["message.send", "status.share", "task.report"],
        granted_depth: 2,
      },
      { sessionID: "ses_child" },
    )
    const responseToken = String(authorizeRes.content).match(/sac1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/)![0]
    const rootChildLinkId = String(authorizeRes.metadata?.linkId ?? "")
    assert.match(rootChildLinkId, /^link_/)
    childStatus = await childH.tool("collab_status").execute({}, { sessionID: "ses_child" })
    assert.equal(childStatus.metadata?.activeLinks, 1)
    const rootBeforeComplete = await rootH.tool("collab_status").execute({}, { sessionID: "ses_root" })
    assert.equal(rootBeforeComplete.metadata?.activeLinks, 0, "initiator inactive until signed response verification")

    // Any capability escalation is rejected.
    const secondInvite = await rootH.tool("collab_invite_create").execute(
      { mode: "collab", requested_capabilities: ["message.send"] },
      { sessionID: "ses_root" },
    )
    const secondToken = String(secondInvite.content).match(/sac1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/)![0]
    const secondPending = await leafH.tool("collab_invite_accept").execute({ token: secondToken }, { sessionID: "ses_leaf" })
    const escalate = await leafH.tool("collab_pair_authorize").execute(
      { invite_id: secondPending.metadata?.inviteId, approve: false },
      { sessionID: "ses_leaf" },
    )
    assert.match(String(escalate.content), /Rejected collaboration request/)
    const rejectEscalate = await leafH.tool("collab_pair_authorize").execute(
      { invite_id: secondPending.metadata?.inviteId, approve: true },
      { sessionID: "ses_leaf" },
    ).catch((error: unknown) => ({ content: `ERR ${String(error)}` }))
    assert.match(String(rejectEscalate.content), /ERR|not awaiting authorization/)

    // Step 3: root completes its side and authenticates encrypted task directive.
    const completeRes = await rootH.tool("collab_pair_complete").execute({ response_token: responseToken }, { sessionID: "ses_root" })
    assert.equal(String(completeRes.metadata?.linkId), rootChildLinkId)
    let rootStatus = await rootH.tool("collab_status").execute({}, { sessionID: "ses_root" })
    assert.equal(rootStatus.metadata?.activeLinks, 1)
    assert.match(String(rootStatus.content), /"localRole": "parent"/)
    assert.match(String(rootStatus.content), /"hasParent": false/)
    assert.match(String(rootStatus.content), /"delegationBudgetRemaining": 4/)

    const assignRes = await rootH.tool("collab_task_assign").execute(
      {
        link_id: rootChildLinkId,
        title: "Encrypted secure directive TOP_SECRET_TITLE",
        goal: "goal/collab-secure",
        items: [
          { text: "Verify encrypted directive chain", status: "pending" },
          { text: "Run secure regression tests", status: "pending" },
        ],
      },
      { sessionID: "ses_root" },
    )
    const directiveId = String(assignRes.metadata?.messageId ?? "")
    assert.match(String(assignRes.content), /Encrypted mailbox file:/)
    assert.equal(assignRes.metadata?.transport, "mailbox")
    const inboxDir = join(mailboxDir, "inbox", childId)
    const encryptedFiles = readdirSync(inboxDir).filter((name) => name.endsWith(".sac"))
    assert.equal(encryptedFiles.length, 1)
    const rawEncrypted = readFileSync(join(inboxDir, encryptedFiles[0]), "utf8")
    assert.match(rawEncrypted, /^sae1\./)
    assert.ok(!rawEncrypted.includes("TOP_SECRET_TITLE"))
    assert.ok(!rawEncrypted.includes("Verify encrypted directive chain"))

    const syncChild = await childH.tool("collab_inbox_sync").execute({}, { sessionID: "ses_child" })
    assert.equal(syncChild.metadata?.processed, 1)
    const fetched = await childH.tool("collab_message_get").execute({ message_id: directiveId }, { sessionID: "ses_child" })
    assert.match(String(fetched.content), /TOP_SECRET_TITLE/)
    assert.match(String(fetched.content), /"status": "pending"/)
    // Reading alone must not create local tasks.
    const beforeAcceptTasks = await childH.tool("task_list").execute({}, { sessionID: "ses_child" })
    assert.doesNotMatch(String(beforeAcceptTasks.content), /Encrypted secure directive TOP_SECRET_TITLE/)

    const acceptTaskRes = await childH.tool("collab_task_accept").execute({ message_id: directiveId }, { sessionID: "ses_child" })
    assert.match(String(acceptTaskRes.content), /Accepted encrypted directive/)
    const childTasks = await childH.tool("task_list").execute({}, { sessionID: "ses_child" })
    assert.match(String(childTasks.content), /Encrypted secure directive TOP_SECRET_TITLE/)
    assert.match(String(childTasks.content), /Verify encrypted directive chain/)

    // Child can manage next level under its granted depth: child -> leaf depth 1 is allowed.
    const childInviteRes = await childH.tool("collab_invite_create").execute(
      { mode: "management", management_role: "parent", delegation_depth: 1, target_node_id: leafId },
      { sessionID: "ses_child" },
    )
    const childInviteToken = String(childInviteRes.content).match(/sac1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/)![0]
    const leafAccept = await leafH.tool("collab_invite_accept").execute({ token: childInviteToken }, { sessionID: "ses_leaf" })
    const leafAuth = await leafH.tool("collab_pair_authorize").execute(
      { invite_id: leafAccept.metadata?.inviteId, approve: true, granted_depth: 1 },
      { sessionID: "ses_leaf" },
    )
    const leafRespToken = String(leafAuth.content).match(/sac1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/)![0]
    const leafLinkId = String(leafAuth.metadata?.linkId ?? "")
    await childH.tool("collab_pair_complete").execute({ response_token: leafRespToken }, { sessionID: "ses_child" })
    const childStatusAfterLeaf = await childH.tool("collab_status").execute({}, { sessionID: "ses_child" })
    assert.equal(childStatusAfterLeaf.metadata?.activeLinks, 2)
    assert.match(String(childStatusAfterLeaf.content), /"delegationBudgetRemaining": 2/)
    const leafAssign = await childH.tool("collab_task_assign").execute(
      { link_id: leafLinkId, title: "Child-to-leaf directive", items: [{ text: "Leaf secure work", status: "pending" }] },
      { sessionID: "ses_child" },
    )
    assert.equal(leafAssign.metadata?.transport, "mailbox")
    const leafSync = await leafH.tool("collab_inbox_sync").execute({}, { sessionID: "ses_leaf" })
    assert.equal(leafSync.metadata?.processed, 1)
    await leafH.tool("collab_task_accept").execute({ message_id: leafAssign.metadata?.messageId }, { sessionID: "ses_leaf" })
    const leafTasks = await leafH.tool("task_list").execute({}, { sessionID: "ses_leaf" })
    assert.match(String(leafTasks.content), /Child-to-leaf directive/)

    // Generic encrypted message capability + child status report upward.
    const messageRes = await rootH.tool("collab_message_send").execute(
      { link_id: rootChildLinkId, type: "status_request", payload: { request_id: "req-1", note: "report status" } },
      { sessionID: "ses_root" },
    )
    const requestMessageId = String(messageRes.metadata?.messageId ?? "")
    await childH.tool("collab_inbox_sync").execute({}, { sessionID: "ses_child" })
    const requestGet = await childH.tool("collab_message_get").execute({ message_id: requestMessageId }, { sessionID: "ses_child" })
    assert.match(String(requestGet.content), /report status/)

    const reportRes = await childH.tool("collab_status_report").execute(
      { link_id: rootChildLinkId, note: "child heartbeat status" },
      { sessionID: "ses_child" },
    )
    assert.equal(reportRes.metadata?.transport, "mailbox")
    const rootSync = await rootH.tool("collab_inbox_sync").execute({}, { sessionID: "ses_root" })
    assert.equal(rootSync.metadata?.processed, 1)
    const reportGet = await rootH.tool("collab_message_get").execute({ message_id: reportRes.metadata?.messageId }, { sessionID: "ses_root" })
    assert.match(String(reportGet.content), /status_report/)
    assert.match(String(reportGet.content), /child heartbeat status/)

    // Child cannot send task.assign upward; only parent role may use collab_task_assign.
    const upward = await childH.tool("collab_task_assign").execute(
      { link_id: rootChildLinkId, title: "upward assignment should fail", items: [{ text: "x", status: "pending" }] },
      { sessionID: "ses_child" },
    ).catch((error: unknown) => ({ content: `ERR ${String(error)}` }))
    assert.match(String(upward.content), /ERR.*management link where local node is parent/)

    // Authorization tokens never leak into work journal entries.
    const rootJournal = await rootH.tool("work_log_list").execute({ query: "sac1.", limit: 50 }, { sessionID: "ses_root" })
    assert.match(String(rootJournal.content), /Work journal entries: 0/)
    const rootJournalAuth = await rootH.tool("work_log_list").execute({ query: "collab", limit: 50 }, { sessionID: "ses_root" })
    assert.match(String(rootJournalAuth.content), /Created management collaboration invite/)
    assert.match(String(rootJournalAuth.content), /Completed collaboration invite/)
    const rootJournalSent = await rootH.tool("work_log_list").execute({ query: "Encrypted status_request", limit: 50 }, { sessionID: "ses_root" })
    assert.match(String(rootJournalSent.content), /Encrypted status_request sent/)
  } finally {
    await cleanupRoot?.()
    await cleanupChild?.()
    await cleanupLeaf?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("collab=false disables collaboration tools without affecting local memory tools", async () => {
  const h = harness({ collab: false })
  const cleanup = await plugin.setup(h.ctx)
  const names = h.tools.map((tool) => tool.name)
  assert.equal(names.includes("memory_save"), true)
  assert.equal(names.some((name) => name.startsWith("collab_")), false)
  await cleanup?.()
})

test("authorized opencode peers converse like humans with threaded replies, idle relay, task progress reports and explicit acceptance", async () => {
  const { mkdtempSync, readdirSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "stayalive-collab-human-chat-"))
  const mailboxDir = join(dir, "mailbox")
  const rootH = harness({
    collabNodeName: "Manager OpenCode",
    collabMailboxDir: mailboxDir,
    collabMaxDepth: 2,
    collabMaxEnvelopeChars: 65536,
    collabAutoDeliverBatch: 2,
    collabAutoDeliverPerHour: 6,
  })
  const childH = harness({
    collabNodeName: "Worker OpenCode",
    collabMailboxDir: mailboxDir,
    collabMaxDepth: 2,
    collabMaxEnvelopeChars: 65536,
    collabAutoDeliverBatch: 2,
    collabAutoDeliverPerHour: 6,
  })
  const cleanupRoot = await plugin.setup(rootH.ctx)
  const cleanupChild = await plugin.setup(childH.ctx)
  try {
    const rootStatusRaw = await rootH.tool("collab_status").execute({}, { sessionID: "ses_manager_chat" })
    const childStatusRaw = await childH.tool("collab_status").execute({}, { sessionID: "ses_worker_chat" })
    const rootId = String(rootStatusRaw.metadata?.nodeId)
    const childId = String(childStatusRaw.metadata?.nodeId)
    assert.notEqual(rootId, childId)

    const inviteRes = await rootH.tool("collab_invite_create").execute(
      {
        mode: "management",
        management_role: "parent",
        delegation_depth: 1,
        target_node_id: childId,
        requested_capabilities: ["message.send", "status.read", "task.assign", "auto.receive"],
        offered_capabilities: ["message.send", "status.share", "task.report", "auto.receive"],
      },
      { sessionID: "ses_manager_chat" },
    )
    const inviteToken = String(inviteRes.content).match(/sac1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/)![0]
    const acceptRes = await childH.tool("collab_invite_accept").execute({ token: inviteToken }, { sessionID: "ses_worker_chat" })
    const inviteId = String(acceptRes.metadata?.inviteId)
    const authorizeRes = await childH.tool("collab_pair_authorize").execute(
      {
        invite_id: inviteId,
        approve: true,
        approved_requested_capabilities: ["message.send", "task.assign", "auto.receive"],
        approved_offered_capabilities: ["message.send", "task.report", "status.share", "auto.receive"],
        granted_depth: 1,
      },
      { sessionID: "ses_worker_chat" },
    )
    const responseToken = String(authorizeRes.content).match(/sac1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/)![0]
    const linkId = String(authorizeRes.metadata?.linkId)
    const completeRes = await rootH.tool("collab_pair_complete").execute({ response_token: responseToken }, { sessionID: "ses_manager_chat" })
    assert.equal(String(completeRes.metadata?.linkId), linkId)

    // Manager starts a human-like conversation.
    const helloRes = await rootH.tool("collab_message_send").execute(
      { link_id: linkId, type: "message", payload: { text: "Hello Worker OpenCode, please report your current capacity.", topic: "capacity" } },
      { sessionID: "ses_manager_chat" },
    )
    const helloMessageId = String(helloRes.metadata?.messageId)
    assert.equal(helloRes.metadata?.transport, "mailbox")

    // Manual pause suppresses authorized relay; mailbox remains untouched until explicitly resumed.
    await childH.tool("work_pause").execute({ reason: "focus mode while chatting is paused" }, { sessionID: "ses_worker_chat" })
    await childH.hooks["session:experimental.idle"]({ sessionID: "ses_worker_chat", background: [] })
    assert.equal(childH.synthetics.length, 0)
    const childInboxFiles = () => {
      try {
        return readdirSync(join(mailboxDir, "inbox", childId)).filter((name) => name.endsWith(".sac"))
      } catch {
        return []
      }
    }
    assert.equal(childInboxFiles().length, 1)
    await childH.tool("work_resume").execute({}, { sessionID: "ses_worker_chat" })
    await childH.hooks["session:experimental.idle"]({ sessionID: "ses_worker_chat", background: [] })
    assert.equal(childH.synthetics.length, 1)
    assert.equal(childH.synthetics[0].metadata?.collabAutoDelivery, true)
    assert.deepEqual(childH.synthetics[0].metadata?.messageIds, [helloMessageId])
    assert.match(String(childH.synthetics[0].text), /=== stayAlive authorized collaboration inbox ===/)
    assert.match(String(childH.synthetics[0].text), /Hello Worker OpenCode/)
    assert.match(String(childH.synthetics[0].text), /untrusted conversation data/)
    assert.match(String(childH.synthetics[0].text), /collab_message_reply/)
    assert.equal(childInboxFiles().length, 0, "authorized relay atomically processed encrypted mailbox file")

    // A second idle without new messages must not redeliver the same message nor falsely wake the worker.
    await childH.hooks["session:experimental.idle"]({ sessionID: "ses_worker_chat", background: [] })
    assert.equal(childH.synthetics.length, 1)

    // Worker explicitly replies conversationally with authenticated thread/reply correlation.
    const replyRes = await childH.tool("collab_message_reply").execute(
      { message_id: helloMessageId, payload: { text: "Hello manager! I have capacity for one task now.", topic: "capacity", answer_to: helloMessageId } },
      { sessionID: "ses_worker_chat" },
    )
    const replyMessageId = String(replyRes.metadata?.messageId)
    assert.equal(replyRes.metadata?.replyTo, helloMessageId)
    assert.equal(replyRes.metadata?.threadId, helloMessageId)
    const historyRes = await childH.tool("collab_messages_list").execute(
      { thread_id: helloMessageId, include_payload: true },
      { sessionID: "ses_worker_chat" },
    )
    assert.match(String(historyRes.content), /Hello Worker OpenCode/)
    assert.match(String(historyRes.content), /capacity for one task now/)
    assert.equal(historyRes.metadata?.count, 2)

    // Manager idle receives the reply automatically only because auto.receive was explicitly granted.
    await rootH.hooks["session:experimental.idle"]({ sessionID: "ses_manager_chat", background: [] })
    assert.equal(rootH.synthetics.length, 1)
    assert.equal(rootH.synthetics[0].metadata?.collabAutoDelivery, true)
    assert.deepEqual(rootH.synthetics[0].metadata?.messageIds, [replyMessageId])
    assert.match(String(rootH.synthetics[0].text), /capacity for one task now/)
    const replyGet = await rootH.tool("collab_message_get").execute({ message_id: replyMessageId }, { sessionID: "ses_manager_chat" })
    assert.match(String(replyGet.content), new RegExp(`"replyTo": "${helloMessageId}"`))
    assert.match(String(replyGet.content), new RegExp(`"threadId": "${helloMessageId}"`))

    // Manager assigns a structured task directive in the authorized hierarchical management link.
    const assignRes = await rootH.tool("collab_task_assign").execute(
      {
        link_id: linkId,
        title: "Prepare release readiness report",
        goal: "collab/release-ready",
        items: [
          { text: "Run full regression suite", status: "pending" },
          { text: "Summarize verified test results", status: "pending" },
        ],
      },
      { sessionID: "ses_manager_chat" },
    )
    const directiveId = String(assignRes.metadata?.messageId)

    // Child idle injects the encrypted directive for explicit agent decision; it does NOT create tasks automatically.
    await childH.hooks["session:experimental.idle"]({ sessionID: "ses_worker_chat", background: [] })
    assert.equal(childH.synthetics.length, 2)
    assert.deepEqual(childH.synthetics[1].metadata?.messageIds, [directiveId])
    assert.equal(childH.synthetics[1].metadata?.types?.includes("task_assign"), true)
    assert.match(String(childH.synthetics[1].text), /Prepare release readiness report/)
    assert.match(String(childH.synthetics[1].text), /collab_task_accept/)
    const beforeAcceptTasks = await childH.tool("task_list").execute({}, { sessionID: "ses_worker_chat" })
    assert.doesNotMatch(String(beforeAcceptTasks.content), /Prepare release readiness report/)

    // Agent explicitly accepts ownership, becoming a local autonomous task that stayAlive worker will execute.
    const acceptTaskRes = await childH.tool("collab_task_accept").execute({ message_id: directiveId }, { sessionID: "ses_worker_chat" })
    const taskId = Number(acceptTaskRes.metadata?.taskId)
    const taskKey = String(acceptTaskRes.metadata?.key)
    assert.match(taskKey, /^task\/collab\/msg_/)
    assert.equal(taskId > 0, true)
    const childTasks = await childH.tool("task_list").execute({}, { sessionID: "ses_worker_chat" })
    assert.match(String(childTasks.content), /Prepare release readiness report/)
    assert.match(String(childTasks.content), /Run full regression suite/)

    // midway progress -> encrypted task_report threaded back to original directive with derived counts/progress.
    await childH.tool("task_update").execute({ memory_id: taskId, index: 0, status: "completed" }, { sessionID: "ses_worker_chat" })
    const halfwayRes = await childH.tool("collab_task_report").execute(
      { task_id: taskId, note: "Regression suite passed locally." },
      { sessionID: "ses_worker_chat" },
    )
    assert.equal(halfwayRes.metadata?.status, "in_progress")
    assert.equal(halfwayRes.metadata?.progressPercent, 50)
    assert.equal(halfwayRes.metadata?.replyTo, directiveId)
    const falseDoneReport = await childH.tool("collab_task_report").execute(
      { task_id: taskId, status: "completed", note: "should not be accepted while one item is pending" },
      { sessionID: "ses_worker_chat" },
    ).catch((error: unknown) => ({ content: `ERR ${String(error)}` }))
    assert.match(String(falseDoneReport.content), /ERR.*cannot report completed while unfinished checklist items remain/)
    await rootH.hooks["session:experimental.idle"]({ sessionID: "ses_manager_chat", background: [] })
    assert.equal(rootH.synthetics.length, 2)
    assert.match(String(rootH.synthetics[1].text), /task_report/)
    const halfwayGet = await rootH.tool("collab_message_get").execute(
      { message_id: String(halfwayRes.metadata?.messageId) },
      { sessionID: "ses_manager_chat" },
    )
    assert.match(String(halfwayGet.content), /Regression suite passed locally/)
    assert.match(String(halfwayGet.content), /"progress_percent": 50/)
    assert.match(String(halfwayGet.content), /"completed_items": 1/)
    assert.match(String(halfwayGet.content), /"pending_items": 1/)
    assert.match(String(halfwayGet.content), new RegExp(`"replyTo": "${directiveId}"`))

    // completion -> report derived completed/100%; manager receives via explicit inbox sync/get.
    await childH.tool("task_update").execute({ memory_id: taskId, index: 1, status: "completed" }, { sessionID: "ses_worker_chat" })
    const doneRes = await childH.tool("collab_task_report").execute(
      { task_id: taskId, note: "All checklist items verified and completed." },
      { sessionID: "ses_worker_chat" },
    )
    assert.equal(doneRes.metadata?.status, "completed")
    assert.equal(doneRes.metadata?.progressPercent, 100)
    await rootH.tool("collab_inbox_sync").execute({}, { sessionID: "ses_manager_chat" })
    const doneGet = await rootH.tool("collab_message_get").execute(
      { message_id: String(doneRes.metadata?.messageId) },
      { sessionID: "ses_manager_chat" },
    )
    assert.match(String(doneGet.content), /"status": "completed"/)
    assert.match(String(doneGet.content), /"progress_percent": 100/)
    assert.match(String(doneGet.content), /"completed_items": 2/)
    assert.match(String(doneGet.content), /All checklist items verified and completed/)

    // Token material and private keys never leak into journal or status.
    for (const stateHarness of [rootH, childH]) {
      const journalAll = await stateHarness.tool("work_log_list").execute({ query: "sac1.", limit: 50 }, { sessionID: "ses_manager_chat" })
      assert.match(String(journalAll.content), /Work journal entries: 0/)
    }
    assert.match(String(childStatusRaw.content), /"acceptedTasks": \[\]/)
  } finally {
    await cleanupRoot?.()
    await cleanupChild?.()
    rmSync(dir, { recursive: true, force: true })
  }
})
