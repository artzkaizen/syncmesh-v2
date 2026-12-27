# Findings and required repairs

Status vocabulary: **R** = independently reproduced here; **S** = source-confirmed behavior or missing implementation; **V** = design/exposure risk requiring additional validation. Severity describes impact under the stated deployment conditions. P0 blocks a secure correctness claim; P1 blocks the affected production feature; P2 is a contract, integration, or operational gap. No finding below implies that every application configuration is exploitable.

All paths are relative to the repository. Anchors name functions as well as files because this is a moving, uncommitted working tree. The forensic tests are in [reproduce.test.ts](reproduce.test.ts). They assert broken behavior intentionally; they must be inverted and promoted into their owning packages when repaired.

## F01 — Admission depends on batch boundaries — P0 / R

**Source:** `packages/engine/src/{admit,overlay,ruling,rules}.ts`, especially `createOverlay` and the pre-fold policy check.

Reproduction: A inserts an archived note at stamp 300. B has an earlier insert at stamp 100 with `archived=false`, then an update at stamp 400. Updating is allowed only while the held row is unarchived. Receiver C first receives A. When B's two events arrive together, the approximate overlay replaces A's archived row with B's losing insert, permitting the update. When they arrive separately, the actual LWW fold preserves `archived=true`, and the update is refused. The final title is `changed` versus `old`.

The overlay explicitly does not implement the merge kernel; its `records` enumeration also delegates to the pre-batch state. Repairing the overlay to use the exact reducer is necessary, but **insufficient**: policies evaluated against receiver-current mutable state still vary with missing events, delivery order, and policy history.

**Required repair:** separate immutable-evidence admissibility from mutable authoritative decisions. A replicated event references its immutable capability and schema/policy version. Restrict peer-admitted rules to a reviewed deterministic subset. Use durable authority outcomes for cross-row and mutable constraints. Until then, gate these policy combinations as experimental rather than implying universal convergence.

**Acceptance:** permutation, batching, duplicate, delayed-grant, and restart schedules produce the same durable admitted evidence and final projection. Include losing inserts, deletes, related-row rules, policy changes, and equal-stamp ties. Sorting available events by HLC does not solve incomplete history.

## F02 — Checkpoint rows are bound, adopted coverage is not — P0 / R

**Source:** `packages/transport/src/join.ts`, `isVouched`, `onManifest`, `complete`; `packages/wire/src/checkpoint.ts`, `verifyCheckpoint`.

The certificate signs rows' state hash, coverage, and optional partition. The join code verifies the signature and row hash, reduces the result to a boolean, then constructs installed coverage from `held.at` and scope from the separate manifest. It does not compare the manifest claims to the decoded signed claims.

Reproduction at the join protocol seam: issue a valid authority certificate over empty rows and empty coverage; answer a requested snapshot with those rows and that certificate but claim author A through sequence 999. The receiver adopts 999 and reports `{provisional:false}`. No authority signing-key compromise is required for this substitution; a peer able to answer the join and possess the valid certificate can alter the unsigned manifest. Full transport exploitation was not separately exercised.

**Required repair:** make verified certificate data the sole authority for adopted scope and frontier. Compare the request, complete manifest, row set, schema/projection generation, issuer epoch, and signed coverage as one object before installation. Reject scope widening and unsupported versions. Bind page count, sizes, and content hashes in a canonical manifest. Do not accept a boolean verification result where downstream code needs verified fields.

**Acceptance:** mutate every unsigned manifest field while retaining a valid certificate; no forged frontier or wider scope may install. Test empty snapshots, scoped snapshots, duplicate/out-of-range pages, missing last pages, replayed certificates, and authority-key rotation.

## F03 — Snapshot rows and durable coverage disagree — P0 / R

**Source:** `packages/engine/src/snapshot.ts:installSnapshot`, `engine.ts:createSnapshotPath` wiring, `fold.ts:persist`.

Installation merges and publishes in-memory state, persists using the current coverage, then adopts incoming coverage. Durable rows therefore contain events absent from durable cursors. The reproduction installs a counter value of one, loads exactly the persisted state/cursors into a restarted engine, and replays the original event; the result is two. This explicitly models restart state; it is not a claim that every SQL adapter's automatic boot takes exactly this path.

Raw counter deltas are not idempotent. Their normal-form merge may be a join, but reapplying `{'+':1}` still increments an author's total. “Coverage last” prevents one class of lost data while creating a different replay error unless the pair commits atomically or replay can identify already-incorporated deltas.

