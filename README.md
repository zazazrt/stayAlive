# stayAlive

Long-term memory for [OpenCode](https://opencode.ai) agents backed by SQLite. Once the plugin is enabled, no slash command or manual action is required: agents can proactively store requirements, preferences, important information, key memories, skills, goals and task lists; stayAlive injects relevant memories into every request, autonomously curates memory from conversations through OpenCode's own model API, audits whether tasks/goals were truly achieved with evidence, and continues the session until they are done.

## Features

- **Human-readable SQLite tables** — dedicated tables `requirements`, `preferences`, `important_info`, `key_memories`, `skills`, `goals`, `task_lists`, `task_items` instead of one generic blob table (`node:sqlite`, no native addon required on Node.js >= 22).
- **Autonomous memory curation** — after each user turn, when the session goes idle stayAlive calls OpenCode's session generate API (`ctx.session.generate`, which uses the session's currently configured model and conversation context) to extract/update requirements, preferences, important info, key memories, skills, goals and task lists without the user typing commands.
- **API-driven task/goal audit** — before letting OpenCode stop with unfinished task lists or active goals, stayAlive asks the same configured model to audit the conversation for concrete evidence, applies returned task/goal status updates automatically, and only stops when the audit proves completion or reports blocked.
- **Continuous work until done** — when the audit says `continue`, stayAlive sends an instruction through OpenCode's synthetic input (`ctx.session.synthetic`) so OpenCode keeps running on its currently configured model/agent; progress evidence, stall/continuation limits and budget governance prevent runaway loops.
- **Durable autonomous worker** — per-session worker state (`worker_state` table: lifecycle status/phase, focus goal/task, cycle/stall/heartbeat counters, budgets, automation id) survives OpenCode restarts; loop state is persisted in both plugin storage and SQLite.
- **Heartbeat scheduling & recovery** — when a continuation burst stops with unfinished tasks/goals, stayAlive registers an OpenCode automation (`ctx.experimental.automation`, prompt action every `heartbeatIntervalMs`) containing current goals/tasks/journal/next step. OpenCode admits automation prompt actions through its synthetic inbox, which bypasses the normal `prompt` hook; stayAlive therefore detects heartbeat wake messages in the primary request `context` hook using message metadata (`automation.id` / `automation.run`) plus the heartbeat marker, dedupes later model steps that replay the same user message, removes the old automation, resumes work, and recreates a fresh heartbeat with updated state at the next stop. Blocked/user-completed/paused work removes the automation. Scheduling failures use bounded exponential backoff (`60s → 120s → … ≤10min`) instead of disabling heartbeats for the session forever; disabled-automation errors degrade permanently with a single journal note. Heartbeat wake cleanup also removes stale/orphan automations (including the crash window where remote creation succeeded before `automation_id` was persisted) without disturbing tracked worker state.
- **Autonomous planning** — when active goals exist without an actionable checklist, stayAlive asks the configured model to decompose them into concrete verifiable task checklist items/goals via the same JSON decision contract (`ctx.session.generate`).
- **Reflection & replanning** — after `maxTaskStalls` stalled idle rounds or exhausted continuation count, stayAlive asks the model to diagnose why progress stalled and choose a materially different strategy, updating task lists/goals/memories and feeding the revised next step into the next continuation or reporting `blocked`.
- **Work journal & handoff memory** — decisions, plans, attempts, failures, verification evidence, reflections, blockers and handoff notes are persisted per session/project in `work_journal` and injected into continuation reminders, planning/reflection prompts, heartbeat prompts and `/memory`; agents can also use `work_log_add` / `work_log_list` (kind/time/text/goal/task filters) / `work_status`. Explicit manual controls `work_pause` / `work_resume` pause autonomous cycling persistently across user prompts and resume with fresh per-run budgets while preserving tasks/goals/journal.
- **Evidence-based progress & budget governance** — read-only commands do not count as progress; meaningful writes/tests/task updates/file mutations/plugin updates or checklist/goal hash changes reset stalls. Time (`maxRunMs`), heartbeat (`maxHeartbeats`), context-estimate (`maxEstimatedChars`) and consecutive generation failure (`maxConsecutiveFailures`) budgets pause the worker cleanly instead of looping.
- **Authorized encrypted collaboration & hierarchical management** — local Ed25519 signing identity + X25519 encryption identity (`nodeId` binds signing key); signed invite token → receiver explicit local authorization → signed response token → initiator completion activates keys-pinned link only after mutual manual authorization. No background listener or unauthorized automatic interaction exists. Peer `collab` mode or `management` mode with parent/child roles, directional capabilities, single-parent constraint, signed ancestor-cycle checks and delegation-depth budgets (`management` children can manage next level only within remaining budget − 1). Human-like conversation supports authenticated thread/reply correlation (`thread_id`, `reply_to`), history listing, encrypted task directives/progress-result reports; messages use ephemeral X25519 ECDH + HKDF-SHA256 + AES-256-GCM + Ed25519 signature with replay sliding window/size bounds, encrypted mailbox files, quarantine and manual envelope-token fallback. Inbound messages/directives stay `pending` unless explicitly accessed or unless the link mutual authorization explicitly grants capability **`auto.receive`**: only then idle relay processes encrypted mailbox conversations and injects bounded untrusted-data prompts into the session, batch/hour-rate-limited per link, suppressed while paused, failure-retry safe and never auto-replies. Task directives still require explicit agent `collab_task_accept`, and later verified progress goes back via explicit `collab_task_report`. Full protocol/threat model: [`docs/COLLABORATION.md`](docs/COLLABORATION.md).
- **Dynamic context injection & lookup** — pinned memories plus keyword-relevant memories are injected into every primary request through system-prompt replacement (`context` hook), never persisted as stale synthetic history; scopes include `global`, project and current session.
- **Agent tools** — `memory_save`, `memory_list`, `memory_read`, `memory_update`, `memory_delete`, `memory_stats`, `task_list`, `task_set`, `task_add`, `task_update`, `work_log_add`, `work_log_list`, `work_status`, `work_pause`, `work_resume`, `collab_status`, `collab_invite_create`, `collab_invite_accept`, `collab_pair_authorize`, `collab_pair_complete`, `collab_link_revoke`, `collab_message_send`, `collab_message_reply`, `collab_messages_list`, `collab_inbox_sync`, `collab_message_get`, `collab_task_assign`, `collab_task_accept`, `collab_task_report`, `collab_status_report`.
- **Skills from memory** — records stored in the `skills` table (`kind: "skill"`) are registered dynamically as OpenCode skills (`stayalive-memory-*`) and reloaded when memory changes.
- **Scoped memories** — writes default to `project:<location directory>` for general memories and `session:<sessionID>` for task lists; reads default to project scopes plus `global` and current session.
- **Legacy migration** — existing v1 databases with the generic `memories` table are migrated automatically into the human tables preserving ids, keys, tags, task items and read history.
- **Slash command (optional)** — `/memory` summarizes what stayAlive remembers for the current project; it is not required for normal operation.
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

