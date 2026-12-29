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
  const tool = (name: string): FakeTool => {
    const found = tools.find((item) => item.name === name)
    assert.ok(found, `missing tool ${name}`)
    return found!
  }
  return { ctx, tools, hooks, commands, prompts, synthetics, storageMap, skills, tool }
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

  const stepEvent: any = { sessionID: "ses_test", first: true, messages: [] }
  await h.hooks["session:experimental.step"](stepEvent)
  assert.equal(stepEvent.messages.length, 1)
  const repeatStep: any = { sessionID: "ses_test", first: true, messages: [] }
  await h.hooks["session:experimental.step"](repeatStep)
  assert.equal(repeatStep.messages.length, 0)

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
