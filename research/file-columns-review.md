# File columns: should `t.file()` exist, and what would it mean

Design review for E29 item 18, written 2026-10-01. Read-only; nothing here is built.

## Summary and recommendation

The proposal was a column kind holding a `BlobHash` whose Drizzle face resolves to
`mesh.blobs.fetch` on read, so an app gets Instant's `$files`-with-a-`url` from one `useQuery`.
Reading the code, the proposal rests on four things that are not there. First, nothing today
ties a row to a blob: `t.blob()` is inline bytes in the event (`packages/kernel/src/record.ts:15`,
`packages/wire/src/row-codec.ts:43`), and a D18 reference is an untyped `t.text()` holding hex
(`packages/client/src/__tests__/blobs.test.ts:17`). Second, the durable home D18 names is the
relay, but the relay cannot do what D18 asks of it: it stores signed bytes it never decodes
(`packages/relay/src/room.ts:104`), so "sweep a blob only after no visible row references it" has
no input, and the only eviction that exists is a byte-capped LRU (`packages/relay/src/blob-cap.ts`).
Third, an upload is fire-and-forget with no acknowledgement frame
(`packages/relay/src/protocol.ts:92-96`), so the author never learns the relay has the bytes, and
the author's own copy is recorded as evictable `cached` rather than `mine`
(`packages/client/src/blobs.ts:108` calls `putAt`). Fourth, a Drizzle read is SQL over local
SQLite returning plain rows (`packages/drizzle/src/sync-of.ts` is the one precedent for a derived
column, and it is a correlated subquery); an async fetch cannot be a column without putting a
Promise or a handle in a row, which the agreed API shape forbids.

**Recommendation: do not build `t.file()` yet, and when something is built, build it
differently.** The one-query gallery is already available as an app-owned table of file metadata
whose `hash` column a hook resolves; what is missing is the hook, a typed hash column, and the
lifecycle plumbing D18 promised and E15 left unchecked. Order of work, each gated on an owner
answer below: (1) fix the two correctness gaps in the existing surface (origin `mine` on put, an
upload acknowledgement); (2) decide the durable tier and its sweeper, because the relay as built
cannot be it; (3) add a `t.blobRef()` column kind carrying the book's `BlobRef`
(`research/syncmesh-book.md` ch. 12: `{ hash, byteLength, hints }`) and a `useBlob(ref)` hook with
a named state; (4) only then revisit whether a column that resolves is worth having, which I
expect to answer no. Instant's `url` is a plain string minted by a storage service at upload time
(`client/www/app/docs/storage/page.md`, "You can use this URL to serve the file"); syncmesh has no
HTTP file server, and the equivalent plain-data answer here is a hash plus a hook, not a column.

## 1. Where the bytes live, per tier

What D30 decided, quoted: "Three tiers, three vocabularies, because they name three different
things. The store (`BlobStore.put/putAt/get/has/delete`) is bytes at rest on this device. The
transport (`blobs.upload/download`) is bytes crossing one medium. The app surface
(`mesh.blobs.put/fetch`) is the resource." What D18 decided, quoted: "The author holds it until a
relay acknowledges it ... The relay holds it while any row it can see references the hash, which
makes it the durable home. Every other device treats what it fetched as a cache it may evict at
any moment."

Today, per tier:

- **Device.** `createMesh({ blobStore })` defaults to `memoryBlobStore()` when absent
  (`packages/client/src/mesh.ts:140`, `packages/client/src/options.ts:112-116`). `sqlBlobStore`
  keeps a `blobs(hash, bytes, origin)` table in the mesh's own namespace over SQLite or Postgres
  (`packages/storage/src/blob.ts:140-215`). The Expo adapter supplies a driver only
  (`adapters/sqlite-expo/src/index.ts`); nothing wires a blob store for it, so a phone that does not
  pass one keeps blobs in memory and loses them on relaunch. The browser follower tab has no
  `blobs` at all, by design (`adapters/browser/src/client.ts:29`). The Rust client has an
  `sm_blobs` table (`crates/syncmesh-client/src/sqlite.rs:456-460`).