### Offline install (v0.0.8 release)

Download the offline archive from the GitHub Release assets, extract and run the installer — no network/npm install is required at runtime:

```sh
tar -xzf stayAlive-v0.0.8-offline.tar.gz
cd stayAlive-v0.0.8-offline
./install-offline.sh "$HOME/.local/share/opencode/stayAlive-v0.0.8"
```

Then point `plugins` at the absolute installed directory in `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/ABS/PATH/.local/share/opencode/stayAlive-v0.0.8",
      "options": {}
    }
  ]
}
```

See [`docs/OFFLINE_INSTALL.md`](docs/OFFLINE_INSTALL.md) for zip/npm tarball variants and verification checklist.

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

1. All `pinned` memories visible to the current session (`global`, current project scopes and `session:<sessionID>`).
2. Up to `autoRelevantLimit` memories matching keywords from the latest user prompt/messages in those scopes. Matching supports English/Latin tokens and Chinese/CJK bigrams so unsegmented Chinese prompts retrieve relevant memories automatically.

The injected header also instructs the model to update memories proactively without asking the user.

If the block is already present in the system prompt it is replaced in place rather than duplicated. stayAlive intentionally injects only into the primary request system prompt (`context` hook) so memory blocks are always fresh and never accumulate as stale synthetic messages in conversation history.

Memories are never injected for title generation, compaction, `generate` audits or other auxiliary requests — only the primary `context` hook.

## Tools

