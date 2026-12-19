# Jazz: engine dossier (Jazz 2.0 alpha and Jazz Classic 0.20.19)

| | Jazz 2.0 alpha (`main`) | Jazz Classic |
|---|---|---|
| Repo | https://github.com/garden-co/jazz | https://github.com/garden-co/jazz (published to npm) |
| Commit / source | `9784066c0fa27fb2c04200df4678620992d7806e` (2026-10-04) | npm tarballs `jazz-tools@0.20.19`, `cojson@0.20.19`, `jazz-run@0.20.19`, `cojson-transport-ws@0.20.19`, `cojson-storage-indexeddb@0.20.19`, `cojson-storage-sqlite@0.20.19` |
| Clone root | `/tmp/jazz-research-20261005` | `/tmp/jazz-classic-20261005` |
| Main package version | `jazz-tools` `2.0.0-alpha.56` (`packages/jazz-tools/package.json:3`) | `jazz-tools` `0.20.19`, `cojson` `0.20.19`, `jazz-run` `0.20.19` (`jr/package/package.json:6`) |

**Path abbreviations.** All citations are `path:line`, relative to the clone root of the generation being discussed.

- Jazz 2 (root `/tmp/jazz-research-20261005`):
  - `jt/` = `packages/jazz-tools/src/`
  - `L/` = `crates/jazz/layers/`. The `jazz` crate is a façade: `crates/jazz/src/lib.rs:112-153` re-exports `layers/{types,model,protocol,engine,node,db}`.
  - `JS/` = `crates/jazz-server/src/`
  - `WSR` = `crates/jazz-server/src/server/routes/websocket.rs`
- Classic (root `/tmp/jazz-classic-20261005`):
  - `C/` = `cojson-0.20.19/package/src/`
  - `J/` = `jazz-tools-0.20.19/package/src/`
  - `R/` = `jr/package/src/` (jazz-run)
  - `TW/` = `cojson-transport-ws-0.20.19/package/src/`
  - `IDB/` = `cojson-storage-indexeddb-0.20.19/package/src/`
  - `SQ/` = `cojson-storage-sqlite-0.20.19/package/src/`

**Ground rules for this dossier.**
- `crates/jazz/SPEC/*.md` (Jazz 2) is design only. Every claim taken from it was checked against code. Anything I could not find in code is marked **UNVERIFIED (spec-only)**.
- For Classic, the Rust crypto core (`cojson-core-wasm`/`-napi`/`-rn`) is not in the tarballs, so the internals of hash and signature verification are **UNVERIFIED**. Only the TypeScript call sites are cited.

**The two generations are different engines.** Jazz 2 deletes the Classic model. Its Classic names (`co`, `z`, `CoMap`, `Group`, `useCoState`, …) are stubs that throw `JAZZ_CLASSIC_API_REMOVED` (`jt/classic-api.ts:8-17, 51-119`; re-exported at `jt/index.ts:5-18`).

| | Jazz 2 | Classic |
|---|---|---|
| Model | A relational, schema'd database | Signed, encrypted CRDT documents ("CoValues") |
| Core | Rust core with an IVM query engine (groove) | TypeScript |
| Authority | One authority ("Core") | None |
| Rules | Server-side row-level security (RLS) | Permissions are cryptographic and are evaluated by every reader |

---

## 1. Topology and roles

### Jazz 2: a star with exactly one authority

**Core is the only authority.** The SPEC says so (`crates/jazz/SPEC/9_topology.md:5-13`), and the code agrees in four places:

1. **Link roles.** A server-side link is either `Relay` (transport only, no permission subject) or `ClientLink { identity }` (`L/node/src/peer/subscription_state.rs:93-115`).
2. **Trust class of an incoming commit.** It is one of these (`L/node/src/node/mod.rs:1621-1645`):
   ```rust
   pub enum CommitUnitTrust { Session, Relay, TrustedBackend, TrustedAuthority, TrustedAdmin }
   ```
3. **A relayed write cannot get a fate by itself.** Without a delegated authorization that was admitted, it is rejected: `CommitUnitTrust::Relay => return Ok((!context.admitted_write_authorization).then_some(RejectionReason::AuthorizationDenied))` (`L/node/src/node/ingest/fates.rs:707-713`).
4. **Only Core grants the `Global` durability tier.** `DurabilityTier { None, Local, Global }` (`L/model/src/tx.rs:505-534`).

**There is no edge tier.** The "edge" tier was removed in alpha.57. An old `Edge` value still decodes, but it maps to `Local` (`L/model/src/tx.rs:518-534`; `crates/jazz/src/tools/sync.rs:17-31`). The server refuses edge catalogue bootstrap with "edge catalogue bootstrap is no longer supported" (`WSR:727-739`).

**Sharding is not implemented.** The SPEC says "Shard ownership, shard cores, and cross-shard transactions are not implemented" (`crates/jazz/SPEC/15_sharding.md:35-38`), and I found no shard code.

**There is no peer-to-peer path.**
- Wire roles are `Client | Core | Relay` (`L/protocol/src/wire.rs:176-183`). The old `Edge` role decodes but is rejected (`wire.rs:209`).
- `ServerShell::connect_upstream` exists (`crates/jazz/src/serving/mod.rs:1172-1178`), but only tests in `JS/` call it.

**Processes.**

| Process | What it is | Evidence |
|---|---|---|
| Core, `jazz-server` (Rust, axum) | RocksDB or in-memory storage. Routes are under `/apps/{app_id}`: `/ws`, `/accounts/*`, `/admin/*`, `/schema/*`, `/backend/admit` | `JS/lib.rs:31-74`; `JS/server/routes/mod.rs:86-133` |
| CLI `jazz-tools server <app_id>` | Flags: `--jwks-url`, `--jwt-public-key`, `--jwt-issuer`, `--jwt-audience`, `--auth-cookie-name`, `--trust-proxy`, `--allow-local-first-auth`, `--backend-secret`, `--admin-secret`. Local-first auth is on unless `NODE_ENV=production` | `crates/jazz-cli/src/bin/jazz-tools.rs:118-178, 266-276` |
| Browser main thread | In-memory, non-durable foreground WASM `Db` | `jt/runtime/default-runtime-source.ts:183, 408` |
| Browser SharedWorker (the "broker") | Durable WASM `Db` over IndexedDB. It is a scope-isolated **relay** for every tab that shares the same auth scope | `jt/runtime/native-runtime/browser-shared-worker-connection.ts:39-51`; `jt/worker/jazz-broker-worker-core.ts:1-5, 1102-1123`; `crates/jazz-wasm/src/lib.rs:1780-1791` |
| Node backend | `jazz-napi` (`NapiDb`) | `jt/backend/create-jazz-context.ts:2` |
| React Native / native | `jazz-native-relay` C-ABI crate over SQLite: a durable relay `Db` that serves in-memory UI `Db`s | `crates/jazz-native-relay/src/lib.rs:1-7, 2227-2854` |

**What a relay may and may not do.**
- The browser worker relay asks for its link with `requested_link: "scope_isolated_client_relay"` (`jt/runtime/native-runtime/websocket.ts:502-517`).
- The server grants this only to an authenticated `Session` that has negotiated the relay feature, and mints a fresh `admission_epoch` for it (`WSR:236-262`).
- Relays do not evaluate read policy, and they do not assign fates. Client-local reads are "policy-free": `QueryAuthorizationMode::ClientLocal` (`L/db/src/db/transactions.rs:1192, 1302`).

**Readiness gate.** Until a permissions head has been published, an untrusted upload is rejected with `"permissions_head_missing: no published permissions head"` (`L/db/src/db/peer_connection.rs:5320-5337`). Until a schema has been published, client links are refused (`WSR:742-753`).

### Classic: no authority; every node is an equal `LocalNode`

**Peers have only two roles.** A `Peer` is `{ id, incoming, outgoing, role: "server" | "client", priority?, persistent? }` (`C/sync.ts:122-129`). Storage is not a peer. It is attached with `LocalNode.setStorage()` (`C/localNode.ts:129-131`).

**How the two roles differ.**
- `server` peers are the ones you load from and push to (`C/sync.ts:216-223`).
- Dependencies are pushed only to `client` peers: `const includeDependencies = peer.role !== "server"` (`C/sync.ts:319`).
- `client` peers receive only the CoValues they subscribed to (`C/sync.ts:1503-1509`).

**The sync server.**
- It is started with `npx jazz-run sync [--host] [--port 4200] [--in-memory] [--db sync-db/storage.db]` (`R/index.ts:48-126`; `R/config.ts:1-6`).
- The server is a plain `LocalNode` running as a random *agent*, not an account (`R/startSyncServer.ts:41-50`). It uses better-sqlite storage (`:53-59`) and runs the garbage collector (`:61`).
- Every websocket is added as a `role: "client"` peer whose id is the IP plus a timestamp (`:74-94`). The server pings every 1500 ms (`:63-72`).
- The upgrade handler upgrades every URL except `/health`. It does **no authentication** (`:99-105`). The optional `middleware` hook runs only inside the plain HTTP handler (`:30-33`), and in Node an upgrade request never reaches that handler.

**Who is authoritative: nobody.**
- The server runs the same `SyncManager.handleNewContent` as every client.
- On ingest it checks only the header hash and the signatures. It does not check roles (see §7).
- The server cannot read private content, because it holds no read keys.
- It serves `load` to anyone who asks (`C/sync.ts:833-891`). Confidentiality comes entirely from encryption.

**Other processes.**
- **Browser.** One `LocalNode` per tab, with IndexedDB storage and a `WebSocketPeerWithReconnection` (`J/browser/createBrowserContext.ts:49-86`). It is configured with `sync: { peer: "wss://…", when?: "always" | "signedUp" } | { when: "never" }` (`J/tools/types.ts:63-71`).
- **Server workers.** `startWorker({ accountID, accountSecret, syncServer = "wss://cloud.jazz.tools" })` (`J/worker/index.ts:54-66`). Worker accounts are created with `npx jazz-run account create --name X` (`R/createWorkerAccount.ts:15-36`). They are ordinary accounts with no special privilege.
- **Jazz Cloud** (`wss://cloud.jazz.tools?key=…`) is a default URL (`R/index.ts:20`). How it validates the key, and its internal topology, are **UNVERIFIED** (not in source).

---

## 2. Data model and schema

### Jazz 2: relational tables in a TS DSL, compiled to a Rust schema

**Defining tables.**

```ts
import { schema as s } from "jazz-tools";
const schema = { todos: s.table({ title: s.string(), done: s.boolean() }, {}) };
export const app: s.App<s.Schema<typeof schema>> = s.defineApp(schema);
```

- Source: `starters/next-betterauth/schema.ts:1-14`. The namespace is defined at `jt/schema-namespace.ts:33-42`.
- `s.table(columns, relations)` requires the relations map (`jt/typed-app.ts:177-187`).
- Inline table permissions are rejected with "Define policies in permissions.ts" (`jt/dsl.ts:955-960`).

**Column types** (`jt/dsl.ts:874-925`; SQL types at `jt/schema.ts:5-44`):

| Builder | SQL type |
|---|---|
| `string` | TEXT |
| `uuid` | UUID |
| `boolean` | BOOLEAN |
| `int` | INTEGER |
| `bigint` | BIGINT |
| `timestamp` | TIMESTAMP |
| `float` | REAL |
| `bytes` | BYTEA |
| `json(schema?)` | JSON, optionally checked by a JSON Schema or Standard Schema |
| `enum(...)`, including payload cases `enum({case: fields})` | ENUM |
| `array(el)` | ARRAY |

**Column modifiers.** `.optional()`, `.default(v)`, `.merge("lww" | "counter" | "g-set")` and `.transform()` (`jt/dsl.ts:400-423`). Two constraints apply (`jt/dsl.ts:369-389`):
- `counter` is allowed only on a non-null INTEGER or BIGINT.
- `g-set` is allowed only on a non-null array.

**Magic provenance columns.**
- The columns are `$createdBy`, `$createdAt`, `$updatedBy`, `$updatedAt`.
- Sub-paths such as `$createdBy.account` and `$createdBy.identity.issuer` are available. The author type is `{account: uuid, identity: {issuer, subject}}` (`jt/magic-columns.ts:11-50`).
- The server records these columns, not the client.

**Ids.**

| Id | Format and source | Evidence |
|---|---|---|
| Row id | `id` is reserved. Rows are UUIDv7, minted by the writing client: `RowUuid(uuid::Uuid::now_v7())`. A caller may pass `{ id }` explicitly | `jt/magic-columns.ts:80-88`; `L/db/src/db/config.rs:54-64`; `jt/runtime/db.ts:314-317` |
| Transaction id | `TxId { time: TxTime /*HLC: 46-bit ms + 18-bit logical*/, node: NodeUuid }` | `L/model/src/tx.rs:439-447`; `L/types/src/time.rs:10-13` |
| Schema version | UUIDv5 over the canonical bytes. The TS structural hash is BLAKE3 | `L/model/src/schema.rs:626-631`; `jt/dev/schema-utils.ts:57-77` |
| Account id, registered externally | UUIDv4 minted by Core | `JS/server/routes/accounts.rs:211` |
| Account id, local-first | Deterministic `UUIDv5(app, "jazz-account-founder-v1\0"+subject)` | `L/types/src/account_registry.rs:56-60` |

**Relationships are explicit and never inferred.** Use `s.rel(table, column)` over a `uuid` or `uuid[]` column, and `s.reverse(table, relationName)` (`jt/relationships.ts:1-37`; validated at `jt/typed-app.ts:188-217`).

**Schema evolution (lenses).**

- **Authoring.** Migrations are written in TS:
  ```ts
  export default m.defineMigration({
    migrate: { todos: { legacy_priority: m.drop.int({ backwardsDefault: 0 }) } },
    fromHash: "311995e9a178", toHash: "73b65d082ab8", from: {...}, to: {...},
  });
  ```
  - Example: `examples/docs/todo-server-ts/migrations/20260318-drop-legacy-priority-311995e9a178-73b65d082ab8.ts:3-10`.
  - API: `jt/migrations.ts:1079-1109`.
  - Operations: `add.*({default})`, `drop.*({backwardsDefault})`, `renameFrom`, `renameTableFrom` (`jt/dsl.ts:927-944`; `jt/migrations.ts:566-573`).
- **Wire lens ops.** `RenameTable`, `RenameColumn`, `CopyColumn`, `AddColumn{default}`, `DropColumn{backwards_default}`, `TransformColumn`, `RejectSourceDelta` (`L/protocol/src/protocol.rs:5501-5550`).
- **N+1 reading N, and N reading N+1.**
  - History is never rewritten. Each version keeps the schema it was authored under.
  - On read, the payload is projected along a lens path. The path is found by BFS, with ties broken by `(next schema, lens.id)` (`L/node/src/node/state/read_payload.rs:76-105, 168-190`).
  - **Forward compile** (`L/node/src/node/mod.rs:1683-1721`): `AddColumn → Add{default}`, `DropColumn → Drop`.
  - **Reverse compile** (`mod.rs:1724-1761`): `AddColumn → Drop`, `DropColumn → Add{backwards_default}`.
  - So an older client sees a dropped column filled with `backwardsDefault`.
  - `RejectSourceDelta` fails with "lens op is not naturally mappable" (`mod.rs:1715-1719`).
  - Only identity transforms are registered (`L/model/src/schema.rs:762-770`).
- **Publishing.** Schemas, migrations and permissions are published over admin HTTP (`POST /apps/{id}/admin/{schemas,migrations,permissions}`, with `X-Jazz-Admin-Secret`) (`JS/server/routes/mod.rs:87-102`; `JS/server/routes/http.rs:528-542`).

### Classic: CoValues (signed, encrypted CRDT documents) with a Zod-based DSL

**Raw types.** `AnyRawCoValue = RawCoMap | RawGroup | RawAccount | Profile | RawCoList | RawCoPlainText | RawCoStream | RawBinaryCoStream` (`C/coValue.ts:100-108`).

**Header.** `{type, ruleset, meta, uniqueness, createdAt?}` (`C/coValueCore/verifiedState.ts:35-53`).

**Transactions.** A transaction is either `private` (`keyUsed` + `encryptedChanges`) or `trusting` (plaintext `changes`). Each has a `madeAt` timestamp. Transactions are grouped into per-session signed logs (`verifiedState.ts:55-79`).

**DSL.**
- Builders: `co.map, record, list, feed, plainText, richText, fileStream, vector(dims), snapshotRef, image, account, group, profile, optional, discriminatedUnion` (`J/tools/implementation/zodSchema/coExport.ts:20-37`).
- Example (`J/tools/implementation/zodSchema/zodCo.ts:104-125`):
  ```ts
  const JazzAccount = co.account({
    profile: co.profile({ name: z.string(), avatar: z.optional(z.string()) }),
    root: co.map({ organizations: co.list(Organization) }),
  }).withMigration(async (account) => { ... });
  ```
- Supported Zod fields:
  - JSON-able types (`J/tools/implementation/zodSchema/runtimeConverters/schemaFieldToCoFieldDef.ts:94-106`).
  - `z.date()`, stored as an ISO string (`:32-35`).
  - `z.codec`. `z.pipe` is not supported (`:193-220`).
  - `z.default` and `z.catch` are ignored with a warning (`:171-179`).

**How jazz-tools types map to raw types.**
- `CoRichText` extends `CoPlainText` (`J/tools/coValues/coRichText.ts:3`).
- `FileStream` and `CoVector` are binary streams (`J/tools/coValues/coFeed.ts:838-863`; `coVector.ts:31-81`).
- Groups and Accounts are `comap`s with a `group` ruleset (`C/coValues/account.ts:18-31`).