- **Relay.** Every room host opens `sqlBlobStore` over the room's own SQLite, on by default:
  Bun and Node (`packages/relay/src/serve.ts:52-53`, `adapters/relay-node/src/index.ts:49-55`),
  Cloudflare DO (`adapters/cloudflare-do/src/host.ts:87-90,146`), and `custody` in the server
  (`packages/orpc/src/custody.ts:87`). The store is wrapped in `cappedBlobStore` with a default
  ceiling of one GiB, evicting least-recently-touched first
  (`packages/relay/src/retention.ts:63-69,249-252`). It counts only bytes admitted since the room
  opened, because `BlobStore` cannot enumerate (`retention.ts:43-46`).
- **Object store.** Nothing. No S3 or R2 code exists in the tree; RFC-0024 mentions R2 only for
  publishing a hosted site. The one `BlobStore` implementation is SQL.
- **Authority Postgres.** `postgres({ blobs })` accepts an optional store
  (`packages/orpc/src/options.ts:200`); the authority is a peer with a cache like any device,
  and nothing makes it a home.

So the source of truth is the relay by decision and the author by accident. The relay is capped
LRU, which is D18's "may evict at any moment" behaviour of a cache, not the "holds while any
visible row references" behaviour of a home. The retention doc says so in its own words: "Blobs
are content-addressed, so dropping them costs nothing that cannot be put back"
(`retention.ts:14-15`), which is true only while the author still holds them.

Options: (A) keep the relay as home and teach it to decode row cores, which breaks the opaque
store-and-forward posture of RFC-0010 and D36; (B) make the authority the home and the sweeper,
since it alone folds rows into Postgres and can compute "no visible row references this hash" in
one query; (C) an object store behind a `BlobStore` the authority fronts, which is B with a
different store. Recommendation: B, with the relay's SQLite as a bounded hot cache in front. The
relay-only topology (RFC-0010 "runs standalone") has no sweeper and should say so: blobs are kept
to the cap and no further.

## 2. Who pays to move bytes, and when

Write path today: `mesh.blobs.put` hashes, stores locally, then `Promise.all` over every
transport declaring `blobs`, each `upload` a single `blob-put` frame
(`packages/client/src/blobs.ts:106-114`, `packages/relay/src/blob-channel.ts:17-21`). The
documented order is "put first, write the row second" (`blobs.ts:13-16`); RFC-0022 §5 calls it
"durable bytes before the reference that names them". Nothing enforces it and nothing queues the
upload: with no carrier up, `put` stores locally and returns `NoSuchCapability` (`blobs.ts:110`),
and no later reconnect re-offers the bytes, because nothing in the tree calls `irreplaceable()`
(grep over `packages/*/src` and `adapters/*/src` finds no caller outside the store itself). The
ingest path has no acknowledgement: the relay answers a `blob-put` only when it refuses
(`packages/relay/src/ingest.ts:104-110`), so "until a relay acknowledges it" (D18) is not
observable by the author.

Read path today: cache first, then each carrier in turn with a 10 s default deadline, verify,
`putAt`, return (`blobs.ts:72-100`). Lazy, on first access, one blob per call, whole buffer.
`stream` wraps the same whole-buffer fetch (`blobs.ts:116-128`). No range, no chunking; both are
"book ch. 12" placeholders in the comments. Nothing prefetches with a partition.

A 50 MB file: it does not move. The relay decodes frames up to `maxFrameBytes`, default 8 MiB,
and refuses larger ones fatally (`packages/relay/src/limits.ts:59`,
`packages/relay/src/connection.ts:287-288`); the comment calls the cap "a blob cap in disguise"
(`limits.ts:38-41`). Blob frames are metered at a burst of 64 and one token per 100 ms
(`limits.ts:62`). On BLE, `DEFAULT_MAX_MESSAGE_BYTES` is 128 KiB
(`packages/ble/src/fragment.ts:23`) and the BLE, LAN and p2p transports declare no `blobs`
capability at all (no match in `packages/ble/src`, `adapters/lan-node/src`,
`adapters/react-native/src`), so two phones with no relay get `NoSuchCapability`. RFC-0012's
traffic table says "BLE refuses bulk by default" and routes blobs to Wi-Fi Aware or the relay;
Wi-Fi Aware (RFC-0007) is not built. In a browser tab the bytes land in a `Uint8Array` on the
leader only. On Expo the same, in memory unless a store is passed, and a 50 MB `Uint8Array` on a
phone is a memory event, which is why the book wanted `stream`.

