# stayAlive Security Architecture and Threat Model (v0.0.7)

stayAlive stores long-lived agent memory, lifecycle state, hierarchical collaboration links and encrypted conversations in local SQLite plus an optional filesystem mailbox. Security hardening assumes **one trusted OS user/OpenCode profile owns a database**, while still reducing damage from local file copies, mailbox tampering, prompt-triggered dangerous capability grants and accidental data leakage.

## Implemented controls

### 1. Explicit authorization and capability separation
- Ed25519 signing identity + X25519 encryption identity; `nodeId` is derived from the signing public key fingerprint binding.
- Invite creation, acceptance, explicit local authorization, signed response verification and completion remain separate steps. No link becomes active merely by receiving a token.
- Capabilities are directional (`canCall` vs `canBeCalled`) and only shrink during negotiation; management hierarchy enforces single-parent links, delegated depth budgets and ancestor-chain cycle checks.
- `auto.receive` is **never granted implicitly**: even when an approver omits `approved_requested_capabilities` / `approved_offered_capabilities`, dangerous idle relay capability is excluded unless explicitly listed in the approval arrays. Messages otherwise remain pending for explicit read/sync and never execute/reply automatically.
- Failed authorization mutations invalidate the in-memory collab state cache so SQLite rollback cannot leave phantom links/messages/revocations in memory; expired invitations persist their terminal `expired` status before returning an error.

### 2. Envelope cryptography v2
New envelopes use encryption profile `x25519-hkdf-transcript-aes256gcm-v2`:
- Ephemeral X25519 sender key against recipient X25519 encryption key; all-zero/low-order shared secrets are rejected.
- HKDF-SHA256 derives both the AES-256-GCM key and 12-byte nonce from a transcript bound to protocol/encryption profile, sender/recipient node ids, sender/recipient encryption public keys, link id, message id, sequence, timestamp, ephemeral public key and random nonce seed.
- Ed25519 signature covers encryption profile, routing/message metadata, ciphertext and tag; AES-GCM AAD binds authenticated header fields.
- Replay protection uses message-id uniqueness plus per-link monotonic sequence sliding window (1024 sequences).
- Legacy v1 envelopes remain decryptable only for existing authorized links/databases; new sends always use v2.