**Required repair:** stage a snapshot generation and atomically commit rows, qualified frontier, projection/schema version, and active-generation pointer. Publish memory after commit. Where stores are physically separate, use a recoverable generation/WAL protocol with explicitly tested crash ordering. Never infer applied coverage from a received snapshot alone.

**Acceptance:** power-cut/process-kill at every persistence boundary, counters/sets/documents as well as LWW, empty state, and concurrent live tail. Both old and new recoverable generations must be internally consistent.

## F04 — Store rollback does not roll back engine memory — P0 / R

**Source:** `packages/engine/src/writes.ts:createWritePath`, `fold.ts`.

The fold mutates held state and coverage inside the storage transaction before persistence succeeds. With an injected failing state commit and a discarded transactional log, `mutate` returns Err while `state()` contains the row and coverage reports sequence one. Suppressing the notification does not restore state; later reads/writes can observe the uncommitted result.

**Required repair:** stage all observable structures—projection, coverage, feeds, pending admission transitions, undo metadata, operation state—and publish one generation after commit. A scoped SQL rollback is not a rollback of JavaScript maps. For non-atomic adapters expose a weaker contract or refuse durable mode. A restart-and-replay escape hatch must be explicit and block operations until recovery completes.

**Acceptance:** fail log append, operation insertion, state commit, cursor commit, transaction commit, and post-commit notification separately. An Err before durable acceptance leaves no observable write; an ambiguous commit returns an operation ID whose persisted status resolves ambiguity.

## F05 — Auth lifecycle can resurrect a signed-out principal — P1 / R + S

**Source:** `packages/client/src/auth.ts:createAuth`, `handles.ts:openHandles`, `packages/storage/src/writer.ts:actorDenies`.

A pending initial provider promise resolves after `signOut` and calls `update`, restoring the old principal. The API declares initial/refresh/expired reasons, but this implementation only invokes initial; provider rejections are swallowed, synchronous provider throws escape before `Promise.resolve`, and expiry affects `principal()` without updating the status snapshot. Handles cache the principal used at construction.

Missing actor skips the actor check in the writer. Device grants can still enforce another boundary, so this is not evidence of unrestricted remote privilege escalation. It is evidence that “auth configured but unavailable” and “trusted unauthenticated mode” must not share the same undefined value.

**Required repair:** generation-fenced, abortable session state machine; refresh scheduling and retry; exact identity continuity for refresh; explicit account switch; immediate write fencing before asynchronous sign-out cleanup. Every operation resolves auth from the active generation, or a stale handle fails. Separate trusted admin construction from application construction.

**Acceptance:** initial result after sign-out; refresh after account switch; expiry while offline; three refresh cycles; simultaneous 401s; failed stop/purge; cached handle across expiry; provider sync throw and rejected promise.

## F06 — HTTP idempotency lacks request identity binding — P1 / R + S

**Source:** `packages/orpc/src/http.ts:createHandler`, `idempotency.ts`.

A supplied request ID alone keys the stored answer before handler execution. Reusing `shared` with `{tenant:'alice'}` and then `{tenant:'bob'}` returns Alice's answer to both calls in the reproduction. Actual cross-user exposure depends on endpoint authentication and whether the application isolates the store. The current generic handler cannot establish that safety itself.

The default store is in memory; effect and answer persistence are separate; in-flight coordination is process-local. A dedup cache does not provide exactly-once external effects or cross-instance atomicity.

**Required repair:** authenticate before cache lookup; namespace by application, verified subject, scope, procedure/version, and key; bind a canonical input digest. Same key with different digest returns `IdempotencyConflict`. Store command result and DB effects atomically; use a transactional outbox for external effects. Specify dedup retention and post-expiry behavior.

**Acceptance:** cross-subject/key/route/body collisions, concurrent servers, crash after commit before response, cache expiry, and retries across deployment versions.

## F07 — localStorage failure creates sequence holes — P1 / R

**Source:** `packages/storage/src/local-storage.ts:appendAll`, lines around `saveHead` then `saveLog`.

An injected quota failure on the log write consumes sequence one. The next successful event is sequence two and the durable log contains only two. Any protocol assuming a contiguous author prefix needs a defined representation/recovery for this hole.

**Required repair:** use a transactional persistent adapter for the durable contract. If localStorage remains, atomically persist one versioned record containing head and log, or implement a journal whose committed reservations/skips are unambiguous. Simply reversing writes is not a complete answer: author identity reuse and crash recovery must also be handled.

