# Changelog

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