Options for large files: (A) chunk `blob-put`/`blob` under the cap with a manifest, resumable
per chunk (the book's ch. 12 direction); (B) move bulk off the WebSocket to HTTP with signed URLs
minted by the authority, as Instant and files-sdk both do, keeping relay frames for small blobs;
(C) raise `maxFrameBytes`, which `limits.ts:48-52` already warns becomes retained-buffer OOM.
Recommendation: B wherever an authority exists, since it takes the relay out of the bulk path and
gives Expo and the browser a URL for `<Image>` or `<video>` with no buffering; A only if the
relay-only topology must carry files, and then with a stated ceiling.

## 3. Lifecycle

Quoted from D18: "A row's deletion does not delete the blob. The relay sweeps a blob only after
no visible row has referenced it for a retention window, and a device that reconnects holding a
stale reference gets `BlobNotFound`." E15 marks the sweep and quotas unbuilt
(`plan/epics/E15.md`, last task).

Today: a row updated to a different hash, or deleted, changes nothing about any blob anywhere.
There is no index from hash to referencing rows on any tier. Client `retain`/`release` is an
in-memory `Map` per process (`blobs.ts:60,129-137`) that no sweep reads and that restarts empty.
The relay's eviction is the LRU cap. Compaction trims the log, not the folded state
(`packages/engine/src/engine.ts:171,358`), and the blob table is a separate store (RFC-0022
"Blobs are their own store"), so a replica compacting below the row's insert still holds the row
and its hash, and the blob is unaffected. Relay log trimming by `maxAge` is likewise independent of
the blob cap (`retention.ts:17-19`).

Two rows with one hash is the natural case and content addressing makes it free; what it implies
is that deletion must be reference-counted across the whole partition, not per row, and that the
count can only be computed by something that folds rows. The relay does not. A device does, but
only for partitions it holds, and a device's count is advisory for its own cache. The authority
folds every partition it serves into Postgres and can run `SELECT hash FROM attachments` style
queries against its blob table; that is the one place D18's sentence is computable.

A second lifecycle gap is the author's copy. `createBlobs.put` stores with `putAt`
(`blobs.ts:108`), which `sqlBlobStore` records as origin `cached`
(`packages/storage/src/blob.ts:191`). RFC-0022 §5 and D27 define `irreplaceable()` as the
backup and anti-eviction list, and `put` is what should have populated it (`blob.ts:62-67`). As
written, a future eviction sweep on a device would be licensed to drop the only copy of a photo the
device itself took. This should be fixed before any column makes blobs easier to create.

Recommendation: a reference index is a fold-side concern. Give the engine (or the storage
`StateStore`) a per-table list of blob-reference columns from the schema, maintain
`blob_refs(hash, table, key)` on fold, and let each tier sweep its own store from its own index:
devices evict `cached` with zero local refs under pressure, the authority sweeps its home after
D18's window, the relay stays LRU and is documented as a cache. That is only possible once the
schema knows which columns are references, which is the real argument for a typed column kind,
and it is an argument for `t.blobRef()` rather than for a column that fetches.

## 4. Access control

Today the row's `read` rule governs the row and nothing else. Read rules compile to SQL
predicates over the table's own columns (`packages/storage/src/read-filter.ts:13-20`), and a
blob or json column "is no identity, so nothing matches it" (`read-filter.ts:34`). A blob is
fetched by hash from the relay, which serves any `blob-get` from any seated connection in the room
(`ingest.ts:112-116`) with no check beyond the join. Rooms are membership-blind until RFC-0024
§4.6 lands (its gap table G4: "a stranger holding the URL can join, read the whole log and
append"). So yes: a leaked hash is fetchable by anyone who can join the room, and today that is
anyone with the room name. Content in transit is sealed per socket (D36,
`packages/relay/src/secure.ts`), so a middle box reads nothing; the relay itself reads everything,
which RFC-0017 already accepts ("Content secrecy needs per-partition encryption, OPEN").

Is that acceptable under RFC-0017? For the threat model as written, yes, with one caveat. The
model's row-level secret is already "everyone in the room holds the whole log" (`custody.ts:11-14`:
"every device on it holds the whole room"), so a blob keyed by hash is no weaker than the rows that
name it; a hash is as hard to guess as a key. The caveat is that read rules are finer than room
membership: a `read` rule can hide a row from a member, and today that member can still fetch the
bytes if they learn the hash from any other channel. For the issues app's model (one workspace
partition, members read everything) that is a non-issue; for RFC-0024's per-file viewer/editor
roles it is a hole the moment a read rule hides an attachment row.