| Tool | Description |
| --- | --- |
| `memory_save` | Create a memory, or update the memory with the same `key` (unspecified fields are preserved on update-by-key). |
| `memory_list` | Search/list memories across `global` and project scopes. Filters: `query`, `kind`, `tag`, `scope`, `pinned`. Supports `include_content=false` previews and `max_chars` budget. |
| `memory_read` | Read one memory by `id` or `key` and mark it accessed for the session; without id/key, returns query matches. |
| `memory_update` | Update fields of an existing memory by `id` in place. |
| `memory_delete` | Delete a memory by `id` or `key`. |
| `memory_stats` | Show database path, totals, pinned count, counts by kind/scope, bytes. |
| `task_list` | Show structured checklist items from task memories across global/project/session scopes (`#memoryId:index [status] text`), optionally hide completed items. |
| `task_set` | Create or replace a task checklist memory with ordered items and statuses (`pending`, `in_progress`, `completed`, `cancelled`), plus optional `title`, `goal`, `description`. Target via `memory_id` or `key`; new lists default to scope `session:<sessionID>`. |
| `task_add` | Append task items to an existing checklist memory or create one when no `memory_id`/`key` exists. |
| `task_update` | Update one item's status or text by `memory_id` and zero-based `index`. |
| `work_log_add` | Append a persistent work-journal entry (`progress`, `decision`, `attempt`, `failure`, `reflection`, `verification`, `handoff`, `plan`, `blocker`, `note`) with optional details/next_step/evidence/tags/goal_id/task_id. |
| `work_log_list` | List recent journal entries for the current session/project with optional `kind`, `since_ms`, `limit`, case-insensitive text `query` (summary/details/evidence/next_step), `goal_id` and `task_id` filters. |
| `work_status` | Show worker lifecycle status/phase, focus ids, counters, automation id, budget limits, pending item/goal counts and recent journal lines. |
| `work_pause` | Manually pause autonomous worker for this session (`pause_reason=manual: …`): removes heartbeat automation and continuation burst while keeping tasks/goals/journal; remains paused across ordinary user prompts until `work_resume`. |
| `work_resume` | Resume manually paused or budget/blocker-paused worker: clears pause/blocker/heartbeat backoff, resets per-run budgets (`heartbeat_count`, `reflection_count`, `plan_count`, `failures`, estimated chars), optionally sets `next_step`, and lets the next idle cycle continue autonomously. |
| `collab_status` | Show local collaboration identity public keys/nodeId, mailbox config, limits, hierarchy position/delegation budget/ancestors, authorized links, invites, message counts. |
| `collab_invite_create` | Create signed invite token for collab mode or management parent/child mode with capabilities, delegation depth, expiry and optional target node binding. |
| `collab_invite_accept` | Verify signed invite token manually copied from inviter; queue incoming request awaiting explicit local authorization, no link yet. |
| `collab_pair_authorize` | Explicit approve/reject incoming request; approve narrows capabilities/depth, activates local link pinned to peer keys, returns signed response token. |
| `collab_pair_complete` | Verify peer's signed response token against invite hash/caps/depth/cycle constraints and activate initiator link. |
| `collab_link_revoke` | Immediately revoke active link locally; rejects further envelopes/sends. |
| `collab_message_send` | Encrypt/sign capability-checked message over active link with optional authenticated `thread_id`/`reply_to`; mailbox delivery or manual encrypted envelope token fallback. |
| `collab_message_reply` | Conversationally reply to a stored inbound message; inherits authenticated thread, records reply_to correlation and requires matching directional capability. |
| `collab_messages_list` | Browse stored conversation history filtered by link/thread/direction/type/status with optional parsed decrypted payload; no network/mailbox side effects. |
| `collab_thread_summary` | Read-only conversation digest grouped by explicit thread/reply-chain root across authorized links: message/inbound/outbound/reply/task-assignment/task-report/pending counts, latest direction/type/status/preview, peer node and needsReply state; filters by link/thread limit, newest activity first; no mailbox/send side effects. |
| `collab_inbox_sync` | Explicitly decrypt/verify mailbox envelopes or manual token; queues pending messages, quarantines tampered/invalid files. When `auto.receive` is explicitly granted, idle relay also performs bounded authorized sync/delivery automatically. |
| `collab_message_get` | Read decrypted stored message payload and optionally update status `read/processed/rejected`; no automatic reply/directive execution. |
| `collab_task_assign` | Management parent→child encrypted task directive requiring `task.assign`. |
| `collab_task_accept` | Managed child explicitly accepts task directive into project-scoped local task checklist and registers accepted-task reporting link. |
| `collab_task_report` | Managed child explicitly reports verified progress/results of accepted collaboration task to parent; derives checklist counts/progress, encrypts `task_report` threaded to directive. Idle continuation prompts proactively remind agents to report verified progress. |
| `collab_status_report` | Managed child encrypts/sends worker/task/goal status report over authorized link requiring `status.share`. |

Goals are stored like other memories with `kind: "goal"` (`status`: `active`, `paused`, `completed`, `cancelled`) via `memory_save` / `memory_update`, or created automatically by the idle audit.

### Memory record fields

| Field | Meaning |
| --- | --- |
| `kind` | Human table/category: `requirement`, `preference`, `important_info`, `key_memory`, `skill`, `task`, `goal` (default `key_memory`). Legacy aliases map automatically: `fact → important_info`, `decision`/`note → key_memory`. Task memories hold Markdown checklists (`- [ ]`, `- [/]`, `- [x]`, `- [-]`) parsed into `task_items`. |
| `content` | Self-contained memory text; written so future sessions can act on it without the original conversation. |
| `key` | Optional unique stable key (`user/language-preference`, `requirement/no-breaking-api`, `skill/deploy`, `task/release-v2`). Saving/updating with an existing key updates that record instead of creating a duplicate. |
| `title` | Optional human title for requirements, important_info, key_memories, skills (`name`), goals, task lists. |
| `status` | Kind-specific status: requirement `active|in_progress|fulfilled|superseded|cancelled`; task list `active|paused|completed|archived|cancelled`; goal `active|paused|completed|cancelled`. |
| `category` / `topic` / `goal` / `description` / `trigger` | Structured metadata stored in the matching human table (`category` for preferences/key memories; `topic` for important_info; `goal` for task lists; `description`/`trigger` for skills). |
| `tags` | Lowercase keywords normalized from strings or comma lists. |
| `scope` | `global`, `project:<name>`, `session:<sessionID>` or any custom string. Memory writes default to `project:<location directory>`; task-list writes default to `session:<current session>`; reads include current project scopes, `global` and current session. |
| `importance` | Integer 1–5 (default 3; stored as `priority` in requirements/goals/task_lists and `strength` in preferences). Higher-ranked results inject/list first. |
| `pinned` | Always injected into context. Use only for standing rules and critical requirements. |

### Skill memories

Saving a memory with `kind: "skill"` exposes it as an OpenCode skill whose content is the memory text:

- Skill id: `stayalive-memory-<slug>` where slug comes from the key (with a leading `skill:` / `skill/` removed) or the memory id.
- Skill path: `skill://<id>`.
- Description: stored `description` field (or first content line) prefixed with `[stayAlive memory #<id>]`.
- Skills are re-registered whenever a memory tool changes data (`tool.execute.after` triggers `skill.reload()`).

