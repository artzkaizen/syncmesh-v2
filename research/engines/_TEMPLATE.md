# Engine dossier template

Every dossier answers every section below, in this order and with these headings, from the engine's
**source code**. Docs are allowed only to locate code, never as the final evidence. Cite
`path:line` (relative to the clone root, and name the clone root once at the top) for every
claim. Mark anything you couldn't trace to code as **UNVERIFIED**. Quote short real snippets of
the public API exactly as a user writes it. If a section doesn't apply, write "n/a — <why>". Don't
skip it.

Header: engine name, repo URL, commit SHA, clone path, the version of the main package.

1. **Topology and roles.** Client/server, star, peer-to-peer, or relay. Who is authoritative. What
   processes exist.
2. **Data model and schema.** How tables or documents are defined, which types are supported, ids
   (who generates them), relationships. Schema evolution and migrations: how a client on schema
   N+1 meets data written on N, and the reverse.
3. **Identity and auth.** What credential the client presents (JWT, cookie, key), and who verifies
   it, where and when. Token refresh. Integration with Better Auth, Clerk or others, shown as code.
   Device identity and keys.
4. **Permissions.** Where rules are declared and in what language. Evaluation model: per row, query
   rewrite, or crypto. Enforcement point. The read/write asymmetry. Default allow or deny. Rule
   context variables. Building blocks for reusable rules.
5. **Reads and lookups.** Query API, lookup by id or unique key, relations and joins, ordering and
   pagination. Live queries: how changes reach a subscriber, granularity, first-delivery semantics,
   diffing and identity preservation. Partial replication (shapes, buckets, subscriptions) versus a
   full replica.
6. **Writes.** The API, optimistic application, transactions and batching, id generation, return
   value (promise, handle or nothing).
7. **Backend ingest, rejection and rollback.** This is the most important section, so be exhaustive:
   - How the server receives a write: transport, endpoint, frame.
   - The exact validation order, with code.
   - Can it reject? What triggers a rejection?
   - What the author sees: error shape, promise, callback.
   - How the client rolls back or rebases optimistic state.
   - What happens to the client's queue after a rejection: advances, blocks, or retries forever.
   - Idempotency and dedup (mutation ids).
   - Writes made directly to the backend database, bypassing the engine.
8. **Conflict resolution and merge.** LWW, CRDT, server-reexecution or rebase, and at what
   granularity (field, row, document). Counters, lists and text.
9. **Sync protocol.** The wire format and messages. Cursors, versions and checkpoints. Initial
   catch-up versus live. Gaps and resumption. Compaction and garbage collection. Partial-sync
   protocol.
10. **Storage.** Client storage (IndexedDB, OPFS, SQLite) and server storage. What is persisted:
    log versus state.
11. **Offline and durability.** Offline writes and reads, restart recovery, multi-tab.
12. **Transports.** WebSocket, HTTP, SSE, P2P (BLE, WebRTC, LAN). Reconnect and backoff.
13. **Presence, ephemeral state and blobs/files.**
14. **Errors, observability and devtools.** Error types, telemetry, inspectors.
15. **Testing.** Test utilities the engine ships: fakes, a test server, time control.
16. **Public API catalog.** Every exported entry point of the client and server packages, with its
    signature as declared (a table: package · export · signature · one-line purpose).
17. **Verdict for a peer-to-peer, offline-first engine with a server authority.** Steal / avoid /
    open questions, each tied to a section above.

Length: as long as needed to be complete. Aim for depth over prose.
