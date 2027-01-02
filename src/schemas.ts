import { COLLAB_CAPABILITY_CATALOG, COLLAB_MESSAGE_TYPES } from "./collab.ts"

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
  title: { anyOf: [{ type: "string", maxLength: 1000 }, { type: "null" }], description: "Optional short human title (used by requirements, skills, goals, task lists)." },
  status: {
    anyOf: [{ type: "string" }, { type: "null" }],
    description:
      "Kind-specific status: requirement active|in_progress|fulfilled|superseded|cancelled; task list active|paused|completed|archived|cancelled; goal active|paused|completed|cancelled.",
  },
  category: { anyOf: [{ type: "string", maxLength: 200 }, { type: "null" }], description: "Optional category label for preferences/key memories." },
  description: { anyOf: [{ type: "string", maxLength: 20000 }, { type: "null" }], description: "Optional longer description; required-ish for skills." },
  goal: { anyOf: [{ type: "string", maxLength: 4000 }, { type: "null" }], description: "Task list goal/objective." },
  topic: { anyOf: [{ type: "string", maxLength: 200 }, { type: "null" }], description: "Optional topic label for important_info." },
  trigger: { anyOf: [{ type: "string", maxLength: 500 }, { type: "null" }], description: "When a skill should be invoked." },
})

export const MemorySaveInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["content"],
  properties: {
    content: {
      type: "string",
      minLength: 1,
      maxLength: 200000,
      description:
        "The memory text. Write it self-contained: future sessions cannot see this conversation, so include names, paths, commands and reasons needed to act on it.",
    },
    key: {
      anyOf: [{ type: "string", maxLength: 512 }, { type: "null" }],
      description:
        "Stable unique identifier for updating instead of duplicating (for example 'user/prefers-chinese', 'project/build-cmd'). Passing an existing key replaces that memory.",
    },
    kind: kindSchema,
    tags: {
      type: "array",
      maxItems: 64,
      items: { type: "string", maxLength: 64 },
      description: "Lowercase keywords for lookup, such as 'testing', 'style', 'deploy'.",
    },
    scope: {
      type: "string",
      maxLength: 512,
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
      maxLength: 512,
      description: "Case-insensitive substring search over content, key and tags.",
    },
    kind: kindSchema,
    tag: { type: "string", maxLength: 128, description: "Only memories carrying this tag." },
    scope: { type: "string", maxLength: 512, description: "Only memories with exactly this scope." },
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
      anyOf: [{ type: "string", maxLength: 512 }, { type: "null" }],
      description: "New stable key; pass null to remove the key.",
    },
    content: { type: "string", minLength: 1, maxLength: 200000 },
    kind: kindSchema,
    tags: { type: "array", maxItems: 64, items: { type: "string", maxLength: 64 }, description: "Replaces the existing tag list." },
    scope: { type: "string", maxLength: 512 },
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
    key: { type: "string", maxLength: 512 },
  },
}

