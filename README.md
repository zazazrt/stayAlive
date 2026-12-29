# stayAlive

Long-term memory for [OpenCode](https://opencode.ai) agents backed by SQLite. Agents can persist requirements, preferences, decisions, project facts and skills across sessions, search them on demand, and automatically inject relevant or pinned memories into each request.

## Features

- **SQLite-backed persistence** — memories live in one file database (`node:sqlite`, no native addon required on Node.js >= 22).
- **Agent tools** — `memory_save`, `memory_list`, `memory_read`, `memory_update`, `memory_delete`, `memory_stats`.
- **Dynamic context injection** — pinned memories plus keyword-relevant memories are injected into the primary session context on every request, and into the first step of each execution (`experimental.step`).
- **Scoped memories** — `global` scope is shared across projects; writes default to `project:<location directory>` so project knowledge does not leak into other projects.
- **Skills from memory** — memories saved with `kind: "skill"` are registered dynamically as OpenCode skills (`stayalive-memory-*`) so the model can invoke them like any other skill.
- **Slash command** — `/memory` summarizes what stayAlive remembers for the current project.
- **No external services** — one database file; optionally point it anywhere with `dbPath` or `STAYALIVE_DB`.

## Install

From this repository directory, configure `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "./"
  ]
}
```

Or remove the local `./` entry and install from Git:

```sh
opencode plugin add 'git+https://github.com/zazazrt/stayAlive.git'
```

With options:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "stayAlive",
      "options": {
        "dbPath": "~/.local/share/opencode/stayalive/memory.db",
        "inject": true,
        "skills": true,
        "maxInjectChars": 6000
      }
    }
  ]
}
```

## How memories are injected

Before each primary model request, the plugin appends a block to the session system prompt:

```
=== stayAlive memory (long-term SQLite store) ===
...
=== end stayAlive memory ===
```

The block contains:

1. All `pinned` memories visible to the current project (`global` plus `project:*` scopes).
2. Up to `autoRelevantLimit` memories matching keywords from the latest user prompt/messages in those scopes.

If the block is already present in the system prompt it is replaced in place rather than duplicated. On the first step of each execution (`experimental.step`) the plugin also injects the block as a synthetic message so the model sees current memories even when the system prompt is built elsewhere.

Memories are never injected for title generation, compaction or other auxiliary requests — only the primary `context` hook.

## Tools

| Tool | Description |
| --- | --- |
| `memory_save` | Create a memory, or update the memory with the same `key` (unspecified fields are preserved on update-by-key). |
| `memory_list` | Search/list memories across `global` and project scopes. Filters: `query`, `kind`, `tag`, `scope`, `pinned`. Supports `include_content=false` previews and `max_chars` budget. |
| `memory_read` | Read one memory by `id` or `key` and mark it accessed for the session; without id/key, returns query matches. |
| `memory_update` | Update fields of an existing memory by `id` in place. |
| `memory_delete` | Delete a memory by `id` or `key`. |
| `memory_stats` | Show database path, totals, pinned count, counts by kind/scope, bytes. |

### Memory record fields

| Field | Meaning |
| --- | --- |
| `kind` | `fact`, `preference`, `requirement`, `skill`, `decision`, `note` (default `note`). |
| `content` | Self-contained memory text; written so future sessions can act on it without the original conversation. |
| `key` | Optional unique stable key (`user/prefers-chinese`, `project/build-cmd`, `skill/deploy`). Saving with an existing key updates that record instead of creating a duplicate. |
| `tags` | Lowercase keywords normalized from strings or comma lists. |
| `scope` | `global`, `project:<name>` or any custom string. Writes default to `project:<location directory>`; listing defaults to the current project scopes plus `global`. |
| `importance` | Integer 1–5 (default 3). Higher-ranked results inject/list first. |
| `pinned` | Always injected into context. Use only for standing rules and critical requirements. |

### Skill memories

Saving a memory with `kind: "skill"` exposes it as an OpenCode skill whose content is the memory text:

- Skill id: `stayalive-memory-<slug>` where slug comes from the key (with a leading `skill:` / `skill/` removed) or the memory id.
- Skill path: `skill://<id>`.
- Description: first line of the content prefixed with `[stayAlive memory #<id>]`.
- Skills are re-registered whenever a memory tool changes data (`tool.execute.after` triggers `skill.reload()`).

## Slash command

`/memory` sends a prompt containing memory totals and the injected memory block so you can inspect and curate what stayAlive remembers without leaving the TUI.

## Configuration options

| Option | Default | Description |
| --- | --- | --- |
| `dbPath` (alias `database`) | `$XDG_DATA_HOME/opencode/stayalive/memory.db` | SQLite file path, or `:memory:` for volatile storage. |
| `inject` | `true` | Append memories to session context and `experimental.step` messages. Set `false` to expose tools only. |
| `skills` | `true` | Register `kind: "skill"` memories as OpenCode skills and reload on changes. |
| `maxInjectChars` | `6000` | Total character budget (500–40000) for the injected block. |
| `maxInjectPerMemory` | `1200` | Per-memory clipping length in the injected block (100–10000). |
| `maxInjectRecords` | `30` | Maximum memories in one injected block (1–200). |
| `autoRelevantLimit` | `8` | Max keyword-relevant memories injected per request (0–50; `0` disables relevance injection and only injects pinned). |

Environment variables:

- `STAYALIVE_DB` — override database path.
- `STAYALIVE_SCOPE` or `STAYALIVE_PROJECT` — override the project scope identifier instead of deriving `project:<directory>`.

## Database

Default location follows OpenCode's data directory conventions:

- Linux: `${XDG_DATA_HOME:-~/.local/share}/opencode/stayalive/memory.db`
- macOS: `~/Library/Application Support/opencode/stayalive/memory.db`
- Windows: `%LOCALAPPDATA%/opencode/stayalive/memory.db`

The file uses WAL mode and creates its parent directory automatically.

### Schema

```sql
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT UNIQUE,
  kind TEXT NOT NULL DEFAULT 'note',
  content TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  scope TEXT NOT NULL DEFAULT 'global',
  session_id TEXT,
  importance INTEGER NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_read_at INTEGER,
  read_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE memory_reads (
  memory_id INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  read_at INTEGER NOT NULL,
  PRIMARY KEY (memory_id, session_id)
);
```

SQLite access uses Node's built-in `node:sqlite` (`DatabaseSync`), with `better-sqlite3` as a fallback if installed.

## Development

```sh
npm install
npm run typecheck
npm test
```

`npm test` runs the store/plugin tests with Node's built-in test runner and TypeScript type stripping (`node --experimental-strip-types --test`). Tests use `node:sqlite`, so Node.js >= 22.5 is required.

Source layout:

```
src/
├── index.ts     plugin setup: tools, hooks, command, skill synthesis
├── store.ts     SQLite MemoryStore (schema, CRUD, search, stats)
├── format.ts    context injection block builder and record formatting
└── schemas.ts   JSON Schemas for each tool's input
test/
├── store.test.ts    SQLite lifecycle, search, injection budget, file persistence
└── plugin.test.ts   plugin wiring, context/step injection, skill registration
```
