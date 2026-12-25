# Research: what the other systems actually promise

This comparison uses public pages fetched on 4 October 2026, including linked documentation and public issue threads. It deliberately separates present documentation from older architectures. Marketing descriptions are not evidence of a consistency or security guarantee. Vendor statements below are documentation claims, not independent certification of their implementations.

## Architecture comparison

| System | Canonical authority / merge model | Local experience | Auth boundary | Lesson for SyncMesh |
| --- | --- | --- | --- | --- |
| Jazz, current v2 alpha documentation | Core authority accepts/rejects writes; mergeable and exclusive transaction modes | Local state with explicit local/global durability | Session/account identity plus server-enforced permissions | Make identity handoff, durability, and transaction mode first-class |
| Zero | Postgres plus server mutators; optimistic local execution and rebase | Reactive partial replica; short disconnect queueing, deliberately not general offline writes | Verified query/mutation context | Query completeness and mutation outcomes must be explicit |
| Electric Sync | Postgres authoritative, HTTP Shape logs | Incremental local materialization; writes supplied by application/backend | Authorized shape proxy or exact-shape gatekeeper | Clear subscription identity, offsets, reset protocol, cache security |
| Ditto | Peer-capable replicated document CRDTs plus cloud/edge topology | Native offline writes over nearby and network transports | Certificate/auth configuration and document rules | Model immutable identity and transport forwarding separately |
| LiveStore | Event log, deterministic SQLite materialization, backend sequence/rebase | Local-first SQL views and events across session/leader/backend layers | Application-provided auth/payload validation | Preserve intent; distinguish UI visibility, leader persistence, backend acknowledgment |
| PowerSync | Source DB authoritative; CDC into local SQLite; upload connector | Durable local changes with upload queue and checkpoint reconciliation | Backend tokens, scoped sync streams, write endpoint authorization | Separate upload acknowledgment from domain outcome and checkpoint inclusion |
| Instant | Integrated graph database, transactions, reactive queries, auth | Cached/offline query behavior with integrated mutation UX | Server CEL rules and integrated auth | Cohesive SDK and clear permission errors; hosted lifecycle caveat below |

These systems solve different problems. Zero/Electric/PowerSync cannot simply supply the semantics of an authority-free peer mesh. Ditto is the closest topology comparison, while Jazz/Instant offer useful SDK cohesion. LiveStore is especially relevant to event durability and deterministic projection.

## Jazz: identity and transaction boundaries