export const MemoryReadInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    id: { type: "integer", minimum: 1 },
    key: { type: "string", maxLength: 512 },
    query: {
      type: "string",
      maxLength: 512,
      description:
        "When no id/key is given, return memories matching this text query (same as memory_list with query).",
    },
    kind: kindSchema,
    scope: { type: "string", maxLength: 512 },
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
    text: { type: "string", minLength: 1, maxLength: 4000, description: "Task item description." },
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
      maxLength: 512,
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
      maxItems: 500,
      items: taskItemSchema,
      description: "Complete ordered task list for this memory; replaces existing items.",
    },
    title: {
      anyOf: [{ type: "string", maxLength: 1000 }, { type: "null" }],
      description: "Human title of the task list stored in task_lists.title.",
    },
    goal: {
      anyOf: [{ type: "string", maxLength: 4000 }, { type: "null" }],
      description: "Goal/objective this task checklist serves.",
    },
    description: {
      anyOf: [{ type: "string", maxLength: 20000 }, { type: "null" }],
      description: "Optional longer description of the task list.",
    },
    memory_id: {
      type: "integer",
      minimum: 1,
      description: "Existing task memory id to rewrite.",
    },
    key: {
      type: "string",
      maxLength: 512,
      description:
        "Stable task-list key (for example 'task/release-v2'). When neither memory_id nor key exists, creates a new task memory under this key.",
    },
    scope: {
      type: "string",
      maxLength: 512,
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
      maxItems: 500,
      items: taskItemSchema,
      description: "Items to append to an existing task list.",
    },
    title: {
      anyOf: [{ type: "string", maxLength: 1000 }, { type: "null" }],
      description: "Human title of the task list when creating/updating.",
    },
    goal: {
      anyOf: [{ type: "string", maxLength: 4000 }, { type: "null" }],
      description: "Goal/objective this task checklist serves when creating/updating.",
    },
    description: {
      anyOf: [{ type: "string", maxLength: 20000 }, { type: "null" }],
      description: "Optional longer description when creating/updating.",
    },
    memory_id: { type: "integer", minimum: 1, description: "Task memory id to append to." },
    key: {
      type: "string",
      maxLength: 512,
      description:
        "Task memory key to append to; creates a new task memory when no memory with this key exists.",
    },
    scope: {
      type: "string",
      maxLength: 512,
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
    text: { type: "string", minLength: 1, maxLength: 4000, description: "Replacement item text." },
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
    summary: { type: "string", minLength: 1, maxLength: 4000, description: "Short human-readable summary of what happened or what was learned." },
    details: { type: "string", maxLength: 64000, description: "Optional longer details: commands tried, outputs, reasoning, files touched." },
    next_step: { type: "string", maxLength: 4000, description: "Optional concrete next step or handoff instruction for the next work cycle." },
    evidence: { type: "string", maxLength: 16000, description: "Optional verifiable evidence such as test output, command exit status, file path or commit hash." },
    tags: { type: "array", maxItems: 32, items: { type: "string", maxLength: 64 }, description: "Optional lowercase keywords." },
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
    query: { type: "string", maxLength: 512, description: "Case-insensitive substring search across summary, details, evidence and next_step." },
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

const collabCapabilityItemSchema: JsonSchema = {
  type: "string",
  enum: [...COLLAB_CAPABILITY_CATALOG],
  description:
    "Authorized interaction capability: message.send (message/reply), status.read, status.share, task.assign, task.report, memory.read, memory.share; auto.receive is an explicit opt-in link capability for bounded idle authorized conversation mailbox relay (never automatic without explicit request+approval).",
}

const collabMessageTypeSchema: JsonSchema = {
  type: "string",
  enum: [...COLLAB_MESSAGE_TYPES],
  description:
    "Encrypted interaction type: message, status_request, status_report, task_assign, task_report, memory_request or memory_share.",
}

export const CollabStatusInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    include_revoked: { type: "boolean", description: "Include revoked links in the status report." },
  },
}

export const CollabInviteCreateInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["mode"],
  properties: {
    mode: { type: "string", enum: ["collab", "management"], description: "Link mode: peer collaboration or hierarchical management." },
    management_role: {
      type: "string",
      enum: ["parent", "child"],
      description:
        "Management only: 'parent' means local node becomes manager/parent of peer; 'child' means local node asks peer to become its parent manager.",
    },
    requested_capabilities: {
      type: "array",
      items: collabCapabilityItemSchema,
      maxItems: 16,
      description: "Capabilities local node requests to invoke on peer. Include auto.receive explicitly only if peer may auto-deliver your encrypted messages into its authorized idle session.",
    },
    offered_capabilities: {
      type: "array",
      items: collabCapabilityItemSchema,
      maxItems: 16,
      description: "Capabilities local node offers peer may invoke on local node. Include auto.receive explicitly only if peer may auto-deliver its encrypted messages into your authorized idle session.",
    },
    delegation_depth: {
      type: "integer",
      minimum: 0,
      maximum: 20,
      description:
        "Management only: how many further management levels the child node may delegate below itself (0 = leaf cannot manage children; root/local managed node can grant at most its remaining budget minus one).",
    },
    expires_in_ms: {
      type: "integer",
      minimum: 60000,
      maximum: 604800000,
      description: "Invite expiry duration; defaults to configured collabInviteTtlMs.",
    },
    target_node_id: {
      type: "string",
      maxLength: 80,
      description: "Optional target node id binding so only that node may accept this invite.",
    },
  },
}

export const CollabInviteAcceptInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["token"],
  properties: {
    token: {
      type: "string",
      minLength: 20,
      maxLength: 65536,
      description: "Signed inviter token copied out-of-band by the user. Accepting only queues a request requiring explicit local authorization.",
    },
  },
}

export const CollabPairAuthorizeInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["invite_id", "approve"],
  properties: {
    invite_id: { type: "string", minLength: 8, maxLength: 80, description: "Incoming collaboration request id awaiting local authorization." },
    approve: {
      type: "boolean",
      description: "Explicit local authorization decision. Required; approval never happens automatically.",
    },
    approved_requested_capabilities: {
      type: "array",
      items: collabCapabilityItemSchema,
      maxItems: 16,
      description: "Subset of requested capabilities local node grants to peer; approving auto.receive explicitly authorizes bounded idle relay of peer messages into local sessions.",
    },
    approved_offered_capabilities: {
      type: "array",
      items: collabCapabilityItemSchema,
      maxItems: 16,
      description: "Subset of offered capabilities local node accepts from peer; approving auto.receive explicitly accepts bounded idle relay of local messages into peer sessions.",
    },
    granted_depth: {
      type: "integer",
      minimum: 0,
      maximum: 20,
      description: "Management only: delegation depth granted to child (must be <= requested depth and <= local authority).",
    },
    reason: { type: "string", maxLength: 300 },
  },
}

