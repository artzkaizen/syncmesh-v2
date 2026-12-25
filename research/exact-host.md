# Hosting a syncmesh device in an Exact data module

Status: design. Date: 2026-11-14. Exact read at `expo/exact` commit `5eb8c94a4` (pre-1.0, ABI 12).
Paths below starting `exact:` are in that repo. Paths without a prefix are in this repo.

## What we want

Company OS's Notion-like editor runs on Exact. The UI is a `.contract` file. Its data comes from a
**Rust data module** that holds one syncmesh device: the engine (rows plus the RFC-0023 doc
column with Loro), its stores, and the relay link. It should run on two targets with the same
code: natively on macOS/iOS, and as wasm in the browser.

## What this branch changed (exact-docs)

| Commit | What |
|---|---|
| `da479c41` | `syncmesh-client` (default features) and `syncmesh-core` build for `wasm32-unknown-unknown`. Entropy and the clock now go through `syncmesh_client::platform`. Natively it uses `getrandom` and `SystemTime`, as before. On bare wasm the host calls `platform::install(Platform { fill, now_ms })`, and `getrandom` is no longer a dependency there. Gate: `cfg(all(target_arch = "wasm32", target_os = "unknown"))`. |
| `11eaef9a` | `syncmesh_client::journal` adds write-behind wrappers (`JournaledEventStore`, `JournaledStateStore`, `JournaledDocStore`) that share one `Journal`. The host runs the engine on memory stores and then calls `Journal::drain()` to get the writes to persist. |
| `1ae63d33` | `tooling/wasm-smoke` puts two devices and a room in one bare-wasm instance, with a sealed handshake and catch-up. Device B ends up holding device A's row. The only imports are the two the smoke itself declares. |

On integration with main (2026-12-19) this work sits on main's own document columns (PRs #11, #20,
#22, #31, #49): main's `DocumentAdapter` and `LoroAdapter` (loro =1.17.1, the `loro@1` version
encoding the conformance vectors pin, fork-and-diff compensation) are the base, and the registry,
`docs::load`, `DocSet`, `host::Device` and the mesh's document handles run over them. So below:
`Adapters::new().with(LoroAdapter::default())`, `DocColumn::new("notes", "content", &adapter)`,
versions are main's bytes and replica ids main's `u64`. main's `jsonschema` dependency pulls
getrandom 0.3 with its `wasm_js` backend on every wasm32; build with
`--cfg getrandom_backend="custom"` (as `tooling/wasm-smoke/.cargo/config.toml` does) and
`syncmesh_client::platform` answers it instead, with no import.

Builds:

```sh
cargo build -p syncmesh-core -p syncmesh-client --target wasm32-unknown-unknown [--release]   # ok
cargo test --workspace --all-features                                                          # ok
cd tooling/wasm-smoke && cargo build --release --target wasm32-unknown-unknown --target-dir ../../target/wasm-smoke \
  && node run.mjs ../../target/wasm-smoke/wasm32-unknown-unknown/release/syncmesh_wasm_smoke.wasm
```

`sqlite` (rusqlite, bundled C) and `tokio` (tokio-tungstenite) remain native-only features. An
Exact host uses neither: it gets storage and sockets from Exact.

## What Exact gives a Rust source (evidence)

### (a) Network: Rust can open a two-way WebSocket, with conditions

- A source never does I/O itself. It returns `Answer::Later(Request)` and the host runs it
  (`exact:runner/src/request.rs:3-4, 33-38`).
- `Request::socket(url)` opens "a two-way WebSocket to a `ws:` or `wss:` URL… whose `parse`
  receives `open`, each frame in order and the close" (`exact:runner/src/request.rs:435-446`).
  Binary frames arrive as `Message.binary: Option<Vec<u8>>` (`request.rs:932-934`). The close
  arrives as `Outcome::Closed { code, reason, was_clean }` (`request.rs:1069-1076`).
