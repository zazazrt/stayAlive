import assert from "node:assert/strict"
import test from "node:test"
import pluginModule from "../src/index.ts"
const plugin = pluginModule as unknown as { id: string; setup: (ctx: any) => Promise<(() => void) | void> }

interface FakeTool {
  name: string
  description: string
  execute: (input: unknown, context: { sessionID: string }) => Promise<{ content?: unknown }>
}

function harness() {
  const tools: FakeTool[] = []
  const hooks: Record<string, (event: any) => void | Promise<void>> = {}
  const commands: { name: string; execute: (input: { sessionID: string }) => Promise<void> }[] = []
  const prompts: unknown[] = []
  const skills = new Map<string, unknown>()
  const ctx: any = {
    options: { dbPath: ":memory:" },
    location: { directory: "/apps/stayAlive" },
    storage: { async set() {}, async get() {}, async remove() {}, async scan() {} },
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
    },
  }
  const tool = (name: string): FakeTool => {
    const found = tools.find((item) => item.name === name)
    assert.ok(found, `missing tool ${name}`)
    return found!
  }
  return { ctx, tools, hooks, commands, prompts, skills, tool }
}

test("plugin registers tools, command and injects memories into context", async () => {
  assert.equal(plugin.id, "stayAlive")
  const h = harness()
  const cleanup = await plugin.setup(h.ctx)
  assert.equal(typeof cleanup, "function")
  assert.deepEqual(
    h.tools.map((tool) => tool.name),
    ["memory_save", "memory_list", "memory_read", "memory_update", "memory_delete", "memory_stats"],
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