**Ids.**
- An id is the hash of the header: `co_z${shortHash(header)}` (`C/coValueCore/coValueCore.ts:60-66`). The creating client generates it.
- Normal headers carry `createdAt` plus 12 random bytes of uniqueness (`C/crypto/crypto.ts:249-262`).
- Unique headers leave out `createdAt`, so the id is a deterministic function of `(type, owner, unique)` (`J/tools/coValues/interfaces.ts:735-749`).
- Account ids are a pure function of the agent secret: `createdAt: null, uniqueness: null` (`C/coValues/account.ts:18-31`).

**References.**
- A reference is the target's id string, stored in the parent's JSON (`J/tools/coValues/coMap.ts:688-708`).
- A nested value created inline gets an owner chosen by `onInlineCreate`. The default is `"extendsContainer"`: a new group that extends the parent's owner (`J/tools/implementation/zodSchema/schemaPermissions.ts:14-35, 78-81`).

**Schema evolution: there is no schema on the wire.**
- Headers carry `meta: null` (`J/tools/coValues/coMap.ts:357`).
- Validation runs only on writes. It defaults to **`"warn"`**: `DEFAULT_VALIDATION_MODE: GlobalValidationMode = "warn"`, even though the JSDoc says the default is strict (`J/tools/implementation/zodSchema/validationSettings.ts:9, 21`). It can be changed with `setDefaultValidationMode("strict"|"loose"|"warn")` (`:47-50`).
- Reads are not validated (`coMap.ts:1006-1032`).
  - **N reading N+1 data:** unknown keys are invisible (`coMap.ts:833-848, 1017-1019`).
  - **N+1 reading N data:** newly required fields come back `undefined` at runtime.
  - A discriminated union with no matching variant gives UNAVAILABLE (`J/tools/subscribe/SubscriptionScope.ts:179-196`).
- **Migrations.**
  - `co.map(...).withMigration(fn)` runs synchronously once per node, on load. An async migration throws (`J/tools/lib/migration.ts:3-22`). A failed migration makes the value UNAVAILABLE (`SubscriptionScope.ts:197-206`).
  - `co.account(...).withMigration(async …)` runs on every context load (`J/tools/implementation/createContext.ts:168-189`).

---

## 3. Identity and auth

### Jazz 2: JWT-based. Core verifies, and an account registry maps principals to accounts

**Credentials.** The module doc lists four (`JS/middleware/auth.rs:1-20`):

1. **Local-first.** A self-signed Ed25519 JWT with `iss: "urn:jazz:local-first"`, claims `{iss, sub, aud, jazz_pub_key, iat, exp}` (`L/types/src/identity.rs:22-30, 74-121`).
   - Key derivation: `SHA-512("jazz-auth-sign-v1" || seed)[..32]`. Then `sub = UUIDv5(KEY_NAMESPACE, pubkey)` (`identity.rs:341-349, 378-380`).
   - Verification order: EdDSA only; known issuer; `aud` = app; strict signature; `sub` re-derived from the key; `iat` at most 60 s in the future; not expired; TTL ≤ 3600 s (`identity.rs:216-338`).
2. **External JWT.**
   - Verified against JWKS or a static key, with issuer and audience checks. `iss` is required (`JS/middleware/auth.rs:1151-1156`).
   - JWKS cache: 5 min TTL, 10 s refresh cooldown, 5 min stale-if-error (`auth.rs:47-58`).
   - The result is `Session { issuer, user_id: sub, claims, auth_mode: External }` (`auth.rs:1143-1166`).
3. **Backend secret.** `X-Jazz-Backend-Secret`, optionally with `X-Jazz-Session` to impersonate a user.
4. **Admin secret.** `X-Jazz-Admin-Secret`.
   - Secrets are compared with plain `==`, which is not constant-time (`auth.rs:1213, 1335, 1357`; `WSR:321-328`).

**Where and when the credential is verified (WebSocket).**
- The credential is not sent on the HTTP upgrade. The first frame is a JSON prelude `{peer_identity, auth: {jwt_token, backend_secret, admin_secret, backend_session}, requested_link}` (`WSR:203-237`; `crates/jazz/src/tools/websocket_prelude_auth.rs:3-9`). It must arrive within 2 s (`WSR:34`).
- `ws_admission` (`WSR:265-388`) maps the credential to a trust level:
  - admin secret → `TrustedAuthority`;
  - backend secret → `TrustedBackend`;
  - otherwise → `Session`.
- Rules for public sessions:
  - They need an enrolled account. Local-first founders are auto-registered.
  - The session author must equal `peer_identity` (`WSR:356-375, 476-488`).
  - Anonymous identities cannot open a public socket (test at `WSR:3254-3281`).
  - Cookie auth requires `Origin == Host` (`WSR:508-520`).
  - At most 4 sockets per identity; the oldest is evicted (`JS/server/mod.rs:78`; `WSR:139-168`).
  - Admission is re-checked before every inbound batch whenever the registry has changed, which gives revocation (`WSR:413-441, 960`).

**Account registry.**
- A principal is `(issuer, subject)`. The registry holds a permanent `Assignment {account, active, manage_identities, generation}` per principal (`L/types/src/account_registry.rs:15-21, 62-87`).
- Routes: `POST /apps/{id}/accounts/{register|login|login-or-register|found-local-first|links/request|links/accept|revoke}`. They require a Bearer token; cookies are refused (`JS/server/routes/accounts.rs:33-61`). Link intents expire after 300 s (`:268-271`).
- Client methods: `createLocalFirst`, `restoreLocalFirst`, `becomeBackend`, `registerJWT`, `loginJWT`, `loginOrRegisterJWT`, `linkJWT` (`jt/accounts/enrollment.ts:153-298`).

**Token refresh.**
- **Local-first:** the client re-mints its own token at 80% of the TTL, and on an `"expired"` error with backoff from 1 s up to 5 min (`jt/runtime/db.ts:1766-1835`; `jt/runtime/auth-renewal-backoff.ts:1-26`).
- **External JWT:** a refresh is scheduled at 80% of `exp`, and also runs on `expired`/`missing` (`jt/accounts/context.ts:113-170`). The refreshed token must keep the same `(iss, sub)`, otherwise `credential_identity_changed` (`jt/accounts/enrollment.ts:110-121`). A running `Db` cannot switch principal (`jt/runtime/browser-worker-config.ts:241-246`).

**Device keys and recovery.**
- The local-first secret is 32 bytes. It is kept in `localStorage` (`jt/runtime/auth-secret-store.ts:51-75`), and on native it comes from the OS RNG (`crates/jazz-native-relay/src/account_crypto.rs:22-36`).
- Recovery options:
  - BIP-39 phrase (`jt/runtime/recovery-phrase.ts:29-60`).
  - "Passkey backup": stores the raw secret as WebAuthn `user.id` and reads it back from `userHandle`. No server verifies an assertion (`jt/runtime/passkey-backup.ts:66-73, 139-144`).
- **Rows are not signed per device.** Identity lives only at the link level, plus the provenance that the server records.

**Better Auth, Jazz 2: two separate integrations.**

**(a) Better Auth as the identity provider.**

Jazz bundles no Better Auth code. It defines a structural `BetterAuthClient` (`$store.atoms`, `$fetch`, `signOut`) (`jt/session/better-auth.ts:10-29`). `connectBetterAuth` works like this:
- `getToken` fetches Better Auth's `/token` (the JWT plugin) (`better-auth.ts:38-46`).
- It keys the session as `${user.id}:${session.id}` from the session atom (`:47-57`).
- On each new key, the generic connector calls `session.loginOrRegisterJWT({ getToken })` (`jt/session/auth-provider.ts:96-114`). That POSTs the JWT to `/accounts/login-or-register`, where Core verifies it against the JWKS and assigns or creates the account (`JS/server/routes/accounts.rs:224-238`).
- Logout flushes Jazz first, then calls `signOut()` (`better-auth.ts:68-72`; `auth-provider.ts:170-204`).

```ts
// jt/session/better-auth.ts:38-46
async getToken() {
  const result = await auth.$fetch("/token", { method: "GET" });
  const data = result.data as { token?: string } | null;
  if (result.error || !data?.token)
    throw new Error(result.error?.message ?? "No Better Auth token");
  return data.token;
},
```

Wiring in the `next-betterauth` starter:

```ts
// starters/next-betterauth/lib/auth.ts:33-60 — Better Auth server issues the JWT
export const auth = betterAuth({ /* … */ plugins: [
  bearer(),
  jwt({ jwks: { keyPairConfig: { alg: "ES256" } },
        jwt: { expirationTime: "1h", issuer: APP_ORIGIN, audience: APP_ORIGIN,
               getSubject: ({ user }) => user.id } }),
  nextCookies(),
]});

// starters/next-betterauth/next.config.ts:5-14 — Jazz server trusts Better Auth's JWKS
export default withJazz({}, { server: {
  jwksUrl: `${appOrigin}/api/auth/jwks`, jwtIssuer: appOrigin, jwtAudience: appOrigin } });

// starters/next-betterauth/components/jazz-provider.tsx:22-30 — client
<Provider appId={process.env.NEXT_PUBLIC_JAZZ_APP_ID!} serverUrl={process.env.NEXT_PUBLIC_JAZZ_SERVER_URL!}
          auth={betterAuth(authClient)} signedOut={<SignedOut />}>{children}</Provider>

// starters/next-betterauth/permissions.ts:4-9 — rows scoped to the Jazz account
policy.todos.allowRead.where({ "$createdBy.account": session.user.account });
```

How Better Auth identity maps to Jazz:
- The BA JWT's `iss`/`sub` is the Jazz principal. The registry maps it to a Jazz account, which shows up as `session.user.account` and in `$createdBy`.
- Extra JWT payload fields become `session.claims.<name>`, e.g. `session.where({ "claims.role": "admin" })` (`examples/auth-betterauth-chat/permissions.ts:9`; namespacing at `L/model/src/model/policy_claims.rs:22-33`).
- Hybrid upgrade from local-first to BA: call `linkJWT` after BA sign-up (`starters/next-hybrid/app/signup/sign-up-form.tsx:17-28`).
- React helpers: `betterAuth(client)` (`jt/session/app.ts:15-18`) and `useBetterAuth(session, auth)` (`jt/react/auth-provider.ts:32`).

**(b) Better Auth's own tables stored in Jazz** (`jazz-tools/better-auth-adapter`).

`jazzAdapter({ db, schema, prefix = "better_auth_" })` is a BA `createAdapterFactory` adapter (`jt/better-auth-adapter/index.ts:22-47`):
- `disableIdGeneration: true`, `supportsUUIDs: true`, `transaction: false`.
- Reads use `db.all(q, { tier: "global" })` (`:123`).
- Uniqueness is emulated: a global-tier pre-check, then a re-check inside `db.exclusiveTransaction`, with retries on `exclusive_conflict`/`transaction_conflict`/`cascade_rejected` (`:197-274, 337-379`).
- `createSchema` emits Jazz tables whose permissions are `.never()` for every operation (`jt/better-auth-adapter/schema.ts:144-150, 310-378`). The adapter still works because its backend-secret link has `TrustedBackend` trust, and that trust reads as `AuthorSubject::SYSTEM`, which bypasses policy (`L/db/src/db.rs:3760-3768`; `L/node/src/node/policy.rs:916-921`).

```ts
// examples/auth-betterauth-chat/src/lib/auth.ts:12-17
database: jazzAdapter({ db: async () => (await authJazzClient()).db, schema: app.wasmSchema }),
// examples/auth-betterauth-chat/src/lib/auth-jazz-client.ts:22-32
createJazzSession({ app, permissions, appId, driver: { type: "memory" }, serverUrl,
  initial: { backendSecret: process.env.BACKEND_SECRET! }, tier: "global" })
```

**Other providers.**
- Any OIDC/JWT provider works through `jwtAuth({ key, isPending, getToken, logout })` (`jt/session/app.ts:19-23`). WorkOS example: `examples/auth-workos-chat/src/App.tsx:61-66`.
- There is no Clerk integration in Jazz 2.
- Server-side request auth uses `resolveRequestSession(request, config)` or `ctx.forRequest(req)`. These verify the bearer locally (JWKS or the native local-first verifier), then ask the Core registry (`jt/backend/request-auth.ts:654-711`).

**SPEC/code mismatch (INV-RLS-25).** The SPEC says registered JWT claims (`exp`, `aud`, `iat`, `jti`, `nbf`) are kept at `session.claims.*`. The Rust binding strips them (`crates/jazz/src/serving/auth_admission.rs:494-499`) and re-inserts only `iss`/`sub` (`L/model/src/model/policy_claims.rs:26-27`).

### Classic: an account *is* a keypair; the server authenticates nothing

**Account secret.**
- `AgentSecret = \`${SealerSecret}/${SignerSecret}\``: an X25519 sealer plus an Ed25519 signer, derived from a 32-byte seed with blake3 (`C/crypto/crypto.ts:19-67, 268-282`).
- One signing key per account, forever. The account's agent is the `initialAdmin` from its header (`C/coValues/account.ts:44-60`; `C/localNode.ts:858-893`). I found no key-rotation path for accounts.
- Devices share the account secret and are told apart only by session id: `${accountID}_session_z…` (`C/ids.ts:39-41`; `C/crypto/crypto.ts:284-287`).

**What the client presents to the server: nothing.**
- The websocket URL is passed through unchanged (`J/browser/createBrowserContext.ts:70-86`), and jazz-run accepts every socket (§1).
- Identity is proven per transaction: every session log is signed by its agent and verified on ingest (`C/coValueCore/coValueCore.ts:861-903`).
- For HTTP to backend workers there is a signed token: `generateAuthToken()` returns `${sign(signer, hash({id, createdAt}))}~${accountId}~${createdAt}`, and `authenticateRequest` verifies it with a default expiry of 1 min (`J/tools/coValues/request.ts:685-760`).

**AuthSecretStorage.**
- Stores `{accountID, secretSeed?, accountSecret, provider}` under the key `"jazz-logged-in-secret"` (`J/tools/auth/AuthSecretStorage.ts:8-22, 113-126`).
- Where it lives:
  - browser: plaintext `localStorage` (`J/browser/auth/LocalStorageKVStore.ts:3-21`);
  - React Native: MMKV;
  - Expo: SecureStore.
- "Authenticated" just means `provider !== "anonymous"` (`:133-136`). Without credentials, an anonymous account is created eagerly (`J/tools/implementation/createContext.ts:337-371`).

**Providers.** All of these move the same secret around:
- **Passkey:** stores `secretSeed ‖ accountID` in WebAuthn `user.id` (`J/browser/auth/PasskeyAuth.ts:112-134`).
- **Passphrase:** BIP39 of the seed (`J/tools/auth/PassphraseAuth.ts:34-66`).
- **Demo:** local KV (`J/tools/auth/DemoAuth.ts:32-104`).
- **Clerk:** stores `{jazzAccountID, jazzAccountSecret, jazzAccountSeed}` in Clerk `user.unsafeMetadata` (`J/tools/auth/clerk/index.ts:142-153`).

**Better Auth, Classic: custodial secret escrow.** Server side (`J/better-auth/auth/server.ts`):

```ts
// server.ts:37-43 (docstring) — usage
const auth = betterAuth({ plugins: [jazzPlugin()], /* … */ });
```

- The plugin `id: "jazz-plugin"` adds `user.accountID` and `user.encryptedCredentials` (`input:false, returned:false`) (`server.ts:45-64`).
- `user.create.before` throws `422 "JazzAuth is required on user creation"` unless `jazzAuth` is in the context (`:66-88`).
- **Before hook on any request carrying `x-jazz-auth`.** It encrypts the full Jazz secret with the BA secret and attaches it to the context:

  ```ts
  // server.ts:131-149
  const jazzAuth = JSON.parse(ctx.headers?.get("x-jazz-auth")!);
  const credentials = { accountID: jazzAuth.accountID, secretSeed: jazzAuth.secretSeed,
    accountSecret: jazzAuth.accountSecret, provider: "better-auth" };
  const encryptedCredentials = await symmetricEncrypt({ key: ctx.context.secret,
    data: JSON.stringify(credentials) });
  ```

- **OAuth and OTP.** The secret is carried across OAuth (`/callback*`, keyed `jazz-auth-${state}`, 10 min) and email OTP (keyed `jazz-auth-sign-in-otp-…`) in verification rows (`:90-115, 167-247, 284-310`).
- **After hook on `/sign-up*`, `/sign-in*`, `/get-session*`.** It runs `symmetricDecrypt` and returns `{...returned, jazzAuth}`, i.e. the **plaintext account secret goes back to the client** (`:257-278, 325-362`).
- **Consequence:** whoever holds `BETTER_AUTH_SECRET` and the DB can recover every user's signing and sealing keys.

Client side (`J/better-auth/auth/client.ts`, `react.tsx`):

```ts
const betterAuthClient = createAuthClient({ plugins: [jazzPluginClient()] });   // client.ts:17-25
<AuthProvider betterAuthClient={betterAuthClient}><App/></AuthProvider>         // react.tsx:22-35
```

- The fetch plugin sends the `x-jazz-auth` header (`{accountID, secretSeed, accountSecret}`) on `/sign-up`, `/sign-in/social`, `/sign-in/oauth2` and `/email-otp/send-verification-otp` (`client.ts:10-15, 100-119`).
- On `/sign-up` and `/sign-in/email` it calls `authenticateOnJazz(data.jazzAuth)` (`:121-129`).
- `/get-session` reconciles: it logs Jazz out if the BA session is null, and re-authenticates if the account id differs (`:132-175`).
- Logging out of either side logs out the other (`:57-83, 178-186`).

**Classic Better Auth database adapter.**
- Usage: `adapter: JazzBetterAuthDatabaseAdapter({ syncServer, accountID, accountSecret })` (`J/better-auth/database-adapter/index.ts:49-77`). It starts a **worker account** and stores each BA model as `co.list(co.map({_deleted, …}))` owned by an admin group (`database-adapter/schema.ts:30-91, 137-206`).
- Lookups:
  - by id: load the CoValue directly;
  - by unique key: `loadUnique` (`repository/generic.ts:129-178`);
  - email index (`repository/user.ts:7-50`).