### 3. Encryption at rest for collaboration secrets
Private identity keys (`signingPrivate`, `encryptionPrivate`) remain encrypted inside `collab.state.v1`; message payloads are encrypted field-by-field with AES-256-GCM in normalized SQLite table `collab_messages.payload_text` (schema version3). Every field is bound to its semantic context (`collab.identity.signingPrivate`, `collab.identity.encryptionPrivate`, or `collab.message.payload:<messageId>:<linkId>`) through both HKDF subkey derivation and AEAD associated data so ciphertext cannot be transplanted between identities/messages/fields:
- Random 256-bit master key lives outside SQLite at `<dbPath>.stayalive-key` with mode `0600`, created atomically using `O_CREAT|O_EXCL|O_NOFOLLOW`, `fchmod` on the open fd, file fsync and best-effort parent-directory fsync. Existing key files are opened `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`, then ownership/mode/exact32-byte length are checked via `fstat` and bounded reads on that same descriptor. Decryption requires an existing key/keyfile and never creates a replacement key when encrypted state already exists.
- Backup/key deployment can instead inject `STAYALIVE_SECRET_KEY` (32 bytes hex/base64/base64url) or `STAYALIVE_SECRET_KEY_FILE` (absolute path). Never commit or log these values.
- Existing plaintext legacy fields are migrated transparently on next save.
- Large fields (>=256 bytes whose compressed form is smaller) are raw-DEFLATE compressed before AES-GCM and stored as `enc:v2:<iv>:<tag>:<ciphertext>` with bounded decompression (`maxOutputLength`4MB); small fields retain `enc:v1`, both encrypted formats remain decryptable.
- Incremental ciphertext reuse: unchanged identity private-key and message payload fields reuse their previously authenticated ciphertext instead of creating a fresh IV/ciphertext on every state save. Cache entries are keyed by semantic context and only reused while plaintext is identical; changed fields always encrypt with fresh random IV. Cache is pruned to live state records and per-context HKDF field keys are bounded to1024 entries. This changes encrypted history rewrite cost from O(messages²) crypto/HKDF to O(changed fields) without reusing a nonce for a new encryption.
- Normalized message persistence: `collab.state.v1` no longer rewrites/re-serializes full encrypted conversation history on every send/receive/status mutation. Messages live as rows in `collab_messages`; only changed rows are inserted/updated/deleted via direct row-field comparison. Encrypted row payload retains semantic context binding `collab.message.payload:<id>:<linkId>`. Plaintext routing metadata (`direction`,`type`,`link`,`seq`,`status`,`timestamps`,`note`,`thread`,`replyTo`) stays queryable plaintext columns equivalent to prior plaintext metadata in state JSON; payload plaintext is never stored outside encryption.
- Message pruning/max-count/max-character limits delete evicted rows transactionally; legacy monolithic blob state migrates atomically on first write with marker `collab.messages.normalized.v1=1`. A monotonic `messageRevision` advances on normalized row changes so other processes sharing the DB reload updates instead of serving stale status/content. Cache memory remains bounded to live state rows and cleared on failed transactions/corrupt state.
- If encrypted state exists but its key file/key material is missing, invalid length or has group/world permissions, opening fails closed with an explicit error instead of silently generating a new key or discarding trust links.
- SQLite database and `-wal/-shm/-journal` sidecars reject symlinks/non-regular files, must be owned by current UID, are forced exactly mode `0600`, and parent directories reject symlink/non-directory/world-writable-nonsticky configurations. This applies to plain paths and file-backed `file:` SQLite URIs (`file::memory:` / query `mode=memory` remain in-memory). Authority (`file://...`), fragment (`#`) and malformed percent-escape URIs fail closed instead of risking hardening the wrong path; persistent paths merely containing text `mode=memory` are not misclassified. New DB files are pre-created `0600`.
- Database backups must include the key sidecar (for example both `memory.db` and `memory.db.stayalive-key`) or inject matching external key material; copying only the DB intentionally renders payloads/private keys opaque and triggers fail-closed unlock behavior.

### 4. Mailbox filesystem hardening
- Mailbox root/node directories and every intermediate archive segment (`inbox/<nodeId>`, `processed/<nodeId>`, `quarantine/<nodeId>`) reject symlinks, must be owned by current user and are enforced exact mode `0700`; relative mailboxDir configs are resolved before segment checks.
- Inbox entries are inspected with `lstat`, then opened with `O_NOFOLLOW|O_NONBLOCK`; `fstat` verifies the opened descriptor is a regular file and size <= `maxEnvelopeChars + 1024`. Reads are bounded on that same descriptor with growth detection.
- Symlinks/FIFOs/non-regular entries are rejected without reading their targets or archiving them (symlinks/files removed, directories only removed if empty).
- Security-relevant open/type/size/growth failures are typed separately from transient descriptor/permission/I/O errors; transient open/fstat/read/lstat failures leave legitimate queued mail untouched for retry instead of deleting or quarantining it.
- Oversized malicious entries are rejected and removed instead of being moved into quarantine (prevents disk-exhaustion amplification).
- Only bounded regular corrupt envelopes are archived into quarantine; processed/quarantine retention is pruned once per sync batch instead of sorting archive directories per file.
- Directory enumeration caps total raw entries scanned (`5000`, including ignored dotfiles/non-.sac entries) per sync call to avoid unbounded metadata allocation; remaining matching files drain across repeated bounded sync calls.