Per-tier options: at the relay, gate `blob-get` on the same grant check §4.6 adds to join, which
gives partition-level access and nothing finer; at the authority, mint a signed URL for a hash
only after evaluating the row's `read` rule for the caller, which is an oRPC procedure (D10) and
gives row-level access; on a device, there is nothing to gate, since the bytes are already local.
Recommendation: state the rule as "blob access is partition access, enforced where the room is
enforced (§4.6)", and offer row-level access only through the authority's signed URL path. Do not
promise that a `read` rule governs bytes unless the bytes are served by something that evaluates
rules, which today is only the authority.

## 5. Failure and offline

Today a row referencing a hash arrives like any row; the hash reads as text. A `fetch` then sees:
local hit, or every carrier answering `undefined`, which collapses both `blob-missing` and the
deadline into one `BlobTimeout` ("nobody reachable answered with these bytes in time",
`blobs.ts:96-99`). `TransportBlobs.download` returns `undefined` for both cases
(`packages/transport/src/transport.ts:178-182`), so the app surface never produces `BlobNotFound`
even though D18 names it; the client test pins `BlobTimeout` for a hash nobody holds
(`blobs.test.ts:51-53`). Offline with no carrier, `fetch` returns `NoSuchCapability`. There is no
blob analogue of `SyncState` (`packages/client/src/sync-state.ts`) or `Answered`
(`packages/react/src/use-query.ts`): no "asked, waiting", no "held", no "missing" that a component
can render without owning the promise itself.

The bytes never arrive: with the default memory store, an author restart before the upload left
means permanent `BlobTimeout` for every peer while the row stays. The upload fails after the row
committed: `send` must throw when a frame does not leave (`packages/relay/src/dial.ts:5`), and
`createBlobChannel.upload` calls it synchronously inside `Promise.all`, so `put` rejects with a
thrown error instead of a `Result` (`blobs.ts:112`); the local copy is already `cached`, and
nothing retries. A column that makes references routine makes each of these routine too.

Recommendation: before any column, (a) surface `BlobNotFound` distinctly from `BlobTimeout` by
letting `download` return a three-way answer; (b) add an upload acknowledgement frame so the
author can mark `mine` bytes as delivered and a resend loop can exist; (c) name a `BlobState`
("local" | "fetching" | "held" | "missing" | "unreachable") in the client, the way `SyncState`
names delivery, and have the hook in §6 report it. The sync-state file's own rule applies: do not
invent a state the system cannot observe, which is why "missing" needs (a) first.

## 6. The API surface, if built

A Drizzle read is SQL against local SQLite or the authority's Postgres, rows as plain data,
keyed and diffed by primary key (`packages/drizzle/src/live.ts:37-49`). The one derived column,
`syncOf`, is a correlated SQL subquery selected opt-in and typed `SQL<SyncState | null>`
(`sync-of.ts:10-39`): "not framework magic on the result, a column, exactly like `name`". There
is no seam where a column resolves asynchronously; adding one makes `data` a mix of rows and
pending promises, breaks `replaceEqualDeep` and the keyed diff, and violates the rule that the
common path returns plain data, never handles. Instant's `$files.url` is a string the server wrote
at upload (`StorageAPI.ts` `uploadFile` PUTs to `/storage/upload`; the entity declares
`url: i.string()`), not a client-side resolution, so the comparison does not transfer.

So the realistic shapes are:

- (A) `t.file()` reads as `Promise<Uint8Array>` or a handle with `url()`/`stream()`. Rejected by
  the plain-data rule and by the live-query machinery above.
- (B) `t.file()` reads as a hash, and the Drizzle face does nothing special. Then it is a typed
  text column with a brand, and "file" overpromises: a file has a name, a type and a size, and a
  hash has none.