**Acceptance:** failure of every `setItem`, partial/corrupt values, reload, repeated recovery, storage eviction, and restored device keys over a missing log.

## F08 — Browser advisory caches accept stale results — P2 / R

**Source:** `adapters/browser/src/asked.ts:createAsked`.

`forget()` clears answers but neither fences nor cancels pending requests; it even returns early when answers are empty. A pending permission answer resolves after invalidation and repopulates the cache. The reproduction returns true after a new generation should answer false. This establishes stale advisory state, not a bypass of server/engine enforcement.

**Required repair:** include host/session/policy generation in request identity; discard results from prior generations and clear in-flight dedup accordingly. Keep `can` explicitly advisory and capable of returning unknown.

## F09 — CBOR decoder has no nesting budget — P1 / R

**Source:** `packages/wire/src/cbor-decode.ts:Reader.value/array/map`, `decodeCbor`.

A 100,001-byte CBOR value made of nested singleton arrays throws instead of returning a malformed-data Result in Bun 1.4.0. A smaller 20,001-byte value was accepted in this runtime; the failure threshold is runtime-dependent. The decoder recurses without a depth budget. This is a decoder-boundary reproduction, not a demonstrated remote process termination through every transport.

**Required repair:** enforce depth, item, byte, string, and work budgets before recursive descent or use an iterative bounded parser. Apply limits consistently across relay, peer, snapshot, document, and blob paths. Catch exceptional decoder failures at the network boundary without treating malformed input as retryable storage failure. Differentially test Rust and JS canonical acceptance.

## F10 — Offline blob creation conflates local storage and transfer — P1 / R + S

**Source:** `packages/client/src/blobs.ts`, `packages/storage/src/blob.ts`.

With no transports, `put` reaches local storage and returns `NoSuchCapability` rather than a reference the offline application can retain. The test exercises this result path; source inspection establishes the store-before-transfer ordering. With transport objects lacking upload capability, the loop can complete without an actual remote upload. Durable mesh construction does not by itself make the default memory blob cache durable. Fetch is sequential; the stream path buffers the whole object; retention bookkeeping is in memory.

**Required repair:** a successful local durable file commit returns a stable content reference independent of networking. Transfer has its own durable operation, capability check, resumable chunks, integrity checks, cancellation, quotas, encryption mode, and pin/GC policy. Memory mode must advertise process-only durability. Treat a cache-write failure as observable evidence.

## F11 — Current grant lookup is not historical authorization — P0 / S

**Source:** `packages/engine/src/author.ts`, `packages/wire/src/grant-registry.ts`, `packages/client/src/grants.ts`.

Author checks use event stamps for parts of expiry/revocation evaluation, but the grant registry exposes a current newest/live grant and can return no grant based on receiver wall time. Boot removes expired/unverifiable durable grants; some persistence Results are discarded. A historical event can therefore lose the evidence needed for stable admission.

**Required repair:** retain immutable capability evidence addressed by hash/epoch, separate from current UI membership. Define revocation as a precise protocol: authority order, bounded offline lease, or explicit epoch cut with deferred outcomes. An author-controlled HLC cannot prove “written before revocation” against a malicious author. State the offline security tradeoff rather than hiding it behind timestamps.

## F12 — Quarantine is volatile and can stop propagation — P1 / S

**Source:** `packages/engine/src/{quarantine,admit,interest}.ts`.

Refused/deferred entries live in per-reason in-memory maps with bounded FIFO eviction (128), and the replicated log holds fresh admitted entries. Forwarding reads the log. An intermediate peer without the needed grant/schema can consequently become a permanent barrier for evidence that another peer could process. Retry triggers cover only some lifecycle changes.

**Required repair:** durable bounded verified inbox with reasons, dependencies, retention, and retry scheduling; distinguish deferred from permanently rejected. Preserve origin bytes. Do not forward arbitrary signed garbage: enforce transport authorization, resource budgets, scope routing, and proof requirements before accepting custody. Receipt the correct stage.

## F13 — Row identity/partition can be first-arrival dependent — P1 / S

**Source:** `packages/kernel/src/apply.ts:mergeRecord` (`current.partition ?? record.partition`); `packages/schema/src/manifest.ts:keys` documentation.

Kernel rows are keyed by table/key, and a row retains the first partition seen. The schema explicitly acknowledges order-sensitive collisions for natural keys under owner rules. A single scalar PK cannot silently mean the same row in multiple independently writable scopes.