- The grant line is `net.websocket wss://host` (`exact:runner/tests/it/rust_sockets.rs:71-73`).
- Sending goes through the `Socket` handle: `send_text`, `send_binary`, `close`
  (`exact:runner/src/store/socket.rs:62-77`).
  - Only "a mutation's answer or its own mapper" may send (`socket.rs:99-107`).
  - Each call is capped at 256 operations / 1 MiB (`socket.rs:10-11`).
  - "What either stages goes once its commit stands" (`exact:docs/reference.md:4300-4310`).
- **Where it works:** native hosts and the web **JS target** (`exact:docs/reference.md:4266-4270`;
  `exact:host/web-js/rust-data.js:180-182`).
- **Where it is refused:**
  - The web **wasm host** and a **worker-placed** source both refuse it by name
    (`exact:docs/reference.md:4311-4315`; `exact:host/web/src/batch.rs:39-42`).
  - `exact:docs/contract-for-agents.md:1211-1213` still says "the wasm target and Rust sources remain
    receive-only". That conflicts with the reference doc and the tests. The tests are the truth.
- Plain HTTP (a socket ticket) is `Request::get` / `post_json` (`request.rs:401, 448`). The
  ticket recipe is TypeScript-only (`exact:docs/recipes/socket-ticket.md:13-14`), but the Rust
  version is just two requests in sequence.

### (b) Storage: async SQLite via requests, IndexedDB-backed on the web

- **API:** `exact_data::storage::request(op, args) -> Request`, and in `parse`,
  `storage::response(outcome) -> Result<Value, String>` (`exact:data/src/storage.rs:8-25`;
  `exact:docs/reference.md:4317-4324`).
- **Operations:**
  - `"sqlite"`: `execute` and `query` commands, one result per command.
  - `"sqlite.transaction"`: execute commands only, all or none.
  - `fs.*` (`reference.md:4326-4333`).
  - There is no key-value store.
- **Grant:** `sqlite.open app:/data/x.db`. Storage "is asynchronous and starts after first pixel.
  It is absent at build" (`reference.md:4334-4339`).
- **Native:**
  - ibex2 SQLite on a host worker, through the `exact_data_host::Storage<D>` wrapper
    (`exact:data/host/src/lib.rs:39-41`; Calendar uses it at `exact:examples/calendar/macos/build.rs:57-59`).
  - Each request opens and closes the database (`exact:data/host/src/native.rs:133-151`).
  - A transaction refuses a query (`native.rs:129-131`). So there is no read inside a write
    transaction, and no transaction spans two requests.
- **Web:** the official sqlite3 wasm build runs in a worker. It keeps the database in wasm memory
  and "atomically publish[es] its complete SQLite file after each successful mutation. This
  costs O(database size) per write" (`exact:host/web/storage-worker.js:4-7`). The file goes to
  IndexedDB `exact-storage:<appId>` (`exact:host/web/storage-fs.js:152`), not OPFS.
- Payloads are capped at 16 MiB of JSON per request (`request.rs:15`).

### (c) Pushing remote edits to the view

The trait is `DataSource` (`exact:runner/src/runner/source.rs:438-1012`). It has these entry points:

- `query`: at bake, synchronous.
- `answer`: after first pixel. Returns `Now` or `Later`.
- `parse`: the host's reply, or one stream or socket message.
- `overlay`: synchronous. Shows pending writes over an answer.
- `placement`: `Main` or `Worker`.
- `background` / `background_landed`.
- `continuation`.
- `native`.

There are three ways to get an unsolicited change on screen:

1. **The socket resource itself (portable, the one we use).** Every message on a stream "is
   parsed and commits as its own settlement" (`exact:runner/src/request.rs:41-44`). Other
   resources follow it with `resource view = load() with live.seq`
   (`exact:docs/contract-for-agents.md:1186-1190`). So the socket mapper's answer is a small
   value such as `{ seq, changed: [...] }`, and every doc or table resource is declared
   `with sync.seq`.