- Writes wait for `waitForSync` (`repository/generic.ts:38-52`).
- Only holders of the worker secret can read the data.

---

## 4. Permissions

### Jazz 2: server-evaluated RLS written in a TS builder DSL

**Where and how rules are written.** Rules live in a separate `permissions.ts`:

```ts
definePermissions(app, ({ policy, session, anyOf, allOf, allowedTo, isCreator, raw }) => …)
```

- Source: `jt/permissions/index.ts:849-866, 982-1026`.
- Per table you get `allowRead`, `allowInsert`, `allowDelete` (each with `.where(obj | rowFn)`, `.always()`, `.never()`) and `allowUpdate`, which can be asymmetric with `.whereOld()`/`.whereNew()`.
- Further helpers: `managedByCreator()`, `exists.where()`, and the relation ops `join`, `hopTo`, `gather` (recursive, with `maxDepth`) and `union` (`:243-275, 815-866`).

Example from a real app:

```ts
// examples/band-chat/apps/nextjs-betterauth/permissions.ts:7-10, 27-37, 47-54
const me = session.user.account;
const isMember = (room) => policy.roomMembers.exists.where({ roomId: room.id, memberAuthor: me });
policy.profiles.allowRead.where(anyOf([{ author: me }, allowedTo.read("messagesViaSender"),
                                       allowedTo.read("membershipsViaProfile")]));
policy.rooms.allowUpdate
  .whereOld((room) => anyOf([{ "$createdBy.account": me }, isMember(room)]))
  .whereNew((room) => anyOf([{ "$createdBy.account": me },
     allOf([isMember(room), policy.rooms.exists.where({ id: room.id, name: room.name })])]));
```

**What the rules compile to.** A Rust `PolicyExpr`. The variants:
- `Cmp`, `SessionCmp`, `IsNull`, `Contains`, `In`, `InList`
- `Exists`, `ExistsRel`
- `Inherits{operation, via_column, max_depth}`, `InheritsReferencing`
- `And`, `Or`, `Not`, `True`, `False`

(`L/model/src/model/public_api/policy.rs:58-150`.) The mapping to SQL-style clauses is read→`select.using`, insert→`with_check`, update→`using`+`with_check`, delete→`using` (`jt/permissions/index.ts:2614-2672`).

**Context variables.**
- `session.user`, `session.user.account`, `session.user.identity.{issuer,subject}`, `session.claims.*`, `session.authMode`, and the row's `$createdBy.*` (`jt/permissions/index.ts:774-787`).
- Claims derived from identity overwrite provider claims, so a provider claim cannot shadow identity (`L/model/src/model/policy_claims.rs:17-74`).

**Building blocks.**
- `anyOf` / `allOf` (`:2585-2590`).
- `isCreator`, which means `$createdBy == session.user` (`:119-127`).
- `allowedTo.read|insert|update|delete("relation")`, which compiles to `Inherits` (`:2065-2093`).
- Plain TS helper functions.

**How rules are evaluated.**
- **Reads are rewritten as queries.** The read policy is composed into the subscription graph as a policy-filtered join (`L/node/src/node/query_eval/bindings.rs:19-27`; `L/node/src/node/query_eval/authorization.rs:1031-1060`). This runs on groove IVM at Core, and Core ships only the authorized input closure.
- **Writes are checked per row-version at the fate authority** (`L/node/src/node/ingest/fates.rs:692-852`; `L/node/src/node/policy.rs:907-1080`):
  - An update checks both the old row (`using`) and the new row (`with_check`).
  - Insert checks (`with_check`) see the transaction's other writes overlaid on top (INV-RLS-9, `policy.rs:720-806`).
  - An update also needs **read permission on the prior row** (`policy.rs:808-860`).
- No cryptography is involved.

**Enforcement point.**
- Only Core enforces.
- Clients write optimistically and query locally, without policy (`L/db/src/db/transactions.rs:1192-1302`).
- `db.canInsert/canRead/canUpdate/canDelete` return advice of `"allowed" | "denied" | "unknown"`, which only the authority can answer (`jt/runtime/db.ts:2419-2470`).
- Revocation is forward-only: rows already delivered are not redacted. This is **UNVERIFIED (spec-only)**, INV-RLS-6.

**Defaults: deny for both reads and writes.**
- Writes: "Every user operation requires an explicit grant, including on a table with no policies at all" (`policy.rs:943-944`).
- Reads: "Missing SELECT is empty read authority" (`bindings.rs:20-24`).
- Multiple rules are ORed. Two asymmetric update rules on the same table are a compile error (`jt/permissions/index.ts:2652-2705`).

**Read/write asymmetry.**
- A read is a filter: the row is simply absent.
- A write gets a fate: it is rejected and rolled back (§7).
- An update additionally needs read access to the old row.

**Bypasses.**
- `AuthorSubject::SYSTEM` bypasses reads and writes (`policy.rs:919-921`).
- `TrustedBackend` links read as `SYSTEM` (`L/db/src/db.rs:3765-3767`).
- `TrustedAdmin` skips write policy (`fates.rs:698-700`).
- `SystemAt` is attribution only and does not bypass anything (`L/types/src/ids.rs:280-282`).

### Classic: cryptographic groups, evaluated by every reader

**Rulesets.** `{type:"group", initialAdmin} | {type:"ownedByGroup", group, restrictDeletion?} | {type:"unsafeAllowAll"}` (`C/permissions.ts:23-26`).

**Roles.** `reader | writer | admin | manager | writeOnly`, plus internal `*Invite` and `revoked` roles (`C/permissions.ts:28-57`).

**Ownership is fixed.** The owner is baked into the header ruleset (`C/coValues/group.ts:1517-1537`). Because the header is hashed into the id, ownership can never change.

**API.**

```ts
const g = Group.create();
g.addMember(account, "writer");
g.addMember("everyone", "reader");      // only reader | writer | writeOnly
g.addMember(parentGroup, "inherit");    // group inheritance
g.removeMember(account);                // rotates the read key
```

Source: `J/tools/coValues/group.ts:102-155, 242-245`. Schema defaults are set with `.withPermissions({ default, onInlineCreate, onCreate })`. Lists also support `writer: "appendOnly"` (`J/tools/implementation/zodSchema/schemaPermissions.ts:58-76`).

**Write checks (signature + role), evaluated by readers** (`C/permissions.ts:88-155`).
- The role is taken from `groupContent.atTime(tx.currentMadeAt)`, i.e. the group's state at the author's own timestamp (`:107`).
- admin, manager, writer and writeOnly are valid. Anything else gets `markInvalid("Transactor has no write permissions")` (`:138-150`).
- Readers may write only branch pointers (`:124-136`).
- `restrictDeletion`: only admin or manager deletions take effect in lists (`C/coValues/coList.ts:248-259`).

**Group transactions** are re-validated by replaying roles (`C/permissions.ts:229-565`):
- Admin-only keys: `readKey`, `groupSealer`, `profile`, `root`.
- Admins cannot demote admins. Managers cannot create admins.
- Invites can create only their own role.
- Private transactions inside a group are invalid.

**Reads use encryption.**
- Values are private by default (`C/coValues/coMap.ts:385-388`), encrypted with the group's current read key (`C/coValueCore/coValueCore.ts:1215-1229`).
- A node derives keys in this order (`C/coValues/group.ts:868-981`):
  1. `${keyID}_for_everyone` (plaintext);
  2. `${keyID}_for_${me}` (sealed);
  3. old-under-new key chains;
  4. parent group revelations;
  5. parent `groupSealer`.
- `writeOnly` members get a personal write key, so they see only their own writes (`group.ts:620-645, 671-737`).

**Inheritance.**
- `child.extend(parent, role)` sets `parent_<id>` and reveals the child's read key to the parent (`group.ts:1292-1361`).
- `revokeExtend` rotates the key (`:1429-1460`).
- Inheritable roles are revoked, admin, manager, writer and reader. `writeOnly` is not inheritable (`group.ts:1681-1724`).

**Revocation.**
- `removeMember` → `rotateReadKey`, which re-seals a new key to the remaining readers and encrypts the old key under the new one (`group.ts:1076-1252, 1468-1483`).
- Children that are not loaded rotate lazily.
- Rotation is skipped if `everyone` can read.
- A revoked member keeps every key they already had (they can still read history), and their old writes stay valid (role is evaluated at the time of each transaction).

**Enforcement point and default.**
- Every peer, including the author and the sync server, runs `determineValidTransactions` **lazily, when building content**. It does not run at ingest (`C/coValueCore/coValueCore.ts:1581-1621`).
- Default deny: a non-member has no role, which makes the transaction invalid (`C/permissions.ts:107-115`).
- **Context variables:** the only one is the group state at the transaction's time.
- **Reusable building blocks:** groups and inheritance.
- **Back-dating:** `madeAt` is chosen by the author, and I found no clamp against back-dating past a revocation. Key rotation is the real barrier: a revoked author cannot encrypt with the new key (`C/tests/permissions.test.ts:2464-2468`).

---

## 5. Reads and lookups

### Jazz 2: typed query builder over IVM; query-driven partial replica

**API.** `defineApp(schema)` gives an immutable `TypedTableQueryBuilder` per table (`jt/typed-app.ts:1896-1906, 1394-1421`):
- `.where(obj)` (`:1183`), `.select(...)` (`:1194`), `.include(rel)` (`:1214`), `.requireIncludes()` (`:1223`)
- `.orderBy(col, "asc"|"desc")` (`:1230`), `.limit` (`:1239`), `.offset` (`:1245`)
- `.includeDeleted()` (`:1251`), `.hopTo(rel)` (`:1258`), `.gather({start, step, maxDepth})` (`:1284`)
- `app.union([...])` (`:1909-1925`)

**`where` limits.**
- Conditions are always ANDed (`jt/runtime/query-adapter.ts:584-599`).
- Operators: `eq, ne, gt, gte, lt, lte, contains, in, notIn, isNull` (`jt/where-operators.ts:3-14`). There is no OR or NOT in TS.
- Rust has `any_of` and `not` (`L/model/src/query/combinators.rs:58-174`).
- Aggregates (`count/sum/avg/min/max/group_by`) exist only in Rust (`L/model/src/query/builders.rs:618-654`).

**Executing a query.**

```ts
const rows = await db.all(app.todos.where({ done: false }).orderBy("title").limit(20));  // jt/runtime/db.ts:2571
const one  = await db.one(app.todos.where({ id }));                                       // db.ts:2634 (rewrites to limit 1)
const off  = db.subscribe(query, { onUpdate: (all) => …, onError }, options);              // db.ts:2645-2662
const { data, isLoading, error } = useAll(query, options);                                // jt/react-core/use-all.ts:162-175
```

**Lookups.**
- **By id:** `where({ id })`. `id` accepts only `eq, ne, in, notIn` (`jt/where-operators.ts:73-76`).
- **By unique key:** not supported. There are no unique constraints: `indexOnly` and `compositeIndex` are not uniqueness constraints (`jt/typed-app.ts:50-93`). The SPEC says Jazz "has no convergent distributed uniqueness mechanism today" (`crates/jazz/SPEC/11_branch_views_time_travel.md:527-534`).

**Relations.**
- An include lowers to an `array_subquery`, correlated on `id ↔ fromColumn`, with per-include filter/order/limit (`jt/runtime/query-adapter.ts:323-372`).
- `requireIncludes()` behaves like an inner join (`:193-202`).

**Ordering and pagination.**
- Only offset/limit. There are no cursors (`jt/typed-app.ts:1161-1162`).
- Ties break on `row_uuid` (`L/engine/src/query_engine/lowering/graph_lowering.rs:3265-3296`).
- A query with an offset under `local-first-unless-empty` is answered remotely, because "local pagination over a partially synced cache is literal and would produce a wrong or empty page" (`L/db/src/db/empty_opening.rs:47-50`).

**Read tiers** (`jt/runtime/client.ts:355-368`):

| Tier | Behaviour |
|---|---|
| `"local-first"` | Local data plus your own pending writes |
| `"remote"` | Current remote scope, without pending writes. Waits while offline |
| `"local-first-unless-empty"` | An empty local opening waits for the remote while a link is live, or is still being attempted within 5 s (`L/db/src/db/empty_opening.rs:16-23`) |

- Default tier: `local` in a browser, `global` on a server with a URL (`jt/runtime/client.ts:613-627`).
- Rust `JazzClient::subscribe` defaults to `Remote` (`crates/jazz/src/tools/client.rs:3950-3952`).

**Live queries.**
- **Delivery.** Core maintains a groove graph per subscription and ships the *input closure* (`CoveredInput` facts), not rendered rows (`L/protocol/src/protocol.rs:3596-3621`). The client runs the same maintained program locally and folds the closure in (`L/db/src/db/subscriptions.rs:1176-1210`).
- **Granularity.**
  - Internally, groove emits weighted row deltas, with exactly one initial hydration message even for an empty result (`crates/groove/src/db/tests/subscriptions/mod.rs:1074, 1815`).
  - The Rust event is `SubscriptionEvent::Delta { reset, added, updated, removed, terminal_operations, settled, tier }` (`L/db/src/db.rs:5290-5315`).
  - TS receives `{reset?, added, removed, updated, terminalOperations?}`. `settled` and `tier` are **not passed to TS** (`jt/drivers/types.ts:106-112`).
  - The public `db.subscribe` hands `onUpdate` the **complete current array** on every change (`jt/runtime/db.ts:2638-2658`). The delta form `subscribeDelta` is private and used by the framework bindings (`db.ts:2697, 273-310`).
- **First delivery.**
  - Every fresh subscription starts with `reset: true` (`jt/runtime/subscription-manager.ts:116-121`).
  - Local tier: delivered immediately.
  - Global tier: an empty unsettled opening is suppressed (`L/db/src/db/subscriptions.rs:1144-1149, 1240-1247`). "Public Global streams emit only settled results" (`L/db/src/db.rs:5309-5312`).
- **Identity preservation.**
  - `SubscriptionManager` keeps a `Map<id,T>`, so unchanged row objects are reused (`subscription-manager.ts:770-790, 936-940`). This contradicts the `subscribeDelta` doc comment, which says "Freshly allocated on every delta" (`db.ts:2669-2671`).
  - Vue, Svelte and Solid use `reconcileArray` / `applyDelta` (in-place, keyed by id, with a full reconcile after more than 8 splices) (`jt/reconcile-array.ts:21-54, 174-245`).
  - React caches entries per key and tears them down 30 s after the last listener (`jt/subscriptions-orchestrator.ts:186, 227-247`).
- **Partial replication.**
  - Replication is query-driven: `Subscribe { shape_id, values, known_state, … }` (`L/protocol/src/protocol.rs:3000-3015`).
  - "Ordinary client reads use `Db::all` and never re-run read policy over locally received data" (`L/db/src/db/reads.rs:1027-1031`).
  - A historical read refuses to run on incomplete local history (`reads.rs:953-957`).

### Classic: load or subscribe per CoValue with resolve trees; no query language

**Loading.**

```ts
const task = await Task.load(id, { resolve: { subtasks: { $each: true } } });           // J/tools/implementation/zodSchema/schemaTypes/CoMapSchema.ts:168-196
const t = useCoState(Task, taskId, { resolve: { assignee: true,
                                    subtasks: { $each: { $onError: "catch" } } } });     // J/react-core/hooks.ts:341-346, 406-457
const me = useAccount(MyAccount, { resolve: { root: true } });                           // hooks.ts:740-786
const unsub = Task.subscribe(id, { resolve }, (value) => …);                             // J/tools/coValues/interfaces.ts:377-462
```

- `load` never rejects for "not found". It returns a value whose `$jazz.loadingState` is one of `"unavailable" | "unauthorized" | "deleted"` (`J/tools/subscribe/types.ts:5-26`; `J/tools/coValues/interfaces.ts:185-258`).
- "unauthorized" is decided **client-side** from the client's own role (`J/tools/subscribe/SubscriptionScope.ts:375-393, 1249-1256`).
- A load retries once after 3 s (`C/config.ts:16-21`; `C/localNode.ts:571-614`).

**Unique lookups.**
- `loadUnique(unique, ownerID)`, `getOrCreateUnique({value, unique, owner})` and `upsertUnique` (deprecated) (`J/tools/coValues/coMap.ts:473-595`). These rely on the deterministic header id.
- Concurrent creators converge through first-writer-wins on `fww: "init"` (`coMap.ts:356-357`; §8).

**Relations.** A reference is an id. Refs are loaded only if the resolve query asks for them or on access: `$jazz.refs.x.load()` (`coMap.ts:855-893`).

**Ordering and pagination.** None. Order exists only inside a CoList (RGA) and a CoFeed (per-session).

**Live updates.**
- Remote content → `tryAddTransactions` → `scheduleNotifyUpdate`, batched per microtask. Local writes notify **synchronously** (`C/coValueCore/coValueCore.ts:916-917, 1028-1046, 1256-1258`).
- An update is emitted only when the value `isCompletelyDownloaded` (`C/coValueCore/coValueCore.ts:349-363`; `J/tools/subscribe/CoValueCoreSubscription.ts:174-209`).
- Change detection is per CoValue, with child scopes per ref (`SubscriptionScope.ts:404-413, 1176-1188`).

**Identity.**
- Every change creates a new instance of the root and its parents ("seamless-immutable … compatible with React", `SubscriptionScope.ts:495-503`).
- Unchanged child scopes stay mounted.

**Partial replication.**
- Per CoValue, on demand (`C/localNode.ts:580-595`).
- Dependencies (owner group, author accounts, parent groups) are loaded first (`C/coValueCore/utils.ts:11-66`).
- Idle values are unloaded from memory after 10 min (`C/config.ts:44-47`; `C/GarbageCollector.ts:28-43`).