## Autonomous curation, task watchdog and API audit

Once enabled the plugin works without any user command:

1. **User prompt hook** (`prompt`) resets per-turn loop state and marks the session for autonomous curation. No slash command or manual tool call is needed.
2. **Context injection** (`context`) automatically injects pinned memories and keyword-relevant memories from `global`, project and current session scopes into the primary request system prompt.
3. **Idle hook** (`experimental.idle`) runs after OpenCode finishes a successful turn with nothing pending and no background work (`shell`, `subagent`, `codemode`, `image`, `video`) for the session:
   - If the user prompt marked the session dirty (`curate: true`) or active unfinished tasks/goals exist (`audit: true`), stayAlive calls `ctx.session.generate({ sessionID, prompt })`. This is OpenCode's own session API: it uses the session's **currently configured model, agent and conversation history**, does not mutate history, and stayAlive never overrides the model.
   - The prompt contains the auditor contract, current project/session scopes, active goals, all non-stopped task lists with items/statuses, and existing memories with keys so updates reuse keys instead of duplicating.
   - The model returns JSON with `verdict` (`done|continue|blocked`, `reason`, `next_step`), `memories` upserts/deletes across `requirement/preference/important_info/key_memory/skill`, `goals` upserts/deletes, `task_lists` upserts/deletes, and `task_updates` item status/text changes.
   - stayAlive applies these updates directly to SQLite (`source="audit"`) so memories, requirements, goals and task checklists evolve automatically during ordinary conversation.
4. **Completion verdict handling**:
   - `done`: active goals are marked completed when no unfinished checklist items remain, and no continuation is sent. If pending items somehow still remain, stayAlive refuses to blindly stop and reminds the model to reconcile checklist statuses with evidence.
   - `blocked`: stayAlive stops reminding until the next user prompt.
   - `continue`: stayAlive sends a continuation directive through `ctx.session.synthetic({ sessionID, text, metadata })`. Synthetic input wakes OpenCode's own runner on the session's currently configured model and agent, including unfinished task items, active goals, and the audit reason/next step.
5. **Loop safety & durable worker orchestration**:
   - Progress (`evidenceProgress`, default `true`) is detected when pending task/goal checklist content hash changes or when meaningful tool activity occurs (file writes/edits, shell commands that mutate/build/test/install/commit, plugin memory/task/work-log mutations). Read-only commands such as `ls`, `cat`, `git status`, `grep` do not reset stalls.
   - `maxTaskContinuations` caps total reminders per user-turn cycle (default `10`); `maxTaskStalls` triggers reflection/replanning after consecutive idle rounds without progress (default `3`).
   - When stalls/continuations reach their limit, stayAlive runs an autonomous reflection pass (`reflection`, default `true`, capped by `maxReflections`) before stopping; the reflection can rewrite tasks/goals, add memories, mark blocked, or supply a new strategy. If reflection is disabled/exhausted/fails, the burst stops cleanly.
   - When a burst stops with unfinished tasks/goals, stayAlive schedules a fresh OpenCode heartbeat automation (`heartbeat`, default `true`, every `heartbeatIntervalMs`, default 15 minutes; prompt automations require at least one minute). Each stop replaces the automation so its prompt carries current state/journal. Heartbeat wakeups increment `heartbeat_count`, remove the old automation while work runs, and resume the loop like a human returning to work. Work marked `blocked`, paused by budget/manual pause, or completed removes the automation. Failed scheduling backs off exponentially (`60s` first retry, capped at `10min`) unless automations are disabled; stale orphan automations are cleaned up when observed from unrelated/stale wake messages.
   - When active goals exist but no checklist blocks remain, an autonomous planning pass (`planning`, default `true`, capped by `maxPlans`) decomposes the goal into concrete executable checklist items.
   - All rendered prompts are bounded against adversarial memory sizes: continuation reminders cap blocks/items/goal/journal sections with explicit omitted counts (~25KB worst case), planning/reflection/heartbeat prompts cap block/goal/journal sections (~27KB–40KB depending on fixed instructions), and audit prompts cap task/goal/memory sections (~35KB worst case); titles, goals, keys, verdict text and journal lines are preview-truncated without scanning unbounded multi-megabyte strings.
   - Model JSON output parsing only examines shallow/shallow-wrapper candidates with per-candidate size limits, preventing deeply nested adversarial brace output from causing quadratic candidate slicing/JSON.parse denial of service.
   - Duplicate concurrent idle hook events for the same prompt epoch are suppressed; stale audit/planning/reflection results are discarded if a newer user/heartbeat prompt arrives while generation is in flight.
   - Governance budgets pause the worker (`status=paused`, `pause_reason=...`) rather than looping forever: wall-clock run time `maxRunMs` (default 7 days), heartbeat count `maxHeartbeats` (default `1000`), estimated prompt/output/synthetic chars `maxEstimatedChars`, and consecutive failed/unparseable generation calls `maxConsecutiveFailures` (default `20`).
   - Worker state (`worker_state`) and journal (`work_journal`) live in SQLite; loop progress counts/hashes mirror there so restart recovery does not lose continuation cycle counts. `/memory`, `work_status`, reminders, planning/reflection and heartbeat prompts include recent journal handoff notes.
   - Audit generation is bounded by `curateTimeoutMs`; failed/unparseable audits increment failures and fall back to task/goal state and continuation/stall rules, subject to failure budget.
   - Child/subagent sessions (`parentID`) and forked sessions are ignored so only root sessions drive reminders.
   - Manual stop/interrupt does not trigger the idle hook; `prompt` resets loop state on every new user prompt. Non-heartbeat user prompts reset blockers/budget-pause/failure/heartbeat budgets; heartbeat prompts preserve counters except heartbeat count. Manually paused workers (`work_pause`, `pause_reason` starts with `manual:`) stay paused across ordinary user prompts and idle cycles until `work_resume`; stale heartbeat prompts also cannot revive them.