**Required repair:** immutable scoped row identity `(scope, table, key)` or a globally unique, cryptographically bound creation identity. Changes cannot reassign owner/scope. Natural-key uniqueness belongs to an authority or an explicit deterministic collision policy. Per-scope physical databases help but do not repair unsafe mixed-scope engine/snapshot inputs by themselves.

## F14 — Rust client is not an enforcement-equivalent peer — P0 / S

**Source:** `crates/syncmesh-client/src/engine.rs`, opening module contract: “No validator yet.”

Rust verifies/folds but lacks the TypeScript schema-and-policy ladder. The relay's presence map in `room.rs` also retains only one frame per peer, whereas the TypeScript surface has row/topic presence. Passing merge/wire vectors does not establish application authorization or behavioral parity.

**Required repair:** define signed protocol capability profiles and forbid a deployment from relying on enforcement that the chosen runtime lacks. Either implement the same deterministic admission semantics with shared behavioral vectors, or explicitly constrain Rust to an opaque relay/trusted role. Do not claim complete native client parity until demonstrated.

## F15 — Retention-floor errors lack a full client recovery state machine — P1 / S

**Source:** `packages/relay/src/session.ts`, error-frame dispatch; retention/join paths.

The session special-cases version refusal and closes on other errors. A client behind a retention floor needs checkpoint acquisition, verification, atomic installation, and replay of its own pending intent—not repeated reconnect to an unavailable history range. Arrival-time-based retention is a sound existing choice, but is not the recovery protocol.

**Required repair:** typed `reset-required` response carrying eligible checkpoint metadata and reason; snapshot recovery integrated with durable outbox and progress. Never silently wipe local pending writes. Lost last snapshot pages also need bounded timeout/retry while a socket remains alive.

## F16 — Read coverage and flush overstate what callers can infer — P1 / S

**Source:** `packages/client/src/{read-coverage,flush}.ts`; `packages/tanstack-db/src/index.ts`.

Read coverage counts transport readiness plus optional `caughtUp`; a transport with no `caughtUp` can count as completed. The captured checkpoint is local cursors, not a query-specific source certificate. Completions lack query/scope/auth/reconnect generation. `flush()` settles transport queues, swallows failures, and is not a delivery, durability, or business-outcome barrier. TanStack readiness after rejected readiness needs the same distinction.

**Required repair:** per-query coverage and generation; explicit local/partial/complete-as-of status; `complete` names source, scope, predicate, policy version, and frontier. An empty partial result is not authoritative absence. Replace overloaded waiting with `operation.waitFor` and `query.waitFor`; retain queue drain under an honest name.

## F17 — Detach safety uses weaker evidence than signed durable custody — P1 / S

**Source:** `packages/storage/src/{detach,dialect-operations,operation-store}.ts`, `packages/client/src/operations.ts`, `packages/transport/src/custody.ts`.

`detachScope` consults `unsettled`; its SQL joins ordinary receipt rows. `operations.ts:settle` writes those from acknowledged cursors. Signed custody exists as a stronger separate path. A peer claim can therefore clear the detach guard without satisfying a signed, trusted, durable-copy policy. Signatures themselves only identify a claimant; they do not prove a remote disk actually committed.

**Required repair:** detach against an explicit custody requirement, trusted holder classes, storage incarnation, and retention promise. Preserve local intent by default when proof is insufficient. Keep destructive forget separate. Test races between eligibility check, new writes, close, and physical deletion under one scope lifecycle fence.

## F18 — SQL and public escape hatches need a trust boundary — P1 / S + V

**Source:** `packages/storage/src/rls.ts`, `packages/client/src/surface.ts`, `handles.ts`, writer/capture paths.

Generated SQL RLS documents SELECT-only enforcement; writes are admitted through capture. Column masking is not implemented in direct SQL, and related-row semantics can differ. Raw driver/query surfaces and `on({as})` are inappropriate as ordinary untrusted application APIs. Type-level read-only ergonomics do not constrain SQL executed by a general `all` method.

**Required repair:** application, server-command, and admin/debug exports with separate capabilities. Publish a policy equivalence matrix and compile unsupported combinations to an error. Real PostgreSQL tests with non-superuser roles, `FORCE ROW LEVEL SECURITY`, owner bypass, connection pooling, and transaction-local identity are mandatory. PGlite/unit tests do not certify those deployment semantics.

## F19 — Document editing has a separate, insufficiently durable intent lifecycle — P1 / S

**Source:** `packages/client/src/document-editing.ts`, `packages/loro`; decision D38.