---

## 6. Writes

### Jazz 2: synchronous optimistic handles; mergeable or exclusive transactions

```ts
const r = db.insert(app.todos, { title: "x", done: false });   // WriteResult<T>, value sync — jt/runtime/db.ts:2145-2167
r.value;                                                        // the inserted row
await r.wait({ tier: "global" });                               // rejects with PersistedWriteRejectedError — jt/runtime/client.ts:858-926
db.update(app.todos, id, { done: true });                       // WriteHandle — db.ts:2338-2400
db.upsert(app.todos, id, {...}); db.delete(app.todos, id); db.restore(app.todos, id, data);  // db.ts:2304, 2405, 2269
await db.transaction(async (tx) => { tx.insert(...); });       // mergeable — db.ts:2516-2525
await db.exclusiveTransaction(async (tx) => { ... });          // serializable — db.ts:2532-2541
```

**Optimistic application.**
- A write commits locally right away with `Fate::Pending` and Local durability.
- "Db is an untrusted client: structurally valid writes are staged and sent optimistically. A serving authority assigns the policy fate" (`L/db/src/db/mutations.rs:3058-3059`; INV-TX-26).

**Updates need the row locally.**
- A partial update merges the patch over the current cells. If the row is not loaded locally, the update fails with `NotObserved` ("read or subscribe to the row before updating it") (`L/db/src/db.rs:3383-3390`; `mutations.rs:3836-3851`).
- The Rust `JazzClient::update` doc claims the opposite (`crates/jazz/src/tools/client.rs:4128`).

**Transactions.**
- `TxKind = Mergeable | Exclusive` (`L/model/src/tx.rs:462-467`).
- A transaction is sent as one `CommitUnit { tx, versions }` at commit time. Open writes are invisible to other readers (INV-TX-1).
- An empty mergeable commit is rejected (`L/node/src/node/state/commit.rs:36-40`). All writes in it must share one permission subject (`:41-47`).
- There is no automatic batching: each standalone write is its own transaction.
- **Surprise:** Rust `JazzClient::begin_transaction` is always *exclusive* (`client.rs:1494-1508`), while TS `beginTransaction` is mergeable (`db.ts:2496`).

**Ids.**
- Rows: UUIDv7, or a caller-supplied id, in which case Jazz checks the id is not already taken (`L/db/src/db/mutations.rs:1624-1635`).
- Transactions: HLC `TxId`.
- Open-transaction ids: client-generated UUIDv7 (`jt/runtime/client.ts:315-328`).

**Return value.**
- Writes return a `WriteHandle` / `WriteResult<T>` with `txId: Promise<TxId>` and `wait({tier: "local"|"global"})`.
- `"local"` does **not** mean accepted (`L/db/src/db.rs:3062-3071`).
- Rust `WriteHandle::wait(tier)` does not block. It returns `NotObserved` immediately if the tier is not yet reached (`db.rs:4683-4713`). The blocking variant is `JazzClient::wait_for_transaction`, with a 25 s timeout (`client.rs:1570-1582`).

**Large values.**
- Values are chunked automatically above 64 KiB (§13).
- Streaming writes are `insertStreaming`/`updateStreaming`/`upsertStreaming` (`db.ts:2177-2265`).
- In-place edits are `update(…, { applyDiffs })` with text/bytes splices or JSON `set` (`db.ts:702-821`).

**`updatedAt` override (inferred from code).** The `updatedAt` override feeds the HLC wall-clock input (`mutations.rs:1645, 2366`; `L/node/src/node/state/commit.rs:50`). A future `updatedAt` can therefore win LWW, bounded only by the 30 s skew check.

### Classic: synchronous mutation of a local CoValue; no transaction API

```ts
const task = Task.create({ title: "x" }, { owner: group });  // J/tools/implementation/zodSchema/schemaTypes/CoMapSchema.ts:150-166
task.$jazz.set("title", "y");                                 // void — J/tools/coValues/coMap.ts:659-709
task.$jazz.delete("note"); task.$jazz.applyDiff({...});       // coMap.ts:722-742
list.$jazz.push(item); list.$jazz.splice(0, 1, a, b);         // J/tools/coValues/coList.ts:600-799
feed.$jazz.push(entry);                                        // J/tools/coValues/coFeed.ts:514-545
await task.$jazz.waitForSync({ timeout });                     // C/sync.ts:1673-1681 (default 60 s)
await me.$jazz.waitForAllCoValuesSync();                       // C/sync.ts:1683-1694
```

**Optimistic, always local.**
- Every write goes `makeTransaction` → sign → notify synchronously → enqueue sync (`C/coValueCore/coValueCore.ts:1174-1278`). `makeTransaction` does no permission check.
- The local copy is validated by the same `determineValidTransactions`, so a reader's write is invisible even locally (`C/tests/permissions.test.ts:167-169`).
- `create` checks `assertCanWrite()` and throws for non-writers (`C/coValues/group.ts:1502-1509`).

**Transactions.**
- A transaction can hold many changes, but **only within one CoValue**. For example, `RawCoMap.assign` (`C/coValues/coMap.ts:407-427`).
- jazz-tools exposes no batch API. `set` makes one transaction per key, and `splice` one per item.
- There is no cross-CoValue atomicity.
- `LocalTransactionsSyncQueue` only batches the network send per microtask (`C/queue/LocalTransactionsSyncQueue.ts:7-84`).
- `private` transactions are encrypted (the default). `trusting` ones are plaintext.

**Ids.**
- A CoValue id is the hash of its header.
- A transaction id is `{sessionID, txIndex}` (`C/ids.ts:23`).

**Return value.** `void` or a number (from `push`). `waitForSync` resolves when the peer's *confirmed* known state covers every local session (`C/SyncStateManager.ts:132-156`).

---

## 7. Backend ingest, rejection and rollback

### Jazz 2

**7.1 Transport and frames.**
- The only data-plane route is `/apps/{app_id}/ws` (`JS/server/routes/mod.rs:115`). No HTTP endpoint writes rows; the HTTP handlers are schema, permissions, migrations, accounts and health only (`JS/server/routes/http.rs:168-1020`).
- Frames (`L/protocol/src/wire.rs:76-89`):
  ```rust
  pub enum WireFrame { Hello(WireHello), Message(WireEnvelope), Error(WireError),
      MessageFragment(WireMessageFragment), Channel(WireChannelEnvelope), ChannelCredit(WireChannelCredit) }
  ```
- The write message is `SyncMessage::CommitUnit { tx: Transaction, versions: Vec<VersionRecord> }`. The verdict comes back as `SyncMessage::FateUpdate { tx_id, fate, global_time: Option<GlobalTime>, durability: Option<DurabilityTier> }` (`L/protocol/src/protocol.rs:50-67`).
- `Transaction` contains `tx_id, kind, n_total_writes, made_by, permission_subject, base_snapshot, row_read_set, absent_read_set, predicate_read_set, user_metadata_json, contribution_merge` (`L/model/src/tx.rs:18-46`).
- Large values travel first, as `ChunkUploadStart/Nodes/Result{Need|Staged|RateLimited|Rejected}` (`protocol.rs:226-231`).
- **Path from socket to node:**
  1. WS reader: a revocation gate, then decode (`WSR:958-978`).
  2. `ServerRuntimeHandle::receive_wire_frames`, with an 8 MiB per-session ingress budget (`crates/jazz/src/serving/server_runtime.rs:85-121, 1617-1633`).
  3. A single owner thread runs `dispatch_ingress`. For each frame it does `receive_frames_async` → `tick_async` → `take_frames` (`server_runtime.rs:667-802`).
  4. `PeerConnection` subscriber tick → node ingest.

**7.2 Exact validation order.**

*Stage A: link level, before any `SyncMessage`.*
- **A1–A2.** Shutdown gate, app-id gate (`WSR:65-74`; `routes/mod.rs:62-85`).
- **A3.** Prelude, then credential admission → `CommitUnitTrust` (`WSR:265-388`).
- **A4.** Per-identity socket cap (`WSR:142-174`).
- **A5.** `Hello` must be the first frame, then feature negotiation (`WSR:678-713`).
- **A6.** Runtime must be ready, else `NotReady/Later` (`WSR:735-756`).
- **A7.** Account still admitted, checked per batch (`WSR:850-857, 942, 960`).
- **A8.** Ingress byte budget.
- **A9.** Envelope session, identity and epoch binding. A frame failing it is dropped (tests at `L/db/src/db/tests/wire_transport.rs:1047, 1132, 1157`).

*Stage B: subscriber dispatch* (`L/db/src/db/peer_connection.rs`).
- **B1.** Authority-only messages (`FateUpdate`, `ViewUpdate`, `CatalogueSnapshot`, …) arriving from a client are dropped. A client cannot forge its own fate (`L/db/src/db.rs:3682-3709`).
- **B2.** `SessionClaims` from a `Session` or `Relay` link is dropped (`peer_connection.rs:5303-5314`).
- **B3.** No permissions head yet → immediate `Rejected(MalformedCommit("permissions_head_missing: …"))` (`:5319-5337`).
- **B4.** Any large value in the commit must already be staged. If not, this is a hard error (`:296-303`).
- **B5.** The permission subject is chosen **from the link, not the payload** (`:346-354`):
  ```rust
  let permission_subject = match ingest_context.trust {
      CommitUnitTrust::Session => ingest_context.identity,
      CommitUnitTrust::Relay => session_claim_binding.0,
      CommitUnitTrust::TrustedBackend | CommitUnitTrust::TrustedAuthority =>
          tx.permission_subject.unwrap_or(tx.made_by),
      CommitUnitTrust::TrustedAdmin => ingest_context.identity,
  };
  ```
- **B6.** Provenance binding. A mismatch is a hard `Error` ("commit provenance does not match the admitted session") unless it is an exact replay (`:360-386`).
- **B7.** Relay links must pre-prove authorization under the delegated session: `prove_terminal_commit_authorization` (`:389-413`).
- Node dispatch then checks catalogue readiness and reads the **authority wall clock** (`L/node/src/node/ingest/catalogue.rs:78-100`).

*Stage C: node ingest* (`L/node/src/node/ingest/commit_bundles.rs`).
- **C1.** Catalogue ready (`:49`).
- **C2.** Strip `permission_subject` from Session and Relay payloads (`:53-63`).
- **C3.** Version receipts are well-formed (`:65-72`; `L/protocol/src/protocol.rs:1462-1494`).
- **C4.** At most 4096 versions (`:74-85`; `L/protocol/src/protocol_limits.rs:93`).
- **C5.** Schema, descriptor, branch-key and HLC-range checks (`L/node/src/node/ingest/validation.rs:982-1034`; `commit_bundles.rs:86-93`).
- **C6.** `n_total_writes` equals the number of versions (`:411-424`).
- **C7.** Dedup by `tx_id` (`:431-474`; see 7.7).
- **C8.** Park the unit if any schema version is unknown. No fate is sent; it is retried when the catalogue arrives (`:476-486`; `fates.rs:929-1064`).
- **C9.** Contribution-merge provenance (`:487-498`).
- **C10.** Park the unit if a parent transaction is missing (`:500-511`).
- **C11.** Causality: the child's time must be greater than every parent's, else `CausalityViolation` (`:512-523`; `fates.rs:999-1016`).
- **C12.** Clock skew (`commit_bundles.rs:524-535`; `SKEW_TOLERANCE_MS = 30_000` at `L/node/src/node/mod.rs:416`):
  ```rust
  if tx.tx_id.time.physical_ms() > now_ms.saturating_add(SKEW_TOLERANCE_MS) {
      let fate = Fate::Rejected(RejectionReason::ClientClockTooFarAhead);
      self.ingest_rejected_transaction(tx.clone(), fate.clone()).await?;
      … updates.extend(self.cascade_rejections_from(tx.tx_id).await?);
  ```
- **C13.** Any ancestor already rejected → `Cascade{root}` (`:537-546`).
- **C14.** Authorization (`L/node/src/node/ingest/fates.rs:692-852`):
  - `TrustedAdmin` bypasses the check.
  - Session with `made_by` ≠ link identity → `AuthorizationDenied`.
  - Relay without admitted authorization → denied.
  - Anonymous subject → denied.
  - Branch-intent proofs.
  - Read-for-write on the prior row.
  - Unit-level write policies, with the unit's other writes overlaid. An evidence budget overflow gives `MalformedCommit("…is not supported yet")`.
  - Per-version policy, deny by default (`L/node/src/node/policy.rs:907-1080`).
- **C15.** Exclusive transactions: read-set, absent-set and predicate-set must still hold and the parent must still be current, else `ExclusiveConflict` (`fates.rs:264-383`; `commit_bundles.rs:565-581`).
- **C16.** Kind sanity check.
- **C17.** Accept: `allocate_global_time(authority_now_ms)` (`:585-587`).
- **C18.** Persist through `apply_batch` → `finish_persistence`, before the fate message is built (`:592-678`; `validation.rs:634-637`).
- **C19.** `FateUpdate{Accepted, Some(global_time), Some(Global)}` plus Core merge versions (§8). Then drain any newly unparked units (`:101-108, 601-608`).
- If any step fails, the authority clock is restored (`:96-140`).

*Stage D: fanout.*
- Fates go to the per-link FIFO `downstream_fates`, flushed in order (`peer_connection.rs:5406-5417, 7681-7714`).
- Other subscribers see accepted rows through `ViewUpdate` refresh (`:5452-5466`).
- For a rejected transaction, only its `jazz_transactions` row is stored. Other peers never see its versions (`validation.rs:1203-1229`).

**7.3 Every rejection trigger.**

`RejectionReason { ClientClockTooFarAhead, AuthorizationDenied, ExclusiveConflict, CausalityViolation, Cascade{root}, MalformedCommit(String) }` (`L/model/src/tx.rs:482-499`).

| Trigger | Fate | Code |
|---|---|---|
| Malformed receipt; more than 4096 versions; schema, descriptor or branch-key violation; `n_total_writes` mismatch; bad contribution provenance; no permissions head | `MalformedCommit(..)` | `commit_bundles.rs:65-93, 411-430, 487-498`; `peer_connection.rs:5319-5337` |
| Parent time ≥ tx time | `CausalityViolation` | `commit_bundles.rs:512-523` |
| Client clock more than 30 s ahead | `ClientClockTooFarAhead` | `:524-535` |
| Rejected ancestor | `Cascade{root}` | `:537-546` |
| Forged `made_by`, anonymous subject, policy denied, read-for-write denied, branch intent mismatch | `AuthorizationDenied` | `fates.rs:698-850` |
| Policy evidence budget exceeded | `MalformedCommit("…not supported yet")` | `fates.rs:846-848` |
| Exclusive read or write set stale | `ExclusiveConflict` | `commit_bundles.rs:565-581` |
| Server returns `ChunkUploadStatus::Rejected` for the transaction's large value | Client synthesizes `MalformedCommit("large-value upload was not staged; upload again")` | `peer_connection.rs:2706-2740` |

**Hard errors (no fate).** These close the socket with `WireError{Backpressure, Later}`:
- `ConflictingCommitUnit(tx_id)` (`commit_bundles.rs:432-458, 627-672`);
- provenance mismatch (`peer_connection.rs:381-385`);
- large value not staged;
- catalogue activation failure;
- storage errors (`WSR:930-939, 974-977`).

**What the engine does not check.**
- **No unique constraints.** Groove has `IndexSchema::unique` (`crates/groove/src/schema.rs:682-699`), but no Jazz layer uses it. "Independent offline inserts into the same head merge normally" (`fates.rs:785-790`).
- **No row or storage quotas.** The only limits are:
  - large-value ingress rate, default 256 MiB/s (`L/node/src/node/state/lifecycle.rs:1337-1358`), answered with `RateLimited` and retried (`peer_connection.rs:2675-2705`);
  - 1024 pending uploads;
  - the frame budget;
  - the socket cap.

**7.4 What the author sees.**

TS:

```ts
// jt/runtime/client.ts:786-797
export class PersistedWriteRejectedError extends Error {
  readonly name = "PersistedWriteRejectedError";
  constructor(readonly transactionId: TxId, readonly code: string, readonly reason: string) {
    super(`Persisted transaction ${transactionId} was rejected (${code}): ${reason}`);
// jt/runtime/db.ts:2040-2054 — fallback for rejections no wait() claimed
db.onMutationError((event: MutationErrorEvent) => { event.code; event.reason; event.transaction; });
```

- **Codes.** Mapped in `L/db/src/db/mutation_errors.rs:60-96`; the TS side is `rejectionCode` at `jt/runtime/native-runtime/native-runtime-adapter.ts:5018-5025`.

  | Reason | Code |
  |---|---|
  | `ClientClockTooFarAhead` | `client_clock_too_far_ahead` |
  | `AuthorizationDenied` | `permission_denied` ("Write rejected by server authorization") |
  | `ExclusiveConflict` | `exclusive_conflict` |
  | `CausalityViolation` | `causality_violation` |
  | `Cascade` | `cascade_rejected` |
  | `MalformedCommit` | `write_rejected` |
  | Local exclusive conflict | `transaction_conflict` |

- **Exactly-once delivery.** An active `wait()` claims the rejection. Otherwise it goes to `onMutationError` on the next turn (`mutation_errors.rs:1-5, 98-178`; `L/db/src/db/node_runtime.rs:2060-2069`).
- **Before any listener exists.** Events are logged with `console.error("Unhandled Jazz mutation error")` and replayed to the first listener (`db.ts:1966-1975`). `JazzClient` installs a default console listener (`client.ts:1072-1074`).
- **Rust.** `Error { code: ErrorCode::WriteRejected }` reads "transaction … was rejected: … (reason: …)" (`L/db/src/db.rs:4760-4766`), plus `Db::on_mutation_error` (`L/db/src/db/lifecycle.rs:1063`).
- **Local wait does not mean accepted.** A `local` wait can resolve before the rejection arrives (`L/db/src/db.rs:3062-3071`).