Task checklist format stored in `task_items` (rendered into facade content):

```markdown
- [x] Write the implementation
- [/] Run the test suite
- [ ] Update README
```

Statuses: `[ ]`/bullet lines `pending`, `[/]` or `[~]` `in_progress`, `[x]` `completed`, `[-]` `cancelled`. Use `task_set`, `task_add`, `task_update`, or `memory_update` edits; audit updates operate on the same rows.

`task_lists.status` and `completed_at` are reconciled automatically when checklist rows change: all completed items mark the list `completed`, all cancelled items mark it `cancelled`, and reopening any pending/in-progress item returns a completed list to `active` with `completed_at` cleared. Goals likewise clear `completed_at` when reopened.

## Slash command

`/memory` sends a prompt containing memory totals and the injected memory block so you can inspect and curate what stayAlive remembers without leaving the TUI.

## Configuration options

| Option | Default | Description |
| --- | --- | --- |
| `dbPath` (alias `database`) | `$XDG_DATA_HOME/opencode/stayalive/memory.db` | SQLite file path, or `:memory:` for volatile storage. |
| `inject` | `true` | Append memories/key guidance to the primary request system prompt (`context` hook). Set `false` to expose tools only. |
| `skills` | `true` | Register `kind: "skill"` memories as OpenCode skills and reload on changes. |
| `tasks` | `true` | Enable the task/goal watchdog continuation loop (reminders via synthetic input when the session goes idle with unfinished tasks/goals). Set `false` to disable continuations; audit/curation still follow their own options. |
| `maxTaskContinuations` | `10` | Maximum watchdog continuation reminders per user-turn cycle (0–100); `0` disables continuations. |
| `maxTaskStalls` | `3` | Consecutive idle rounds without progress before the watchdog stops reminding (1–20). |
| `maxInjectChars` | `6000` | Total character budget (500–40000) for the injected block. |
| `maxInjectPerMemory` | `1200` | Per-memory clipping length in the injected block (100–10000). |
| `maxInjectRecords` | `30` | Maximum memories in one injected block (1–200). |
| `autoRelevantLimit` | `8` | Max keyword-relevant memories injected per request (0–50; `0` disables relevance injection and only injects pinned). |
| `curate` (alias `autoCurate`) | `true` | Run autonomous memory curation via `ctx.session.generate` after user turns when the session goes idle. When both are set, `curate` takes precedence over `autoCurate`. |
| `audit` | `true` | Use the generated-model API to audit unfinished tasks/goals for evidence before allowing continuation. |
| `curateTimeoutMs` | `120000` | Timeout in ms for one audit generation call (50–600000); timed-out requests are aborted with AbortSignal. |
| `maxCuratedUpdates` | `30` | Maximum memory/goal/task updates applied from one audit response (1–100). |
| `planning` | `true` | Automatically decompose active goals without actionable checklists into concrete task lists via `ctx.session.generate`. |
| `maxPlans` | `50` | Maximum planning attempts per autonomous run before waiting for a new user prompt (0–1000; `0` disables planning attempts). |
| `reflection` | `true` | Run autonomous reflection/replanning after stalls or exhausted continuation count. |
| `maxReflections` | `50` | Maximum reflection attempts per autonomous run before falling back to stop/heartbeat (0–1000; `0` disables reflection attempts). |
| `evidenceProgress` | `true` | Count only meaningful tool activity plus checklist hash changes as progress; when `false`, any executed tool counts as activity for backward compatibility. |
| `journal` | `true` | Persist and inject work journal entries (`work_journal` table). Explicit `work_log_add` tool always stores entries. |
| `maxJournalEntries` | `500` | Maximum journal entries retained per project (50–10000); older entries are pruned automatically. |
| `heartbeat` | `true` | Schedule OpenCode prompt automation (`ctx.experimental.automation`) when a continuation burst stops with unfinished tasks/goals; requires automations enabled in OpenCode config (default enabled). |
| `heartbeatIntervalMs` | `900000` | Heartbeat repeat interval in ms (5000–604800000); prompt automations are clamped to at least 60000ms to satisfy OpenCode's minimum prompt interval. |
| `maxHeartbeats` | `1000` | Maximum heartbeat wakeups per autonomous run before pausing (0–100000; `0` means unlimited). |
| `maxConsecutiveFailures` | `20` | Consecutive failed/unparseable audit/planning/reflection generation calls before pausing (1–1000). |
| `maxRunMs` | `604800000` | Maximum wall-clock run duration in ms before pausing (60000–2592000000; default 7 days; `0` means unlimited). |
| `maxEstimatedChars` | `50000000` | Maximum estimated prompt/output/synthetic characters per autonomous run before pausing (100000–1000000000; default about 12.5M tokens; `0` means unlimited). |
| `collab` | `true` | Register authorized encrypted collaboration/hierarchy tools; false disables them entirely. |
| `collabNodeName` | hostname | Display name for local collab identity (max80 chars); nodeId fingerprint is trust anchor. |
| `collabMailboxDir` | `<db dir>/collab-mailbox` (`:memory:` → none) | Shared encrypted mailbox root (`inbox/<nodeId>`); absent means manual encrypted envelope-token exchange only. |
| `collabMaxDepth` | `5` | Root maximum management delegation depth (0–20); managed child grant ≤ remaining budget − 1. |
| `collabMaxMessages` | `200` | Maximum stored collab message records per node (20–2000); replay window tracked per link (1024 seqs). |
| `collabMaxLinks` | `100` | Maximum active authorized links (1–1000). |
| `collabInviteTtlMs` | `86400000` | Default signed invite validity ms (60000–604800000; max7 days). |
| `collabMaxEnvelopeChars` | `131072` | Maximum encrypted envelope token chars/size bound (4096–1048576). |
| `collabAutoDeliver` | `true` | Enable idle authorized relay for links that explicitly granted `auto.receive` capability; false requires manual sync/get even on such links. |
| `collabAutoDeliverBatch` | `3` | Maximum authorized encrypted messages synced/injected per idle relay round and batch size bound (1–10). |
| `collabAutoDeliverPerHour` | `60` | Maximum authorized auto-deliveries per link per rolling hour, persisted in link state (1–10000). Rate-limited messages remain pending. |