- (C) `t.blobRef()` holding the book's `BlobRef` as JSON (`{ hash, byteLength, hints }`,
  `syncmesh-book.md` ch. 12), validated at the write proxy, enumerable by the fold for the
  reference index in §3, and read as plain data. Beside it, `useBlob(ref, { as: "url" | "bytes" })`
  in `@syncmesh/react` returning `{ status: BlobState, data, error }`, minting an object URL on the
  web and a cache file path on Expo, releasing on unmount through `retain`/`release`. A gallery
  is then one `useQuery` for the rows and one `useBlob` per tile, which is also how Instant's
  example renders (`<img src={image.url}>` per row).
- (D) No new column kind. Document the pattern: an app table `attachments { id, issueId, hash:
  t.text(), name, type, size }` plus `$blobs.fetch` in the component. This is what the repo
  already supports and what the blob test does.

Recommendation: D now, C when the §3 index and §5 states exist, never A. Whether to do B as a
step toward C is the owner's call; I would skip it, because the moment `useBlob` exists the brand
alone is not what callers need. Separately, `t.blob()` deserves a doc line saying it is inline
bytes in the event, bounded by the frame cap, and is the thing D18 said not to do with photos;
the name invites the confusion this review started from.

## 7. What files-sdk's Adapter contract would give us

From `files-sdk@2.6.2` `dist/index.d.ts`: `Adapter` is a plain object with required
`upload/download/head/exists/delete/copy/list/url/signedUploadUrl`, optional
`deleteMany/move/resumableUpload`, and advisory flags `supportsRange`, `supportsMetadata`,
`supportsCacheControl`, `supportsServerSideCopy`, `signedUrl: { supported, maxExpiresIn }`.
`download` returns a `StoredFile` with `size`, `type`, `stream()`, `arrayBuffer()` and honours
`{ range }`; `url(key, { expiresIn })` mints a signed GET on S3-family backends;
`signedUploadUrl(key, { maxSize, minSize, contentType })` returns a presigned PUT or POST. This is
the server half of Instant's `getDownloadUrl` and `uploadFile`, over forty backends.

What it would give a tier: a `BlobStore` implementation over R2 or S3 for the authority's home
(`upload`/`download` keyed by hash, `exists` for `has`, `delete` for the sweep), range reads so
`mesh.blobs.stream` stops buffering, `head` for size without bytes, and above all the two signed
URL verbs, which are the only way a 50 MB upload bypasses the relay frame cap and a browser or
Expo client renders without buffering. It also gives `maxSize` on the upload policy, which is
D18's per-partition quota enforced at the edge rather than guessed in the mesh.

What it would not give: content addressing (keys are paths; we key by hash and `verifyBlob`
ourselves, and a presigned PUT cannot verify before storing, so the authority verifies after and
deletes junk); any peer path (BLE, LAN, Wi-Fi Aware are not adapters); reference counting or GC
(no adapter knows about rows); access finer than a bearer URL (§4's row-level gate lives in the
procedure that mints it); and a device-side role, since adapters hold cloud credentials. It maps
onto D30's store and transport tiers, not onto `mesh.blobs`, as D30 noted when it borrowed the
verbs.

## Open questions for the owner

1. Which tier is the durable home in the server-full topology: the relay's SQLite (then it must
   stop being LRU, or the pitch changes), the authority's Postgres, or an object store behind the
   authority? And is the serverless, relay-only topology allowed to say "blobs are kept to the cap
   and no further"?
2. Does blob access mean partition access (enforced at the room with RFC-0024 §4.6) or row access
   (enforced only by an authority-minted signed URL)? The answer decides whether a `read` rule may
   ever be documented as covering bytes.
3. Is bulk allowed to leave the WebSocket? If signed URLs via the authority are acceptable, the
   50 MB question is answered and chunked relay frames can wait; if not, chunking is on the
   critical path and the size ceiling must be stated.
4. Should the fold maintain a `blob_refs` index from schema-declared reference columns? It is the
   prerequisite for any sweep and the real reason a typed column kind would exist.