Sources: [authentication](https://jazz.tools/docs/auth/authentication), [lifecycle](https://jazz.tools/docs/auth/lifecycle), [sessions](https://jazz.tools/docs/auth/sessions), [permissions](https://jazz.tools/docs/auth/permissions), [local-first auth](https://jazz.tools/docs/auth/local-first-auth), [how sync works](https://jazz.tools/docs/concepts/how-sync-works), [writing](https://jazz.tools/docs/writing/writing-data), [transactions](https://jazz.tools/docs/writing/transactions), [durability tiers](https://jazz.tools/docs/reference/durability-tiers), [migrations](https://jazz.tools/docs/schemas/migrations).

The current fetched docs describe a v2 alpha model using `createJazzSession`, accounts and Core authority. Do not reuse the older “everything is a CoValue/group with the historical Jazz permission model” comparison without pinning an older version. Several HTTP responses were markdown served from ordinary documentation URLs; the crawler preserves that content rather than assuming HTML.

Useful design details:

- External identity is the exact issuer/subject pair. A stable account handle is distinct from a credential and from a local device. Login-or-register, strict login, registration, and linking an additional identity are different operations.
- Identity assignment is not casually reversible: an already assigned or revoked identity cannot simply be claimed by another account. SyncMesh needs an equally explicit account recovery/linking protocol rather than equating account strings with proof.
- Lifecycle documentation treats credential refresh as continuity of the same identity. A stale refresh result must not supersede a newer credential. Enrollment failure and local persistence failure are different states; a timeout is a bounded failure, not an indefinitely pending login screen.
- Session/account transitions interact with flushing. SyncMesh should additionally make the flush result and local unsent-intent policy explicit; blindly waiting for remote completion offline would make sign-out unusable.
- Mergeable versus exclusive writes state an actual consistency choice. Exclusive operations require authority availability and offer serializable authority-side execution. Mergeable work permits the local experience but does not magically provide every global invariant.
- Permissions examine old/new data and transaction-local writes, with dependency/budget considerations. Advisory permission checks can be unknown. A boolean `can` over incomplete data is not an authorization proof.
- Local and global durability are separate. A successful local update cannot be presented as globally accepted until the authority says so.

**Adopt:** lifecycle generations, identity continuity, explicit durability, transaction-mode names, operation outcomes, and advisory permission uncertainty.

**Do not transplant unchanged:** server-final permission semantics into receiver-local peer admission. Jazz can resolve authority decisions in one place; SyncMesh must either do the same for commands or restrict offline admissibility.

## Zero: complete queries and intentional offline limits

Sources: [mutators](https://zero.rocicorp.dev/docs/mutators), [authentication](https://zero.rocicorp.dev/docs/auth), [queries](https://zero.rocicorp.dev/docs/queries), [connection](https://zero.rocicorp.dev/docs/connection), [schema](https://zero.rocicorp.dev/docs/schema), [sync overview](https://zero.rocicorp.dev/docs/sync), [documentation root](https://zero.rocicorp.dev/).

Zero's current mutator model runs optimistic local work and server-side authoritative work. Server transaction and deduplication belong together. External effects need an outbox or their own idempotency; rerunning a mutator must not send another email or charge a card twice.

Query results distinguish partial and complete. A local result can be immediately useful while still incomplete. A UI should not infer “this record does not exist” from an empty partial cache. This is directly applicable to SyncMesh's global `caught-up` reading, which currently cannot certify an individual query.

Connection documentation resolves a common misleading comparison: writes are allowed during `connecting` and queued to cover short disruptions. After transition to `disconnected`, writes are rejected; `needs-auth` also rejects writes while allowing reads. The default connecting timeout is described as one minute and is configurable. Zero explicitly says it does not generally support offline writes. An optimistic mutation queue is therefore not evidence of an unlimited durable offline-writing contract.

Authentication documents current query/mutation context and reconnect refresh; old CRUD mutators and RLS permission DSL pages sit under deprecated material. Do not design a new API from those legacy examples by accident. Cookie refresh and token refresh have explicit reconnect behavior; 401/403 are visible states.

Schema deployment uses expand/contract sequencing: database changes, replication readiness, API, then client. Compatibility is an operational rollout protocol rather than a TypeScript type update.

**Adopt:** per-query completeness, authenticated server context, transactional deduplication, outbox guidance, and deployment sequencing.

**Reject for SyncMesh's core purpose:** requiring connectivity for every mergeable edit. Instead, provide an explicit command mode with that stronger authority boundary and a separate durable offline mode.

## Electric Sync: narrow synchronization and exact shape identity

Sources: [Sync product](https://electric.ax/sync/), [auth guide](https://electric.ax/docs/sync/guides/auth), [writes guide](https://electric.ax/docs/sync/guides/writes), [shapes](https://electric.ax/docs/sync/guides/shapes), [HTTP protocol](https://electric.ax/docs/sync/api/http), [configuration](https://electric.ax/docs/sync/api/config), [TypeScript client](https://electric.ax/docs/sync/api/clients/typescript).

Electric's current site includes Sync, Streams, and agent-related material. This audit compares **Electric Sync**, not every product under the domain, and does not attribute its old multi-master designs to the present Shape API.

A Shape identifies a bounded view from Postgres. Requests use handles and offsets; `up-to-date` is a protocol marker. `must-refetch` tells the client to discard and reacquire shape state. Subset snapshots carry PostgreSQL snapshot information (`xmin`, `xmax`, in-progress transactions) to reconcile snapshot contents with the live stream. That precision is what SyncMesh's snapshot/frontier contract needs.

The auth guide recommends an application proxy that decides table/filter rather than forwarding arbitrary client-controlled query parameters. Gatekeeper credentials bind the exact shape. Authorization-sensitive caches must vary appropriately on identity-bearing headers/cookies. A correctly authorized origin endpoint behind an incorrectly keyed CDN is still a data leak.

Writes are a separate application concern. Electric does not become an end-to-end conflict-resolution/write-authorization engine merely because it distributes database changes. Optimistic overlays need to reconcile with authoritative outcomes.

**Adopt:** explicit reset/rebootstrap, stable subscription identity, snapshot-tail reconciliation, HTTP cache semantics, and source authority clarity.

**Do not hide:** if SyncMesh supplies writes, it must own upload retry, authoritative rejection, deduplication, and local intent recovery too. “Bring your own endpoint” is an extension point, not a complete user contract.

## Ditto: mesh topology, document modeling, and forwarding security

Sources: [introduction](https://docs.ditto.live/home/introduction), [edge sync](https://www.ditto.com/platform/edge-sync), [document model](https://docs.ditto.live/key-concepts/document-model), [conflict patterns](https://docs.ditto.live/best-practices/conflict-resolution-patterns), [data authorization](https://docs.ditto.live/sdk/latest/auth-and-authorization/data-authorization), [certificate security](https://docs.ditto.live/sdk/latest/auth-and-authorization/certificate-based-security), [cloud auth](https://docs.ditto.live/sdk/latest/auth-and-authorization/cloud-authentication), [schema versioning](https://docs.ditto.live/best-practices/schema-versioning), [document size limits](https://docs.ditto.live/best-practices/document-size-limits), [causal backend design](https://docs.ditto.live/cloud/backend-architecture/causally-consistent-design).

Ditto is relevant because nearby/offline native synchronization is a product feature, not merely a cached web query. Its document modeling guidance makes merge granularity a data-model decision: maps support independent fields, arrays can replace whole values, and embedding related state can establish an atomic document boundary. Splitting documents can improve scope/security separation but loses that same atomicity.

Additive maps, append facts, and read-time derivation reduce overwrite conflicts. They do not by themselves guarantee uniqueness, bounded inventory, or arbitrary relational invariants. A documentation pattern using millisecond timestamps as unique event keys still needs collision handling; use author+sequence or a suitable globally unique ID.

Authorization guidance emphasizes immutable `_id` data and has an important forwarding caveat: per-author write permissions can prevent B from forwarding A's document to C. Permissive forwarding may require application signatures to retain origin integrity. This is exactly why SyncMesh should preserve origin-signed envelopes and separately define relay permission, possession, and application admission.

Certificate authentication, transport protection, and at-rest or end-to-end encryption are distinct. None can remotely erase plaintext already learned by a former member. Nearby discovery also needs metadata privacy and replay/rate controls.

**Adopt:** deliberate document/row boundaries, immutable identity, differential updates, explicit transport capability matrices, and real hardware validation.

**Do not copy blindly:** a document policy whose forwarding semantics conflict with multi-hop sync, or a generic “CRDT means business conflicts solved” message. Native background execution and radio limits must be measured on actual devices.

## LiveStore: event history, projection, and multiple durability stages

Sources: [site](https://livestore.dev/), [how it works](https://docs.livestore.dev/overview/how-livestore-works), [events](https://docs.livestore.dev/building-with-livestore/events), [auth](https://docs.livestore.dev/patterns/auth), [offline](https://docs.livestore.dev/patterns/offline), [app evolution](https://docs.livestore.dev/patterns/app-evolution). The auth page's [repository source](https://github.com/livestorejs/livestore/blob/docs/stable/docs/src/content/docs/patterns/auth.mdx) was read to avoid the HTML site's large generated type-tooltip content.

LiveStore separates an event log from materialized SQLite views. Historical event definitions and projection evolution matter: one can rebuild a view, but rewriting the meaning of historical events casually can make replay nondeterministic. A session's visible state, the leader's persistence, and a backend acknowledgment are different stages. Global sequence and rebase generation qualify what a frontier means.

The current auth source explicitly says LiveStore does not include built-in authentication or authorization; the application supplies it. `syncPayload` is untrusted. Validate at connection establishment and again in the Durable Object before trusting per-push metadata. The docs also call out transport differences: HTTP does not forward the same payload today. Rejecting synchronization can still leave local app changes queued until re-authentication. That is a deliberate local/remote distinction that needs clear product UX.

**Adopt:** durable original intent, deterministic materializers, event-version discipline, and explicit session/leader/backend stages.

**Do not assume:** an event-sourced SQL architecture automatically provides row-level authorization, globally atomic app transactions, or identical auth context on every transport. SyncMesh's richer API must specify those contracts itself.

## PowerSync: durable upload queue and authoritative checkpoints

Sources: [overview](https://docs.powersync.com/intro/powersync-overview), [consistency](https://docs.powersync.com/architecture/consistency), [writing client changes](https://docs.powersync.com/handling-writes/writing-client-changes), [validation errors](https://docs.powersync.com/handling-writes/handling-write-validation-errors), [custom write checkpoints](https://docs.powersync.com/handling-writes/custom-write-checkpoints), [custom conflict resolution](https://docs.powersync.com/handling-writes/custom-conflict-resolution), [update conflicts](https://docs.powersync.com/handling-writes/handling-update-conflicts), [auth](https://docs.powersync.com/configuration/auth/overview), [implementing schema changes](https://docs.powersync.com/maintenance-ops/implementing-schema-changes), [deploying schema changes](https://docs.powersync.com/maintenance-ops/deploying-schema-changes), [encryption](https://docs.powersync.com/client-sdks/advanced/data-encryption).

PowerSync is source-database authoritative, with local SQLite, a client upload path, and server CDC delivery. Current material includes sync streams as well as older sync rules; distinguish them when selecting examples.

Checkpoint consistency is stronger than “some events arrived.” The client waits for all data belonging to a checkpoint before exposing the synchronized transition; pending local uploads affect advancement and read-your-writes reconciliation. A local write should not flicker back to an old downloaded value merely because its upload returned before CDC caught up.

Upload validation errors need classification. Retry a transient failure; permanently invalid work needs a deliberate queue-completion/reconciliation path and a user-visible outcome. Acknowledging an upload item to unblock a queue is not equivalent to accepting the domain operation. Backend outcome tables/queues or another explicit feedback channel are needed when optimistic work is rejected.

**Adopt:** durable upload items, separate domain outcomes, source checkpoints, reconciliation barriers, and schema rollout runbooks.

**Do not transplant unchanged:** central-source reconciliation into an authority-free multi-writer peer log. It works because one database establishes the accepted projection. SyncMesh can offer this as an authority/CDC mode, not as an implicit promise for every transport.

## Instant: SDK cohesion and a material service-lifecycle change

Sources: [auth product](https://www.instantdb.com/product/auth), [auth docs](https://www.instantdb.com/docs/auth), [permissions](https://www.instantdb.com/docs/permissions), [transactions](https://www.instantdb.com/docs/instaml), [queries](https://www.instantdb.com/docs/instaql), [storage](https://www.instantdb.com/docs/storage), [presence](https://www.instantdb.com/docs/presence), [service announcement](https://www.instantdb.com/essays/instant_team_joins_openai).

Instant demonstrates a coherent application surface: reactive graph queries, atomic transaction batches, auth providers and guest flows, permission feedback, presence, and files. Its server CEL permissions include per-entity actions and field visibility. Default permissive behavior until rules are configured is an ergonomic choice SyncMesh should not copy into an untrusted deployment default.

Cached `useQuery` behavior and one-shot `queryOnce` behavior differ offline; the latter explicitly throws offline. The distinction matters for an SDK promising local reads: method names and result states must reveal the source and completeness contract.

The current documentation banner is confirmed by the announcement: new Instant Cloud signups are closed, cloud apps shut down on **31 August 2027**, and backups remain available for another year through **31 August 2028**. Self-hosting/open source are discussed separately. This makes Instant useful design evidence, but a new dependency on its hosted service is not an appropriate long-term recommendation from this audit.

**Adopt:** one coherent onboarding path and integrated error/state UX. Keep simple common cases simple, with explicit advanced consistency controls.

## Public engineering reports: convert incidents into fault schedules

Search bodies are preserved in `evidence/community-search.json`; selected comment threads in `evidence/community-followup.json`. Issue status is a point-in-time observation, not proof of a fix. Reports without maintainer confirmation remain reports. None of these competitor incidents was independently reproduced here.

| Source | Evidence and qualification | SyncMesh scenario to add |
| --- | --- | --- |
| [Jazz #3942](https://github.com/garden-co/jazz/issues/3942) | Report of relay losing permission-subject provenance and replay conflict | Relay must forward exact signed origin envelope and authorization evidence |
| [Jazz #3930](https://github.com/garden-co/jazz/issues/3930) | Closed report: first refresh succeeds but later expiry/reconnect loses session continuity; no confirming comments returned in fetched thread | At least three refresh/expiry/reconnect cycles, with late responses and account switch |
| [Jazz #3923](https://github.com/garden-co/jazz/issues/3923) | Report of global-wait error despite eventual synchronization | Timeout/cancel means wait stopped, not operation rolled back |
| [LiveStore #1652](https://github.com/livestorejs/livestore/issues/1652) | Closed report of pull timeout orphaning work and holding a local-push mutex | Abort every in-flight pull page; local durable commit must remain live |
| [LiveStore #1650](https://github.com/livestorejs/livestore/issues/1650) | Report of error-shape mismatch terminating pull retry while push recovers | Both directions recover after SDK/runtime error representation changes |
| [LiveStore #1532](https://github.com/livestorejs/livestore/issues/1532) | Reporter and later non-maintainer comments describe stored head greater than event log, manual corruption reproduction, and adapter transaction caveats | Atomically couple frontier with evidence; test actual adapter transaction behavior, not API appearance |
| [PowerSync #1077](https://github.com/powersync-ja/powersync-js/issues/1077) | Open report of long iOS background leaving stream wedged until disconnect/reconnect | Background for hours, resume with half-open socket and expired credentials |
| [PowerSync #1058](https://github.com/powersync-ja/powersync-js/issues/1058) | Closed report of JS/core write-checkpoint schema mismatch blocking progress | Cross-version status/outcome decoding and durable queue unblocking |
| [PowerSync #971](https://github.com/powersync-ja/powersync-js/issues/971) | Attachment upload mutex report | Network transfer cannot hold the local file-save critical section |
| [Electric #4058](https://github.com/electric-sql/electric/issues/4058) | **Maintainer follow-up corrects the original hypothesis:** the flush message was processed before commit-fragment bookkeeping, producing an unmatchable offset; closed in favor of #4063 | Reorder flush acknowledgment before transaction-finalization metadata; assert CDC source acknowledgment eventually advances |
| [Instant #1020](https://github.com/instantdb/instant/issues/1020) | Closed report about observing failed offline transactions | Every rejected command has an observable durable outcome and recoverable user intent |

The Electric correction is important: the evidence supports a timing/order defect, not a claim that BEAM randomly lost messages. A useful audit follows the investigation rather than repeating the first issue title.

A public Hacker News Algolia search was also fetched for broader local-first discussion discovery. Its results were not used as authority for technical guarantees. The bounded Zero GitHub issue query returned no matches; that is a search limitation, not evidence Zero has no incidents. Private communities were not crawled.

## Synthesis: principles to carry into the API

1. The consistency model is a product decision. Name it on writes and queries.
2. Identity, credentials, device signing keys, scopes, capability evidence, encryption keys, and business roles are distinct objects.
3. A frontier must name its scope, stream incarnation, projection/schema version, and evidence stage.
4. Local acceptance, disk commit, peer custody, projection application, and authority outcome are independent facts.
5. Durable original intent survives transport failure, process death, rejection, and checkpoint replacement until explicitly resolved or discarded.
6. Recovery is a normal API state: needs-auth, reset-required, quota-blocked, unsupported-schema, and pending-authority must be inspectable and actionable.
7. Cross-runtime wire compatibility is only the first layer of interoperability. Admission, transactions, persistence, recovery, and user-visible outcomes need shared behavioral tests.
8. Make the common path compact; put the complexity in explicit contracts and operational tooling rather than hidden defaults.
