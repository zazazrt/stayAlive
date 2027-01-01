# Changelog

## v0.0.4 — 2027-01-01

Ultra-scale complex development simulation + anthropomorphic survival lifecycle validation release.

### Simulation harness evolution
- Large system simulator now supports configurable `SERVICES_PER_DOMAIN`, `MAX_MESSAGES`, `AGENT_MEMORY`, `AGENT_CPUS`, lifecycle memory/cpu limits.
- Root architecture work packages now span sixteen engineering phases/services and carry phase/services_involved/acceptance_gate metadata, simulating complex distributed-system development assignments across domains.
- Added `large_system_lifecycle.mjs` and `LIFECYCLE_CYCLES` orchestration: every agent container exits and a fresh container wakes against its durable SQLite state; it recalls memories/journal/task/goal persistence, writes wake diary memory + reflection + sleep/handoff journal, advances heartbeat/cycle counters, enters reflect/active lifecycle state, and verifies exact before/after deltas + SQLite integrity.
- Added `hyper_system_r1` / `hyper_system_r2` ultra-scale baselines (97 and169 initial containers;291 and507 restart/wake container executions; zero violations across all lifecycle wakes).
- SQLite aggregate checks across all ultraruns: integrity_check ok on every DB, zero duplicate keys, bounded collab stateChars, stable persisted task/item rows across restart cycles.

### Validation
- Local typecheck and107 tests remain green.
- `hyper_system_r1`:16 domains×5 workers×12 directives×30 items,twelve services/domain,3 lifecycle cycles;5,760 deliverables;zero failures/violations.
- `hyper_system_r2`:24 domains×6 workers×8 directives×20 items,sixteen services/domain,3 lifecycle cycles;3,840 deliverables;zero failures/violations.

## v0.0.3 — 2027-01-01

Performance and cluster-validation patch.

### Optimization
- Incremental SQLite `task_items` persistence: checklist updates now diff by position and only UPDATE/INSERT/DELETE changed rows instead of deleting/reinserting every item on every content update. Preserves unchanged row ids and `created_at`, eliminates O(items²) write amplification during long-running autonomous per-item checklist execution.
- Added regression test verifying stable `task_items` row ids/created_at across in-progress/completed updates and correct positional shift/delete behavior.

### Cluster / scale validation
- Added `scripts/docker-test/run_cluster_matrix.sh`: launches multiple independent encrypted clusters simultaneously with isolated DB/mailbox/container prefixes.
- `cluster_matrix_r1`: alpha/beta/gamma clusters concurrently totaling68 containers,142 encrypted directives and2,370 completed checklist items; all exits0/failures0/violations0 in~178s.
- `intensity_r6_optimized1`: 31 containers,150 directives,6,000 items, zero failures/violations — validates incremental task-item persistence at density limit.
- Additional intensity rounds: `intensity_r5`61 containers/2,880 items; `intensity_full_round3`13,284 SQLite actions+1,100 encrypted messages exactly-once+3 real OpenCode cycles; concurrent mixed round4 both workloads exit0.
- Local tests: `npm run typecheck` and107 tests pass.

## v0.0.2 — 2026-12-31

Patch release focused on Node 22/container reliability plus multi-container test automation.

### Fixes
- Keep audit/generation timeout timer referenced while `Promise.race` awaits generation; prevents Node 22 standalone worker/test event-loop early exit and `cancelledByParent`.
- Retry all SQLite connection-setup PRAGMAs (`cache_size`, `journal_mode`, `synchronous`, `wal_autocheckpoint`, bounds/pragmas) under jittered lock contention; fixes `database is locked` when multiple Docker containers open the same SQLite DB concurrently.
- Jittered bounded `BEGIN IMMEDIATE` acquisition (short native wait + randomized backoff deadline) improves multi-container SQLite writer fairness and latency tails.
- Remove committed release binaries/directory from repository; release assets are built dynamically by GitHub Actions from tagged source.

### Testing automation & regression baselines
- Added `scripts/docker-test/`: isolated Docker multi-container harness for unit/store/collab/runtime/full suites and autonomous Aurora large-system hierarchy simulation.
- Node 22 container: 106 tests pass; multi-container SQLite suite 11,376 actions zero errors/no duplicate keys; encrypted collab two waves 560 messages exactly-once/spam quarantine; real compiled OpenCode runtime smoke cycles pass.
- Large autonomous development simulations (`large_system_r1..r4`): up to 51 containers, 12 domains, 40 workers, 120 directives and 2,700 checklist items; all failures/violations zero, mailbox quarantine zero, SQLite integrity ok. Full matrix in `scripts/docker-test/README.md`.

## v0.0.1 — 2026-12-31

First public offline-installable release of stayAlive for OpenCode v2.

### Highlights
- Durable SQLite-backed memory, tasks, goals, skills, work journal and autonomous worker heartbeat/reflection/planning loop.
- Explicitly authorized encrypted OpenCode-to-OpenCode collaboration:
  - Ed25519 signing identity + X25519 encryption identity with nodeId fingerprint binding.
  - Mutual signed invite → explicit local authorize → signed response → complete activation; no unauthorized automatic interactions.
  - Peer collaboration mode and hierarchical management mode with parent/child roles, delegated depth budgets, single-parent rule, signed ancestor-cycle checks, directional capabilities and revocation.
  - Ephemeral X25519 ECDH + HKDF-SHA256 + AES-256-GCM + Ed25519 authenticated envelopes, replay sliding window, encrypted mailbox files with quarantine/manual token fallback.
- Human-like authorized conversation and management:
  - Authenticated thread_id/reply_to conversations, reply/list history.
  - Explicit opt-in `auto.receive` capability enables bounded idle authorized mailbox relay with untrusted-data prompts, per-link hourly rate limits, pause suppression, failure restore + exactly-once confirm, no automatic reply/task execution.
  - Encrypted hierarchical task directives (`collab_task_assign`), explicit task acceptance (`collab_task_accept`), derived checklist progress/results reporting (`collab_task_report`) with truthful-completion guard and proactive continuation reminders.
- SQLite/concurrency hardening:
  - WAL + synchronous=NORMAL + busy_timeout=10000ms + bounded page cache/temp_store tuning.
  - Re-entrant write transactions across MemoryStore compound operations and Collab state mutations for multi-process agents sharing one DB; upsert existing-key races serialized.
  - Up-to-date schema fast path avoids DDL/write-lock on every session/process open.
  - Collab state cache invalidates from SQLite raw metadata so multiple instances see fresh seq/message/link state.
  - Crypto verification/decryption and mailbox filesystem I/O moved outside short SQLite write locks.
  - Collab history bounded by message count and total character budget.
- Verification:
  - `npm run typecheck` and `npm test` (106 tests passing).
  - Concurrent multi-process multi-agent stress: shared SQLite DB with 8 agents × 3 waves = 11,376 actions, zero SQLITE_BUSY lost updates or duplicate keys; hierarchical collab encrypted mailbox with concurrent senders/live receiver/spam across waves = 560 messages delivered exactly once across two release-stress waves.
  - Offline installation artifacts tested with real compiled OpenCode runtime smoke.
