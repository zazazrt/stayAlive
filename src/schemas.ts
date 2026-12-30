export type JsonSchema = Record<string, unknown>

const kindSchema: JsonSchema = {
  type: "string",
  enum: [
    "requirement",
    "preference",
    "important_info",
    "key_memory",
    "skill",
    "task",
    "goal",
    "fact",
    "decision",
    "note",
  ],
  description:
    "Category stored in its own human-readable SQLite table: requirement (standing rules and constraints, requirements table), preference (user/team style, preferences table), important_info (durable facts, important_info table), key_memory (decisions and key memories, key_memories table), skill (how-to/SOP, skills table), task (checklist work items, task_lists/task_items tables), goal (objective to achieve, goals table). Legacy aliases fact→important_info, decision/note→key_memory.",
}

const extraFields = (): Record<string, JsonSchema> => ({
  title: { anyOf: [{ type: "string" }, { type: "null" }], description: "Optional short human title (used by requirements, skills, goals, task lists)." },
  status: {
    anyOf: [{ type: "string" }, { type: "null" }],
    description:
      "Kind-specific status: requirement active|in_progress|fulfilled|superseded|cancelled; task list active|paused|completed|archived|cancelled; goal active|paused|completed|cancelled.",
  },
  category: { anyOf: [{ type: "string" }, { type: "null" }], description: "Optional category label for preferences/key memories." },
  description: { anyOf: [{ type: "string" }, { type: "null" }], description: "Optional longer description; required-ish for skills." },
  goal: { anyOf: [{ type: "string" }, { type: "null" }], description: "Task list goal/objective." },
  topic: { anyOf: [{ type: "string" }, { type: "null" }], description: "Optional topic label for important_info." },
  trigger: { anyOf: [{ type: "string" }, { type: "null" }], description: "When a skill should be invoked." },
})

export const MemorySaveInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["content"],
  properties: {
    content: {
      type: "string",
      minLength: 1,
      description:
        "The memory text. Write it self-contained: future sessions cannot see this conversation, so include names, paths, commands and reasons needed to act on it.",
    },
    key: {
      anyOf: [{ type: "string" }, { type: "null" }],
      description:
        "Stable unique identifier for updating instead of duplicating (for example 'user/prefers-chinese', 'project/build-cmd'). Passing an existing key replaces that memory.",
    },
    kind: kindSchema,
    tags: {
      type: "array",
      items: { type: "string" },
      description: "Lowercase keywords for lookup, such as 'testing', 'style', 'deploy'.",
    },
    scope: {
      type: "string",
      description:
        "Where the memory applies: 'global' (all projects), 'project' or 'project:<name>' (current project), or 'session' or 'session:<sessionID>' (current session only). General memories default to the current project scope; use 'global' for cross-project knowledge.",
    },
    importance: {
      type: "integer",
      minimum: 1,
      maximum: 5,
      description: "Priority from 1 (low) to 5 (critical). Defaults to 3.",
    },
    pinned: {
      type: "boolean",
      description: "Pinned memories are always injected into session context. Use sparingly for standing rules.",
    },
    ...extraFields(),
  },
}

export const MemoryListInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    query: {
      type: "string",
      description: "Case-insensitive substring search over content, key and tags.",
    },
    kind: kindSchema,
    tag: { type: "string", description: "Only memories carrying this tag." },
    scope: { type: "string", description: "Only memories with exactly this scope." },
    pinned: { type: "boolean", description: "Only pinned or only unpinned memories." },
    include_content: {
      type: "boolean",
      description: "Include full content in the result. Defaults to true.",
    },
    limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum records to return. Defaults to 20." },
    max_chars: {
      type: "integer",
      minimum: 200,
      maximum: 60000,
      description: "Soft cap on total characters of listed content. Defaults to 8000.",
    },
  },
}

export const MemoryUpdateInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id"],
  properties: {
    id: { type: "integer", minimum: 1 },
    key: {
      anyOf: [{ type: "string" }, { type: "null" }],
      description: "New stable key; pass null to remove the key.",
    },
    content: { type: "string", minLength: 1 },
    kind: kindSchema,
    tags: { type: "array", items: { type: "string" }, description: "Replaces the existing tag list." },
    scope: { type: "string" },
    importance: { type: "integer", minimum: 1, maximum: 5 },
    pinned: { type: "boolean" },
    touch: { type: "boolean", description: "Also mark the memory as read when updating." },
    ...extraFields(),
  },
}

export const MemoryDeleteInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    id: { type: "integer", minimum: 1 },
    key: { type: "string" },
  },
}

export const MemoryReadInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    id: { type: "integer", minimum: 1 },
    key: { type: "string" },
    query: {
      type: "string",
      description:
        "When no id/key is given, return memories matching this text query (same as memory_list with query).",
    },
    kind: kindSchema,
    scope: { type: "string" },
    limit: { type: "integer", minimum: 1, maximum: 100 },
  },
}

export const MemoryStatsInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {},
}

const taskStatusSchema: JsonSchema = {
  type: "string",
  enum: ["pending", "in_progress", "completed", "cancelled"],
  description: "Task status: pending (todo), in_progress, completed (done), cancelled.",
}

const taskItemSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["text"],
  properties: {
    text: { type: "string", minLength: 1, description: "Task item description." },
    status: taskStatusSchema,
  },
}

