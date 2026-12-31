import assert from "node:assert/strict"
import test from "node:test"
import { readConfig } from "../src/index.ts"

const DEFAULTS = {
  dbPath: undefined,
  inject: true,
  maxInjectChars: 6000,
  maxInjectPerMemory: 1200,
  maxInjectRecords: 30,
  autoRelevantLimit: 8,
  skills: true,
  tasks: true,
  maxTaskContinuations: 10,
  maxTaskStalls: 3,
  curate: true,
  audit: true,
  curateTimeoutMs: 120000,
  maxCuratedUpdates: 30,
  planning: true,
  maxPlans: 50,
  reflection: true,
  maxReflections: 50,
  evidenceProgress: true,
  journal: true,
  maxJournalEntries: 500,
  heartbeat: true,
  heartbeatIntervalMs: 900000,
  maxHeartbeats: 1000,
  maxConsecutiveFailures: 20,
  maxRunMs: 604800000,
  maxEstimatedChars: 50000000,
  collab: true,
  collabNodeName: undefined,
  collabMailboxDir: undefined,
  collabMaxDepth: 5,
  collabMaxMessages: 200,
  collabMaxLinks: 100,
  collabInviteTtlMs: 86400000,
  collabMaxEnvelopeChars: 131072,
  collabAutoDeliver: true,
  collabAutoDeliverBatch: 3,
  collabAutoDeliverPerHour: 60,
}

test("readConfig returns all defaults for empty options", () => {
  assert.deepEqual(readConfig({}), DEFAULTS)
})

test("readConfig parses numeric strings", () => {
  const config = readConfig({
    maxInjectChars: "8000",
    maxInjectPerMemory: " 1500 ",
    maxInjectRecords: "45",
    autoRelevantLimit: "12",
    maxTaskContinuations: "7",
    maxTaskStalls: "5",
    curateTimeoutMs: "90000",
    maxCuratedUpdates: "15",
  })
  assert.equal(config.maxInjectChars, 8000)
  assert.equal(config.maxInjectPerMemory, 1500)
  assert.equal(config.maxInjectRecords, 45)
  assert.equal(config.autoRelevantLimit, 12)
  assert.equal(config.maxTaskContinuations, 7)
  assert.equal(config.maxTaskStalls, 5)
  assert.equal(config.curateTimeoutMs, 90000)
  assert.equal(config.maxCuratedUpdates, 15)
})

test("readConfig clamps out-of-range numbers", () => {
  const low = readConfig({
    maxInjectChars: 1,
    maxInjectPerMemory: -5,
    maxInjectRecords: 0,
    autoRelevantLimit: -1,
    maxTaskContinuations: -10,
    maxTaskStalls: 0,
    curateTimeoutMs: 1,
    maxCuratedUpdates: 0,
  })
  assert.equal(low.maxInjectChars, 500)
  assert.equal(low.maxInjectPerMemory, 100)
  assert.equal(low.maxInjectRecords, 1)
  assert.equal(low.autoRelevantLimit, 0)
  assert.equal(low.maxTaskContinuations, 0)
  assert.equal(low.maxTaskStalls, 1)
  assert.equal(low.curateTimeoutMs, 50)
  assert.equal(low.maxCuratedUpdates, 1)

  const high = readConfig({
    maxInjectChars: 999999,
    maxInjectPerMemory: 999999,
    maxInjectRecords: 999999,
    autoRelevantLimit: 999999,
    maxTaskContinuations: 999999,
    maxTaskStalls: 999999,
    curateTimeoutMs: 999999999,
    maxCuratedUpdates: 999999,
  })
  assert.equal(high.maxInjectChars, 40000)
  assert.equal(high.maxInjectPerMemory, 10000)
  assert.equal(high.maxInjectRecords, 200)
  assert.equal(high.autoRelevantLimit, 50)
  assert.equal(high.maxTaskContinuations, 100)
  assert.equal(high.maxTaskStalls, 20)
  assert.equal(high.curateTimeoutMs, 600000)
  assert.equal(high.maxCuratedUpdates, 100)
})