**7.5 Client rollback.**
- `FateUpdate{Rejected}` → `apply_fate_update_once` (`L/node/src/node/ingest/fates.rs:45-262`). In one batch it updates the fate, cleans the ahead-current overlay, and calls `remove_rejected_local_versions` (`fates.rs:1225-1325`).
- **Every node** deletes the transaction's ahead-current and history rows and rewrites merge heads to exclude it. The optimistic row disappears, or reverts to the last accepted value. **The write is not kept as a branch.**
- **The originating node** additionally keeps the payload in `jazz_rejected_transactions` and the rejected-versions store "for application-level retry derivation" (`L/model/src/tx.rs:736-813`). This copy is discarded once a wait or the listener consumes the error (`node_runtime.rs:1718-1770`; `L/node/src/node/state/durable.rs:824-860`). Unclaimed copies are re-queued on reopen (`node_runtime.rs:373-379`).
- There is **no TS API** for reading retained rejected payloads (inferred: no export found).
- Local descendants are cascade-rejected (`fates.rs:232-260`).
- **Tests:**
  - `rejected_update_does_not_silence_the_next_fresh_row_commit` (`L/node/src/node/tests/sync/commit_causality.rs:111`);
  - `originating_causality_rejection_retains_child_payload` (`L/node/src/node/tests/sync/convergence_and_fates.rs:621-689`);
  - `rejected_fragment_removes_all_pending_effects` (`L/node/src/node/tests/ingest_settlement.rs:101`);
  - TS `"keeps persistent client-local session writes optimistic until the authority rejects them"` (`jt/runtime/napi.core.test.ts:1967-2041`).

**7.6 What happens to the queue after a rejection.**
- The `UploadOutbox` is an oldest-first `VecDeque` shared by all upstreams, with a per-link `uploaded` set (`L/db/src/db.rs:2893-3025`).
- It is **pipelined**: it does not wait for earlier fates. Large-value transactions are the only serialization point (`peer_connection.rs:2376-2556`).
- An entry is released on `Rejected`, or on `Accepted` with a global time and `Global` durability (`peer_connection.rs:7653-7670`). **The queue advances.**
- Tests:
  - `rejected_upload_is_not_replayed_after_reconnect` (`L/db/src/db/tests/node_runtime.rs:2916-2961`);
  - TS: "The denial must not break the session's later writes" (`jt/backend/deployed-claim-policy.integration.test.ts:93-102`).
- **Possible infinite retry (inferred, untested).** A hard `Err` (`ConflictingCommitUnit`, provenance mismatch) closes the socket with `Backpressure/Later`. Both TS (`jt/runtime/native-runtime/websocket.ts:41-43`) and Rust (`crates/jazz/src/tools/client.rs:1918-1927`) reconnect with backoff. The entry was never released, so it is resent and fails the same way. I found no guard against this loop.

**7.7 Idempotency.**
- The dedup key is `TxId` (HLC time + node).
- Known exclusive transactions, and known rejected ones, are compared exactly. A match returns the stored fate; a mismatch is `ConflictingCommitUnit`.
- A known `Pending` mergeable unit "re-enters authority validation" (`commit_bundles.rs:431-474`).
- A rejected `tx_id` stays rejected forever, so a retry must be a new transaction.
- Tests:
  - `duplicate_commit_units_must_match_original_payload` (`convergence_and_fates.rs:802-825`);
  - a duplicate unit gets the same fate back (`:745-800`).
- Client side:
  - on reconnect, `forget_on_wire()` resends whatever is still queued (`db.rs:2979-2983`);
  - on reopen, `restore_pending_uploads` re-queues pending transactions from `jazz_transactions` where `global_time` is null (`node_runtime.rs:1132-1147`; `durable.rs:547-610`).

**7.8 Writes that bypass the engine.**
- Not possible. There is no HTTP row write, no CDC, and no external-database ingestion. A grep for `cdc|logical replication|debezium|wal2json` finds nothing, and `crates/jazz/SPEC/17_integrability.md` has no ingestion section.
- Backends write through the engine as ordinary `CommitUnit`s over the WebSocket:
  - `asBackend()` and `withAttribution(issuer, subject)` stamp provenance without evaluating permissions as that user (`jt/backend/create-jazz-context.ts:703-726`);
  - `forRequest(req)` and `forSession(s)` (`:761-806`).
- An authority-local backend (no `serverUrl`) still runs the policy and exclusive checks in `finalize_local_*_commit` (`commit_bundles.rs:150-268`).

### Classic

**7.1 Transport.**
- Writes arrive as JSON `content` messages over the websocket (`C/sync.ts:62-77`):
  ```ts
  type NewContentMessage = { action: "content"; id; header?; priority;
    new: { [sessionID]: { after: number; newTransactions: Transaction[]; lastSignature: Signature } };
    expectContentUntil?: KnownStateSessions };
  ```
- Incoming messages go to `pushMessage` → `processQueues`, which round-robins across peers with a 50 ms budget (`C/sync.ts:700-756`; `C/config.ts:35-37`). Then `handleSyncMessage` (`C/sync.ts:229-291`).
- jazz-run authenticates nobody and has no admin path (`R/startSyncServer.ts:74-94`).

**7.2 Validation order** (`handleNewContent`, `C/sync.ts:1100-1413`):

- **0. Pre-checks.**
  - An invalid id is warned and dropped (`:239-245`).
  - **If this CoValue is already errored for this peer, every message is dropped** (`:266-271`):
    ```ts
    if (this.local.getCoValue(msg.id).isErroredInPeer(peer.id)) {
      logger.warn(`Skipping message ${msg.action} on errored coValue ${msg.id} from peer ${peer.id}`); return; }
    ```
- **1. Dependencies.** If any are missing, the message is queued and they are loaded, including from the sending client (`:1124-1153`).
- **2. Header.**
  - No header and none in storage: reply `known{isCorrection:true, header:false}` (`:1162-1192`).
  - Otherwise `provideHeader` builds `VerifiedState`. "Rust validates uniqueness and id match" (`C/coValueCore/coValueCore.ts:589-606`; internals **UNVERIFIED**).
  - A failure logs and drops the **whole message, with no reply** (`C/sync.ts:1199-1211`).
- **3. Per session.**
  - (a) Deleted CoValue → skip every non-delete session.
  - (b) Dedup by known state (`C/coValueContentMessage.ts:94-113`):
    ```ts
    const ourKnownTxIdx = knownState.sessions[sessionID] ?? 0;
    if (ourKnownTxIdx < theirFirstNewTxIdx) return undefined;   // gap
    return content.newTransactions.slice(ourKnownTxIdx - theirFirstNewTxIdx);
    ```
  - (c) `tryAddTransactions` (`C/coValueCore/coValueCore.ts:843-922`):
    1. Resolve the signer account → `ResolveAccountAgentError` if that fails.
    2. Check delete transactions: the author must be admin at `madeAt`, the target must not be a group or account. This is the **only role check made at ingest**; a failure gives `DeleteTransactionRejected` (`:740-835, 943-990`).
    3. Verify the signature (in Rust) → `InvalidSignature`.
  - (d) On error: `logger.error`, then **`coValue.markErrored(peer.id, error)`** (`// TODO Mark only the session as errored, not the whole coValue`). The session is left out (`C/sync.ts:1283-1307`).
- **4. Acknowledge.** Reply with `known` (or `isCorrection` on a gap). It carries the real known state, so a rejected session is simply absent from it (`:1324-1376`).
- **5. Store and forward.** Only signature-valid sessions are stored. They are forwarded to subscribed peers, skipping peers that are errored for this CoValue (`:1380-1412`).
- **Role checks are not part of ingest.** `determineValidTransactions` runs only when content is built (`C/coValueCore/coValueCore.ts:1581-1600`). Correctly signed writes **from authors without permission are therefore stored, acked and forwarded by the server**. Every reader then discards them (`C/permissions.ts:75-174`).

**7.3 What can be rejected, and what the author sees.**

| Cause | Server action | Author sees |
|---|---|---|
| Header hash or uniqueness mismatch | whole message dropped, logged, no reply | nothing. `waitForSync` times out after 60 s |
| Bad signature, unresolvable author, unauthorized delete | session dropped, **peer marked errored for this CoValue** | `waitForSync` rejects: "Timeout on waiting for sync … Marked as errored: …" (`C/sync.ts:1649-1665`) |
| No write permission | **not checked**: stored and forwarded, invalid at read time | `waitForSync` **resolves**. The value is invisible everywhere, including locally once the author knows its own role |

- The protocol has **no rejection message**. `isCorrection` only means "your known-state assumption was wrong" (`C/sync.ts:1415-1419`).
- `enablePermissionErrors()` makes invalid transactions log. It is off by default (`C/coValueCore/coValueCore.ts:68-72, 197-209`).

**7.4 Rollback.**
- The server never tells the author to drop anything.
- When a group gains transactions, `invalidateDependants()` → `resetParsedTransactions()` re-validates every dependent CoValue at each transaction's `madeAt` and rebuilds its content (`C/coValueCore/coValueCore.ts:1007-1016, 1317-1355`).
- So a write that a concurrent, earlier-timestamped removal invalidates disappears on every node, including the author's. The author still keeps the signed transaction in its log and storage.

**7.5 Queue after rejection.**
- After `markErrored`, the server drops **every later message from that peer for that CoValue**, valid ones included, and stops forwarding to it (`C/sync.ts:266-271, 1401-1404`).
- jazz-run gives each socket a fresh peer id (`R/startSyncServer.ts:80-84`). A reconnect clears the block, the author resends, and is rejected again.
- The author's other CoValues are unaffected.
- A CoValue that never syncs stays in the persisted `UnsyncedCoValuesTracker` and is retried on every reconnect (`C/sync.ts:530-605`; `C/UnsyncedCoValuesTracker.ts:8-40`). This is **retry forever with no error surface**.

**7.6 Idempotency.**
- Known state is a per-session transaction count. Resent transactions are sliced away (above), and a gap triggers a correction round-trip (`C/sync.ts:1337-1354`).
- Storage reconciliation uses `reconcile` messages with per-CoValue session hashes (`C/sync.ts:86-96`).

**7.7 Writes that bypass the engine.**
- None. Backends are ordinary accounts:
  - `startWorker` (`J/worker/index.ts:54-202`);
  - HTTP RPC via `experimental_defineRequest` + `authenticateRequest` (`J/tools/coValues/request.ts:533-760`);
  - `jazz-run webhook` (internals **UNVERIFIED**; `R/index.ts:128-300`).
- All of them write through the same sign → sync path.

---

## 8. Conflict resolution and merge

### Jazz 2: HLC version DAG, per-column strategies, merges done only by Core

**Ordering.**
- Each row has a full version DAG. A child's time must exceed its parents' (enforced at ingest).
- Versions are ordered by `(TxTime, NodeUuid)` (`L/types/src/time.rs:173-221`).

**Local winner.** The argmax of `(time, node)` over held, non-rejected versions (`L/node/src/node/currency.rs:385-425`). Arrival order does not matter (oracle test, `L/node/src/node/oracle.rs:1139-1160`).

**Per-column strategy.** `MergeStrategy { Lww (default), Counter, GSet }` (`L/model/src/schema.rs:717-731`). An update stores the full cell map, one parent, and the set of **authored columns** (`L/db/src/db/mutations.rs:2394-2404, 3842-3863`).

**Only Core merges.** Core creates a merge version when a row has two or more raw heads (`L/node/src/node/ingest/view_updates.rs:65-169`):
- The merge version's `made_at` is `max(head).tick_after()`, so it wins.
- Per column, the value comes from the highest head that authored that column, falling back to the parent union (`view_updates.rs:179-259`).
- Test: `merge_versions_dominate_concurrent_heads` produces `{title from A, body from B}` (`oracle.rs:1162-1186`).
- Merging runs only on the accept path (`commit_bundles.rs:592-607`).
- **Consequence (inferred from code):** until the merge comes back, clients see **row-level LWW** (`crates/jazz/SPEC/4_history_merging.md:119-123` agrees that clients do not merge).

**Counter.**
- The value is stored absolute. The merge is `merged(parent union) + Σ(version − merged(parents))` (`L/model/src/schema.rs:719-722`; `L/node/src/node/ingest.rs:135-221`).
- There is no increment API: you write `current + n`.
- Tests are in `L/node/src/node/tests/counter_merge.rs:100, 229`.

**GSet (grow-only set on array columns).**
- The merge is the union over all ancestry. A write that tries to remove an element is immediately re-merged and the element comes back (`ingest.rs:224-300`; test `crates/jazz-testkit/tests/gset_merge.rs:135, 234`).
- The SPEC's merging chapter does not mention GSet.

**Deletion.** A separate register (`DeletionEvent::{Deleted, Restored}`, `L/model/src/tx.rs:428-433`). A content write never un-deletes a row; only `restore()` does (`oracle.rs:1188-1215`). The deletion layer is plain LWW and is not merged.

**Exclusive transactions.** First-committer-wins, serializable, checked by the authority (§7 C15).

**Branches.**
- `branchBy(columns)` (`jt/typed-app.ts:95-128`).
- Read views can be overlaid on a live or frozen base.
- `Db::merge_branch_contributions` is Rust-only and merges per field and per operation (`L/db/src/db/mutations.rs:1531-1568`; `L/node/src/node/state/contribution_merge.rs:174, 421-692`).
- Time travel via `Db::at(GlobalTime, …)` is also Rust-only (`L/db/src/db/reads.rs:958`).

**Lists and text: no CRDT.**
- Splices are applied locally and written as a whole-cell update (`mutations.rs:813-866`).
- Concurrent edits to the same text are therefore whole-column LWW. "the diffed column … resolves last-writer-wins" (`crates/jazz/SPEC/19_large_values.md:550-562`).

### Classic: per-CoValue-type CRDTs ordered by author `madeAt`

**Global order** (`C/coValueCore/coValueCore.ts:1842-1855`):

```ts
compareTransactions(a, b) {
  if (a.madeAt !== b.madeAt) return a.madeAt - b.madeAt;
  if (a.txID.sessionID === b.txID.sessionID) return a.txID.txIndex - b.txID.txIndex;
  return 0;
}
```

- **There is no sessionID tie-break across sessions.** Two transactions with the same `madeAt` from different sessions fall back to local processing order, so peers can diverge (inferred, not tested).

**CoMap.** Per-key LWW: `latest[key]` is the last entry after sorting (`C/coValues/coMap.ts:105-163`). A delete is just a newer op. Full edit history is kept (`getEdits`, `atTime`).

**CoList (RGA).**
- Ops are `app{after}`, `pre{before}` and `del{insertion}`, keyed by `OpID{sessionID, txIndex, changeIdx}` (`C/coValues/coList.ts:14-34`).
- Reading is a DFS where the newest sibling comes first (`:461-517`).
- Tombstones stay as anchors.
- If an older transaction arrives late, the list is rebuilt from scratch (`:333-341`).

**CoPlainText.** `RawCoList<string>` with one grapheme per item (`C/coValues/coPlainText.ts:1, 48-53, 128-208`). This is a real text CRDT.

**CoFeed.** One log per session. No conflicts; ordering by `madeAt`, then sessionID, then txIndex (`C/coValues/coStream.ts:28-31, 90-103`).

**Counters.** None (`C/coValue.ts:100-108`).

**First-writer-wins meta.** The earliest transaction per `meta.fww` key wins; the others are marked invalid (`C/coValueCore/coValueCore.ts:1508-1531`). `getOrCreateUnique` uses this.

**ClockOffset.**
- Server pings give samples. The estimate is the median of a 32-sample window, rejecting samples more than 2 s away and offsets beyond ±24 h (`C/ClockOffset.ts:16-71`).
- It is applied to `stampNow()` **only when `experimental_clockSyncFromServerPings` is on** (`C/localNode.ts:76, 100-112`).
- So by default, the author's local clock decides LWW, fww and the permission timeline.

---

## 9. Sync protocol

### Jazz 2: binary postcard frames, ordered credit-based channels, query-driven views

**Wire format.**
- Postcard binary, decoded strictly. Trailing bytes and over-long LEB128 are rejected (`L/protocol/src/wire.rs:13, 681-787, 1396-1445`).
- The WS carrier is a postcard `Vec<Vec<u8>>` batch of frames (`wire.rs:807-866`).
- `WIRE_PROTOCOL_VERSION = 3`, exact match required (`wire.rs:28, 1172-1187`; TS `jt/runtime/native-runtime/websocket.ts:89`).
- Feature bits (`wire.rs:38-67`): payload LZ4/zstd, fragmentation, authorization-scope receipts and views, auxiliary chunks, scope-isolated client relay.
- Handshake: a JSON auth prelude, then `WireHello { min/max version, features, role, authority }` (`wire.rs:221-235`; `websocket.ts:263-270`).

**`SyncMessage` variants** (`L/protocol/src/protocol.rs:36-243`), appended to over time so discriminants stay stable (`:150-152`):

| Group | Variants |
|---|---|
| Large-value chunks | `ChunkRequestBatch`, `ChunkResponseBatch` |
| Session | `SessionClaims` |
| Writes | `CommitUnit`, `FateUpdate` |
| Subscriptions | `RegisterShape`, `Subscribe`, `SubscribeRejected`, `Unsubscribe` |
| Catalogue | `PublishSchema`, `PublishSchemaWithLens`, `PublishLens`, `CatalogueAck`, `CatalogueSnapshot` |
| Delivery | `ViewUpdate` |
| Repair | `FetchRowVersions`, `RowVersionPayloads` |
| Permissions | `PermissionAdviceRequest`, `PermissionAdviceResponse` |
| Authorization scopes | 7 `AuthorizationScope*` variants |
| Large-value upload | `ChunkUploadStart`, `ChunkUploadNodes`, `ChunkUploadResult` |
| Revalidation | `CurrentRowsRequest`, `CurrentRowsReceipt`, `CurrentRowsCancel` |