export const TaskListInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    memory_id: {
      type: "integer",
      minimum: 1,
      description: "Only show items from this task memory id.",
    },
    scope: {
      type: "string",
      description:
        "Only task memories with exactly this scope. Without it, includes global, current project and current session task lists.",
    },
    include_completed: {
      type: "boolean",
      description: "Also show completed and cancelled items. Defaults to true.",
    },
  },
}

export const TaskSetInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["items"],
  properties: {
    items: {
      type: "array",
      items: taskItemSchema,
      description: "Complete ordered task list for this memory; replaces existing items.",
    },
    title: {
      anyOf: [{ type: "string" }, { type: "null" }],
      description: "Human title of the task list stored in task_lists.title.",
    },
    goal: {
      anyOf: [{ type: "string" }, { type: "null" }],
      description: "Goal/objective this task checklist serves.",
    },
    description: {
      anyOf: [{ type: "string" }, { type: "null" }],
      description: "Optional longer description of the task list.",
    },
    memory_id: {
      type: "integer",
      minimum: 1,
      description: "Existing task memory id to rewrite.",
    },
    key: {
      type: "string",
      description:
        "Stable task-list key (for example 'task/release-v2'). When neither memory_id nor key exists, creates a new task memory under this key.",
    },
    scope: {
      type: "string",
      description:
        "Scope for a newly created list: 'global', 'project', or 'session'. Defaults to 'session:<current session>' when omitted for tasks.",
    },
    importance: { type: "integer", minimum: 1, maximum: 5 },
    pinned: {
      type: "boolean",
      description: "Pin the task list into every session context.",
    },
  },
}

export const TaskAddInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["items"],
  properties: {
    items: {
      type: "array",
      items: taskItemSchema,
      description: "Items to append to an existing task list.",
    },
    title: {
      anyOf: [{ type: "string" }, { type: "null" }],
      description: "Human title of the task list when creating/updating.",
    },
    goal: {
      anyOf: [{ type: "string" }, { type: "null" }],
      description: "Goal/objective this task checklist serves when creating/updating.",
    },
    description: {
      anyOf: [{ type: "string" }, { type: "null" }],
      description: "Optional longer description when creating/updating.",
    },
    memory_id: { type: "integer", minimum: 1, description: "Task memory id to append to." },
    key: {
      type: "string",
      description:
        "Task memory key to append to; creates a new task memory when no memory with this key exists.",
    },
    scope: {
      type: "string",
      description:
        "Scope used when creating a new task memory ('global', 'project', or 'session'). Defaults to current session scope.",
    },
    importance: { type: "integer", minimum: 1, maximum: 5 },
    pinned: { type: "boolean" },
  },
}

export const TaskUpdateInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["memory_id", "index"],
  properties: {
    memory_id: { type: "integer", minimum: 1, description: "Task memory id." },
    index: {
      type: "integer",
      minimum: 0,
      description: "Zero-based item index as shown by task_list.",
    },
    status: taskStatusSchema,
    text: { type: "string", minLength: 1, description: "Replacement item text." },
  },
}

const journalKindSchema: JsonSchema = {
  type: "string",
  enum: [
    "progress",
    "decision",
    "attempt",
    "failure",
    "reflection",
    "verification",
    "handoff",
    "plan",
    "blocker",
    "note",
  ],
  description: "Work-log category: progress update, decision, attempted approach, failure with cause, reflection/replan, verification evidence, handoff note, plan change, blocker or general note.",
}

export const WorkLogAddInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "summary"],
  properties: {
    kind: journalKindSchema,
    summary: { type: "string", minLength: 1, description: "Short human-readable summary of what happened or what was learned." },
    details: { type: "string", description: "Optional longer details: commands tried, outputs, reasoning, files touched." },
    next_step: { type: "string", description: "Optional concrete next step or handoff instruction for the next work cycle." },
    evidence: { type: "string", description: "Optional verifiable evidence such as test output, command exit status, file path or commit hash." },
    tags: { type: "array", items: { type: "string" }, description: "Optional lowercase keywords." },
    goal_id: { type: "integer", minimum: 1, description: "Optional related goal memory id." },
    task_id: { type: "integer", minimum: 1, description: "Optional related task list memory id." },
  },
}

const journalQueryKindSchema: JsonSchema = {
  type: "string",
  enum: [
    "progress",
    "decision",
    "attempt",
    "failure",
    "reflection",
    "verification",
    "handoff",
    "plan",
    "blocker",
    "note",
    "prompt",
    "heartbeat",
    "budget",
  ],
  description: "Filter by journal kind, including internal lifecycle kinds prompt/heartbeat/budget.",
}

export const WorkLogListInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    kind: journalQueryKindSchema,
    limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum entries to return. Defaults to 20." },
    since_ms: { type: "integer", minimum: 0, description: "Only entries created at or after this epoch millisecond timestamp." },
    query: { type: "string", description: "Case-insensitive substring search across summary, details, evidence and next_step." },
    goal_id: { type: "integer", minimum: 1, description: "Only entries linked to this goal memory id." },
    task_id: { type: "integer", minimum: 1, description: "Only entries linked to this task-list memory id." },
  },
}

export const WorkStatusInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {},
}

export const WorkPauseInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    reason: { type: "string", maxLength: 500, description: "Optional human reason shown in worker pause_reason and journal." },
  },
}

export const WorkResumeInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    next_step: { type: "string", maxLength: 500, description: "Optional replacement concrete next step for the resumed autonomous run." },
  },
}