### 5. Resource bounds and operational hardening
- Tool input JSON schemas bound memory content (~200KB), keys/scopes/tags/queries, task items (<=500 items, <=4000 chars each), work-log fields and collection sizes.
- Collab persisted messages remain bounded by count and aggregate character budget; identities/invites/links/accepted tasks are bounded.
- Prepared-statement cache is capped at 256 entries per connection to stop dynamic SQL variants from retaining unbounded statements.
- Memory search filters/scores candidates once before sorting instead of recomputing facades and substring counts for every comparator invocation.

## Deployment recommendations and remaining threat boundary
- Tool calls are model-invocable. For high-assurance deployments configure OpenCode host tool-permission rules so `collab_pair_create`, `collab_pair_authorize`, `collab_message_send`, revoke/task tools require interactive user approval; code cannot substitute for host UI permission prompts.
- Local processes running under the same OS account can read both DB and key file or inspect process memory while unlocked. Use full-disk encryption/OS keychain isolation and separate OS users/profiles for mutually hostile tenants.
- Current envelope scheme provides sender authentication and recipient-sealed confidentiality but not a full double ratchet/one-time-prekey forward secrecy protocol. If the live node identity private key and its database/key material are both compromised, historical stored messages can be decrypted. Rotate identities and revoke links after suspected host compromise.
- Scope labels (`global`, `project:*`, `session:*`) are organization/search boundaries within a trusted profile database, not a multi-tenant security boundary. Use separate databases for hostile projects.
- Automatic audit/skill curation is prompt-injection exposed by nature; review high-impact pinned/global/skill memories before granting unattended tool permissions.

## Verification
- Local and isolated-container typecheck + tests: `121 tests pass / 0 fail`, covering encrypted-at-rest identity/payloads, semantic field-context transplant rejection, authenticated compressed fields/incremental ciphertext reuse across writes and restarts, normalized table legacy migration/revision reload, fail-closed missing/permissive key files, SQLite symlink/file-URI rejection, symlink/oversized/intermediate-symlink mailbox defenses, transient queue preservation, implicit `auto.receive` denial and persisted expiration/cache rollback.
- Remote `security_full_r6`: isolated unit container118 tests(117 pass/1 filesystem-dependent skip)+multi-container SQLite stress+encrypted collab waves(240/320 messages exactly-once, corrupt spam quarantine20/wave+oversize spam removed4/wave)+real OpenCode runtime smoke, failures=0.
- Remote `security_large_r3`:16 initial containers+32 lifecycle executions,30 directives,300 items,125 encrypted mailbox files; failures=0/violations=0 and DB/key mode600 verified.
- Remote v0.0.6 `opt_full_r1`: unit119 tests+full multi-container suite failures=0; `opt_large_r1`: encrypted lifecycle restart failures=0/violations=0; same-topology root stateChars41,441 vs prior120,970(-65.7%).
- Remote v0.0.7 `norm_full_r1`: unit121 tests(120 pass/1 skip)+SQLite/collab/runtime suite failures=0; `norm_large_r1`: encrypted lifecycle restart failures=0/violations=0 with normalized rows (`messagesInMeta=0`, root35/manager25/worker9 rows) and root stateChars10,668 vs prior41,441(-74.3%); DB/key mode600 verified. Final no-secondary-index schema was revalidated remotely with `norm_unit_final`121 tests(120 pass/1 skip) and `norm_large_r2`13 initial+13 lifecycle executions/failures=0/violations=0, root table20 rows with only UNIQUE-id autoindex.
- Local120-message benchmark (`scripts/docker-test/collab_crypto_perf.mjs`,800-byte payloads): total611.6ms vs v0.0.6 1,247.7ms(2.04x faster)/vs v0.0.5 2,835.8ms(4.64x faster); state JSON2,241/2,613 chars vs v0.0.6 55,900/57,617(-96%); closed SQLite files253,952 bytes vs311,296/319,488(-18.4%/-20.5%).