**Cursors and versions.**
- `TxTime` is the client HLC. `GlobalTime` is the HLC Core assigns on accept (`L/types/src/time.rs:48-90`; `commit_bundles.rs:585-606`).
- `ViewUpdatePayload.settled_through: GlobalTime` (`protocol.rs:318-330`).
- Supporting rows are sent as `Snapshot{revision:[u8;16]}` or `Delta{predecessor, revision, adds, removes}`. Revisions are opaque, never timestamps (`protocol.rs:333-354`).
- On resubscribe the client sends `KnownStateDeclaration::{Fast{position}, FastWithAuthorizationProgress, ExactVersionSet}` (`protocol.rs:3032-3058`).

**Catch-up versus live.** `RegisterShape` + `Subscribe` (`L/db/src/db/peer_connection.rs:2063-2104`) gets a `ViewUpdate` with a `Snapshot` first, then `Delta`s.

**Gaps and resumption.**
- On reconnect the client re-subscribes with its known-state declaration (`L/node/src/node/query_eval/subscriptions.rs:1075-1170`).
- That cursor is **process-local, not durable**: "restart restores neither this cursor nor scope" (`:1113-1116`). The old durable cursor store is retired (`L/model/src/schema.rs:36-39`).
- Missing bodies are repaired with `FetchRowVersions`.
- Pending writes are replayed from durable storage (§7.7).
- The server-side `ResumeCursor` is used only by `InMemoryServerShell`, not by the production WS route (`crates/jazz/src/serving/mod.rs:96-108`).

**Compaction and GC.**
- No history compaction exists (grep finds nothing).
- Opt-in client eviction: `NodeState::evict_cold`. Only globally accepted versions can be evicted, and it is "intentionally not called by any automatic trigger" (`L/node/src/node/eviction.rs:86-136`).
- Large-value chunks use refcount-based reclaim (`crates/groove/src/db/mod.rs:183-199`).

**Partial sync.** Content-addressed query shapes plus bindings. Limits: shape AST ≤ 64 KiB, 1024 shapes per peer (`L/protocol/src/protocol_limits.rs:58-78`). `SubscribeRejectReason` is a typed enum (`protocol.rs:3069-3095`).

**Ordered channels** (the live path, `L/protocol/src/wire/channels.rs`).
- `MAX_CHANNELS = 64`, 64 KiB chunks (`:12-14`). Fixed slots: control 0, progress 62, auxiliary 63 (`:32-36`).
- Classes: `Control, Requests, Delivery, Writes, LargeValue, Auxiliary, Progress` (`:41-56`).
- `CommitUnit` and `FateUpdate` travel on the Writes channel; `FateUpdate` is a barrier (`L/db/src/db/channel_endpoint.rs:137-166`).
- Per-class credit windows are 256 K to 4 M (`L/protocol/src/wire/channel_credit.rs:24-31`).
- Legacy per-message fragmentation (SPEC 13) exists only under `#[cfg(test)]`. Live v3 requires channel frames (`L/db/src/db/wire_transport.rs:29-50, 593-597`).

**Compression.**
- Codecs: LZ4, or zstd level 3 (`crates/jazz-compression/src/lib.rs:9-79`).
- Negotiation: "LZ4 wins ties". Override with `JAZZ_TRANSPORT_COMPRESSION` (`wire.rs:306-317, 919-959`).
- The browser advertises zstd only (`websocket.ts:99-106`).

### Classic: JSON messages per CoValue, known-state vectors, signed per-session logs

**Messages** (`C/sync.ts:38-97`):

```ts
type SyncMessage = LoadMessage | KnownStateMessage | NewContentMessage | DoneMessage
                 | ReconcileMessage | ReconcileAckMessage;
type KnownStateMessage = { action: "known"; isCorrection?: boolean; asDependencyOf?: RawCoID } & CoValueKnownState;
type ReconcileMessage = { action: "reconcile"; id; values: [coValue: RawCoID, sessionsHash: string][] };
```

**Cursor.** `CoValueKnownState = { id, header: boolean, sessions: { [sessionID]: number } }`: a per-session transaction count, a version vector (`C/knownState.ts:3-11`). Content for a session carries `after`, the new transactions, and the `lastSignature` over the session's hash chain.

**Catch-up versus live.**
- `load(knownState)` → the peer replies with `content` for what is missing, plus `known`.
- After that, new transactions are pushed to subscribed peers (`C/sync.ts:1395-1412`).
- Dependencies (group, accounts) are sent first to client peers (`:319-324`).

**Gaps.** If `after` > our count, we reply `known{isCorrection:true}` and the sender resends from our state (`C/sync.ts:1337-1354, 1415-1419`).

**Resumption.** On reconnect the client re-sends `load` for loaded CoValues and resumes unsynced ones (`C/sync.ts:530-605`).

**Storage reconciliation.** `reconcile` batches of `(id, sessionsHash)`, at most 100 per batch, every 30 days, under a lock (`C/config.ts` `STORAGE_RECONCILIATION_CONFIG`; `C/sync.ts:404, 1003-1016`).

**Large values.** `expectContentUntil` streams a large CoValue in pieces (`C/sync.ts:69`). Transactions are capped at about 100 KiB (`MAX_RECOMMENDED_TX_SIZE`), with signatures roughly every chunk so a partial load can be verified (`C/config.ts:1-14`).

**Compaction and GC.**
- No compaction: logs are append-only forever.
- `GarbageCollector` only unmounts idle CoValues from memory (10 min max age, 5 min interval) (`C/GarbageCollector.ts:9-48`; `C/config.ts:44-50`).
- Deletion writes a tombstone. `DeletedCoValuesEraserScheduler` erases content but keeps "header + delete session(s)" (`C/storage/types.ts:43-55`).

**Partial sync.** Per CoValue on demand, at most 1000 in-flight loads per peer, prioritized by CoValue priority (`C/config.ts:16-21`; `C/queue/PriorityBasedMessageQueue.ts`).

**Framing.**
- Newline-delimited JSON in one WS text message (`TW/serialization.ts:8-21`).
- Outgoing batches are chunked at 25 000 bytes (`C/config.ts` `WEBSOCKET_CONFIG`; `TW/BatchedOutgoingMessages.ts:144-152`).
- Socket buffer back-pressure limit is 100 000 bytes (`TW/utils.ts:3-4`).

---

## 10. Storage

### Jazz 2

**Abstraction.** Everything implements groove's `OrderedKvStorage` (column families, ordered scans, atomic `write_many`). It is "schema-unaware" (`crates/groove/src/storage/mod.rs:10-13, 341-526`).

**Client storage.**

| Platform | Storage | Evidence |
|---|---|---|
| Browser | IndexedDB through `idb-tree`, an async B-tree with 16 KiB pages and no WAL ("IndexedDB provides that atomic commit"). Object stores `pages`, `metadata`, `storage-manifest`, xxh3 page checksums. No OPFS | `crates/idb-tree/src/lib.rs:1-23`; `jt/runtime/indexeddb-page-store.ts:18-74`; `crates/jazz-wasm/src/lib.rs:42` |
| Node | RocksDB with `WalNoSync` | `crates/jazz-napi/src/lib.rs:3824-3838` |
| React Native | SQLite through jazz-native-relay. Tables `meta`, `column_families`, `kv(cf,k,v) WITHOUT ROWID`. Default `WalNoSync` (`synchronous=NORMAL`) | `crates/jazz-storage-sqlite/src/lib.rs:28-62`; `crates/jazz-native-relay/src/lib.rs:5554-5562` |

**Server storage.** RocksDB or in-memory only; SQLite "is not a supported server shell backend". The data directories are `catalogue.rocksdb`, `server-shell.rocksdb` and `accounts.rocksdb` (`JS/server/builder.rs:26-27, 58-72, 169, 524-528`).

**What is persisted: both the log and the state.**
- System tables: `jazz_transactions` (fates), `jazz_rejected_transactions`, `jazz_pending_edges`, `jazz_merge_heads`, `jazz_global_changes`, `jazz_deletion_history`, catalogue and schema (`L/model/src/schema.rs:596-609, 1481-1490`).
- Per table (`L/node/src/node/physical/catalogue.rs:537-620`):
  - `_history` (the version log)
  - `_register` (deletion)
  - `_global_current` (settled materialized state)
  - `_ahead_current` (the local/pending overlay)
  - `_rejected_versions`
  - indexes

### Classic

**Storage API.** `load(id, callback, done)` and `store(content, correctionCallback, done)` (`C/storage/types.ts:43-75`). Implementations are sync and async (`C/storage/storageSync.ts`, `storageAsync.ts`).

**What is persisted: the log only.** The tables are the transaction log, per-session signatures and headers. There is **no materialized state**; content is rebuilt by replaying and decrypting (`C/storage/sqlite/sqliteMigrations.ts:1-60`):

```sql
CREATE TABLE transactions (ses INTEGER, idx INTEGER, tx TEXT NOT NULL, PRIMARY KEY (ses, idx)) WITHOUT ROWID;
CREATE TABLE sessions (rowID INTEGER PRIMARY KEY, coValue INTEGER NOT NULL, sessionID TEXT NOT NULL,
                       lastIdx INTEGER, lastSignature TEXT, UNIQUE (sessionID, coValue));
CREATE TABLE coValues (rowID INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, header TEXT NOT NULL UNIQUE);
CREATE TABLE signatureAfter (ses INTEGER, idx INTEGER, signature TEXT NOT NULL, PRIMARY KEY (ses, idx)) WITHOUT ROWID;
CREATE TABLE unsynced_covalues (… co_value_id, peer_id, UNIQUE (co_value_id, peer_id));
CREATE TABLE deletedCoValues (coValueID TEXT PRIMARY KEY, status INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
CREATE TABLE storageReconciliationLocks (…);
```

| Where | Storage | Evidence |
|---|---|---|
| Browser | IndexedDB. Same shape: object stores `coValues`, `sessions`, `transactions`, `signatureAfter`, `unsyncedCoValues` | `IDB/idbNode.ts:22-56`; wired at `J/browser/createBrowserContext.ts:55` |
| Node / sync server | better-sqlite3: `getBetterSqliteStorage(filename)` | `SQ/index.ts:35-38`; `R/startSyncServer.ts:53-59` |
| Sync server, alternative | `--in-memory` | `R/startSyncServer.ts:53` |

---

## 11. Offline and durability

### Jazz 2

**Offline writes.** They commit locally (`Local`), the upload is queued, and it survives restart through `jazz_transactions` with a null global time (`L/db/src/db/node_runtime.rs:1134-1163`; `L/node/src/node/state/durable.rs:547-610`).

**Offline reads.**
- `local-first` works offline.
- `remote` waits.
- A `global` write wait during an outage rejects after 7.5 s (`jt/runtime/native-runtime/native-runtime-adapter.ts:130, 3796-3830`).

**Restart.**
- Pending uploads are re-queued. Parked edges are recovered (`L/node/src/node/recovery.rs:235`).
- Retained rejections are re-queued as events (`node_runtime.rs:373-379`).
- Subscription cursors are **not** restored, so a full snapshot is sent again (§9).
- An IndexedDB write that was cancelled forces a reload (`crates/groove/src/storage/idb.rs:24-45`).

**Multi-tab.**
- One **SharedWorker broker** owns the durable `Db`. Tabs are in-memory followers over a `MessagePort`, with a 30 s liveness probe (`jt/runtime/native-runtime/browser-shared-worker-connection.ts:30-50`; `jt/runtime/native-runtime/browser-follower-connection.ts:45-48`).
- A Web Lock `jazz:browser-physical-database:${name}` (exclusive, `ifAvailable`) protects physical DB ownership across rolling deploys (`jt/runtime/browser-physical-database-epoch.ts:1-24, 94-101`).
- **Foreground node leases** make every `TxId` unique: "an active node cannot be issued twice … every uncertain lease is permanently retired" (`L/db/src/foreground_node_lease.rs:1-24`). Implementations:
  - IndexedDB pool (`jt/runtime/indexeddb-page-store.ts:45-47, 300-321`);
  - Node O_EXCL file claims (`jt/runtime/native-runtime/node-foreground-node-lease.ts:1-74`).

**Durability tiers.** `local | global` (`jt/runtime/client.ts:348-353`). Global is set only on Core accept.

### Classic

**Offline writes and reads.** Fully local: every write is signed, stored and applied. Reads work from local storage.

**Unsynced tracking.** A persisted `unsynced_covalues` table records which CoValues have not reached which peer. They are resumed when a persistent server peer reconnects (`C/sync.ts:530-605`; `C/UnsyncedCoValuesTracker.ts`).

**Waiting for the server.** `waitForSync` / `waitForAllCoValuesSync` (60 s timeout). `LocalStoreDurabilityListener` reports `hasPending` per session (`C/sync.ts:56-59`).

**Multi-tab: one `LocalNode` per tab.** Tabs share IndexedDB. There is no leader or broker.
- Session uniqueness uses `navigator.locks` (`load_session_${sessionID}`, exclusive, `ifAvailable`). A tab reuses a free session id from a stored list, or mints a new one (`J/browser/provideBrowserLockSession/BrowserSessionProvider.ts:9-59, 95-115`).
- **Crash protection for the hash chain.** If a session crashed with sent-but-unpersisted transactions, a durability marker forbids reusing it, because "reusing it could fork the session's hash chain on the server" (`BrowserSessionProvider.ts:20-24`).
- Without Web Locks, every tab gets a random session (`J/browser/provideBrowserLockSession/index.ts:5-12`).

---

## 12. Transports

### Jazz 2

**WebSocket only for sync.**
- `/apps/{app_id}/ws` (`JS/server/routes/mod.rs:115`).
- Handshake 2 s, frame cap 2 MiB, 4 sockets per identity, ping answered with pong (`WSR:33-37, 980-982`; `JS/server/mod.rs:78`).
- Overload → `WireError(Backpressure, Later)` (`WSR:975`).

**HTTP** is control plane only. **No SSE, no P2P, no WebRTC or QUIC** (grep finds nothing).

**Native transport.** `tokio_tungstenite` WebSocket with a 5 s handshake (`crates/jazz-native-transport/src/lib.rs:19-45`).

**Plaintext rule.** Plain `http`/`ws` is allowed only for localhost and emulator aliases (`crates/jazz-native-relay/src/lib.rs:313-334`).

**Reconnect and backoff.**

| Where | Behaviour |
|---|---|
| TS (`jt/runtime/native-runtime/native-runtime-adapter.ts:114-147`) | Capped exponential, 100 ms to 5 s with equal jitter `[cap/2, cap]`, **retries forever** ("a local-first client must survive an outage of any length"). Before Hello: 25 ms to 1 s (`:131-132`) |
| Rust client (`crates/jazz/src/tools/client.rs:269-271, 487-493, 1985-1995`) | 50 ms to 2 s, 12 attempts, then terminal |
| RN relay (`crates/jazz-native-relay/src/lib.rs:1107`) | Fixed 1 s |
| Wire retry classes (`L/protocol/src/wire.rs:574-617`) | `WireRetry { Never, AfterAuth, AfterResume, Later }` |

### Classic

**WebSocket.** `createWebSocketPeer({ id, websocket, role, expectPings, batchingByDefault, pingTimeout, … })` (`TW/createWebSocketPeer.ts:9-30`).

**Reconnect: linear backoff** in `WebSocketPeerWithReconnection`:
- `reconnectionTimeout` defaults to 500 ms; the delay is `reconnectionTimeout * reconnectionAttempts`, and it waits for an online event or the timeout (`TW/WebSocketPeerWithReconnection.ts:30, 54-68, 107-115`).
- `pingTimeout` defaults to 10 000 ms (`:34`).
- The server pings every 1500 ms (`R/startSyncServer.ts:63-72`).

**Other peers.**
- In-memory `connectedPeers` (`cojsonInternals.connectedPeers`, used by tests and `createAs`) (`C/exports.ts:118-120`).
- `CojsonMessageChannel` / `experimental_JazzMessageChannel` for worker or iframe MessagePorts (`C/CojsonMessageChannel/`; `J/tools/exports.ts:154-157`).
- Any transport that can carry `SyncMessage`s works, because messages are self-verifying. That would include BLE or WebRTC, though Jazz ships no such transport.

---

## 13. Presence, ephemeral state and blobs/files

### Jazz 2

**Presence and ephemeral state: none.** There is no presence or awareness API and no ephemeral `SyncMessage` (grep over `jt/`, `crates/jazz`, `crates/groove`).

**Blobs: large values inside ordinary columns.** `bytes`, `text` and `json` above 64 KiB become a FastCDC chunk tree (`crates/groove/src/large_values.rs:92-175`):
- leaves of 16/64/256 KiB
- fan-out of 4/16/64
- BLAKE3 hashing
- depth ≤ 32

**Where chunks live.** In the same KV store, as `OrderedChunkStorage` (`crates/groove/src/chunks.rs:29-49, 495-500`).

**How chunks sync.**
- Pull: `ChunkRequestBatch` / `ChunkResponseBatch` on the auxiliary channel.
- Push: `ChunkUploadStart` / `Nodes` / `Result`. "no referencing row may be sent before `Staged`" (`L/protocol/src/protocol.rs:421-560`).

**TS API.**
- Streaming insert/update takes a `ReadableStream` or `AsyncIterable` (`jt/runtime/client.ts:573-577`; `jt/runtime/db.ts:1081-1091`).
- Paged reads: `select({ col: BytePage | TextPage | JsonPointer })` (`jt/typed-app.ts:881`).
- Edits: `applyDiffs` splices.

**Staging policy.** Rate-limited, with expiry (`jt/types/jazz-wasm.d.ts:119-195`).

### Classic