export const CollabPairCompleteInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["response_token"],
  properties: {
    response_token: {
      type: "string",
      minLength: 20,
      maxLength: 65536,
      description: "Signed authorization response token created by the peer after explicit local approval.",
    },
  },
}

export const CollabLinkRevokeInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["link_id"],
  properties: {
    link_id: { type: "string", minLength: 8, maxLength: 100 },
    reason: { type: "string", maxLength: 300 },
  },
}

export const CollabMessageSendInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["type", "payload"],
  properties: {
    link_id: { type: "string", minLength: 8, maxLength: 100, description: "Active authorized link id." },
    peer_node_id: {
      type: "string",
      minLength: 8,
      maxLength: 80,
      description: "Alternative to link_id: choose active link by peer node id.",
    },
    type: collabMessageTypeSchema,
    payload: {
      type: "object",
      additionalProperties: true,
      description: "JSON payload to encrypt and sign; validated against the capability required by type.",
    },
    thread_id: {
      type: "string",
      maxLength: 80,
      description: "Optional conversation thread id; defaults to this message id. Replies inherit/validate the target message thread.",
    },
    reply_to: {
      type: "string",
      maxLength: 100,
      description: "Optional local message id being replied to; authenticated inside the encrypted envelope for human-like conversation threading.",
    },
  },
}

export const CollabMessageReplyInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["message_id", "payload"],
  properties: {
    message_id: { type: "string", minLength: 8, maxLength: 100, description: "Local stored inbound message id to reply to." },
    payload: {
      type: "object",
      additionalProperties: true,
      description: "Conversation reply payload encrypted/signed over the same authorized link and thread.",
    },
    type: {
      type: "string",
      enum: [...COLLAB_MESSAGE_TYPES],
      description: "Reply message type; defaults to message.",
    },
  },
}

export const CollabMessagesListInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    link_id: { type: "string", minLength: 8, maxLength: 100 },
    thread_id: { type: "string", minLength: 8, maxLength: 80 },
    direction: { type: "string", enum: ["inbound", "outbound"] },
    status: { type: "string", enum: ["pending", "read", "processed", "rejected", "sent"] },
    type: collabMessageTypeSchema,
    include_payload: { type: "boolean", description: "Include parsed decrypted payload for stored messages. Defaults false." },
    limit: { type: "integer", minimum: 1, maximum: 200 },
  },
}

export const CollabThreadSummaryInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    link_id: { type: "string", minLength: 8, maxLength: 100 },
    thread_id: { type: "string", minLength: 8, maxLength: 120 },
    limit: { type: "integer", minimum: 1, maximum: 100, description: "Maximum conversation threads to return, newest activity first." },
  },
}

export const CollabTaskReportInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    task_id: { type: "integer", minimum: 1, description: "Local accepted collaboration task memory id." },
    task_key: { type: "string", minLength: 8, maxLength: 180, description: "Local accepted collaboration task key task/collab/<directive message id>." },
    status: {
      type: "string",
      enum: ["pending", "in_progress", "completed", "blocked", "cancelled"],
      description: "Optional explicit status; defaults to derived checklist progress.",
    },
    note: { type: "string", maxLength: 1000 },
  },
}

export const CollabInboxSyncInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    max_files: { type: "integer", minimum: 1, maximum: 500, description: "Maximum mailbox envelope files to decrypt/process this call." },
    envelope_token: {
      type: "string",
      minLength: 20,
      description: "Optional encrypted envelope token copied manually out-of-band; decrypt/verify and queue it in the inbox.",
    },
  },
}

export const CollabMessageGetInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["message_id"],
  properties: {
    message_id: { type: "string", minLength: 8, maxLength: 100 },
    status: {
      type: "string",
      enum: ["read", "processed", "rejected"],
      description: "Optional local inbox status update after reading.",
    },
    note: { type: "string", maxLength: 300 },
  },
}

export const CollabTaskAssignInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["link_id", "title", "items"],
  properties: {
    link_id: { type: "string", minLength: 8, maxLength: 100 },
    title: { type: "string", minLength: 1, maxLength: 300 },
    goal: { type: "string", maxLength: 500 },
    items: {
      type: "array",
      minItems: 1,
      maxItems: 100,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text"],
        properties: {
          text: { type: "string", minLength: 1, maxLength: 4000 },
          status: { type: "string", enum: ["pending", "in_progress", "completed", "cancelled"] },
        },
      },
    },
  },
}

export const CollabTaskAcceptInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["message_id"],
  properties: {
    message_id: { type: "string", minLength: 8, maxLength: 100 },
  },
}

export const CollabStatusReportInput: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["link_id"],
  properties: {
    link_id: { type: "string", minLength: 8, maxLength: 100 },
    note: { type: "string", maxLength: 1000 },
  },
}