Numeric options are rounded and clamped to their documented range; non-numeric or missing values fall back to the default. `dbPath` values support a leading `~` / `~/` expanded to your home directory (for example `~/.local/share/opencode/stayalive/memory.db`).

Environment variables:

- `STAYALIVE_DB` — override database path.
- `STAYALIVE_SCOPE` or `STAYALIVE_PROJECT` — override the project scope identifier instead of deriving `project:<directory>`.

## Security hardening and encrypted-state optimization (v0.0.7)

See [`docs/SECURITY.md`](docs/SECURITY.md) for the full threat model. Highlights:
- Collaboration identity private keys and stored message payload text are AES-256-GCM encrypted at rest inside SQLite using an owner-only sidecar master key (`<db>.stayalive-key`, mode0600) or injected `STAYALIVE_SECRET_KEY` / `STAYALIVE_SECRET_KEY_FILE`. Missing/permissive keys fail closed.
- SQLite DB/WAL/SHM/journal files reject symlinks and are hardcoded to owner-only permissions; mailbox directories use0700 and inbox ingestion uses `O_NOFOLLOW|O_NONBLOCK` bounded fd reads, rejecting symlink/special/oversize malicious entries without archiving them.
- Envelope profile v2 binds protocol/profile/identity encryption keys/link/message/seq/time/ephemeral key/nonce seed into HKDF transcript, derives AES-GCM nonce from HKDF, rejects zero DH secrets and remains backward-decryptable for legacy envelopes.
- `auto.receive` can never be granted implicitly when approval capability lists are omitted.
- Tool schemas enforce content/item/count bounds; failed transactions invalidate collaboration cache; prepared statement cache/search candidate scoring are bounded and optimized.
- Host deployments should configure OpenCode tool-permission approval for pairing/send/revoke tools; scope labels remain organization boundaries within a trusted profile database rather than hostile multi-tenant isolation.

Encrypted-state deep optimization (v0.0.6/v0.0.7):
- Large encrypted fields (>=256 bytes whose compressed form saves space) use authenticated compression (`enc:v2:<iv>:<tag>:<deflateRaw>`), bounded to4MB decompressed output; small fields keep `enc:v1` and both legacy formats remain decryptable.
- Unchanged identities/message payloads reuse their existing ciphertext instead of being re-encrypted with fresh IV on every SQLite write; per-context HKDF keys cached with1024-entry bound.
- **v0.0.7 normalized message storage:** collaboration messages move out of the monolithic `collab.state.v1` JSON blob into indexed SQLite table `collab_messages`; state JSON keeps identity/links/invites/accepted tasks (~2KB) while encrypted payload rows update incrementally. Dirty detection compares stored row fields directly; `messageRevision` makes other processes reload changed rows; backlog pruning deletes table rows; legacy blob databases migrate atomically on first write. Schema version is now3.
- Local120-message benchmark (800-byte payloads): total send+sync+read4.64x faster than v0.0.5 and2.04x faster than v0.0.6; `collab.state.v1` JSON shrunk98.7% vs v0.0.5 (-96% vs v0.0.6); closed SQLite files18–20% smaller than v0.0.6. Unused secondary indexes on `collab_messages` were omitted to reduce write amplification. Detailed before/after benchmarks are in `scripts/docker-test/README.md`.

## Database

Default location follows OpenCode's data directory conventions:

- Linux: `${XDG_DATA_HOME:-~/.local/share}/opencode/stayalive/memory.db`
- macOS: `~/Library/Application Support/opencode/stayalive/memory.db`
- Windows: `%LOCALAPPDATA%/opencode/stayalive/memory.db`

