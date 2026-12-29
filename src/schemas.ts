import { MemoryKindValues } from "./format.ts"

export type JsonSchema = Record<string, unknown>

const kindSchema: JsonSchema = {
  type: "string",
  enum: [...MemoryKindValues],
  description:
    "Category of the memory: fact (durable knowledge), preference (user/team style), requirement (rules and constraints), skill (how-to/sop), decision (chosen approach), note (anything else).",
}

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
        "Where the memory applies: 'global' (all projects), 'project:<name>' or a directory path. Defaults to 'global'; use 'project:<name>' for project-specific knowledge.",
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