2. **`Native::changed(topic)`** re-asks the resources that called `store.observe_topic(topic)`
   (`exact:runner/src/runner/source.rs:192-204`; `exact:runner/src/store.rs:707-716`). It is native
   only, and only for an embedded source. A loaded wasm module's `native()` is not forwarded
   (`exact:logic/src/lib.rs:395-397`). Useful later for a native background task; not portable.
3. `background()` does not work for this: it "makes no commit: no Contract `then` runs, no
   resource is asked again" (`source.rs:586-589`).

Timers for the link's deadlines are `Request::due(ms)` / `Request::wake(ms)` (`request.rs:620-632`).

### (d) Layout of a Rust data module in an Exact app

- **Plain `exact new`:**
  - It creates `app.contract`, `app.ts`, `app.json` and `app.test.contract`. "The app holds no
    crate: a native verb… builds in a Cargo workspace it generates under `.exact/shells/`"
    (`exact:README.md:372-381`).
  - To add Rust, copy that workspace up and replace its crates with Sparkline's
    (`exact:docs/reference.md:4220-4237`).
- **`exact new <path> --rust`** (`exact:scripts/app-rust.mjs`) writes its own Cargo workspace,
  `members = ["data", "web", "apple"]` (`app-rust.mjs:151-155`):
  - `data/`: depends on `exact-runner`, with `contract` as a build dependency (`app-rust.mjs:166-184`).
    `build.rs` generates the shapes from `app.contract` (`185-197`). `lib.rs` is a `Default`
    struct implementing `DataSource` (`211-231`).
  - `apple/` and `web/`: each host's `build.rs` bakes the plan with the source
    (`contract::bake(plan, Type::default())`, `contract::rust_entry`) and expands `exact_apple::host!`
    or `exact_web::host!` (`35-103`).
- **Calendar, the fuller shape:**
  - `exact:examples/calendar/data` depends on `exact-data`, `exact-plan` and `exact-runner` by path,
    gates native-only crates with `cfg(not(target_arch = "wasm32"))` (`Cargo.toml:14-16`), and
    generates `modules.rs` in `build.rs`.
  - Its `lib.rs` is `#![forbid(unsafe_code)]`, says to "Wrap this in `exact_data_host::Storage` in
    native hosts" (`lib.rs:40`), and declares `sqlite.open app:/data/calendar.db` (`lib.rs:37-38`).
- **The web build of a Rust module:**
  - `exact:host/web-js/module.mjs` writes a cdylib with `exact_logic_abi::export!(Type, expr)`
    (`254-275`). It builds with nightly `-Zbuild-std` for `wasm32-unknown-unknown`, with
    `opt-level = "z"`, fat LTO and `panic = "abort"` (`101, 120`).
  - The module is instantiated with `{}`: it **must have no imports**
    (`exact:host/web-js/rust-data.js:6-11, 79`). The wasmi executor says "Rust wasm must have no
    imports (including WASI and filesystem)" and caps memory at 64 MiB (`exact:logic/src/wasm.rs:64-72`).
  - No atomics or shared memory, so no threads (`wasm.rs:44-53`).
  - `exact_data::crypto::random_bytes` imports `exact_data.random` on wasm, which "a Wasm logic
    module… has no such import yet: one that draws is refused at load" (`exact:data/src/crypto.rs:205-219`).

## Design

### Crate layout

The module lives in the app's Cargo workspace (`exact new --rust` style, or `.exact/shells/` copied up):

```
app/
  app.contract          # editor view; resources declared `with sync.seq`
  app.json              # rust.placement = "main" (sockets need it)
  data/                 # crate: `company-docs-data`
    Cargo.toml          # exact-data, exact-plan, exact-runner (path), syncmesh-client, syncmesh-loro
    build.rs            # contract::module_rust → OUT_DIR/modules.rs
    src/lib.rs          # struct Docs { device: Option<Device>, socket: Option<Socket>, … } : DataSource
    src/schema.rs       # SQL for the journal tables (mirrors crates/syncmesh-client/src/sqlite.rs)
  apple/  web/          # generated hosts; apple wraps the source in exact_data_host::Storage
```