Debounced draft edits are in memory. Save failure can discard the editing copy; aggregate save does not expose each failure. D38 acknowledges unsaved process loss, missing compaction, follower-tab constraints, native/Hermes constraints, and origin questions for nested Loro operations. An outer signed event does not automatically establish inner document-operation authorship.

**Required repair:** durable draft journal or an explicitly labeled volatile draft mode; per-edit operation status; transactional flushing; CRDT peer binding; migration and compaction frontier; supported-runtime gate. Clarify cursor mapping, undo semantics, deletion, and attachment permissions.

## F20 — Presence attachment is not confidentiality — P1 / S

**Source:** `packages/client/src/presence.ts`, relay presence paths; D39.

A row/topic label organizes presence but does not itself prevent a partition relay or another subscriber from learning it. Signatures establish provenance, not read authorization. Presence membership, rate/size limits, expiry, and E2EE must have their own contract. Rust retention behavior also differs (F14).

**Required repair:** scoped read/publish capabilities, generation and session IDs, monotonic sequence, bounded TTL, reconnect replay of all active topics, and explicit relay-readable versus E2EE mode. Do not persist presence into operation history.

## F21 — CDC transaction and snapshot contracts are incomplete — P1 / S + V

**Source:** `packages/cdc/src/{apply,backfill,capture}.ts`.

Apply emits one event per partition and a separate final unpartitioned watermark. Comments elsewhere still imply a watermark inside the last data event. Replay creates new HLCs. Backfill captures a watermark before scanning but has no generic consistent-source-snapshot token contract. Capture buffers a transaction with no explicit byte budget in the reviewed path.

**Required repair:** define source transaction ID/LSN identity, consistent snapshot+WAL handoff, durable dedup, transaction visibility across partitions, schema drift behavior, and bounded spill/backpressure. Constrain CDC projections to authority-owned tables unless a formal mixed-writer merge is specified. A generic source adapter is not a production PostgreSQL logical-replication connector. Test failover timelines, slot loss, large transactions, DDL, and deletes.

## F22 — First-contact onboarding is incomplete for offline strangers — P1 / S

**Source:** `packages/transport/src/gate.ts`, `byGrant` and `requesting` corridor comments.

The link expects a known remote grant; the requesting corridor is defined but the reviewed wiring does not set it. Two individually authorized devices that have never learned each other's grants need a constrained introduction protocol. “Both have grants” is not enough if neither can transmit the evidence to the other.

**Required repair:** capability-limited pre-auth exchange of issuer-pinned credentials/challenges, separate from data access, with replay/size/rate limits. Test A↔B first contact fully offline and through an intermediate relay, including mismatched issuers and revoked invitations.

## F23 — Advertised radio capability exceeds implementation — P1 / S

**Source:** `native/rn-nearby/ios/WifiAwareEngine.swift`.

Hardware/OS capability detection exists, but `start()` only reports the need for pairing, `pair()` returns unsupported because UI belongs to the app, `connect()` always returns unsupported, and `stop()` is empty. This is an implementation skeleton, not a functioning Wi-Fi Aware transport. AWDL, LAN, and BLE must be assessed independently.

**Required repair:** report implementation availability separately from hardware availability. Keep this capability experimental/unavailable until a complete pair/browse/accept/connect/cancel lifecycle and real-device verification exist.

## F24 — Verification and documentation can imply stronger readiness than they establish — P2 / S

**Source:** root AGENTS/package scripts, chaos lifecycle assertions, `packages/docs/src/index.ts`, API comments and draft decisions.

`vp test` invokes an incompatible runner, while `vp run test` is the working suite. Green chaos tests sometimes assert known divergence. Wire vectors do not test policy parity; mocks do not validate OPFS/radio/real Postgres behavior. The docs package entry is empty; substantial guidance lives elsewhere and some comments are stale (including custody wiring and CDC).

**Required repair:** one documented CI command, explicit expected-failure inventory, generated API contracts and runnable examples, adapter maturity table, and release gates tied to desired invariants. Keep design intent, source behavior, and tested guarantees visibly distinct.

## What should be retained

The small field-merge kernel, signed original envelopes, explicit partitions, origin/device distinction, operation IDs, frozen cross-language vectors, virtual BLE air, scoped stores, anti-entropy machinery, arrival-based retention, boot refusal when compacted history cannot safely rebuild, and Web Locks election are good foundations. BLE already bounds partial assemblies and message bytes. Trusted join rejects unvouched state by default. Those local safeguards should be preserved while repairing the end-to-end contract; none individually proves the whole system correct.