The file uses WAL mode with `synchronous=NORMAL` (durable across process crashes while avoiding an fsync per write on NAS/overlay filesystems) and creates its parent directory automatically.

### Human-readable schema

All tables share a globally unique numeric id allocated from `memory_index(id, kind, key)` so tools and audit references remain consistent across categories. Every category table is directly inspectable with human-meaningful columns:

| Table | Purpose and notable columns |
| --- | --- |
| `requirements` | Standing rules/constraints: `title`, `content`, `priority` 1–5, `status` (`active/in_progress/fulfilled/superseded/cancelled`), `scope`, `tags`, `session_id`, `pinned`, `source`, timestamps, `last_read_at`, `read_count`. |
| `preferences` | User/team preferences: `content`, `category` (style/communication/tooling/workflow/general), `strength` 1–5, `scope`, `tags`, `session_id`, `pinned`, `source`, timestamps, read stats. |
| `important_info` | Durable facts: `title`, `topic`, `content`, `importance` 1–5, `scope`, `tags`, `session_id`, `pinned`, `source`, timestamps, read stats. |
| `key_memories` | Decisions/notes/key memories: `title`, `content`, `category`, `importance` 1–5, scope/tags/pinned/source/timestamps/read stats. |
| `skills` | Reusable how-to/SOP: `key`, `name`, `description`, `content`, `trigger`, `importance`, scope/tags/pinned/source/timestamps, `usage_count`, `last_used_at`, read stats. |
| `goals` | Objectives to achieve: `key`, `title`, `objective`, `status` (`active/paused/completed/cancelled`), `priority` 1–5, scope/tags/pinned/source/timestamps, `completed_at`, read stats. |
| `task_lists` | Task checklists: `key`, `title`, `description`, `goal`, `status` (`active/paused/completed/archived/cancelled`), `priority` 1–5, scope/tags/pinned/source/timestamps, `completed_at`, read stats. |
| `task_items` | Ordered checklist rows: `list_id` → `task_lists(id)` cascade, `position`, `title`, `status` (`pending/in_progress/completed/cancelled`), `notes`, timestamps, `completed_at`. |
| `memory_index` | Global id registry: `id` autoincrement, `kind`, unique `key`; deleting it cascades all category rows and reads. |
| `memory_reads` | Per-session access history: `memory_id` → `memory_index(id)` cascade, `session_id`, `read_at`. |
| `work_journal` | Persistent autonomous/handoff log: `session_id`, `project_scope`, `goal_id`, `task_id`, `kind`, `summary`, `details`, `next_step`, `evidence`, JSON `tags`, `created_at`; pruned to `maxJournalEntries` per project. |
| `worker_state` | Per-session durable worker state: `project_scope`, `directory`, `status` (`active/idle/waiting_user/blocked/paused/completed`), `phase`, active goal/task ids, `cycle_count`, `stall_count`, `heartbeat_count`, `reflection_count`, `plan_count`, `tool_calls`, `failures`, `applied_updates`, `estimated_chars`, `loop_hash`, progress/wake timestamps, `lease_until`, `automation_id`, `next_wake_at`, `last_error`, `last_summary`, `next_step`, `blocker_reason`, `pause_reason`, `started_at`, `updated_at`. |
| `meta` | Schema metadata including `schema_version` (currently `3`) and `collab.state.v1` persisted collab identity keys/links/invites/accepted-task metadata. Collab message rows live in normalized `collab_messages` table with encrypted payload column; private keys never leave local encrypted columns/tool outputs; DB files enforced0600. |

Indexes exist on scope/pinned columns, task list status, task item ordering and read sessions. Opening an older database with the v1 generic `memories` table automatically migrates rows into the matching human tables (preserving ids, keys, tags, task checklist items and reads) and drops the legacy table.

SQLite access uses Node's built-in `node:sqlite` (`DatabaseSync`), with `better-sqlite3` as a fallback if installed. WAL mode uses `synchronous=NORMAL`, short native `busy_timeout=50ms` plus jittered `BEGIN IMMEDIATE` retry up to a 10s deadline, memory temp store and bounded page cache; connection-setup PRAGMAs also retry transient lock contention so multiple containers can open a shared DB concurrently. Existing up-to-date databases skip schema DDL/write locks on open. Multi-statement memory/task/journal/worker/collab mutations run under re-entrant `BEGIN IMMEDIATE` transactions so concurrent agent sessions/processes sharing one DB cannot lose updates or create duplicate keys; collab state cache invalidates by raw SQLite metadata and cryptographic/mailbox I/O happens outside short write locks. Task-list reads batch-hydrate all checklist items with one child query rather than one query per task list row; `saveTaskItems` diffs rows by position (insert/update/delete only changed checklist rows) preserving stable task-item ids and `created_at`, avoiding delete-all/reinsert-all write amplification during per-item agent execution. Worker idle processing reuses pre-audit scans when no generation decision changed state.

## Development

```sh
npm install
npm run typecheck
npm test
```

`npm test` runs the store/plugin tests with Node's built-in test runner and TypeScript type stripping (`node --experimental-strip-types --test`). Tests use Node's built-in `node:sqlite`, so Node.js >= 22.5 is required.

