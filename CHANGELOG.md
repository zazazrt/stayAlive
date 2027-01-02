# Changelog

## v0.0.8 — 2027-01-01

Structural modularization and human-like collaboration oversight feature release.

### Added
- New pure module `src/collab-summary.ts`: deterministic conversation-thread digest grouped by explicit threadId or resolved reply_to chain root (cycle/missing-parent safe).
- New read-only tool `collab_thread_summary`: per-link/thread inbound/outbound/reply/task-assign/task-report/pending counts, status/type counts, first/latest timestamps, latest message direction/type/status/preview and `needsReply` state; supports link_id/thread_id/limit filters, newest activity first.
- Tool summary returns metadata totalThreads/matchedMessages/returned/latestThreadId; no mailbox reads, sends, decrypt-envelope ingestion or automatic interaction side effects.
- Service API `CollabService.threadDigests()` delegates to the pure module to keep `collab.ts` from accumulating more presentation/aggregation logic.

### Validation
- Local `npm run typecheck` +124 tests pass; new pure-module/service/plugin-tool invocation tests cover grouping/filtering/sorting/counts/needsReply/reply-chain cycles.
- Remote `summary_full_r1`: isolated124 tests(123 pass/1 skip)+SQLite/collab/runtime container suite failures=0,resultFiles89.

## v0.0.7 — 2027-01-01

Deep collaboration-message storage/runtime normalization release.

### Optimization
- Added normalized SQLite `collab_messages` table (schema version3): message rows live outside monolithic `collab.state.v1`, while state JSON retains identity/links/invites/accepted-task metadata.
- Send/receive/status mutations update only changed message row(s) via `collab_messagesApply({upserts,deleteIds})`; removed/pruned messages transactionally delete rows. Incremental encrypted-field reuse continues row-by-row.
- Direct persisted-row field comparison replaces per-save signature allocations; bounded encrypted-field/HKDF-key caches retain live-state bounds.
- Legacy monolithic-blob databases migrate atomically on first write (`collab.messages.normalized.v1=1`); legacy messages stay decryptable.
- Monotonic `messageRevision` advances on normalized row changes so other processes reload changed message status/content.
- Local120-message benchmark (800-byte payloads): total611.6ms vs v0.0.6 1,247.7ms(**2.04x faster**) vs v0.0.5 2,835.8ms(**4.64x faster**); send313.6ms vs675.6ms(2.15x),sync296.9ms vs570.7ms(1.92x),read1.0ms vs1.4ms; state JSON2,241/2,613 chars vs v0.0.6 55,900/57,617(**-96%**); closed SQLite files253,952 bytes vs311,296/319,488(**-18.4%/-20.5%**).
- Omitted unused secondary indexes on `collab_messages` (loads use row_order primary key; mutations use UNIQUE id autoindex), reducing write amplification.
- Added regressions for normalized rows/encrypted compression reuse, legacy blob migration/decrypt/reopen, cross-process revision reload, schema version3.

### Validation
- Local typecheck +121 tests pass.
- Remote `norm_full_r1`: unit121 tests(120 pass/1 skip)+full isolated multi-container SQLite/collab/runtime suite failures=0.
- Remote `norm_large_r1`: encrypted lifecycle restart simulation failures=0/violations=0; normalized table rows root35/manager25/worker9, messagesInMeta=0, root stateChars10,668 vs prior41,441(-74.3%), DB/key mode600.
- Final no-secondary-index schema revalidated remotely: `norm_unit_final`121 tests(120 pass/1 skip)/failures=0; `norm_large_r2`13 initial+13 lifecycle executions,failures=0/violations=0,13 wakes exact deltas,root table20 rows with only UNIQUE-id autoindex,rootStateChars8666.

## v0.0.6 — 2027-01-01

Deep encrypted-state storage/runtime optimization release.

### Optimization
- Eliminated O(messages²) repeated at-rest encryption during collaboration state writes: unchanged identity-private-key and message-payload ciphertext is reused via a live-state-bounded incremental cache keyed by semantic field context; changed plaintext still gets fresh random AES-GCM IV.
- Added authenticated compression `enc:v2` for large encrypted fields (>=256 bytes when compression saves space) using raw DEFLATE before AES-GCM with bounded decompression maxOutputLength4MB; small/legacy `enc:v1` fields remain supported.
- Added bounded1024-entry HKDF derived-field-key cache preserving per-context key/AAD binding.
- 120 messages×800-byte local benchmark: send2.06x faster,sync2.47x faster,read6.41x faster,total2.25x faster; state JSON67% smaller; SQLite files37–38% smaller.
- Added regression coverage for compressed encrypted fields, no plaintext leakage, stable ciphertext reuse across subsequent saves/reopen and state-size reduction.

### Validation
- Local typecheck +119 tests pass.
- Remote `opt_full_r1` full isolated unit/multi-container SQLite/collab/runtime suite failures=0.
- Remote `opt_large_r1` encrypted lifecycle restart simulation failures=0/violations=0.

## v0.0.5 — 2027-01-01

Deep structural optimization and security hardening release.

### Security hardening
- Added `src/storage-security.ts`: owner-only SQLite/key preparation, sidecar permission enforcement, symlink/non-regular rejection, secure private directories, bounded `O_NOFOLLOW|O_NONBLOCK` mailbox fd reader and AES-256-GCM field encryption for collaboration secrets.
- Collaboration identity Ed25519/X25519 private keys and message payload text are encrypted at rest in SQLite under a random256-bit sidecar master key (`<db>.stayalive-key`0600) or injected `STAYALIVE_SECRET_KEY` / `STAYALIVE_SECRET_KEY_FILE`; legacy plaintext migrates on save; missing/invalid/permissive key files fail closed.
- Mailbox hardening:0700 owned directories, symlink/special-entry rejection via `lstat`+`O_NOFOLLOW`, regular-file fd verification/size bound/growth detection, malicious oversized entries removed instead of archived, bounded directory scan, archive pruning once per sync batch instead of quadratic per-file sorts.
- Envelope profile v2: full transcript-bound HKDF (including identity encryption keys/link/message/seq/sentAt/ephemeral key/nonce seed), HKDF-derived AES-GCM IV, zero-DH rejection, signed/AAD encryption profile binding; legacy envelope decryption retained.
- `auto.receive` no longer defaults on when approval capability arrays are omitted; requires explicit capability listing.
- Failed collab transactions invalidate in-memory state cache; expired incoming invites persist committed expired state before error; SQLite symlink database paths rejected.
- Tool JSON schemas now bound memory content/key/tag/scope/query sizes and task item counts/lengths/work-log field sizes.
- Search scoring computes facade/score once per candidate instead of twice per comparator call; prepared-statement cache capped at256 entries.

### Validation
- Local typecheck and118 tests pass (added security regression suite).
- Remote `security_full_r2`: isolated unit tests + store/collab/runtime multi-container suite failures=0. Initial `security_full_r1` exposed intended policy change (4 oversize spam files removed instead of quarantined); verify updated accordingly.
- Remote `security_large_r1`:33 initial containers+66 lifecycle restart executions,64 encrypted directives,960 items, failures=0/violations=0; encrypted identities survive container restart via0600 key sidecars.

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