**Presence.** There is no dedicated API. A CoFeed (one log per session, with `byMe`, `perSession`, `inCurrentSession`, `J/tools/coValues/coFeed.ts:131-195`) is the natural primitive. Whether it is the recommended presence mechanism is **UNVERIFIED**.

**Files.**
- `FileStream` is a `RawBinaryCoStream`: `start({mimeType, totalSizeBytes, fileName})`, then chunks of `MAX_RECOMMENDED_TX_SIZE` (100 KiB) each, then `end()` (`J/tools/coValues/coFeed.ts:1071-1110`; `C/config.ts:8-10`).
- Files are encrypted and permissioned like any CoValue, and stream progressively via `expectContentUntil`.
- **Images.** `co.image()` plus `createImageFactory`, `loadImage`, `loadImageBySize`, `highestResAvailable` (`J/media/exports.ts:1-2`) produce progressive multi-resolution `ImageDefinition`s.

---

## 14. Errors, observability and devtools

### Jazz 2

**Rust errors.**
- `jazz::db::Error { code: ErrorCode::{Schema, Query, WriteRejected, TransactionConflict, Storage, Protocol, Backpressure, NotObserved, HistoricalReadRequiresServer} }`, with stable snake_case strings (`L/node/src/node/api_error.rs:5-79`).
- `WireError { code: {UnsupportedProtocolVersion, UnsupportedFeature, MalformedFrame, AuthFailed, Backpressure, Internal, NotReady}, retry }` (`L/protocol/src/wire.rs:554-596`).
- Façade `JazzError` (`crates/jazz/src/tools/mod.rs:120-151`).
- HTTP `ErrorCode` (`crates/jazz/src/tools/transport_error.rs:6-21`).

**TS errors.**
- `PersistedWriteRejectedError`
- `AnonymousWriteDeniedError` (`jt/runtime/anonymous-write-denied-error.ts:8-18`)
- `BrowserPhysicalDatabaseBusyError`, `IndexedDbStorageInvalidatedError`
- `AccountAuthError`, `RequestAuthenticationError`, `AuthSecretFormatError`, `PasskeyBackupError`, `RecoveryPhraseError`
- Effect: `JazzError`, `JazzWriteRejected` (`jt/effect/errors.ts:9-39`)

**Telemetry.**
- `jazz-otel` exports OTLP traces, logs and metrics, e.g. `jazz.server.active_websockets` (`crates/jazz-otel/src/lib.rs:1-6, 246-266`).
- The TS side drains WASM traces to OTLP, configured by `*_JAZZ_TELEMETRY_COLLECTOR_URL` (`jt/runtime/telemetry-env.ts:9-19`; `jt/runtime/sync-telemetry.ts:366-395`).
- The `sync-autopsy` feature (`crates/jazz/Cargo.toml:22`).
- `GET /debug/pprof/heap` behind the admin secret (`JS/profiling.rs:1-19`).

**Inspector.**
- `packages/inspector`: data explorer, live queries, settings. It uses the admin secret and never persists it (`packages/inspector/README.md:1-31`).
- An in-app overlay auto-attaches when `VITE_JAZZ_INSPECTOR` is set (`jt/dev-tools/auto-attach.ts:19-38`).
- Server endpoint: `/admin/introspection/subscriptions`.

### Classic

**Errors.**
- Loading surfaces states, not exceptions: `"unavailable" | "unauthorized" | "deleted"`. Messages like "Jazz Authorization Error: …" go through `onError` / `$onError` (`J/tools/subscribe/SubscriptionScope.ts:336-393`).
- `getJazzErrorType`, `JazzRequestError` / `isJazzRequestError` (`J/tools/exports.ts:71, 139-146`).
- `captureStack` (`:150`).
- Ingest errors are `logger.error` only (§7).

**Telemetry.** OpenTelemetry metrics through `@opentelemetry/api`:
- `jazz.peers`, `jazz.transactions.size` (`C/sync.ts:178-194`)
- `jazz.covalues.loaded` (`C/coValueCore/coValueCore.ts:294`)
- `jazz.messagequeue.incoming.*` (`C/queue/IncomingMessagesQueue.ts:27-48`)
- `jazz.loadqueue.outgoing.inflight` (`C/queue/OutgoingLoadQueue.ts:63`)
- `jazz.usage.egress` and ingress (`TW/BatchedOutgoingMessages.ts:41-42`; `TW/createWebSocketPeer.ts:119-121`)

**Devtools.**
- `JazzInspector({ position })` and `enableProfiling()` (`J/inspector/index.tsx:8-12`), with standalone and custom-element builds.
- Devtools formatters (`J/tools/implementation/devtoolsFormatters.ts`).

---

## 15. Testing

### Jazz 2

**`jazz-tools/testing`** (`jt/testing/index.ts:1-10`):
- `startLocalJazzServer({ inMemory, … })`, which binds port 0 atomically (`jt/dev/dev-server.ts:80-105`).
- `deploy(...)`.
- `createPolicyTestApp(app, permissions, expect)` with `.seed()`, `.as(session)`, `.accountFor()`, `.sessionFor()` (`jt/testing/policy-test-app.ts:175-260`).
- `startTestJwtIssuer()` → `{ jwksUrl, jwtForUser(userId, claims) }` (`jt/testing/test-jwt-issuer.ts:3-27`).

**Rust `jazz-testkit`.**
- `duplex()`, an in-memory transport pair.
- `TransportControl` to block or unblock frames in order.
- A `TestingClient` scenario builder (`with_server`, `with_claims`, `with_transport_control`, …) (`crates/jazz-testkit/src/{duplex_transport.rs:8-40, transport_control.rs:10-60, scenarios.rs:112-760}`).

**Test servers.**
- `JazzServer::start()` / builder, plus `TestJwtIssuer` (`JS/server/testing.rs:30-405`).
- `InMemoryServerShell`, `LoopbackWebSocketServer::in_memory`.

**Time control.**
- `TestClock` for auth time (`JS/middleware/auth.rs:93-120`).
- `UploadRetryClock` (`L/db/src/db.rs:1938-1942`).
- `jazz-sim` `SimClock` with a `DeterministicDriver` (seeded LCG plus a priority queue), latency and jitter profiles, and `PauseMode { Queue, Drop }` (`crates/jazz-sim/src/lib.rs:34-45, 203-218, 284-290, 508-530`).

**Fixtures.** A frozen wire-frame corpus (`L/protocol/src/wire.rs:34-35, 709-736`).

### Classic

**`jazz-tools/testing`** (`J/tools/testing.ts`):
- `setupJazzTestSync({ asyncPeers })`: an in-process sync-server account (`:371-391`).
- `createJazzTestAccount({ isCurrentActiveAccount, AccountSchema })` (`:92-156`).
- `createJazzTestGuest()` (`:189`).
- `linkAccounts(a, b, roles)`, which wires two accounts with `connectedPeers` (`:349-369`).
- `getPeerConnectedToTestSyncServer()`, which can add async delays to peers (`:54-89`).
- `TestJazzContextManager` (`:224`).
- `MockConnectionStatus` (`:200`).
- `setActiveAccount` / `runWithoutActiveAccount` (`:157-187`).
- `TestJSCrypto`, which mocks seal and encrypt under jsdom (`:31-51`).

**Framework variants.** `jazz-tools/react/testing`, `expo/testing`, `react-native/testing`, `svelte/testing` (package exports map).

**Time control.** None shipped. Clocks are `Date.now()` / `performance.now()`; the GC interval and age are set via `setGarbageCollectorMaxAge/Interval` (`C/config.ts:48-54`).

---

## 16. Public API catalog

### Jazz 2 (`jazz-tools@2.0.0-alpha.56`; paths `jt/…`)

**Subpaths.** Defined in `packages/jazz-tools/package.json` exports:

- `.`, `./backend`, `./better-auth-adapter`, `./client`
- Frameworks: `./react`, `./react-native`, `./solid`, `./vue`, `./svelte`, `./expo`, `./expo/polyfills`, `./react-core`
- `./effect`, `./effect/backend`, `./shared` (not semver), `./permissions`, `./testing`
- Dev: `./dev`, `./dev/next`, `./dev/vite`, `./dev/expo`, `./dev/sveltekit`
- `./passphrase`, `./passkey-backup`
- Internal: `./_dev/*`

The root re-exports `./drivers` (types), `./runtime`, `./permissions` and the inspector host types (`jt/index.ts`).

| Package | Export | Signature (as declared) | Purpose |
|---|---|---|---|
| `.` | `schema` (alias `s`) | `typeof schemaColumns & { rel, reverse, table, defineSchema, defineApp, defineSliceableApp, definePermissions, allowExternalProvenanceName }` (`jt/schema-namespace.ts:33`) | Schema DSL |
| `.` | `defineSchema` | `<const TSchema extends SchemaDefinition>(definition): Schema<TSchema>` (`jt/typed-app.ts:1785`) | Typed schema |
| `.` | `defineApp` | `(definition: Schema<any> \| SchemaDefinition): App<…>` (`jt/typed-app.ts:1813`) | Table query handles |
| `.` | `defineSliceableApp` | same, returns `SliceableApp` (`:1844`) | App restricted to a subset of tables |
| `.` | `TypedTableQueryBuilder` | class: `where, select, include, requireIncludes, orderBy, limit, offset, includeDeleted, hopTo, gather` (`:1144`) | Query builder |
| `.` | `migration`, `defineMigration`, `renameTableFrom` | `defineMigration<…>({fromHash?, toHash?, from, to, renameTables?, createTables?, dropTables?, migrate?})` (`jt/migrations.ts:1079, 566`; `jt/migration-namespace.ts:5`) | Lenses |
| `.` | `table`, `getCollectedSchema`, `resetCollectedState` | legacy collector (`jt/dsl.ts:951-981`) | Legacy |
| `.` | `schemaToWasm` | `(schema: Schema): WasmSchema` (`jt/codegen/schema-reader.ts:259`) | AST to runtime schema |
| `.` | `getSupportedWhereOperatorsForColumn` / `…ForSchemaColumn` | `(column) => WhereOperator[]` (`jt/where-operators.ts:72, 80`) | Introspection |
| `.` | `SYSTEM_ACCOUNT_ID`, `SYSTEM_ISSUER`, `RowAuthor` | consts and type (`jt/magic-columns.ts:6-11`) | Provenance |
| `.` | `co, z, CoMap, CoList, CoFeed, CoPlainText, CoRichText, FileStream, Account, Group, Profile` | `const X: JazzClassicApiRemoved` (`jt/classic-api.ts:51-71`) | Throwing Classic stubs |
| `.` (runtime) | `createDb` | `async (config: AccountDbConfig): Promise<Db>` (`jt/runtime/default-create-db.ts:6`) | Open a Db |
| `.` (runtime) | `Db` | class: `insert, insertStreaming, update(Streaming), upsert(Streaming), restore, delete, canInsert/Read/Update/Delete, beginTransaction, beginExclusiveTransaction, transaction, exclusiveTransaction, all, one, subscribe, onMutationError, onAuthChanged, refreshAccountAuth, updateAuthToken, getAuthState, disconnect, reconnect, deleteClientStorage, logout, shutdown` (`jt/runtime/db.ts:1620, 1911-3027`) | Database façade |
| `.` (runtime) | `Transaction` | `class<TKind>`: `commit, rollback, insert, restore, upsert, update, delete, all, one` (`db.ts:1222`) | Explicit transaction |
| `.` (runtime) | `WriteHandle`, `WriteResult`, `ExclusiveWriteHandle`, `ExclusiveWriteResult` | `{ value; txId: Promise<TxId>; wait({tier}) }` (`jt/runtime/client.ts:858-966`) | Write receipts |
| `.` (runtime) | `PersistedWriteRejectedError` | `class extends Error { transactionId; code; reason }` (`client.ts:786`) | Rejection |
| `.` (runtime) | `ReadTier`, `DurabilityTier`, `MutationErrorEvent`, `TransactionFate`, `PermissionAdvice`, `LocalTransactionRecord` | consts and types (`client.ts:293-573`) | Tiers and outcomes |
| `.` (runtime) | `fetchStoredPermissions`, `fetchSchemaHashes`, `fetchStoredWasmSchema`, `fetchServerSubscriptions` | `async (serverUrl, options)` (`jt/runtime/schema-fetch.ts:26-226`; `jt/runtime/introspection-fetch.ts:23`) | Admin reads |
| `.` (runtime) | `generateAuthSecret`, `BrowserAuthSecretStore`, `authSecretStorageKey`, `formatAuthSecret`, `parseAuthSecret`, `AuthSecretFormatError`, `userIdentity` | (`jt/runtime/auth-secret-store.ts:29-59`; `auth-secret-codec.ts:10-88`; `author-id.ts:70`) | Local-first secret |
| `.` (accounts) | `createAccountManager`, `AccountManager`, `exportLocalFirstSecret`, `AccountAuthError`, `accountRegistryUrl` | `async (config: {appId, serverUrl, env?, store?}) => AccountManager` (`jt/accounts/create-account-manager.ts:17`; `state.ts:48`; `enrollment.ts:101`; `context.ts:29`) | Account lifecycle |
| `.` / `./client` | `createJazzSession` | `async (config: JazzSessionConfig): Promise<JazzSession<JazzClient>>` (`jt/session/create-jazz-session.ts:16`) | Session owner |
| `.` / `./client` | `connectAuthProvider` | `<Client>(session, { getToken(): Promise<string> }) => AuthProviderConnection` (`jt/session/auth-provider.ts:34`) | Generic JWT provider bridge |
| `.` / `./client` | `connectBetterAuth` | `<Client>(session, auth: BetterAuthClient) => Omit<AuthProviderConnection,"update"\|"logout"> & { logout(): Promise<void> }` (`jt/session/better-auth.ts:34`) | Better Auth bridge |
| `./client` (+ frameworks) | `createJazzApp`, `betterAuth`, `jwtAuth` | `(config: JazzAppConfig, options?) => JazzApp`; `(client: BetterAuthClient) => JazzAuth` (`jt/session/create-jazz-app.ts:5`; `jt/session/app.ts:18-20`) | App-level auth |
| `./client` | `createJazzClient`, `getSubscriptionStore` | `(config: AccountDbConfig): Promise<JazzClient>` (`jt/web/create-jazz-client.ts:68`) | Ref-counted browser client |
| `./permissions` (and `.`) | `definePermissions` | `<TApp>(app, factory: (ctx: PolicyContext<TApp>) => void): CompiledPermissions` (`jt/permissions/index.ts:982`) | RLS DSL |
| `./permissions` | `anyOf`, `allOf`, `rawPermissionExpression`, `relationToIr`, `relationExistsToPolicy`, `createSessionContext` | (`:2585-2589, 1999, 1984-1988, 2018`) | Rule combinators |
| `./backend` | `createJazzSession` | `async (config: {app, permissions, serverUrl, driver, initial?, tier?, …}): Promise<JazzSession<JazzClient>>`, where `JazzClient` has `flush, forRequest, forAccount, withAttribution, withAttributionForRequest` (`jt/backend/create-jazz-session.ts:42-160`) | Backend session |
| `./backend` | `resolveRequestSession`, `RequestAuthenticationError`, `isRequestAuthenticationError` | `async (request, config: BackendRequestAuthConfig, options?) => Session` (`jt/backend/request-auth.ts:44-654`) | Verify an incoming request |
| `./better-auth-adapter` | `jazzAdapter` | `(config: {debugLogs?, usePlural?, prefix?, db: () => Db \| Promise<Db>, schema}) => AdapterFactory` (`jt/better-auth-adapter/index.ts:30`; config type at `:22` is not exported) | BA tables in Jazz |
| `./react` (and `react-native`, `expo`, `react-core`) | `JazzProvider`, `JazzClientProvider`, `JazzSessionProvider` | provider components (`jt/react/provider.tsx:82`; `jt/react-core/provider.tsx:106`; `jt/react/session.tsx:31`) | Context |
| `./react` | `useAll`, `useAllSuspense`, `useOne`, `useOneSuspense` | `(query?, options?) => UseAllResult<T>` and similar (`jt/react-core/use-all.ts:162-196`; `use-one.ts:34-60`) | Live queries |
| `./react` | `useDb`, `useJazzClient`, `useSession`, `useAuthState`, `useLocalFirstAuth`, `useAccountState`, `useJazzSession`, `useJazzSessionOwner`, `useJazzAuth` | hooks (`jt/react/provider.tsx:87-94`; `jt/react-core/…`) | Context accessors |
| `./react` | `useBetterAuth`, `useAuthProvider` | `<Client>(session, auth: BetterAuthClient)`; `<Client>(session, state, {getToken})` (`jt/react/auth-provider.ts:32-40`) | Auth hooks |
| `./solid` | `createSolidJazzClient`, `JazzProvider`, `useAll`, `useOne`, `useDb`, `useLocalFirstAuth`, `createAccountState`, `useJazzSession`, `useJazzAuth` | Accessor-based (`jt/solid/*`) | Solid bindings |
| `./vue` | `JazzClientProvider`, `JazzProvider`, `useAll`, `useOne`, `useOneSuspense`, `useDb`, `useSession`, `useLocalFirstAuth`, `useAccountState`, `useJazzSession`, `useJazzAuth` | `MaybeRefOrGetter` inputs (`jt/vue/*`) | Vue bindings |
| `./svelte` | `JazzSvelteProvider`, `JazzSvelteClientProvider`, `JazzProvider`, `JazzSessionProvider`, `QuerySubscription`, `QuerySubscriptionOne`, `LocalFirstAuth`, `getDb`, `getSession`, `accountState`, `sessionState`, `useJazzAuth` | runes and stores (`jt/svelte/*`) | Svelte bindings |
| `./react-native` | `createDb`, `createJazzClient`, `createAccountManager` (store required), `UnimplementedSqliteStorageDriver` | (`jt/react-native/*`) | RN bindings |
| `./expo` | `ExpoAuthSecretStore`, `expoAuthSecretStore`, `useLocalFirstAuth`, `createAccountManager`, `createJazzSession`, `JazzProvider` | (`jt/expo/*`) | Expo bindings |
| `./effect` | `Jazz` (`Context.Service`, `layer(config)`), `JazzDb` with `stream(query): Stream<T[]>`, `mutationErrors: Stream`, `JazzError`, `JazzWriteRejected` | (`jt/effect/jazz.ts:49-198`; `errors.ts:9-39`) | Effect v4 |
| `./effect/backend` | `JazzBackend` (`layer`, `forRequest`, `forCurrentRequest`) | (`jt/effect/jazz-backend.ts:16-52`) | Effect backend |
| `./shared` | `applyDelta`, `reconcileArray`, `applySubscriptionDelta`, `RowChangeKind` | (`jt/reconcile-array.ts:21, 180`; `jt/runtime/subscription-manager.ts:19, 122`) | Delta helpers |
| `./testing` | `startLocalJazzServer`, `deploy`, `createPolicyTestApp`, `PolicyTestApp`, `startTestJwtIssuer` | (§15) | Testing |
| `./dev*` | `jazzPlugin` (Vite), `withJazz` (Next, Expo), `jazzSvelteKit`, `watchSchema`, `deploy` | (`jt/dev/vite.ts:94`; `next.ts:125`; `expo.ts:20`; `sveltekit.ts:114`; `schema-watcher.ts:17`) | Dev server integration |
| `./passphrase` | `RecoveryPhrase.{fromSecret, toSecret}`, `RecoveryPhraseError` | (`jt/runtime/recovery-phrase.ts:11-28`) | BIP-39 |
| `./passkey-backup` | `BrowserPasskeyBackup` (`backup`, `restore`), `PasskeyBackupError` | (`jt/runtime/passkey-backup.ts:20-42`) | WebAuthn as secret storage |
| bin `jazz-tools` | `validate`, `schema hash\|export`, `migrations create`, `permissions status`, `deploy` (TS); `create app`, `server <APP_ID>` (Rust) | (`jt/cli.ts:51-684`; `crates/jazz-cli/src/bin/jazz-tools.rs:115-206`) | CLI |
| Rust `jazz-server` | `ServerBuilder` (`with_auth_config`, `with_storage`, `with_schema`, `build`), `BuiltServer`, `ServerState`, `StorageBackend`, `AuthConfig`, `ShutdownController`, `run(...)`; test-only `JazzServer`, `TestJwtIssuer` | (`JS/lib.rs:3-32`; `JS/server/builder.rs:29-150`) | Server |
| Rust `jazz::tools` | `JazzClient` (`connect`, `subscribe*`, `query*`, `insert*`, `upsert`, `update`, `delete`, `begin_transaction`, `wait_for_transaction`), `AppContext`, `JazzError`, `DurabilityTier`, `ReadTier` | (`crates/jazz/src/tools/client.rs:55-4256`; `tools/sync.rs`) | Rust client |
| Rust `jazz::serving` | `InMemoryServerShell`, `ServerShell`, `ServerConfig`, `NodeRole{Relay, Core}`, `auth_admission::{admit_bearer_jwt, admit_local_first_jwt, …}` | (`crates/jazz/src/serving/mod.rs:112-2206`; `auth_admission.rs:17-525`) | Embedding |