`syncmesh-client` is used with **default features only**: no `sqlite`, no `tokio`. The engine,
`RelayLink`, `journal` and `platform` are everything the host needs.

### Platform: entropy and clock

The Exact web module may not import anything, so the smoke's `host.random` import is **not** how
Exact does it. Instead:

- **Clock.** `platform::install` takes plain `fn`s, so the source keeps a
  `static NOW: AtomicI64` (or a `Cell` in a thread-local) and sets it at the top of every
  `answer` / `parse` from `store.clock_ms()`, which "the runner sets before each call"
  (`exact:runner/src/store.rs:80-83, 744-755`). *Open:* `clock_ms` is documented as the runner's
  clock, not necessarily epoch. The HLC needs epoch ms. If it isn't epoch, pass `exactTime()`'s
  epoch in from the contract.
- **Entropy.**
  - Natively, `platform::fill` already uses the OS; installing nothing is correct, or call
    `exact_data::crypto::random_bytes`.
  - On the web there is no in-module source. The source keeps a ChaCha20 DRBG (`static Mutex`)
    seeded with ≥32 bytes of real entropy that arrives as **data**. Options, in order of preference:
    1. The relay's ticket endpoint returns 32 fresh bytes with the ticket.
    2. A TypeScript sibling module answers `crypto.getRandomValues` to an activation mutation.

    Never seed from the agent/launch `seed` (`exact:docs/reference.md:1662-1673`). It is 32-bit and
    repeated across agent drives.
  - The device identity seed is drawn once and persisted (SQLite), so the DRBG is needed only for
    link ephemeral keys and nonces.

### Storage: journal, write-behind, persist-before-send

The engine wants synchronous stores. Exact only answers storage on a later turn, and on the web
re-publishes the whole file per write. So:

1. **Boot (`answer` of the `sync` resource after first pixel):**
   - `Later(storage::request("sqlite", [create tables…, query events, query rows, query coverage, query doc log/heads]))`.
   - In `parse`, fill `MemoryEventStore`, `MemoryStateStore` and `MemoryDocStore`, wrap each in its
     `Journaled*` store with one `Journal`, and call `Engine::open`.
   - Bake-time `query` answers placeholders (storage is absent at bake).
2. **Every engine step** (local mutation, inbound frame, tick):
   - Run the engine on memory.
   - `journal.drain()` → one `"sqlite.transaction"` of idempotent `INSERT OR IGNORE` / `UPSERT`
     executes, using the same schema as `sqlite.rs`, so a native rusqlite build and the Exact
     build can read each other's file.