### Docker multi-container isolated testing

`scripts/docker-test/` contains an isolated multi-container harness (`run_multicontainer_suite.sh`, modes `unit/store/collab/runtime/full`) and a large autonomous system-development simulator (`run_large_system_simulation.sh`) using `node:22-bookworm-slim`, `--network none`, capability dropping, per-task mounts and per-run SQLite/mailbox data. See [`scripts/docker-test/README.md`](scripts/docker-test/README.md) for server layout, commands and regression baselines.

Four parameterized Aurora autonomous hierarchy regressions completed with zero failures/violations:

| run | domains×workers×directives×items | containers | directives | checklist items | memory records | task/item rows | encrypted mailbox files | wall time |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `large_system_r1` | 8×3×10×20 | 33 | 80 | 1,600 | 754 | 160 / 3,200 | 328 | 88.0s |
| `large_system_r2` | 10×4×12×20 | 51 | 120 | 2,400 | 1,142 | 240 / 4,800 | 490 | 142.7s |
| `large_system_r3` | 12×3×9×25 | 49 | 108 | 2,700 | 1,082 | 216 / 5,400 | 444 | 149.3s |
| `large_system_r4` | 6×2×8×50 | 19 | 48 | 2,400 | 446 | 96 / 4,800 | 198 | 61.0s |

Additional high-intensity/cluster regressions also pass with zero failures/violations: `intensity_r5` 61 containers/2,880 items; `intensity_r6` 31 containers/6,000 items; optimized incremental task-item run `intensity_r6_optimized1` 31 containers/6,000 items zero violations; enlarged mixed suite `intensity_full_round3` store13,284 actions +1,100 encrypted messages +3 real OpenCode cycles; concurrent mixed `intensity_concurrent_round4`; cluster matrix `cluster_matrix_r1` three independent encrypted clusters simultaneously totaling68 containers/142 directives/2,370 items.

Structure/conversation-digest regressions (`summary_full_r1`) validate the read-only `collab_thread_summary` tool/module on v0.0.8 code. Normalized-collaboration-message regressions (`norm_full_r1`, `norm_large_r1`) passed v0.0.7 with zero failures/violations. Earlier encrypted-state optimization regressions (`opt_full_r1`, `opt_large_r1`) passed v0.0.6 with failures=0/violations=0.

Security-hardening regressions (`security_full_r2`, `security_large_r1`): isolated typecheck+124 tests, multi-container SQLite/collab/runtime suite failures=0; `security_large_r1`33 initial containers+66 lifecycle executions/64 directives/960 items zero violations with encrypted identities unlocking via0600 key sidecars across fresh containers. Collab oversized malicious spam files are now verified as removed rather than quarantined.

Ultra-scale complex development + anthropomorphic restart survival lifecycle regressions (`scripts/docker-test/run_large_system_simulation.sh`, `large_system_lifecycle.mjs`): `hyper_system_r1` 16 domains×5 workers×12 directives×30 items with12 services/domain and3 sleep/wake cycles —97 initial containers +291 lifecycle container executions,192 encrypted directives,5,760 deliverables, zero failures/violations; `hyper_system_r2`24 domains×6 workers×8 directives×20 items with16 services/domain and3 lifecycles —169 initial containers +507 lifecycle executions,192 directives,3,840 deliverables, zero failures/violations. Each container is destroyed/recreated across wake cycles while recalling persisted memories/journal/tasks/goals, writing wake diary+reflection+handoff entries, and verifying exact heartbeat/memory/journal deltas and SQLite integrity on every node. See [`scripts/docker-test/README.md`](scripts/docker-test/README.md).

Source layout:

```
src/
├── index.ts     plugin setup: tools, hooks, command, skill synthesis, idle audit/watchdog
├── store.ts     SQLite MemoryStore: human tables schema, migration, CRUD/search/stats
├── tasks.ts     checklist parsing/rendering and item updates
├── audit.ts     autonomous auditor prompt builder and strict JSON decision parser
├── collab.ts    explicit signed authorization tokens, persistent Node identities, AES-GCM/X25519 envelopes, mailbox/quarantine, collaboration links and management hierarchy enforcement
├── worker.ts    heartbeat/planning/reflection prompt builders, journal formatting, tool activity classifier, worker status lines
├── curate.ts    applies audit decisions into human tables/goals/tasks/memories
├── format.ts    context injection block builder and record formatting
└── schemas.ts   JSON Schemas for every tool's input
test/
├── store.test.ts          SQLite lifecycle, search, status reconciliation, file persistence
├── human-schema.test.ts   human table structure and legacy v1 migration
├── curate.test.ts         audit update routing/strict kinds/fallback keys/task matching
├── config.test.ts         option defaults, numeric parsing and clamping
├── format.test.ts         strict injection budget and formatting behavior
├── tasks.test.ts          checklist parsing/fences/CRLF/task updates
├── collab.test.ts         signed auth/tamper/replay/crypto/mailbox/quarantine/capability/hierarchy delegation tests
├── audit.test.ts          JSON decision candidate extraction
└── plugin.test.ts         hooks, injection, skills, task loop, audit/timeout, planner/reflection/journal/heartbeat/budget/recovery behavior
```