5. Fix-first approval: the author's own blobs stored as `cached` (`blobs.ts:108`), the missing
   upload acknowledgement, and `BlobNotFound` being unreachable from `mesh.blobs.fetch`. These are
   correctness gaps in the shipped surface regardless of the column.
6. Column kind: none for now (option D), `t.blobRef()` carrying the book's `BlobRef` (option C),
   or a bare branded hash (option B)? And is `useBlob(ref)` the agreed hook name and shape?

## Sources read

Repo: `plan/epics/E29.md`, `plan/epics/E15.md`, `plan/decisions/D30.md`, `D18.md`, `D10.md`,
`D12.md`, `D22.md`, `D25.md`, `D26.md`, `D27.md`, `D29.md`, `D36.md`, `D37.md`;
`research/rfcs/0015-retention.md`, `0017-threat-model.md`, `0010-server-relay-rest.md`,
`0012-mesh-routing.md`, `0022-log-and-state-are-two-files.md`, `0024-accounts-and-offline-grants`
(§4.5, §4.6, gap table), `0002-wire-protocol.md`, `0005-transport-port.md`,
`0007-wifi-aware-channel.md`, `0013-schema-evolution.md`, `0014-conflicts-repair.md`,
`0004-storage-port.md`, `0001-architecture.md`, `0011-tooling.md`, `0018-ivm-query-subscription.md`,
`0020-server-authoritative-live-queries.md`; `research/API.md` §22; `research/syncmesh-book.md`
ch. 12; `research/gap-audit.md`; `research/browser-durability.md`;
`research/instantdb-review-2026-09-30/gap-analysis.md`.
`packages/client/src/blobs.ts`, `mesh.ts`, `options.ts`, `transports.ts`, `sync-state.ts`,
`surface.ts`, `__tests__/blobs.test.ts`; `packages/storage/src/blob.ts`, `read-filter.ts`,
`driver-tests/blobs.ts`, `namespace.ts`; `packages/schema/src/column.ts`, `from-drizzle.ts`;
`packages/kernel/src/record.ts`; `packages/wire/src/row-codec.ts`; `packages/transport/src/transport.ts`,
`framing.ts`; `packages/relay/src/blob-channel.ts`, `blob-cap.ts`, `retention.ts`, `limits.ts`,
`ingest.ts`, `connection.ts`, `protocol.ts`, `frames.ts`, `room.ts`, `serve.ts`, `dial.ts`,
`secure.ts`, `session.ts`, `state.ts`; `packages/drizzle/src/sync-of.ts`, `live.ts`, `read.ts`,
`proxy.ts`, `equal.ts`, `order.ts`; `packages/orpc/src/options.ts`, `custody.ts`, `client.ts`,
`read.ts`; `packages/react/src/use-query.ts`; `packages/engine/src/can.ts`, `interest.ts`,
`engine.ts`; `packages/policy/src/ast.ts`; `packages/ble/src/fragment.ts`;
`adapters/browser/src/client.ts`, `adapters/cloudflare-do/src/host.ts`,
`adapters/relay-node/src/index.ts`, `adapters/sqlite-expo/src/index.ts`, `adapters/sqlite-bun/src/index.ts`;
`crates/syncmesh-client/src/blobs.rs`, `sqlite.rs`; `apps/issues/src/schema.ts`.
Memory notes: `files-sdk-reference-for-blob-apis.md`, `api-shape-rest-verbs-plain-data.md`,
`procedures-are-orpc.md`, `ground-api-proposals-in-current-surface.md`, `keep-the-agreed-api-shape.md`.

External: `https://files-sdk.dev` (landing page only; the docs render as a client app),
`https://unpkg.com/files-sdk@2.6.2/package.json`, `https://unpkg.com/files-sdk@2.6.2/dist/index.d.ts`
(`Adapter`, `AdapterCapabilities`, `SignedUrlCapability`, `SignedUpload`, `StoredFile`,
`DownloadOptions`, `UploadOptions`, `FileHandle`). The Instant clone was not present at
`/tmp/instant-syncmesh-review-20260930`, so the two files were fetched from GitHub instead:
`https://raw.githubusercontent.com/instantdb/instant/main/client/www/app/docs/storage/page.md` and
`https://raw.githubusercontent.com/instantdb/instant/main/client/packages/core/src/StorageAPI.ts`.