test("readConfig rounds fractional numbers", () => {
  const config = readConfig({
    maxInjectChars: 1234.6,
    maxInjectPerMemory: "1234.4",
    maxInjectRecords: 5.5,
    autoRelevantLimit: "2.5",
    maxTaskContinuations: 9.9,
    maxTaskStalls: 2.4,
    curateTimeoutMs: 1000.5,
    maxCuratedUpdates: 7.49,
  })
  assert.equal(config.maxInjectChars, 1235)
  assert.equal(config.maxInjectPerMemory, 1234)
  assert.equal(config.maxInjectRecords, 6)
  assert.equal(config.autoRelevantLimit, 3)
  assert.equal(config.maxTaskContinuations, 10)
  assert.equal(config.maxTaskStalls, 2)
  assert.equal(config.curateTimeoutMs, 1001)
  assert.equal(config.maxCuratedUpdates, 7)
})

test("readConfig falls back to defaults for NaN and non-numeric values", () => {
  const config = readConfig({
    maxInjectChars: NaN,
    maxInjectPerMemory: Infinity,
    maxInjectRecords: "abc",
    autoRelevantLimit: "",
    maxTaskContinuations: "   ",
    maxTaskStalls: null,
    curateTimeoutMs: {},
    maxCuratedUpdates: undefined,
  })
  assert.equal(config.maxInjectChars, DEFAULTS.maxInjectChars)
  assert.equal(config.maxInjectPerMemory, DEFAULTS.maxInjectPerMemory)
  assert.equal(config.maxInjectRecords, DEFAULTS.maxInjectRecords)
  assert.equal(config.autoRelevantLimit, DEFAULTS.autoRelevantLimit)
  assert.equal(config.maxTaskContinuations, DEFAULTS.maxTaskContinuations)
  assert.equal(config.maxTaskStalls, DEFAULTS.maxTaskStalls)
  assert.equal(config.curateTimeoutMs, DEFAULTS.curateTimeoutMs)
  assert.equal(config.maxCuratedUpdates, DEFAULTS.maxCuratedUpdates)
})

test("readConfig parses boolean values", () => {
  assert.equal(readConfig({ inject: false }).inject, false)
  assert.equal(readConfig({ inject: true }).inject, true)
  for (const truthy of ["1", "true", "TRUE", "True", "yes", "YES", "on", "On", " true ", "\tYES\n"]) {
    assert.equal(readConfig({ audit: truthy }).audit, true, `expected ${JSON.stringify(truthy)} -> true`)
  }
  for (const falsy of ["0", "false", "FALSE", "False", "no", "NO", "off", "OFF", " false ", "\tNo\n"]) {
    assert.equal(readConfig({ audit: falsy }).audit, false, `expected ${JSON.stringify(falsy)} -> false`)
  }
})

test("readConfig falls back to defaults for invalid boolean values", () => {
  for (const invalid of ["maybe", "", "2", 1, 0, null, undefined, {}, []]) {
    const config = readConfig({
      inject: invalid,
      skills: invalid,
      tasks: invalid,
      curate: invalid,
      audit: invalid,
    })
    assert.equal(config.inject, true)
    assert.equal(config.skills, true)
    assert.equal(config.tasks, true)
    assert.equal(config.curate, true)
    assert.equal(config.audit, true)
  }
})

test("readConfig resolves dbPath and database alias", () => {
  assert.equal(readConfig({ dbPath: "/a/b.sqlite", database: "/c/d.sqlite" }).dbPath, "/a/b.sqlite")
  assert.equal(readConfig({ database: "/c/d.sqlite" }).dbPath, "/c/d.sqlite")
  assert.equal(readConfig({ dbPath: "", database: "/c/d.sqlite" }).dbPath, "/c/d.sqlite")
  assert.equal(readConfig({ dbPath: "   ", database: "/c/d.sqlite" }).dbPath, "/c/d.sqlite")
  assert.equal(readConfig({ dbPath: "", database: "" }).dbPath, undefined)
  assert.equal(readConfig({}).dbPath, undefined)
  assert.equal(readConfig({ dbPath: "  /a/b.sqlite  " }).dbPath, "/a/b.sqlite")
  assert.equal(readConfig({ database: "  /c/d.sqlite  " }).dbPath, "/c/d.sqlite")
})

test("readConfig curate overrides autoCurate only when explicitly defined", () => {
  assert.equal(readConfig({ curate: false, autoCurate: true }).curate, false)
  assert.equal(readConfig({ curate: false }).curate, false)
  assert.equal(readConfig({ curate: true, autoCurate: false }).curate, true)
  assert.equal(readConfig({ autoCurate: false }).curate, false)
  assert.equal(readConfig({ autoCurate: true }).curate, true)
  assert.equal(readConfig({}).curate, true)
})