3. **Persist before send.** A frame that carries this device's own new event goes to the socket
   only after the transaction holding it landed. Otherwise a reload between send and persist
   re-numbers a different event under the same `(author, seq)`.
   - Mutation `edit`: `engine.mutate`, then `Later(sqlite.transaction)`.
   - In `parse`, on success, the link's `Action::Send` frames move to an outbox.
   - The contract's `then flush` mutation sends the outbox from its `answer`. That is legal:
     "a mutation's `answer` may send … and must then answer `Answer::Now`".
   - Inbound (peers') events don't need this ordering: losing one only means asking the relay again.
4. **Rows for the view** are read from `engine.state()` in memory (fast, synchronous). SQLite is
   only the durable copy.

On the web, each transaction re-publishes the whole DB file. Coalesce: drain on a short
`Request::due` (≈250 ms) or at idle, not per keystroke. Typing in the doc column produces many
small Loro updates, so this matters. See Risks.

### Transport: a socket resource owned by the Rust source

- **Resource `sync`** (in `app.contract`): its `answer` returns
  `Later(Request::socket(relay_url))` under `net.websocket wss://relay…`. Its `parse` is the
  mapper:
  - `open`: keep `store.socket()`, then `link.on_dialed(now)`.
  - Binary frame: `link.on_bytes(&mut engine, bytes, now)`. Then:
    - Apply the actions. `Send` goes out from the mapper on its own socket (allowed); for
      own-new-event frames, hold until persisted (above).
    - `Folded` becomes a view bump.
    - `Close` is `socket.close`.
    - `Redial` re-asks the resource after `after_ms`, via `Request::due`, then `refresh sync`.
  - Then `Later(sqlite.transaction(journal))` if the journal is non-empty. Otherwise answer
    `Now({ seq, online, caughtUp, changed })`.
  - `Closed`: `link.on_closed`, then schedule the redial.
- **Liveness:** `link.next_deadline_ms()` becomes a `Request::due`, and `on_tick` runs when it
  fires.
- **Ticket:** if the relay needs an auth ticket, `sync` first does `Request::post_json(ticket_url)`
  and then the socket. That is the same shape as `docs/recipes/socket-ticket.md`, in Rust.
- **Sans-IO is enough.** `RelayLink` is already frames in (`on_bytes`, `on_dialed`, `on_closed`,
  `on_tick`, `wake`) and actions out (`Send`, `Close`, `Redial`, and facts)
  (`crates/syncmesh-client/src/relay.rs:62-100, 357-470`). The smoke drives exactly that loop in
  bare wasm. No change was needed.

### Push to the view

- The `sync` mapper answers `{ seq, changed }` on each fold.
  - `seq` rises on every `Folded` batch.
  - `changed` lists the `write_keys` tables and the `FoldBatch.docs` addresses.
- Every view resource is declared `… with sync.seq`. A table list re-reads `engine.state()`; a doc
  body re-reads the Loro doc. That is portable across native and the web JS target. Narrowing
  (re-ask only resources whose table or doc is in `changed`) is an optimisation for later.
- **Local edits** show immediately through `overlay`, which is synchronous and has no effects.
  The mutation's write is folded into the answer. This is lost under worker placement
  (`exact:docs/contract-for-agents.md:1400-1401`), which is one more reason for `Main`.

### Worker placement

- Must be **`rust.placement = "main"`** (`exact:docs/reference.md:3947-3950`), for two reasons:
  - a worker-placed source cannot hold a socket (`exact:data/src/placed_tests.rs:678`);
  - it shows no overlays.
- On the web JS target, Rust calls are synchronous on the page thread
  (`exact:host/web-js/rust-data.js:8-11`), and there is no Rust worker there. Only SQLite runs
  off-thread.

Consequences:

- The fold, Ed25519 verification and Loro merges run on the UI thread, natively and on the web.
- Keep catch-up pages small. `RelayOptions` and the room's `page_size` already page.
- Verify signatures per page, not per whole backlog.

### Wasm notes

- **Target:** `wasm32-unknown-unknown`, built by Exact's nightly `-Zbuild-std`, `panic = "abort"`.
  syncmesh is fine with all three:
  - No `std::thread`, no `SystemTime` (after `da479c41`), no OS `getrandom`: getrandom 0.3 (via
    `jsonschema`) is routed to `platform` under `--cfg getrandom_backend="custom"`.
  - `std::sync::Mutex` / `OnceLock` work single-threaded.
  - The default `RandomState` HashMap seeds without OS entropy on this target.
- **Imports:** zero, proven. Loro was not importless: `loro-internal` (1.16.2 then, 1.17.1 on main) hard-wires
  `wasm-bindgen` (`Date.now`) and `getrandom` 0.2 `js` on wasm32 (33 imports). The workspace
  patches it (`vendor/loro-internal`, see its `PATCH.md`), and **the app's Cargo workspace must
  carry the same `[patch.crates-io] loro-internal = { path = … }`**; without it `syncmesh-loro`
  does not compile for wasm32, so the mistake is loud. Entropy and the clock come in as data
  through `platform::hosted` (below). `tooling/wasm-smoke` instantiates with `{}` and checks.
- **Size:** the release smoke with Loro, two devices and a `Room` was 2.85 MB on this branch and is
  3.41 MB on main (Exact's profile: `opt-level = "z"`, fat LTO, `-Zbuild-std`), unstripped; main's
  device carries more (the validator with `jsonschema`, peer links, rejoins).
- **Memory:** in the browser, wasm memory limits apply. When Exact runs a *loaded* Wasm logic
  module through its own wasmi executor, memory is capped at 64 MiB (`exact:logic/src/wasm.rs:72`).
  An embedded native source compiled into the app is not under wasmi. The engine holds the log
  and state in memory.
- **Instance resets:** a trap or oversized reply resets the instance and loses memory
  (`exact:host/web-js/rust-data.js:97-104`). Boot must be able to rebuild from SQLite at any
  time, which the journal design gives.
- **Fuel:** the wasmi executor gives each call a fuel budget of 20M plus 1k per input byte
  (`exact:logic/src/wasm.rs:13-16`). The browser has none, but long calls block the page. A
  large catch-up must be split across calls either way.

## The host facade (`syncmesh_client::host`)

Built on this branch after the design above: one `Device` that a data module drives, with no
Exact types in it. The engine runs on memory stores; the module persists rows.

```rust
// once, before anything draws (web: importless, so data in; native: skip, the OS is used)
platform::hosted::seed(&entropy_32_bytes);       // relay ticket bytes or a TS sibling's getRandomValues
platform::hosted::set_now(epoch_ms);             // before EVERY call below (store.clock_ms() if epoch)
platform::hosted::install();

let loro = LoroAdapter::default();
let mut device = Device::open(rows, DeviceOptions { docs, adapters: Adapters::new().with(loro), relay, .. })?;
let addr = device.open_doc(&DocColumn::new("notes", "content", &loro), Some(partition), "n1")?;
{ let d = device.doc::<LoroDoc>(&addr).unwrap(); d.get_text("body").insert(0, "Hi")?; d.commit(); }
let out = device.poll(now);                       // after every edit
// socket: on_dialed(now) / on_bytes(&frame, now) / on_closed(now) / on_dial_failed(now)
// timers: on_tick(now) at out.next_deadline_ms; wake(now) when the network moves
// actions: begin_action(now) / end_action(now) / undo(now) / redo(now) / mutate(proc, changes, partition, now)
// persistence: persisted(ticket, now) once out.persist landed
```

Every call returns an `Output`; handle it **in this order**:

1. `persist: Option<Batch { ticket, rows }>` → one `sqlite.transaction` of
   `INSERT OR REPLACE INTO syncmesh_rows(kind, key, bytes) VALUES (?, ?, ?)` (primary key
   `(kind, key)`), then `device.persisted(ticket, now)` in that request's `parse`. Its `Output`
   carries the frames that waited. On failure, retry the same rows (idempotent).
2. `send: Vec<Vec<u8>>` → binary socket frames, in order. Frames that could carry an own event
   are held inside the device until their batch is persisted; what is in `send` may go now.
3. `close` / `redial_after_ms` / `refused` / `online` / `caught_up` → the socket resource.
4. `docs_changed` (peers' updates applied to open docs) and `tables_changed` → bump the view's
   `seq` so resources re-read.
5. `next_deadline_ms` → `Request::due` → `on_tick`. Paced flushes ride this deadline: 300 ms idle,
   1000 ms max during continuous typing (`Pacing`), so the web DB file is rewritten at most ~1/s
   per editing device, not per keystroke.

JSON (`Output::to_json`, `Row::to_json`, `Device::rows_to_json` / `rows_from_json`): bytes are
standard base64. Rows: `{"kind":"event","key":"<peer>-<seq>","bytes":"<signed envelope>"}` and
`{"kind":"meta","key":"writer.incarnation"|"identity.seed","bytes":…}`. Boot reads every row back
(any order) and passes them to `Device::open`; the doc log, rows and undo stacks are rebuilt by
replaying the events. `identity.seed` is written only when the device drew its own seed
(`DeviceOptions::seed` absent); it is the private key, so store it accordingly. A restored
backup must drop the `writer.incarnation` row (Loro corrupts history when a replica id repeats).

Undo is this device's own document actions (`can_undo` / `can_redo`): a typing burst is one step
(bursts on one doc within 1 s join), `begin_action`/`end_action` make one step across docs and
rows. Undo writes one compensating event (`undo_of`) through the adapter's `compensate` (main's
`LoroAdapter`: the diff back to before the action on a fork at its version, made as a fresh
replica), so a peer's concurrent edits stay. Row changes inside an action are not compensated yet.

Deferred: blobs (updates > 64 KiB still go inline up to 768 KiB, larger flushes are refused),
column snapshots and doc checkpoints (boot is O(history)), state-row persistence, `replace()` /
lineage starts, row compensation, `Target::Event`, presence, grants and blob frames in the host
facade, refcounted handle close, and marking `failed` entries in the log.

## Open risks

1. **Web write amplification.** Every `sqlite.transaction` re-publishes the whole SQLite file
   to IndexedDB (`storage-worker.js:4-7`). A doc log that grows with every keystroke makes this
   O(n²) over a session.
   - Mitigations: coalesce, compact the doc log into snapshots (RFC-0023 §8.3), and keep large
     binary payloads in `fs.*` files rather than in SQLite.
   - Long term: ask Exact for OPFS or an incremental SQLite VFS.
2. **No read-in-transaction, no long-lived connection.** Fine for write-behind (the memory
   stores are the read side). But the whole working set must fit in memory: the log, state and Loro docs,
   and 64 MiB under wasmi. A device with a large history needs interest narrowing
   (D23) or a paged boot.
3. **Bytes as JSON.** Storage requests are JSON (16 MiB cap), so event cores, signatures and Loro
   updates travel base64- or array-encoded, with CPU and size overhead. Binary socket frames
   are fine (`Message.binary`).
4. **Persist-before-send needs a second mutation** (`then flush`), because only a mutation's
   `answer` or the socket mapper may send. *Open:* whether a mutation's `parse`, after its storage
   reply, may send directly. `socket.rs:99-107` gates on `SocketCall::Mutation`, and the docs
   don't say whether `parse` gets it. Test before relying on it.
5. **The web wasm host (`--wasm`) and worker placement are out.** Two-way sockets work only on
   native and the web JS target. If Exact ever makes the wasm host the web default, transport
   must fall back to a TypeScript socket feeding frames into Rust mutations. That pattern is
   inferred, not documented.
6. **Entropy on the web comes from outside the module.** The DRBG design is sound only if its
   seed is real and secret. The relay-ticket seed means trusting the relay for nonce freshness,
   which is acceptable: the relay already terminates the sealed link. Never use the launch seed.
7. **The clock source** (`store.clock_ms()`) may not be epoch ms. The HLC drift check (D34)
   rejects remote stamps against a wrong clock. Verify on both hosts.
8. **UI-thread work.** The fold, signature checks and Loro merges run on the main/page thread,
   with no Rust worker on the web. Catch-up after a long offline period can jank. Pages must stay
   small, and wasmi's fuel budget forces this where it applies.
9. **Docs drift.** `contract-for-agents.md:1211-1213` contradicts the reference doc on Rust
   sockets. Exact is pre-1.0 (ABI 12) and moving fast. Pin the Exact commit in the app workspace
   and rerun the smoke and an Exact `rust_sockets`-style test on bumps.
10. **`Send` bounds.** `Engine` boxes are `dyn … + Send`. An adapter store that holds Exact
    handles must be `Send`. On native with `Placement::Main` this is fine. Keep the store free of
    `Rc`.