### Classic (`jazz-tools@0.20.19`, `cojson@0.20.19`, `jazz-run@0.20.19`)

**Subpaths.**
- `.`, `./testing`, `./ssr`, `./browser`, `./worker`, `./inspector*`
- Media and editors: `./media`, `./media/server`, `./prosemirror`, `./tiptap`
- Frameworks: `./react`, `./react/ssr`, `./react/testing`, `./react-core`, `./react-native`, `./react-native-core`, `./expo`, `./svelte` (plus their `/testing` and `/polyfills` variants)
- Better Auth: `./better-auth/auth/{client,react,svelte,server}`, `./better-auth/database-adapter`
- Crypto backends: `./wasm`, `./napi`, `./load-edge-wasm`
- `./mcp`

(`jazz-tools-0.20.19/package/package.json` exports.)

| Package | Export | Signature (as declared) | Purpose |
|---|---|---|---|
| jazz-tools | `co`, `z` | `co.map/list/feed/plainText/richText/fileStream/vector/image/account/group/profile/record/optional/discriminatedUnion` (`J/tools/implementation/zodSchema/coExport.ts:20-37`); `z` = guarded Zod v4 (`J/tools/exports.ts:11, 22`) | Schema DSL |
| jazz-tools | `CoMap, CoList, CoFeed, CoStream, BinaryCoStream, FileStream, CoPlainText, CoRichText, Account, Group, Profile, Inbox, InboxSender, SchemaUnion, CoValueBase, ImageDefinition, Ref` | classes (`J/tools/exports.ts:15-71`) | CoValue classes |
| jazz-tools | `loadCoValue`, `subscribeToCoValue`, `SubscriptionScope`, `unstable_loadUnique`, `createUnloadedCoValue`, `getUnloadedCoValueWithoutId` | (`exports.ts:57-67`; `J/tools/coValues/interfaces.ts:185-462`) | Loading |
| jazz-tools | `assertLoaded`, `getLoadedOrUndefined`, `isControlledAccount`, `CoValueLoadingState` | (`exports.ts:54-56, 125`) | Narrowing |
| jazz-tools | `exportCoValue`, `importContentPieces`, `deleteCoValues`, `getJazzErrorType`, `setDefaultSchemaPermissions`, `setDefaultValidationMode` | (`exports.ts:62-71`) | Utilities |
| jazz-tools | `JazzContextManager`, `createJazzContext`, `createJazzContextFromExistingCredentials`, `createJazzContextForNewAccount`, `createAnonymousJazzContext`, `AnonymousJazzAgent`, `SessionProvider`, `MockSessionProvider`, `makeDurabilityMarkerListener` | (`exports.ts:73-114`) | Context |
| jazz-tools | `AuthSecretStorage`, `KvStoreContext`, `InMemoryKVStore`, `DemoAuth`, `PassphraseAuth`, `JazzClerkAuth`, `BrowserClerkAuth`, `isClerkCredentials` | (`exports.ts:78-92`) | Auth |
| jazz-tools | `createInviteLink`, `parseInviteLink`, `consumeInviteLink` | (`exports.ts:94-98`; `J/tools/implementation/invites.ts:21-58`) | Invites |
| jazz-tools | `experimental_defineRequest`, `authenticateRequest`, `generateAuthToken`, `parseAuthToken`, `JazzRequestError`, `isJazzRequestError`, `HttpRoute` | `authenticateRequest(request, { expiration?, loadAs?, getToken? })`; `generateAuthToken(as?: Account): string` (`J/tools/coValues/request.ts:533-760`) | HTTP to workers |
| jazz-tools | `jazzConfig`, `captureStack`, `experimental_JazzMessageChannel`, `export * from ./ssr` | (`exports.ts:148-157`) | Misc |
| jazz-tools/browser | `createJazzBrowserContext`, `createJazzBrowserGuestContext`, `BrowserContextManager`, `createInviteLink`, `parseInviteLink` | `async createJazzBrowserContext<Acc>(options)` (`J/browser/createBrowserContext.ts:124, 178`) | Browser bootstrap |
| jazz-tools/worker | `startWorker` | `async ({ accountID?, accountSecret?, syncServer?, AccountSchema?, … })` (`J/worker/index.ts:54`) | Server worker |
| jazz-tools/react | `JazzReactProvider` (props `sync: {peer, when?}`, `AccountSchema`, …), `useCoState`, `useSuspenseCoState`, `useCoStates`, `useAccount`, `useSuspenseAccount`, `useLogOut`, `useAgent`, `useIsAuthenticated`, `useSyncConnectionStatus`, `experimental_useInboxSender`, `usePasskeyAuth`, `PasskeyAuthBasicUI`, `DemoAuthBasicUI`, `JazzReactProviderWithClerk`, `Image` | (`J/react/index.ts:1-14`; `J/react/provider.tsx:33-91`; `J/react-core/hooks.ts:40-1159`) | React |
| jazz-tools/better-auth/auth/server | `jazzPlugin` | `() => JazzPlugin` (`J/better-auth/auth/server.ts:45`) | BA server plugin (secret escrow) |
| jazz-tools/better-auth/auth/client | `jazzPluginClient` | `() => BetterAuthClientPlugin` (`J/better-auth/auth/client.ts:25`) | BA client plugin |
| jazz-tools/better-auth/auth/react | `AuthProvider` | `({ betterAuthClient, children })` (`J/better-auth/auth/react.tsx:35`) | React glue |
| jazz-tools/better-auth/database-adapter | `JazzBetterAuthDatabaseAdapter`, `JazzAdapterConfig` | `(config: { syncServer, accountID, accountSecret, debugLogs? }) => AdapterFactory` (`J/better-auth/database-adapter/index.ts:16, 64`) | BA tables in CoValues |
| jazz-tools/media | `createImageFactory`, `loadImage`, `loadImageBySize`, `highestResAvailable` | (`J/media/exports.ts:1-2`) | Images |
| jazz-tools/inspector | `JazzInspector`, `enableProfiling` | `({ position })` (`J/inspector/index.tsx:8-12`) | Devtools |
| jazz-tools/testing | `setupJazzTestSync`, `createJazzTestAccount`, `createJazzTestGuest`, `linkAccounts`, `getPeerConnectedToTestSyncServer`, `TestJazzContextManager`, `MockConnectionStatus`, `TestJSCrypto`, `setActiveAccount`, `runWithoutActiveAccount`, `disableJazzTestSync` | (`J/tools/testing.ts:24-393`) | Testing |
| cojson | `LocalNode`, `RawGroup`, `RawCoMap`, `RawCoList`, `RawCoStream`, `RawBinaryCoStream`, `RawAccount`, `ControlledAccount`, `CoValueCore`, `Role`, `EVERYONE` | (`C/exports.ts:166-184`) | Raw layer |
| cojson | `SyncManager`, `Peer`, `SyncMessage`, `SyncWhen`, `hwrServerPeerSelector`, `PriorityBasedMessageQueue`, `enablePermissionErrors`, `idforHeader` | (`C/exports.ts:8-116`) | Sync and introspection |
| cojson | config setters: `setMaxRecommendedTxSize`, `setCoValueLoading{MaxRetries,Timeout,RetryDelay}`, `setIncomingMessagesTimeBudget`, `setMaxOutgoingMessagesChunkBytes`, `setMaxInFlightLoadsPerPeer`, `setStorageReconciliation*` | (`C/exports.ts:93-106`; `C/config.ts`) | Tuning |
| cojson | `cojsonInternals` | object with `connectedPeers`, `stableStringify`, `getDependedOnCoValues`, `ConnectedPeerChannel`, … (`C/exports.ts:118-163`) | Internals |
| cojson-transport-ws | `createWebSocketPeer`, `WebSocketPeerWithReconnection` | `(opts: CreateWebSocketPeerOpts) => Peer` (`TW/createWebSocketPeer.ts:9-30`; `TW/WebSocketPeerWithReconnection.ts:17-34`) | Transport |
| jazz-run | `startSyncServer` | `async ({ host, port, inMemory, db, crypto?, middleware?, enableFullStorageReconciliation? }): Promise<SyncServer>` (`R/startSyncServer.ts:11-27`) | Sync server |
| jazz-run | `createWorkerAccount` | `async ({ name, peer })` → `{ accountID, agentSecret }` (`R/createWorkerAccount.ts:6-38`) | Worker credentials |
| jazz-run CLI | `sync`, `account create`, `webhook run\|grant\|create-registry` | (`R/index.ts:16-300`) | CLI |

---

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

The two generations are close to the two halves of the target design.
- **Classic** shows how to make writes self-verifying, so that any peer, relay or BLE hop can carry them. It also shows what goes wrong without an authority: rejections the author never hears about.
- **Jazz 2** shows a clean authority fate pipeline. But it drops peer-to-peer completely, and its relays are trusted transports, not verifiers.

### Steal

1. **The Jazz 2 fate model, nearly verbatim (§7).**
   - Every write is a `CommitUnit` keyed by an HLC `TxId`.
   - The authority answers with `FateUpdate { Accepted + GlobalTime | Rejected(RejectionReason) }`, using a *closed enum* of reasons and stable string codes (`L/model/src/tx.rs:482-499`; `L/db/src/db/mutation_errors.rs:60-96`).
   - Rejections cascade to descendants.
   - The outbox releases entries on a terminal fate and keeps going (`peer_connection.rs:7653-7670`).
   - Exactly-once delivery to the app: an active `wait()` claims the error, otherwise it goes to the `onMutationError` fallback. Unhandled events are buffered and replayed to the first listener.
2. **The authority derives the permission subject from the link, never from the payload (§7 B5/C2/C14).**
   - It strips a client-supplied `permission_subject` and requires `made_by == link identity`.
   - A `Relay` trust class has *no* permission subject and cannot obtain a fate on its own.
   - This is the right shape for BLE or mesh relays that forward other people's writes.
3. **Idempotency by `TxId` with exact payload comparison (§7.7).** A same-id, different-payload unit is a protocol violation. A rejected id stays rejected, so a retry is a new transaction.
4. **Admission-time guards (§7 C11–C12).** A 30 s clock-skew rejection and a strict "child time > parent time" causality check are cheap protection against back-dating. Classic has no such protection (§8).
5. **Classic's per-session signed append-only logs plus a `sessionID → txCount` known-state vector (§9).**
   - Dedup is a slice.
   - A gap triggers a correction round-trip.
   - Signatures let untrusted relays store and forward.
   - This is the right primitive for peer-to-peer gossip and BLE, *with* an authority fate on top.
6. **Classic's session-uniqueness discipline (§11).** One writer per session id, using Web Locks, plus a durability marker that refuses to reuse a session that crashed with unpersisted-but-sent transactions. This prevents forked hash chains. Jazz 2's foreground node leases solve the same `TxId`-uniqueness problem.
7. **Per-column merge strategies (§8).** LWW, counter (`merged(parents) + Σ deltas`) and grow-only set. Also: deletion as a separate register that a content write cannot undo, with explicit `restore()`.
8. **Read tiers (§5).** `local-first`, `remote`, and `local-first-unless-empty`, where the last one routes offset pagination to the remote because local pages are wrong over a partial cache.
9. **Jazz 2's Better Auth integration (§3).** Better Auth issues a JWT via its `jwt` plugin, and the sync server verifies it against Better Auth's JWKS.
   - A principal `(iss, sub)` maps to an engine account through a registry.
   - Refresh happens at 80% of `exp`, and the refreshed token must keep the same `(iss, sub)`.
   - Logout flushes, then signs out.
   - No custody of user keys.

### Avoid

1. **Classic's silent rejection path (§7).**
   - The protocol has no reject message.
   - A permission-less write is stored and forwarded, and acked so that `waitForSync` *resolves*.
   - A bad signature makes the server drop every later message for that CoValue from that peer, and the author only sees a 60 s timeout.
   - Unsynced values retry forever with no error surface.
2. **Classic's custodial Better Auth plugin (§3).** It escrows the account's signing and sealing secret on the auth server, encrypted with `BETTER_AUTH_SECRET`, and returns it in plaintext on `get-session`. That defeats key-based identity.
3. **Trusting author timestamps (§8).**
   - Classic orders LWW, fww *and the permission timeline* by the author-chosen `madeAt`.
   - Clock offset is opt-in.
   - Equal `madeAt` values across sessions compare as 0, so the result depends on processing order (`C/coValueCore/coValueCore.ts:1842-1855`).
   - Jazz 2's `updatedAt` override also feeds the HLC (bounded by the 30 s skew check).
4. **Merging only at the authority (§8).** Jazz 2 clients show whole-row LWW until Core's merge version comes back. A peer-to-peer engine needs the same deterministic merge on every peer.
5. **Hard errors that close the socket and reconnect into the same failure (§7.6).** A `ConflictingCommitUnit` or a provenance mismatch should become a terminal fate, or quarantine the entry. It should not be a `Backpressure/Later` loop.
6. **Requiring the row to be loaded locally before a partial update (§6).** It fails offline for rows the client never subscribed to.
7. **Plain `==` comparison of backend and admin secrets (§3).** Use a constant-time compare.
8. **Process-local subscription cursors (§9).** Every restart re-downloads full snapshots.

### Open questions

1. **Signed writes plus authority fates (§7 and §9).** Can Classic-style per-session signatures (relay-verifiable) be combined with Jazz 2-style authority fates? Should the fate itself be signed by the authority so that a peer or BLE relay can forward a verifiable "Rejected/Accepted + GlobalTime" to the author while the authority is unreachable? Neither generation signs fates.
2. **Relay authorization proofs (§7 B7).** What exactly does `prove_terminal_commit_authorization` prove for a relayed write under a delegated session? I could not trace the proof format beyond its call site (`L/db/src/db/peer_connection.rs:389-401`). It is relevant to multi-hop relays.
3. **Exposing retained rejected payloads (§7.5).** Jazz 2 keeps the rejected payload "for application-level retry derivation", but exposes no TS API for it. What should the app-facing retry or rebase surface be?
4. **Offline permissions (§4).** Jazz 2's RLS is evaluated only at Core, and `can*` advice needs the authority. How much policy should run on peers to give offline UX hints, without becoming a second enforcement point?
5. **Text and lists (§8).** Jazz 2 has no list or text CRDT; concurrent text edits are whole-column LWW. Classic has RGA lists and grapheme text. Which semantics does a peer-to-peer engine with an authority need for text: an authority-rebased CRDT, or LWW with an authority check?
6. **Uniqueness (§5).** Neither generation has convergent unique constraints. Jazz 2's Better Auth adapter emulates them with an exclusive transaction plus retries (`jt/better-auth-adapter/index.ts:337-379`). Is "exclusive transaction at the authority" the right building block for uniqueness?
