# Engine dossier: Ditto (JS SDK 5.1.0)

| | |
| --- | --- |
| Engine | Ditto ("Edge Sync"): small peers (SDK) plus Big Peer / "Ditto Server" (cloud, internal codename `hydra`) |
| Repo URL | n/a. The core is closed-source Rust. The evidence comes from the npm package `@dittolive/ditto` (https://www.npmjs.com/package/@dittolive/ditto). |
| Commit SHA | n/a. The tarball has no git metadata. `dittolive-ditto-5.1.0.tgz` sha256 = `bae4f137f76d6b528b0ed46883283b3e0c1d2b755442367df1a496f4bd906c3c`. The build path inside the binaries is `/Users/ci/actions-runner/v2.336.0/_work/ditto/ditto`. |
| Clone path (clone root) | `/tmp/ditto-5.1.0/package`. Every `path:line` below is relative to it. |
| Main package version | `5.1.0` (`package.json:3`, `README.md:6`, `node/ditto.cjs.js:1267`) |
| Secondary | typedoc mirror at `research/ditto-js-sdk-5.1.0/` (repo-relative). Background: `research/ditto-comparison.md`. |

**How to read the evidence.**

There are four grades of evidence, from strongest to weakest:

1. **Code.**
   - `types/ditto.d.ts` is the public TypeScript surface (3245 lines, read in full).
   - `node/ditto.cjs.js` is the hand-written JS glue over the native addon. It is readable, 7138 lines.
   - `web/ditto.es6.js` and `react-native/ditto.es6.js` are minified single-line builds, cited as `:1` with a quoted fragment.
   - `react-native/android/dittoffi/src/dittoffi.h` is the `safer_ffi`-generated C header of the Rust core, 6231 lines. It is the closest thing to core source.
   - `react-native/cpp/include/*.h` are the JSI bindings.
2. **Binary strings.**
   - Cited as `node/ditto.darwin-arm64.node@<byte offset>`. Reproduce with `LC_ALL=C grep -boaF '<string>' node/ditto.darwin-arm64.node`.
   - These are compiled log, error and enum strings from the closed Rust core. They show that a check or concept **exists**, but not exactly where it sits in the control flow.
   - The same goes for `web/ditto.wasm@<offset>`.
3. **UNVERIFIED-from-docs (URL).** A claim taken from docs.ditto.live and not found in code.
4. **UNVERIFIED.** A claim found nowhere in the code or the docs.

---

## 1. Topology and roles

**The shape is a mesh of full-replica-capable peers plus an optional cloud peer. There is no single authority for writes.**

- **Two connect modes are the whole topology switch.**
  - `type DittoConfigConnect = DittoConfigConnectServer | DittoConfigConnectSmallPeersOnly` (`types/ditto.d.ts:584`).
  - `{ mode: 'server', url }` reads "Connects this Ditto instance to a Big Peer at the specified URL" (`types/ditto.d.ts:585-601`). The URL is "The WebSocket URL of the Big Peer" (`types/ditto.d.ts:599`).
  - `{ mode: 'smallPeersOnly', privateKey? }` reads "Restricts connectivity to small peers only, optionally using a shared secret" (`types/ditto.d.ts:602-619`).
  - On the wire to core this becomes `{ type: 'server', url }` or `{ type: 'small_peers_only', private_key }` (`node/ditto.cjs.js:4011-4040`, `types/ditto.d.ts:133-146`).
- **Every SDK instance is a "small peer" with its own local store.**
  - What it holds is governed by its `SyncSubscription`s (§5), not by a server-assigned shape.
  - `ditto_make` "creates the Tokio runtime and starts internal threads" (`react-native/android/dittoffi/src/dittoffi.h:2185-2193`). Each SDK process embeds the whole Rust engine.
- **The Big Peer** is the cloud cluster. It is a peer for replication purposes, and it additionally:
  - is the **identity service / certificate authority**. It runs the `/_ditto/auth/challenge` and `/_ditto/auth/login` endpoints (`node/ditto.darwin-arm64.node@50237912`; strings "_ditto/auth/challenge", "_ditto/auth/login") and issues X.509 and JWT credentials (§3).
  - is marked in the certificate chain. Permissions certificates carry an `is_big_peer` flag (`node/ditto.darwin-arm64.node@51296791`). Core refuses to let a child certificate claim Big Peer status that its parent lacks: "Found a certificate attempting to grant Big Peer permissions without the parent having them; overriding it to not be a Big Peer" (`node/ditto.darwin-arm64.node@51303232`).
  - hosts the HTTP API, CDC and the MongoDB connector (§7). **UNVERIFIED-from-docs** https://docs.ditto.live/cloud/cdc, https://docs.ditto.live/cloud/mongodb-connector
  - The build manifest string lists Big Peer crates under `hydra_*`: `hydra_auth`, `hydra_cdc`, `hydra_kafka`, `hydra_mongo_connector`, `hydra_webhook_dispatcher`, `hydra_store` (`node/ditto.darwin-arm64.node@51492240` and `@51492528`). These are crate names only, not evidence of linked code.
- **Who is authoritative.**
  - *For identity and permissions:* the Big Peer, through signed certificates. In `smallPeersOnly` mode nobody is; trust is possession of the shared key (§3).
  - *For data:* nobody. Every peer merges CRDT state (§8).
  - There is no server-side business logic in the sync path. The only gate is the permission check every receiver applies (§4, §7).
- **A small peer can act as a hub.**
  - `TransportConfigListenTCP` (`types/ditto.d.ts:2122-2129`) and `TransportConfigListenHTTP { websocketSync, tlsKeyPath, tlsCertificatePath }` (`types/ditto.d.ts:2134-2147`) let a Node process accept inbound TCP and WebSocket sync.
  - The docs warn: "Incorrect use of listen can result in insecure configurations" (`types/ditto.d.ts:2270-2272`).
  - A "local server backend" for auth exists in core: `dittoffi_authentication_register_local_server_backend(ditto, ctx, ..., auth_cb, refresh_cb)` (`react-native/android/dittoffi/src/dittoffi.h:3222-3229`, with `auth_server_auth_submit_with_success/error` at `:112-166`). It is **not exposed in JS**: zero references in `node/ditto.cjs.js`, `web/ditto.es6.js` or `react-native/ditto.es6.js`.
- **Multi-hop.**
  - The presence graph contains peers "known by the local peer (either directly or via other remote peers)" (`types/ditto.d.ts:1708-1725`).
  - Core has `presence_multihop_broadcaster` and `presence_multihop_update_ttl` (`node/ditto.darwin-arm64.node@49982323`).
  - Data relays through intermediate peers only when the intermediary may write the data (§4).
- **Sync groups are partitioning, not isolation.** `global.syncGroup` partitions automatic P2P discovery: "This is an optimization, not a security control" (`types/ditto.d.ts:2208-2225`).
- **Processes per platform.**
  - **Node:** a native N-API addon, `node/ditto.<platform>.node`, loaded by `node/ditto.cjs.js`.
  - **Browser:** WASM (`web/ditto.wasm`) using WebSocket only (`types/ditto.d.ts:1977-1979`, `:2274-2275`).
  - **React Native:** a JSI C++ module (`react-native/cpp/include/main.h`) over the same FFI.
  - **Edge Server:** a standalone Ditto peer binary. **UNVERIFIED-from-docs** https://docs.ditto.live/edge-server/configuration/reference/http-server-resource

## 2. Data model and schema

- **Documents in named collections.**
  - Each document has an `_id`, which can be any JSON value, including a map for composite ids. **UNVERIFIED-from-docs** https://docs.ditto.live/sdk/latest/auth-and-authorization/data-authorization. Its example `_id.locationId == '...'` implies object ids.
  - The `Differ` identifies items by `_id`: "The identity of items is determined by their `_id` field" (`types/ditto.d.ts:2376`).
  - Core validates ids with `ditto_validate_document_id` (`react-native/android/dittoffi/src/dittoffi.h:2771`).
  - `_id` is immutable: "The document id `_id` cannot be modified" (`node/ditto.darwin-arm64.node`, DQL compiler errors near `@51464807`). Permissions are keyed on it (§4).
- **Id generation.** The caller supplies `_id`, as in `{_id: 'ford-black-123', ...}` (`playground.cjs:28-29`). When omitted, core generates one. **UNVERIFIED-from-docs.** The SDK has no id helper.
- **Value types.**
  - `DQLQueryArgumentValue = string | number | boolean | Uint8Array | null | Attachment | bigint | DQLQueryArgumentValue[] | {…}` (`types/ditto.d.ts:3037-3039`).
  - Non-finite floats throw `TypeError('Non-finite float values are not supported')` (`node/ditto.cjs.js:4488-4491`).
  - Integers at or above 2^53 materialize as `BigInt` (`types/ditto.d.ts:879-889`).
  - Data is stored and moved as CBOR (`QueryResultItem.cborData()`, `types/ditto.d.ts:919`).
- **CRDT types per field.**
  - JS-side enum: `DittoCRDTType { counter = 0, register = 1, attachment = 2, rga = 3, rwMap = 4 }` (`types/ditto.d.ts:124-130`, `node/ditto.cjs.js:357-365`).
  - The core enum adds `DITTO_CRDT_TYPE_ST_COUNTER = 5` and `DITTO_CRDT_TYPE_A_W_SET = 6` (`react-native/android/dittoffi/src/dittoffi.h:69-84`).
  - DQL names them `REGISTER` (LWW), `MAP` (add-wins), `COUNTER` (PN counter plus LWW `RESTART`), `PN_COUNTER` (legacy) and `ATTACHMENT`. **UNVERIFIED-from-docs** https://docs.ditto.live/dql/types-and-definitions
  - The DQL keyword table in core contains `PN_INCREMENT RESTART ATTACHMENT MAP COUNTER PN_COUNTER` (`node/ditto.darwin-arm64.node@51464807`).
- **"Schema" means collection definitions inside DQL statements, not a schema file.**
  - Example: `INSERT INTO my_collection (my_attachment ATTACHMENT) VALUES (:doc)` (`types/ditto.d.ts:1318-1321`).
  - Example: `SELECT * FROM COLLECTION cars WHERE my_attachment.id = :id` (`types/ditto.d.ts:1370-1372`).
  - A collection definition is needed only to type a field as non-default, such as ATTACHMENT or a register-typed object.
- **Strict mode.**
  - Core system parameters: `dql_strict_mode`, `dql_select_strict_mode` and `dql_object_default` (`node/ditto.darwin-arm64.node@50189093`).
  - Core's description: "This system parameter allows you to opt-in into non-strict mode in a gradual manner. This parameter has no effect if `DQL_STRICT_MODE` is set to `false`. Changing `DQL_OBJECT_DEFAULT` allows you to specify the default CRDT type to use for objects in `INSERT` and `UPDATE` statements. Valid options are 'REGISTER' (the default) and 'MAP'" (`node/ditto.darwin-arm64.node@52248443`).
  - **UNVERIFIED-from-docs** https://docs.ditto.live/dql/strict-mode:
    - `DQL_STRICT_MODE` defaults to `false` in SDK 5.x.
    - With strict mode off, nested objects are inferred as MAPs and merged per key.
    - With strict mode on, everything is a REGISTER unless a collection definition says otherwise.
    - Toggle with `ALTER SYSTEM SET DQL_STRICT_MODE = false`.
- **Schema evolution and migrations.** There are none.
  - No versioned schema exists, no migration hook and no per-document schema version. Docs recommend a "Schema Versioning" best practice instead of a feature. **UNVERIFIED-from-docs** https://docs.ditto.live/best-practices/schema-versioning
  - **New reader, old data:** the reader sees whatever CRDT values exist. Missing fields are absent, and DQL treats them as `MISSING`, a parser keyword (`node/ditto.darwin-arm64.node@51464807`).
  - **Old reader, new data:** unknown fields are carried and merged as CRDT state.
  - **Mixed strict modes:** "Data still syncs between peers with different strict mode settings, but it behaves differently." **UNVERIFIED-from-docs** https://docs.ditto.live/dql/strict-mode
  - **Protocol versioning, not schema versioning:**
    - `Peer.isCompatible?: boolean` and `Peer.dittoSdkVersion` exist (`types/ditto.d.ts:1698-1706`).
    - The replication messages are versioned `V4…/V5…` payloads (`node/ditto.darwin-arm64.node@49972602`).
    - Core can drop the legacy protocol with `ditto_disable_sync_with_v3` (`react-native/android/dittoffi/src/dittoffi.h:1428`).
  - **Storage migration v4 to v5:** an implicit `legacy_persistence_directory` fallback, "so that v4->v5 upgrades don't silently create a new empty database" (`node/ditto.cjs.js:3973-3978`).
- **Relationships.** There are none at the data-model level. DQL has `JOIN` (`node/ditto.darwin-arm64.node@52376895`, "Too many joins") but no foreign keys. Causal consistency spans documents and collections within a database (§8).

## 3. Identity and auth

**5.1.0 removed the identity types from JS.**

- `onlinePlayground`, `onlineWithAuthentication`, `offlinePlayground`, `sharedKey` and `manual` no longer exist in the JS surface. `grep -iE 'identity_config|onlinePlayground|sharedKey'` returns nothing in `node/ditto.cjs.js` or `web/ditto.es6.js`, and nothing in `research/ditto-js-sdk-5.1.0/`.
- They survive in core: `ditto_identity_config_make_manual`, `_offline_playground`, `_online_playground`, `_online_with_authentication` and `_shared_key` (`react-native/android/dittoffi/src/dittoffi.h:1838-1870`), consumed by legacy `ditto_make(working_dir, identity_config)` (`:2192-2194`).
- The core identity enum still reads `ServerOnlyIdentityConfig SharedKey OnlinePlayground OfflinePlayground` (`node/ditto.darwin-arm64.node@51322832`).
- The JS SDK opens through `dittoffi_ditto_open_throws(config_cbor, transport_config_mode, default_root_directory)` (`react-native/android/dittoffi/src/dittoffi.h:4371-4375`; called at `node/ditto.cjs.js:6284`).
- Probable mapping. **UNVERIFIED**, but it matches `requiresOfflineLicenseToken` at `node/ditto.cjs.js:3957-3959` and the "v5 replaces onlineWithAuthentication" docs note:

| Legacy identity | 5.1.0 shape |
| --- | --- |
| onlineWithAuthentication | `{ mode: 'server', url }` plus `ditto.auth.login(token, provider)` |
| onlinePlayground | `{ mode: 'server' }` plus `login(devToken, Authenticator.DEVELOPMENT_PROVIDER)` (`types/ditto.d.ts:488-495`; core calls it "a shared secret that SDKs use… (fka "online playground")" at `react-native/android/dittoffi/src/dittoffi.h:2986-2991`) |
| sharedKey | `{ mode: 'smallPeersOnly', privateKey }` |
| offlinePlayground | `{ mode: 'smallPeersOnly' }` |

**Server mode: what the client presents and who verifies.**

```ts
const config = new DittoConfig(databaseID, { mode: 'server', url: 'wss://…' })
const ditto = await Ditto.open(config)
await ditto.auth.setExpirationHandler(async (ditto, timeUntilExpiration) => {
  const { error, clientInfo } = await ditto.auth.login(await myToken(), 'my-provider')
})
ditto.sync.start()
```

- Signatures: `setExpirationHandler` (`types/ditto.d.ts:516`), `login(token: string, provider: string): Promise<LoginResult>` (`:540`), `ditto.sync.start()` (`:1990`).
- The docs show `{ type: 'server', url }` and `ditto.startSync()`. The shipped 5.1.0 code uses `mode` (`types/ditto.d.ts:598`) and `ditto.sync.start()` (`node/ditto.cjs.js:5972`). The docs have drifted. **UNVERIFIED-from-docs** https://docs.ditto.live/sdk/latest/auth-and-authorization/cloud-authentication
- **An expiration handler is mandatory.**
  - `sync.start()` throws `authentication/expiration-handler-missing` without one (`types/ditto.d.ts:465-469`, `:589-595`; FFI `AuthenticationExpirationHandlerMissing` at `react-native/android/dittoffi/src/dittoffi.h:4727-4729`).
  - Core calls it "when the authentication… has or is about to expire, or if authentication has not yet occurred", passing seconds-until-expiry (`types/ditto.d.ts:456-475`; FFI `expiring_cb(void*, uint32_t)` at `react-native/android/dittoffi/src/dittoffi.h:764-769`, and the newer observer at `:3200-3218`).
  - A failing handler is **logged and swallowed**: `Logger.error('The authentication handler set via ...setExpirationHandler() failed: ...')` (`node/ditto.cjs.js:2829-2836`).
  - A missing handler at expiry is also only logged (`node/ditto.cjs.js:2839-2843`).
- **`login` does not throw on auth failure.**
  - It returns `{ clientInfo, error }` (`types/ditto.d.ts:439-455`; `node/ditto.cjs.js:693-711`, comment: "returns the `clientInfo` string even when authentication has failed, so this function does not throw").
  - It throws only if Ditto is closed (`node/ditto.cjs.js:2697-2699`).
- **Handshake (core).** Core strings show:
  - GET `_ditto/auth/challenge`, sign it with the peer key, POST `_ditto/auth/login` (`node/ditto.darwin-arm64.node@50237912`).
  - The server checks the signature: "Peer key signature of challenge was not valid" (`@51351292`).
  - It issues an X.509 certificate: "Failed to issue X.509 certificate", "The client has insufficient permission for the requested certificate type" (`@51351474`).
  - Identity data fields: `site_id user_id permission user_info signed_identity_service_metadata subauthority` (near `@49975887`).
  - **UNVERIFIED-from-docs** https://docs.ditto.live/key-concepts/authentication-and-authorization: "downloads a challenge token from `/_ditto/auth/challenge`… uses their Peer Key to sign it"; "it will build and sign the required Ditto Credentials (including a JWT and an X.509 certificate)"; peers then use "either the JWT or the device certificate via MTLS".
- **Webhook contract.** **UNVERIFIED-from-docs** https://docs.ditto.live/sdk/latest/auth-and-authorization/cloud-authentication
  - Request: `POST { "databaseID", "version": "1", "provider", "token" }`. The legacy form is `{ appID, provider, token }`.
  - Response:
    ```json
    { "authenticated": true, "expirationSeconds": 28800, "userID": "123abc", "version": "1",
      "permissions": { "read":  { "everything": true, "queriesByCollection": {} },
                       "write": { "everything": true, "queriesByCollection": {} } },
      "clientInfo": {…}, "identityServiceMetadata": {…} }
    ```
  - The `Permission` object also takes `qlVersion` (0 = legacy, 1 = DQL) and `remoteQuery`. Core confirms the struct: `struct Permission with 4 elements` with fields `ql_version remote_query read write`, and `struct PermissionRules with 2 elements` with `everything queries_by_collection` (`node/ditto.darwin-arm64.node@49975887`).
  - Rejection is `{ "authenticated": false }`.
- **Token refresh.** Core persists JWT, key and certs, and re-prompts via the expiration handler near expiry. The X.509 refresh watcher appears as "auth_client_x509_refresh" (near `node/ditto.darwin-arm64.node@50237912`).
- **Status.**
  - `ditto.auth.status: { isAuthenticated, userID }` and `observeStatus(cb)` (`types/ditto.d.ts:425-435`, `:518-559`).
  - These are fed by `dittoffi_ditto_set_authentication_status_handler` (`node/ditto.cjs.js:2758-2772`).
  - `loginSupported` is true only in server mode (`node/ditto.cjs.js:2753`).
- **Logout.** "This will stop sync… remove any cached authentication credentials… does not remove any data" (`types/ditto.d.ts:541-553`). Implementation: `await dittoAuthClientLogout(); ditto.sync.stop(); cleanupFn?.(ditto)` (`node/ditto.cjs.js:2721-2732`).

**smallPeersOnly mode.**

- Requires an offline license: `ditto.setOfflineOnlyLicenseToken(token)` (`types/ditto.d.ts:2844-2853`). Otherwise `sync.start()` throws "Sync could not be started because Ditto has not yet been activated" (`node/ditto.cjs.js:5974-5977`).
- `privateKey` is the shared secret. When it is `null`, "no encryption is used in transit" (`types/ditto.d.ts:606-619`).
- Docs: "There is no central server verifying identities"; "no way to revoke a single device's access (short of changing the key for all devices)". **UNVERIFIED-from-docs** https://docs.ditto.live/key-concepts/authentication-and-authorization

**Device identity and keys.**

- Each peer has a key pair. `Peer.peerKey` is "equal to or derived from the cryptographic public key used to authenticate it" (`types/ditto.d.ts:1650-1657`). It is hex-encoded at the FFI (`react-native/android/dittoffi/src/dittoffi.h:3593-3599`).
- Core has a certificate **revocation cache** (`__revocation_cache`, "Revocation already exists in storage, skipping", `node/ditto.darwin-arm64.node@50152103`). There is no JS API for it.
- `deviceName` is cosmetic, truncated to 24 bytes (`types/ditto.d.ts:2719-2733`).

**Better Auth / Clerk.** There is no SDK integration. The only seam is the webhook, a server endpoint you write that verifies the third-party token and answers with the JSON above. The client passes the provider token verbatim:

```ts
await ditto.auth.login(session.token /* Clerk/Better Auth JWT */, 'clerk')  // provider = webhook name in portal
```

The webhook then verifies the JWT and returns `permissions` (illustrative; **UNVERIFIED** beyond the documented JSON).

## 4. Permissions

- **Where rules are declared.**
  - In the auth webhook response, per user, at login time (§3). In development mode everything is allowed.
  - For HTTP API keys, in the Portal: "Read Permissions and Write Permissions… you can only set permission queries on the _id field". **UNVERIFIED-from-docs** https://docs.ditto.live/cloud/http-api/auth-and-params
  - Nothing is declared in client code. The SDK has no permission API at all.
- **Language.**
  - Rules are `queriesByCollection: { [collection]: string[] }` of query predicates, plus `everything: boolean`, separately for `read` and `write`.
  - "Currently, you can only specify a permission query on the _id field of a document. Permissions on mutable properties are currently not supported." **UNVERIFIED-from-docs** https://docs.ditto.live/sdk/latest/auth-and-authorization/data-authorization
  - The docs contradict each other. That page says legacy syntax only; the cloud-authentication page says `"version": "1"` is "required for DQL query-based permissions". Core has `ql_version` in the Permission struct (`node/ditto.darwin-arm64.node@49975887`) and "Failed to compile permissions" (near `@51322832`).
  - Roles exist in core ("query permissions for roles", `node/ditto.darwin-arm64.node@50994654`; "InvalidRoles", "Couldn't parse roles", `@51303232` region) but are absent from the public docs found. **UNVERIFIED** as a usable feature.
- **Evaluation model.**
  - Rules are evaluated **per document**, by matching the document's `_id` against the rule queries.
  - They are carried as a **signed permissions certificate** chain. Core has `PermissionsCertificate { id, peer, is_big_peer, permissions, roles, parent, children, starts_at, expires_at }` (`node/ditto.darwin-arm64.node@51296791`). Child permissions are intersected with the parent's: "Failed to intersect permissions for certificate chain, ignoring the chain" (`@51303533`). Self-signed certificates are refused: "Self signed certificates cannot be added to the registry" (`@51302570`).
  - So permissions are **crypto-carried, then evaluated per document by each peer**, not rewritten into queries.
- **Enforcement points.** There are four, all in core.
  1. **Receiver checks the sender's write permission per diff.** "The received update contained diffs for which the remote did not have write permission - /received diff for doc (has write access? )" (`node/ditto.darwin-arm64.node@50084645`). This is the only write gate. It runs on whoever *receives*: the Big Peer or another small peer.
  2. **Sender filters by the receiver's read permission.**
     - Replication session metadata stores `local_permission_hash` and `remote_permission_hash` (`node/ditto.darwin-arm64.node@50004859`).
     - A change in permissions invalidates the outbound scan (`reason_permissions_change`, `@51225402`; scan-invalidation reasons `LocalSubscriptionChange RemoteEpochChange InvalidatedIdOverflow PermissionsChange ExcludedCollectionsChange SummaryClearing UpdateNacked`, `@50004657`).
     - Database-change wakeups are skipped when the receiver can't see the change: "Number database notification wakeups that were suppressed due to permission check" (`@51230854`).
     - Docs: data a device isn't allowed to access "will never be synced to their device". **UNVERIFIED-from-docs** data-authorization URL above.
  3. **Subscriptions require read permission.** "a peer cannot subscribe to a collection if it does not have read permission". **UNVERIFIED-from-docs** https://docs.ditto.live/sdk/latest/deployment/troubleshooting
  4. **Attachments have their own permission module.** `crates/ditto-peer/src/attachments/permissions.rs` appears in the binary's source-path table (`node/ditto.darwin-arm64.node`, strings dump). Its behaviour is **UNVERIFIED**.
- **What is not enforced.**
  - **Local writes are never permission-checked.** `store.execute` goes `tryExecStatement` → `dittoffi_try_exec_statement(ditto, statement, args_cbor)` (`node/ditto.cjs.js:408-414`, `react-native/android/dittoffi/src/dittoffi.h:6105-6108`).
  - The FFI error enum has no permission or authorization variant (`react-native/android/dittoffi/src/dittoffi.h:4702-4876`; only `IO_PERMISSION_DENIED` for files).
  - `ERROR_CODES` has none either (`types/ditto.d.ts:211-301`).
  - A peer can therefore write anything into its own replica (§7).
- **Read/write asymmetry and relaying.**
  - Write permission gates *relaying*: "Ditto peers are only able to synchronize data directly from a peer that has the authority to write that document"; "Peer B cannot forward that message from A to C… B does not have write permissions for userID=A".
  - "Ditto enforces that data which has to propagate peer-to-peer must have mutual write permissions."
  - Multi-hop sync between small peers therefore needs every hop to hold write permission for the forwarded documents.
  - (All three quotes: **UNVERIFIED-from-docs** https://docs.ditto.live/sdk/latest/auth-and-authorization/data-authorization.) The core string in point 1 is the mechanism.
- **Default.**
  - Server mode: whatever the webhook returns. `everything: false` with an empty map denies everything.
  - Development provider: allow all.
  - smallPeersOnly: no permission model. Everyone with the key reads and writes everything. **UNVERIFIED-from-docs**
- **Context variables.** There are none at evaluation time. Rules are static strings minted per user by your webhook, which can splice the `userID` in when it builds them. Nothing like `auth.uid` is evaluated live.
- **Building blocks.** None beyond per-collection query lists, plus `identityServiceMetadata`: signed by the server, visible to every peer (`types/ditto.d.ts:1568-1588`, `:1676-1680`).
- **Connection-level gate.** This is not data permission, but it is the only hook a small peer gets.
  - `ditto.presence.connectionRequestHandler = async (req) => 'allow' | 'deny'` (`types/ditto.d.ts:1508-1530`, `:1743-1770`).
  - The request exposes `peerKey`, `peerMetadata`, `identityServiceMetadata` and `connectionType` (`types/ditto.d.ts:1537-1599`; FFI getters at `react-native/android/dittoffi/src/dittoffi.h:3575-3607`).
  - The handler is asked once per transport: "Expect to receive separate connection requests for each network transport" (`types/ditto.d.ts:1590-1595`).
  - Timeout: "currently 10 seconds"; a slow or throwing handler means deny (`types/ditto.d.ts:1759-1762`).
  - The glue denies anything other than the exact strings `'allow'`/`'deny'` (`node/ditto.cjs.js:5496-5503`) and on throw (`node/ditto.cjs.js:5507-5509`).
  - A denied peer "may retry the connection request after a short delay" (`types/ditto.d.ts:1756-1757`).
- **Sync scopes are per-device routing, not security.**
  - `ALTER SYSTEM SET USER_COLLECTION_SYNC_SCOPES = { coll: "BigPeerOnly" | "SmallPeersOnly" | "LocalPeerOnly" | "AllPeers" }` (core param `user_collection_sync_scopes`, `node/ditto.darwin-arm64.node@50211350`).
  - Docs: "Sync scopes are defined on a per-device basis and not shared with other peers"; "not enforced for remote query requests"; the setting resets each Ditto initialization. **UNVERIFIED-from-docs** https://docs.ditto.live/sdk/latest/sync/sync-scopes
  - `__small_peer_info` uses `BigPeerOnly` by default (`react-native/android/dittoffi/src/dittoffi.h:2614-2639`).

## 5. Reads and lookups

- **Query API.** One verb for everything: DQL strings through `execute`.
  ```ts
  const result = await ditto.store.execute('SELECT * FROM cars WHERE _id = :id', { id: 'ford-black-123' })
  result.items[0]?.value
  ```
  - Sources: `playground.cjs:32-33`; signature `execute<T, U>(query: string, args?: U): Promise<QueryResult<T>>` (`types/ditto.d.ts:1119`, `:1285`).
  - `T` is "neither inferred from the `query` parameter nor validated against it" (`types/ditto.d.ts:1104-1106`). There is no static typing.
  - Reads are **local only**: it "only returns results from the local store without waiting for any sync subscriptions to have caught up" (`types/ditto.d.ts:1094-1099`).
  - Glue: `execute` encodes args to CBOR (`desugarJSObjectV2` turns `Attachment` into a typed token, `node/ditto.cjs.js:4462-4476`). It then calls the **synchronous** FFI behind `setTimeout(0)` (`performAsyncToWorkaroundNonAsyncFFIAPI = step`, `node/ditto.cjs.js:4787-4811`, used at `:5103`).
- **Lookup.** By `_id`: `WHERE _id = :id`, or core's `USE IDS` form (`EVICT … USE IDS LIST :ids`, `node/ditto.darwin-arm64.node@50189427` region). There is no unique-key concept other than `_id`.
- **Relations, ordering, pagination.**
  - The DQL dialect includes `JOIN`, `GROUP BY`/`HAVING`, `ORDER BY`, `LIMIT`/`OFFSET`, `UNNEST` and window keywords. Evidence: compiler errors "ORDER BY clause terms must depend only on group keys…", "Too many joins" (`node/ditto.darwin-arm64.node@52376895`), and the keyword table at `@51464807`.
  - Pagination is offset-based. There are no cursors.
- **Results.**
  - `QueryResult.items: QueryResultItem[]` (`types/ditto.d.ts:957-1001`).
  - Items are lazy cursors with `value` (materialize on access), `materialize()`/`dematerialize()`, `cborData()` and `jsonString()` (`types/ditto.d.ts:867-947`).
- **Live queries (`StoreObserver`).**
  ```ts
  const observer = ditto.store.registerObserver('SELECT * FROM cars WHERE color = :c', (result) => {…}, { c: 'black' })
  ```
  - Signatures: `types/ditto.d.ts:1247`, and `registerObserverWithSignalNext(query, (result, signalNext) => …)` at `:1284`.
  - Must be `SELECT`, else `query/unsupported` (`types/ditto.d.ts:1243-1245`).
  - **First delivery:** "The first invocation of `observationHandler` will always happen after this method has returned" (`types/ditto.d.ts:1261-1262`).
  - **Granularity:** the handler gets the **full current result set**, not a diff. Core fires "As soon as a transaction is committed that impacts the live query… This can be temporarily delayed… or if groups of transactions are coalesced into a single live query update" (`LIVE_QUERY_AVAILABILITY_ALWAYS`, `react-native/android/dittoffi/src/dittoffi.h:1971-1985`).
  - **Backpressure:** `WhenSignalled` mode calls the handler only after `signalNext()`. `registerObserver` is sugar that calls `signalNext()` in a `finally` (`node/ditto.cjs.js:5020-5028`). Callbacks are sequential, never overlapping (`react-native/android/dittoffi/src/dittoffi.h:5531-5538`).
  - **Diffing and identity:**
    - Opt-in via `new Differ().diff(items) → Diff { insertions, deletions, updates, moves: {from,to}[] }` (`types/ditto.d.ts:2337-2381`; `node/ditto.cjs.js:6777-6806`).
    - Identity is `_id`.
    - The first diff marks every item as an insertion (`types/ditto.d.ts:2373-2374`).
    - Core supports custom identity key paths (`dittoffi_differ_new_with_identity_key_paths_throws`, `react-native/android/dittoffi/src/dittoffi.h:4186`). JS only calls `dittoffi_differ_new` (`node/ditto.cjs.js:379-382`).
  - **Object identity is not preserved.** Each callback delivers new `QueryResultItem` objects.
  - **Lifetime:** the observer lives until `cancel()` or garbage collection. It supports `using` / `Symbol.dispose` (`types/ditto.d.ts:1074-1080`).
  - Observers see the **local store only**. What they show depends on which subscriptions pulled data in.
- **Partial replication (subscriptions).**
  ```ts
  const sub = ditto.sync.registerSubscription('SELECT * FROM cars WHERE color = :c', { c: 'black' })
  ```
  - Signature: `types/ditto.d.ts:2021`; FFI `dittoffi_sync_register_subscription_throws` "Until the subscription is cancelled, Ditto will continue to sync data matching the subscription's query from other peers" (`react-native/android/dittoffi/src/dittoffi.h:5681-5691`). Must be `SELECT` (`types/ditto.d.ts:2002-2005`).
  - **Store and sync are fully separate.** `execute` and `registerObserver` never cause network fetches. `registerSubscription` never delivers results.
  - Subscriptions are "broadcast… to all connected peers" and matched by any peer holding matching data. **UNVERIFIED-from-docs** https://docs.ditto.live/key-concepts/syncing-data
  - Core tracks "Id-sub" subscriptions by document id (`received Id-sub for doc`, `node/ditto.darwin-arm64.node@50085173`) and an "everything" subscription (`SwitchingAwayFromEverythingSubscription`, `@50132524`).
  - It is a subset replica, not a full one, unless you subscribe to everything.
- **Remote query.**
  - Core can run read-only DQL **on another peer**: `remote-query-read`; "statement is not SELECT or SHOW and therefore not allowed for remote execution; set dql_enable_remote_full_syntax=true" (`node/ditto.darwin-arm64.node@50189350`, `@50189427`).
  - It is gated by the `remoteQuery` permission (§3) and not exposed in JS.
- **System virtual collections.**
  - `system:transport_connections`, `system:transports_info` and `system:request_history` appear in core (`node/ditto.darwin-arm64.node@49967367`).
  - `system:data_sync_info` (per-peer `synced_up_to_local_commit_id`) is **UNVERIFIED-from-docs** https://docs.ditto.live/sdk/latest/sync/monitoring-sync-status. The field name `synced_up_to_local_commit_id` is in core (`node/ditto.darwin-arm64.node@50295469`).

## 6. Writes

- **API.** The same `execute` used for reads.
  ```ts
  await ditto.store.execute('INSERT INTO cars DOCUMENTS (:doc) ON ID CONFLICT DO UPDATE', { doc: fordBlack })
  await ditto.store.execute('DELETE FROM cars WHERE _id = :id', { id: 'ford-black-123' })
  ```
  - Sources: `playground.cjs:29`, `:36`; `index.html:26`.
  - DML statement kinds in core: `EXPLAIN SELECT INSERT UPDATE EVICT DELETE TOMBSTONE ALTER SHOW CREATE_INDEX DROP_INDEX ADVISE EXECUTE_FUNCTION` (`node/ditto.darwin-arm64.node@51416830`).
  - `ON ID CONFLICT` strategies, from keywords `FAIL`, `NOTHING`, `UPDATE`, `UPDATE_LOCAL_DIFF` (`node/ditto.darwin-arm64.node@51464807`) and "Invalid ON ID CONFLICT strategy" (DQL compiler errors): `FAIL` (default), `DO NOTHING`, `DO UPDATE`, `DO UPDATE_LOCAL_DIFF`. The last writes only fields that differ, to avoid needless LWW bumps. The exact semantics are **UNVERIFIED-from-docs**.
  - Counters use `UPDATE t APPLY f PN_INCREMENT BY 1.0 …` (legacy) or `INCREMENT BY / RESTART WITH` (COUNTER). **UNVERIFIED-from-docs** https://docs.ditto.live/dql/types-and-definitions
  - `EVICT FROM c WHERE …` removes data locally only (§9, §10).
- **Optimistic application.** There is no optimistic layer because there is no server round trip. The write **commits to the local store**, and that local store is the source of truth for this replica. Observers fire after commit (§5).
- **Return value.** `Promise<QueryResult>`. For mutations:
  - `mutatedDocumentIDsV2(): any[]`: "IDs of documents that were mutated _locally_" (`types/ditto.d.ts:971-985`; glue `node/ditto.cjs.js:4851-4855`).
  - `commitID: bigint | null`: "uniquely identifies the commit in which this change was accepted into the _local_ store… can be used to track whether a local change has been synced to other peers" (`types/ditto.d.ts:986-998`).
  - Quirk: the v1 `mutatedDocumentIDs()` declaration was swallowed by an unterminated doc comment. `types/ditto.d.ts:962-971` opens `/**` twice, and only `mutatedDocumentIDsV2` survives (same in `node/ditto.cjs.js:4828-4851`).
  - There is **no handle, receipt or acknowledgement promise** for remote delivery.
- **Transactions.**
  ```ts
  await ditto.store.transaction(async (tx) => {
    await tx.execute('UPDATE …')
    return 'commit'            // or 'rollback', or any value (then: commit unless thrown)
  }, { isReadOnly: false, hint: 'checkout' })
  ```
  - Signature: `transaction<T>(scope: (transaction: Transaction) => Promise<T>, options?: TransactionOptions): Promise<T>` (`types/ditto.d.ts:1501`).
  - `TransactionOptions = { isReadOnly?: boolean; hint?: string }` (`types/ditto.d.ts:1174-1184`).
  - `TransactionCompletionAction = 'commit' | 'rollback'` (`types/ditto.d.ts:1146`).
  - `TransactionInfo { id, hint?, isReadOnly }` (`types/ditto.d.ts:1126-1141`).
  - **Glue semantics** (`node/ditto.cjs.js:5395-5420`):
    - begin;
    - run `scope`;
    - on throw, `complete('rollback')` and rethrow;
    - on a returned `'commit'`/`'rollback'`, apply it;
    - otherwise `complete('commit')` and return the value.
    - Errors caught *inside* the scope do not roll back (`types/ditto.d.ts:1442-1446`).
  - **Concurrency:** "only one read-write transaction can be executed at any given time. Any other read-write transaction started concurrently will wait"; read-only transactions run concurrently (`types/ditto.d.ts:1430-1440`).
  - **Deadlocks:** "Calling `ditto.store.execute()` or creating a nested transaction within a transaction may lead to a deadlock" (`types/ditto.d.ts:1451-1452`). Core runs a `write_txn_deadlock_detector` and logs "Write txn pending" (`node/ditto.darwin-arm64.node@50059233`). On Node, deadlock detection can *terminate the process* when async callbacks stall (`types/ditto.d.ts:2800-2816`).
  - A mutating statement in a read-only transaction throws `store/transaction-read-only` (`types/ditto.d.ts:248-249`, `:1494-1495`).
  - **Mesh atomicity:** "transaction atomicity and causal consistency is ensured by the replication process" only when peers share subscriptions. Partial subscribers "receive only the subscribed subset", and "Transaction atomicity may be temporarily compromised". **UNVERIFIED-from-docs** https://docs.ditto.live/sdk/latest/crud/transactions
- **Batching.** Use multi-document `INSERT … DOCUMENTS (:a), (:b)` or a transaction. Each standalone mutating `execute` is its own transaction. **UNVERIFIED-from-docs** (transactions page: "each mutating DQL statement is run in its own transaction").
- **JS-only hazard.** Un-awaited store operations raise `JsFloatingStoreOperation` → `internal` "an outstanding store operation was not awaited" (`node/ditto.cjs.js:1479-1482`; `react-native/android/dittoffi/src/dittoffi.h:4782-4784`).

## 7. Backend ingest, rejection and rollback

**Summary.** Ditto has no write-ingest endpoint, no server-side validation of individual writes beyond the permission check, and no rejection signal to the author.

- A write that violates permissions is **committed locally and then silently not accepted by any receiver**.
- The author's promise has already resolved. There is no callback, no error code and no rollback.
- The divergent document stays on the author's device indefinitely.

The evidence follows.

### 7.1 How a "server" receives a write

- **Transport.** The Big Peer receives small-peer writes through the **same document-replication protocol** used peer to peer, over the WebSocket (or TCP) connection configured by `connect.url` or `TransportConfig.connect.websocketURLs` (`types/ditto.d.ts:596-601`, `:2185-2194`).
- **No RPC.** There is no per-write RPC, endpoint or mutation frame.
- **What the frames are.** Replication is session-based. Core message enums are `V5MessageAck`, `NackUpdate`, `UpdateCanceled`, `Reset`, `Disable`, `Progress`, with payload structs `V5AckPayload`, `V5NackPayload`, `V5ResetPayload`, `V5UpdatePayload`, `V5DisablePayload` (`node/ditto.darwin-arm64.node@49972602`).
- **What a "write" becomes.** Rows in an *update file* containing per-document **diffs**, each relative to a reference summary (version vector).
  - Core: "The received update contained a diff with a reference summary that does not causally descend the document summary" (`node/ditto.darwin-arm64.node@51215758`).
  - Docs: "Ditto calculates diffs on-demand from local state". **UNVERIFIED-from-docs** https://docs.ditto.live/key-concepts/syncing-data
- **Who it reaches.** The same frames go to any small peer or the Big Peer, whichever has a session open and a matching subscription.

### 7.2 Validation order

This is reconstructed from core strings. The exact ordering is **UNVERIFIED**.

1. **Connection admission.**
   - TLS/mTLS with the Ditto-issued certificate chain, or the shared key. The revocation cache is consulted (`node/ditto.darwin-arm64.node@50152103`).
   - On small peers, the user `connectionRequestHandler` runs per transport (§4).
   - Core has a `DittoConnectionRejectionReason` type (`node/ditto.darwin-arm64.node@50163389`) that is not surfaced to JS.
2. **Session state checks.**
   - Epochs, subscription hash and permission hash. Reset reasons include "remote epoch has changed", "received update was based on an invalid assumption of the local epoch" (`node/ditto.darwin-arm64.node@50084645` region).
   - Mismatches cause a **NACK/reset**, which is a resend, not a rejection: "Outdated assumptions about session state detected when processing update - initiating NACK" (`@50044295`).
3. **Update-file integrity.**
   - "Bad update file detected when processing update - initiating NACK" (`node/ditto.darwin-arm64.node@50044227`).
   - Session error kinds: `DataVerificationFailure TransactionalInconsistency SwitchingAwayFromEverythingSubscription MonotonicOverflow IrrecoverableSession BadUpdateFileOnAck NackNotAllowed LostUpdateFileOnAck SendingUpdateCanceled DirectiveNotSupported MalformedMetadata MetadataCorrupt UnsatisfiableQuery HardDatabaseLimitExceeded UncompilableSubscription UnsupportedSubscription IdFilterCapacityExceeded TransactionTooLarge` (`node/ditto.darwin-arm64.node@50132524`).
   - These are **session-level** failures that reset or disable replication with the remote. They are not per-write verdicts.
4. **Per-diff causality.** "…does not causally descend the document summary" (`node/ditto.darwin-arm64.node@51215758`). Also "Discontinuity in session messaging… could be caused by multiple peers using the same identifier" (`@51215588`).
5. **Per-diff write permission.** This is the only authorization step on ingest: "The received update contained diffs for which the remote did not have write permission - /received diff for doc (has write access? )" (`node/ditto.darwin-arm64.node@50084645`). The message is a log or diagnostic line. Its wording, "contained diffs for which…", describes discarding the offending diffs while processing the rest. It does not describe failing the session. **UNVERIFIED** beyond the string.
6. **CRDT validity.** Core CRDT errors include `InvalidActorIdForUpdate`, `InvalidCrdtType`, `InvalidRegisterValue`, `LargeDoc`, `TLVChecksumFailure`, `UnsupportedDiffTargetVersion` (`node/ditto.darwin-arm64.node@50131951`).
7. **Integrate and commit, then ack.** "integrate-commit", "integrate acknowledgement of sending update" (`node/ditto.darwin-arm64.node@50044227` region). The ack covers the update file (transport-level progress), not each write.

### 7.3 Can it reject? What triggers it?

- **Permission.** Yes, by **silent non-acceptance** of the diff: point 5 above.
  - Docs: "If a client tries to synchronize a document it isn't authorized for, the document will not be synchronized." **UNVERIFIED-from-docs** https://docs.ditto.live/key-concepts/authentication-and-authorization
  - The Big Peer applies the same rule. The data-authorization docs' A→B→C example applies the same rule to small peers. **UNVERIFIED-from-docs** https://docs.ditto.live/sdk/latest/auth-and-authorization/data-authorization
- **Business rules or schema.** No.
  - No hook exists on the Big Peer or a small peer that sees an incoming write before it merges. Neither the FFI (`react-native/android/dittoffi/src/dittoffi.h`, 353 functions) nor the JS surface has any validate-on-ingest callback.
  - Strict-mode type mismatches are caught **at the author's `execute`** as `query/*` errors, not on ingest.
- **Malformed or replayed data.** Yes, at session level (NACK, reset, disable; points 2, 3, 6). These are protocol-health events, invisible to app code apart from logs.
- **Size limits.** `HardDatabaseLimitExceeded`, `TransactionTooLarge` and `LargeDoc` exist as replication or CRDT errors (`node/ditto.darwin-arm64.node@50132524`, `@50131951`). Whether they drop a single document or reset the session is **UNVERIFIED**.

### 7.4 What the author sees

- **Nothing.**
  - `store.execute` resolves when the **local** commit succeeds (`types/ditto.d.ts:1108-1109`; `QueryResult.commitID` is "accepted into the _local_ store", `:986-998`).
  - The complete error vocabulary (`ERROR_CODES`, `types/ditto.d.ts:211-301`; FFI `dittoffi_error_code`, `react-native/android/dittoffi/src/dittoffi.h:4702-4876`) has **no** code for "remote refused", "permission denied" or "write rejected".
  - No observer, event or callback reports per-write sync outcome: `Sync` has only `start/stop/isActive/subscriptions/registerSubscription`, `types/ditto.d.ts:1953-2026`.
- **The only signal is indirect, and it is lossy.**
  - Compare `result.commitID` with a peer's `system:data_sync_info.documents.synced_up_to_local_commit_id`. **UNVERIFIED-from-docs** https://docs.ditto.live/sdk/latest/sync/monitoring-sync-status
  - Because the receiver acks the *update file* and drops only the unauthorized diffs (point 5), this watermark **probably advances past a refused write**. "Synced to Ditto Server" would then not mean "accepted". **UNVERIFIED.** This is the key open question for anyone relying on it.
- **Debug logs.**
  - Debug logs print the local and remote `PermissionRules`. **UNVERIFIED-from-docs** https://docs.ditto.live/sdk/latest/deployment/troubleshooting
  - The receiver logs the "did not have write permission" line, but on the *receiver's* device or server, not the author's.

### 7.5 How the client rolls back or rebases

- It **doesn't.** There is no optimistic or confirmed split, no server state to rebase onto, and no correction message. The author's replica keeps the write and its observers keep showing it.
- The document converges only if an authorized peer later writes the same document and that write reaches the author, or if the app runs `EVICT`. The second is a **local** removal: "Evicting a document doesn't delete it from the system". **UNVERIFIED-from-docs** https://docs.ditto.live/dql/evict
- `Transaction` rollback (`types/ditto.d.ts:1146`) is purely local, before commit.

### 7.6 What happens to the client's "queue"

- There is **no outbound queue**. Replication is state-based: diffs are computed on demand from current state against what the remote is believed to have (§9).
- A refused diff does **not block** other documents. Diffs are per document and the update file is otherwise integrated.
- Whether the refused document is **re-offered on every session**, because the receiver's summary never includes it, or is remembered as refused, is **UNVERIFIED**. No "refused" bookkeeping string was found. Expect repeated re-sends and repeated receiver-side log lines.

### 7.7 Idempotency and dedup

- **Inherent.** Applying the same CRDT diff twice is a no-op (state-based CRDT merge on version vectors, §8).
- **No mutation or request IDs** exist at the API level.
  - `commitID` is a local, monotonically increasing commit counter (`types/ditto.d.ts:986-998`; FFI `dittoffi_query_result_commit_id`, `react-native/android/dittoffi/src/dittoffi.h:5202-5211`).
  - `TransactionInfo.id` is "A globally unique ID of the transaction" (`types/ditto.d.ts:1127-1128`) but only for local introspection.
- **Actor identity** is the site or peer id. Duplicate identities break sessions: "Discontinuity… multiple peers using the same identifier" (`node/ditto.darwin-arm64.node@51215588`). Restoring a device backup onto two devices is therefore dangerous. **UNVERIFIED** as to severity.

### 7.8 Writes made directly to the backend, bypassing devices

All three channels below are **UNVERIFIED-from-docs**.

- **HTTP API.**
  - `POST /api/v4/store/execute` (strict) or `/api/v5/store/execute` (non-strict), body `{ statement, args }`, `Authorization: Bearer <API key | JWT>`.
  - Response `{ queryType, items, mutatedDocumentIds, warnings, totalWarningsCount, transactionId?, error?: { description } }`.
  - Status codes 200/400/401/404/408/500/503. **403 is not documented.** Permission failures surface as 401: "ensure… it has sufficient permissions".
  - Optional header `X-DITTO-TXN-ID`: execute only once the Big Peer's transaction id is at least this value (read-your-writes across CDC).
  - Source: https://docs.ditto.live/cloud/http-api/api/post-storeexecute
  - This is the **only path where the author gets a synchronous verdict**. It is the Big Peer writing as itself, and the change then replicates to subscribed small peers like any other CRDT write (LWW against concurrent device writes).
  - API keys carry the same `_id`-only read/write permission queries. https://docs.ditto.live/cloud/http-api/auth-and-params
- **CDC.**
  - Events (Kafka preferred, webhooks supported) for every change "whenever a change successfully replicates to Ditto Server", from devices and from the HTTP API alike.
  - Payload: `{ txnId, type: 'documentChanged' | 'requeryRequired', collection, change: { method: 'upsert'|'remove'|'evict'|'snapshot', oldValue, newValue | value } }`.
  - Ordering is per document only. No history before the bridge was created. `requeryRequired` means refetch via the HTTP API with `X-DITTO-TXN-ID = txnId`.
  - Source: https://docs.ditto.live/cloud/cdc
- **MongoDB connector.** Bidirectional, managed, runs beside Ditto Server. It "performs conflict resolution between the two systems" and skips already-applied events by comparing MongoDB cluster time. https://docs.ditto.live/cloud/mongodb-connector
- **The only server-authority pattern available.** Server-side "rejection" can only be an **after-the-fact correction**:
  1. Your backend consumes CDC.
  2. It decides.
  3. It writes a compensating value or a status field via the HTTP API.
  4. That write races back to devices as a normal CRDT update.
  - Nothing stops the bad value from being visible on the author's device, or on any peer that accepted it because it held write permission, in the meantime.

## 8. Conflict resolution and merge

- **Granularity.** Per field (CRDT per value), assembled into documents.
  - **REGISTER**: LWW for the whole value, including whole objects in strict mode.
  - **MAP** (`rwMap`): add-wins, per key, recursive.
  - Sources: `types/ditto.d.ts:124-130`. "The REGISTER type adheres to the last-write-wins principle"; "The MAP type uses the add-wins approach". **UNVERIFIED-from-docs** https://docs.ditto.live/key-concepts/syncing-data
- **Clocks.**
  - Core uses hybrid logical clocks: "HybridLogical", "SummaryHybridLogicalMap" (`node/ditto.darwin-arm64.node@50210892`).
  - Per-document **version vectors** drive merge and delta computation ("comparing version vectors between peers"). **UNVERIFIED-from-docs**, same page.
  - The LWW tie-break (site or actor id) is **UNVERIFIED**.
- **Causal consistency.** "guaranteed by Ditto… across many documents and different collections, as long as they are within the same Ditto database ID". **UNVERIFIED-from-docs**, same page.
  - Core enforces "reference summary… causally descend[s] the document summary" on each diff (`node/ditto.darwin-arm64.node@51215758`).
  - Partial subscriptions weaken this (§6, transactions).
- **Counters.**
  - `counter` (PN) and `ST_COUNTER`, likely the new `COUNTER` with LWW `RESTART`, in `react-native/android/dittoffi/src/dittoffi.h:69-84`.
  - Legacy FFI `ditto_document_increment_counter(document, pointer, double amount)` (`react-native/android/dittoffi/src/dittoffi.h:1555-1558`).
- **Lists.**
  - Arrays are REGISTER values: whole-array LWW.
  - The old `RGA` type (`DittoCRDTType.rga = 3`, `types/ditto.d.ts:128`) is deprecated: core error `DQLUnsupportedForDeprecatedCRDT` (`node/ditto.darwin-arm64.node@50131951` region).
  - Docs recommend MAPs keyed by id instead of arrays. **UNVERIFIED-from-docs** https://docs.ditto.live/dql/types-and-definitions
  - `A_W_SET` exists in core (`react-native/android/dittoffi/src/dittoffi.h:83`) with no documented DQL surface. **UNVERIFIED.**
- **Text.** There is no collaborative text CRDT.
- **Attachments.** The token is an LWW value. The blob is immutable and content-addressed (§13).
- **Deletes.** Tombstones with TTL.
  - Core has `tombstone_ttl_hours`, `tombstone_ttl_enabled`, `tombstone_reap_batch_size`, and logs "Evicted ~ tombstones from … due to expired TTL" (`node/ditto.darwin-arm64.node@51241802`, `@50316161`).
  - Docs: 7 days on the edge, 30 on the cloud. A device offline longer than the TTL can **resurrect** deleted documents. **UNVERIFIED-from-docs** https://docs.ditto.live/sdk/latest/crud/delete
- **No server re-execution and no rebase.** Transactions merge as their resulting CRDT state.

## 9. Sync protocol

Everything in this section comes from the binary. Message semantics are **UNVERIFIED** beyond the strings.

- **Shape.** Per-peer-pair replication sessions (`ditto_sync_docs`).
  - Each side exchanges **subscriptions** (query set plus Id-subs), **summaries** (per-document version state) and **update files** of diffs.
  - The other side answers `Ack` (with `offset_acked`), `Nack` (with `NackInfo { reason }`), `Progress`, `Reset` or `Disable` (`node/ditto.darwin-arm64.node@49972602`, `@50004657`).
  - Mandatory update files may not be nacked: "A mandatory update file was nacked" is an error (`@51214457`).
- **Versions, cursors, checkpoints.**
  - Session metadata: `epoch`, `marker`, `sending_index/offset`, `receiving_index/offset`, `subscription_hash`, `local/remote_permission_hash`, and "session sync markers" (`node/ditto.darwin-arm64.node@50004859` region).
  - Epochs reset the session on reinstall or reset ("remote epoch has changed… clearing remote summaries", `@50084645` region).
- **Catch-up versus live.** There is no separate mode. A new session does a "Session Sync" ("received end marker for Session Sync") and then streams updates as local commits wake the replicator ("replication wakeups due to database events", `@51230854` region).
- **Set reconciliation (newer path).** A "diffcaster" with **RIBLT** (rateless invertible Bloom lookup tables) cells: "emitted RIBLT cell burst", "RIBLT decode complete with a non-empty difference", `diffcaster_max_inbound_riblt_cells`, plus "repair" requests (`node/ditto.darwin-arm64.node@50034792`, `@50034608`). It appears to support low-overhead reconciliation and relay, possibly over multicast (`ditto_multicast_sync::session`, `@50013847`). JS cannot create multicast links (`types/ditto.d.ts:1604-1611`).
- **Gaps and resumption.**
  - Sessions resume from persisted metadata: "resuming session", "inferred nack from canceled update when resuming session", `relaxed_sync_metadata_durability` (`@50044227` region).
  - Corrupted metadata is deleted and reinitialized: "Replication session metadata was reinitialized".
- **Compaction and GC.**
  - Tombstone reaper with TTL and batches (§8).
  - Per-peer replication metadata is GC'd for peers gone longer than the TTL. Docs mention `disable_replication_gc_on_evict` (core param `@50201194`).
- **Partial sync.** Driven entirely by the subscribed query set. Outbound scans are invalidated when subscriptions, permissions or excluded collections change (`@50004657`). Sync scopes add per-collection peer-class filtering (§4).
- **Encoding.** CBOR or rkyv TLV containers (`DittoCRDT6Rkyv`, `DittoDiff6Rkyv`, `@50163320`), versions `V4 V5 V6`. A `NoiseNNHandshakeHash` string appears (`@50163206`), suggesting a Noise handshake on some links. **UNVERIFIED.**

## 10. Storage

- **Node and React Native.** SQLite.
  - The `ditto_backend_sqlite3` crate (`node/ditto.darwin-arm64.node@50015984`); the SQLite library is linked ("SQLite format 3", `@52130296`).
  - Stored under a persistence directory (`types/ditto.d.ts:663-694`).
  - Default root: macOS `~/Library/Application Support/ditto`, Windows `~/AppData/Roaming/ditto`, Linux `~/.local/share/ditto` (`node/ditto.cjs.js:6220-6234`; `types/ditto.d.ts:2633-2666`).
  - Directory `ditto-{databaseID lowercased}` (`types/ditto.d.ts:675-677`).
- **Browser: in-memory only.**
  - "In browsers, this string acts as a namespace for the in-memory data store and does not correspond to a file system directory" (`types/ditto.d.ts:2746-2747`).
  - The WASM has `ditto-backend-in-memory` (`web/ditto.wasm@29498396`) and lacks the SQLite file header string that the Node build has.
  - No `indexedDB`, `OPFS` or `localStorage` reference exists in `web/ditto.es6.js`.
  - **A browser replica is lost on reload.**
- **Components on disk.** `FS_COMPONENT_STORE`, `_AUTH`, `_REPLICATION` and `_ATTACHMENT` (`react-native/android/dittoffi/src/dittoffi.h:1437-1462`). Disk-usage observation exists in core (`ditto_disk_usage`, `:1469`) but is not exposed in JS.
- **What is persisted.** **State, not a log**: CRDT documents plus replication metadata (summaries, session markers) plus an attachments blob store plus auth credentials. Docs: "calculates diffs on-demand from local state… Unlike operation-based systems that require maintaining per-peer queues". **UNVERIFIED-from-docs** https://docs.ditto.live/key-concepts/syncing-data
- **Encryption at rest.**
  - Exists in core (`ditto_change_passphrase`, `react-native/android/dittoffi/src/dittoffi.h:1004-1037`).
  - The JS SDK "currently does not support encrypted stores" (`types/ditto.d.ts:292-298`).
- **Locking.** One instance per directory: `store/persistence-directory-locked` (`types/ditto.d.ts:252-253`; FFI `LOCKED_DITTO_WORKING_DIRECTORY`, `react-native/android/dittoffi/src/dittoffi.h:4802-4806`).
- **Big Peer storage.** Proprietary. Crate names include `hydra_store` and `hydra_rocksdb_util` (build manifest, `node/ditto.darwin-arm64.node@51492240` region). **UNVERIFIED.**

## 11. Offline and durability

- **Offline is the default state.** Every read and write is local. `sync.stop()` keeps the store fully usable (`types/ditto.d.ts:1991-1999`).
- **Offline writes.**
  - They are persisted at commit on Node and React Native, and are replicated whenever a session to a subscribing, authorized peer exists.
  - No retry queue exists because none is needed (state-based).
  - Writes the author isn't allowed to make never leave (§7).
- **Restart recovery.**
  - The store and session metadata persist. Sessions resume (§9).
  - The auth credentials cache persists until `logout()` (`types/ditto.d.ts:541-553`).
  - `ALTER SYSTEM` settings such as sync scopes **do not persist** and must be reapplied before `sync.start()`. **UNVERIFIED-from-docs** https://docs.ditto.live/sdk/latest/sync/sync-scopes
- **Shutdown.**
  - `ditto.close()` stops sync, cancels observers and fetchers, then **awaits all pending operations** (`node/ditto.cjs.js:6628-6660`).
  - "When a Ditto instance goes out of scope, it will drive all pending transactions to completion" (`types/ditto.d.ts:1448-1449`).
- **Multi-tab and multi-process.**
  - Browser tabs share nothing: each has its own in-memory store and its own WebSocket session.
  - Node or React Native processes cannot share a directory (locked).
  - There is no leader election or cross-tab channel (no `BroadcastChannel`, `SharedWorker` or `navigator.locks` in `web/ditto.es6.js`).
- **Process lifetime (Node).** `sync.start()` and transport-condition observers keep the process alive (`types/ditto.d.ts:1984-1985`, `:2885-2887`; `KeepAlive`, `node/ditto.cjs.js:7-60`).

## 12. Transports

**`TransportConfig` shape** (`types/ditto.d.ts:2118-2330`; serialization `node/ditto.cjs.js:4068-4180`):

```ts
peerToPeer: {
  bluetoothLE: { isEnabled }, awdl: { isEnabled }, wifiAware: { isEnabled },
  lan: { isEnabled, isMdnsEnabled, isMulticastEnabled },
}
connect: { tcpServers: string[] /* "host:port" */, websocketURLs: string[] /* "wss://…" */, retryInterval: number /* ms, < 2^32-1 */ }
listen: {
  tcp:  { isEnabled, interfaceIP, port },
  http: { isEnabled, interfaceIP, port, websocketSync, tlsKeyPath?, tlsCertificatePath? },
}
global: { syncGroup: number /* u32 */, routingHint: number }
```

- **Defaults when constructing.**
  - `new TransportConfig()` disables everything (`types/ditto.d.ts:2255-2256`) except `lan.isMdnsEnabled/isMulticastEnabled = true`.
  - Other defaults: `retryInterval: 5000`, `listen.tcp = [::]:4040`, `listen.http = [::]:80` (`node/ditto.cjs.js:4218-4250`).
- **Defaults on a fresh `Ditto`.**
  - Core computes the default with `TransportConfigMode::PlatformDependent`, which JS passes (`node/ditto.cjs.js:6284`; `react-native/android/dittoffi/src/dittoffi.h:4275-4298`): "AWDL would default to enabled [only] on an Apple platform".
  - `setAvailablePeerToPeerEnabled` per build:
    - **Node:** BLE + LAN, AWDL only on macOS, **Wi-Fi Aware always false** (`node/ditto.cjs.js:4271-4280`).
    - **React Native:** `wifiAware.isEnabled = android && e`, `awdl.isEnabled = ios && e` (`react-native/ditto.es6.js:1`, fragment `setAvailablePeerToPeerEnabled(e){const t="android"===rnOnlyGetPlatform()…`).
    - **Web:** P2P all false (`web/ditto.es6.js:1`); "only the `connect.websocketURLs` part is considered" (`types/ditto.d.ts:2274-2275`).
- **Applying a config.**
  - `ditto.setTransportConfig(cfg)` / `ditto.updateTransportConfig(c => …)` (`types/ditto.d.ts:2854-2881`) go through `dittoffi_ditto_try_set_transport_config(…, should_validate = true)` (`node/ditto.cjs.js:948-952`).
  - An invalid config for the platform throws `validation/invalid-transport-config` (`types/ditto.d.ts:282-283`).
  - It may be changed at any time; sync only begins at `sync.start()`.
- **BLE.**
  - Central and peripheral, GATT and **L2CAP** callbacks (`ble_central_l2cap_data_available`, `ble_peripheral_l2cap_ready_to_send`, `ble_*_mtu_updated`, `react-native/android/dittoffi/src/dittoffi.h:279-415`).
  - Company ID 0 (`:22-31`). Warm GATT cache parameter (`:38-42`).
  - Docs: BLE 5 at about 1.8 Mbit/s; "a few concurrent connections". **UNVERIFIED-from-docs** https://docs.ditto.live/key-concepts/mesh-networking
- **Wi-Fi Aware (Android).**
  - Client and server callbacks (`react-native/android/dittoffi/src/dittoffi.h:691-698`, `:2820-2927`).
  - Background modes `BEST_EFFORT_ON | OFF_ON_BATTERY_ONLY | OFF` (`:89-102`).
  - Tunables: max data paths on older devices, error-count reset, Wi-Fi subsystem reset (`:44-60`).
  - Apple's Wi-Fi Aware (iOS 26) is **UNVERIFIED**. The SDK enables it on Android only.
- **AWDL (Apple).** Via Bonjour (mDNS) peer-to-peer. Core has permission-denied and Info.plist checks: `AWDL_USER_DENIED_PERMISSION_MESSAGE`, `MISSING_BONJOUR_INFO_PLIST_ENTRY_MESSAGE` (`node/ditto.darwin-arm64.node`, `ditto-discovery-mdns/src/platform/bonjour/mod.rs`). AWDL and Wi-Fi Aware don't interoperate. **UNVERIFIED-from-docs**, mesh-networking URL above.
- **LAN.** mDNS and/or UDP multicast discovery, then TCP (`TransportConfigLan`, `types/ditto.d.ts:2173-2180`).
- **WebSocket / TCP client.** Via `connect.*` and the server URL. Browsers use WebSocket only.
- **Listen.** TCP and HTTP/WebSocket servers on a small peer (§1).
- **Connection types reported.** `'P2PWiFi' | 'WebSocket' | 'AccessPoint' | 'Bluetooth' | 'Multicast'` (`types/ditto.d.ts:1604-1611`; FFI `:3562-3573`). `AccessPoint` is LAN.
- **Reconnect and backoff.**
  - `connect.retryInterval` is a fixed interval between failed attempts (`types/ditto.d.ts:2190-2193`). No exponential backoff is exposed.
  - Core gates radio usage: "Mesh chooser requesting connection", "Outbound BLE connect deferred by gate" (`node/ditto.darwin-arm64.node@50190876`).
- **Health.**
  - `ditto.observeTransportConditions((condition, source) => …)` (`types/ditto.d.ts:2882-2891`).
  - `TransportCondition = 'Unknown'|'OK'|'GenericFailure'|'AppInBackground'|'MDNSFailure'|'TCPListenFailure'|'NoBLECentralPermission'|'NoBLEPeripheralPermission'|'CannotEstablishConnection'|'BLEDisabled'|'NoBLEHardware'|'WiFiDisabled'|'TemporarilyUnavailable'` (`types/ditto.d.ts:2621`).
  - `ConditionSource = 'BLE'|'TCP'|'AWDL'|'MDNS'|'WiFiAware'` (`types/ditto.d.ts:2623`).
  - Mapping from core names happens in `node/ditto.cjs.js:5746-5811`.
- **Multiplexing ("rainbow connection").** Parallel transports, switching without duplicate data, fragmentation and reassembly. **UNVERIFIED-from-docs** https://docs.ditto.live/key-concepts/mesh-networking. Core has `ditto_multiplexer` and `ditto_fragment` crates (build manifest).
- **Routing hint.** Cloud data co-location, not partitioning (`types/ditto.d.ts:2226-2242`).
- **Data Streams (preview, core-only).**
  - Topic-addressed reliable or unreliable datagrams across the mesh: "Ditto Data Streams allow you to send datagrams across a Ditto mesh" (`react-native/android/dittoffi/src/dittoffi.h:4600-4667`).
  - Topics must match `^[a-zA-Z0-9_ ]{1,15}$` (`:3000-3023`). `Reliability { UNRELIABLE, RELIABLE }` (`:3025-3045`).
  - `dittoffi_endpoint_connect(…, timeout_ms, …)` (`:4679-4689`).
  - Not in JS.

## 13. Presence, ephemeral state and blobs/files

- **Presence graph.**
  - `ditto.presence.graph: PresenceGraph { localPeer: Peer; remotePeers: Peer[]; underlyingCBOR? }` (`types/ditto.d.ts:1713-1732`).
  - `Peer { peerKey, peerMetadata, identityServiceMetadata, deviceName, connections: Connection[], isConnectedToDittoServer, isCompatible?, os?, dittoSdkVersion? }` (`types/ditto.d.ts:1649-1707`).
  - `Connection { id /* "1<->2:Bluetooth" deterministic */, connectionType, peer1, peer2 }` (`types/ditto.d.ts:1613-1639`).
  - The glue rewrites legacy fields (`peerKeyString → peerKey`, `isConnectedToDittoCloud → isConnectedToDittoServer`) (`node/ditto.cjs.js:5657-5724`).
- **Observe.** `presence.observe(graph => …)` delivers the current graph **synchronously** at registration (`didChangeHandler(this.graph)`, `node/ditto.cjs.js:5625`), then on every change (`types/ditto.d.ts:1832-1840`).
- **Ephemeral state.**
  - The only app-level channel is **peer metadata**: `presence.setPeerMetadata(obj)`, at most 4 KB JSON (`types/ditto.d.ts:1788-1831`; `DITTOFFI_PRESENCE_PEER_METADATA_MAX_SIZE_IN_BYTES 4096`, `react-native/android/dittoffi/src/dittoffi.h:21`).
  - Peers can read it in the graph and in connection requests. It is "dynamic" and may be empty initially (`types/ditto.d.ts:1663-1668`).
  - There is no cursors-or-typing ephemeral API. Data Streams (§12) are core-only.
- **Identity-service metadata.** Set by the webhook, signed, gossiped. "available to all connected peers within the mesh". **UNVERIFIED-from-docs**, data-authorization URL.
- **Attachments (blobs).**
  - `const a = await ditto.store.newAttachment(pathOrBytes, { key: 'string' })`; metadata values must be strings (`node/ditto.cjs.js:4437-4446`).
  - Insert into a field typed `ATTACHMENT` (`types/ditto.d.ts:1286-1347`). Browsers can't use paths: `unsupported` (`types/ditto.d.ts:1344-1346`).
  - Tokens `{ id, len, metadata }` travel inside documents. The blob is **not fetched automatically**: "the attachment will not automatically be downloaded along with the document" (`types/ditto.d.ts:1352-1354`).
  - `const fetcher = ditto.store.fetchAttachment(token, ev => …)` returns an `AttachmentFetcher` that is `PromiseLike<Attachment|null>` (`types/ditto.d.ts:1402-1406`, `:799-850`).
  - Events: `{type:'Progress', totalBytes, downloadedBytes}`, `{type:'Completed', attachment}`, `{type:'Deleted'}`. There is at most one terminal event (`types/ditto.d.ts:749-797`).
  - In 5.1.0 a mid-fetch delete **rejects** with `store/attachment-not-found`, and `stop()` rejects with `store/failed-to-fetch-attachment` "Attachment fetch was canceled" (`node/ditto.cjs.js:4572-4584`). A delete before start falls back to the legacy behaviour of a `Deleted` event plus a resolved `null` (`node/ditto.cjs.js:4614-4618`).
  - `attachment.data(): Promise<Uint8Array>`, `copyToPath(path)` (`types/ditto.d.ts:2988-3007`).
  - Attachments "sync independently of documents". **UNVERIFIED-from-docs**, mesh-networking URL.
- **SmallPeerInfo (telemetry).**
  - `ditto.smallPeerInfo.isEnabled` (default `true`) and `.metadata`: JSON object under 128 KB, depth at most 64 (`types/ditto.d.ts:2028-2101`).
  - It is written periodically into the `__small_peer_info` system collection and synced to the Big Peer by default (scope `BigPeerOnly`, `react-native/android/dittoffi/src/dittoffi.h:2614-2639`).
  - Its purpose is the portal's device dashboard.

## 14. Errors, observability and devtools

- **`DittoError extends Error { code: ErrorCode }`** (`types/ditto.d.ts:327-359`; `node/ditto.cjs.js:1559-1619`). Constructing one with an unknown code throws `internal`.
- **`ErrorCode = keyof typeof ERROR_CODES`.** The full list (42), `types/ditto.d.ts:211-301`:
  - general: `internal`, `unknown`, `unsupported`
  - `authentication/failed-to-authenticate`, `authentication/expiration-handler-missing`
  - `io/already-exists`, `io/not-found`, `io/permission-denied`, `io/operation-failed`
  - `query/arguments-invalid`, `query/evaluation`, `query/execution`, `query/invalid`, `query/unsupported`, `query/parameter`
  - `store/backend`, `store/crdt`, `store/document-not-found`, `store/transaction-read-only`, `store/document-id`, `store/persistence-directory-locked`, `store/attachment-file-permission-denied`, `store/attachment-file-not-found`, `store/attachment-not-found`, `store/attachment-token-invalid`, `store/failed-to-create-attachment`, `store/failed-to-fetch-attachment`
  - `activation/license-token-verification-failed`, `activation/license-token-expired`, `activation/license-token-unsupported-future-version`, `activation/not-activated`, `activation/unnecessary`
  - `validation/depth-limit-exceeded`, `validation/invalid-cbor`, `validation/invalid-json`, `validation/invalid-transport-config`, `validation/invalid-ditto-config`, `validation/not-an-object`, `validation/not-json-compatible`, `validation/size-limit-exceeded`
  - `encryption/extraneous-passphrase-given`
  - `differ/identity-key-path-invalid`
  - **None concerns sync outcome, remote rejection or permissions** (§7).
- **Translation chain.**
  1. The core returns a `dittoffi_error_t` with `dittoffi_error_code`, 43 variants (`react-native/android/dittoffi/src/dittoffi.h:4702-4876`).
  2. The glue raises `DittoFFIError(code, message)` (`node/ditto.cjs.js:272-339`), stripping `<dql>`-style prefixes (`:262`, `:322`).
  3. `DEFAULT_STATUS_CODE_MAPPING` converts it to a `DittoError` (`node/ditto.cjs.js:1450-1534`).
  4. Collapses along the way:
     - `Transport → ['internal', 'Transport error.']` (`:1530`)
     - CBOR and base64 errors become `internal`
     - `JsFloatingStoreOperation` becomes `internal`
     - anything unmapped becomes `unknown` (`:1533`)
  5. Call-site overrides exist, for example attachment creation status `2 → store/attachment-file-not-found` (`node/ditto.cjs.js:5178-5182`).
- **Legacy numeric codes in core.** `DittoErrorCode` with `FAILED_TO_ACQUIRE_LOCK_FILE = 16777217`, passphrase codes and DQL codes (`react-native/android/dittoffi/src/dittoffi.h:965-1002`).
- **Logger.** All members are static (`types/ditto.d.ts:3060-3213`):
  - `enabled`, `minimumLogLevel: 'Error'|'Warning'|'Info'|'Debug'|'Verbose'`
  - `setCustomLogCallback(cb)`, which throws on React Native (`:3127-3130`)
  - `exportToFile(path)`, which writes gzip JSON lines and keeps a rolling buffer of 15 MB / 15 days at Debug level regardless of `enabled` (`:3132-3174`); not available in browsers
  - Logs are retrievable remotely through the portal device dashboard (`types/ditto.d.ts:3136-3141`).
- **Telemetry.**
  - `smallPeerInfo` (§13).
  - Core metrics names: `ditto.replication.update_integration.outcomes`, `…session_errors_recv/send`, `…db_notification_wakeups_suppressed` (`node/ditto.darwin-arm64.node@51230854` region).
  - `system:metrics` and `system:system_info` virtual collections. **UNVERIFIED-from-docs** https://docs.ditto.live/sdk/latest/sync/monitoring-sync-status
- **Other devtools.**
  - Panic reporter `dittoffi_ditto_set_panic_handler` (`react-native/android/dittoffi/src/dittoffi.h:4455-4468`). Not in JS.
  - Deadlock detection (`Ditto.disableDeadlockDetection()`, `types/ditto.d.ts:2800-2829`).
  - A core `debug_socket` subsystem (`node/ditto.darwin-arm64.node@50190876` region, `ditto-peer/src/subsystems/debug_socket.rs`). **UNVERIFIED** as user-facing.
  - Portal DQL editor and data browser. **UNVERIFIED-from-docs**

## 15. Testing

There are effectively none. The package ships no fakes, no in-process test server, no virtual transport and no clock control.

- What it does ship:
  - `getBridgeLoad(): { [bridgeName]: number }`: "Use this in testing to ensure that all objects are properly garbage collected" (`types/ditto.d.ts:3215-3225`; `node/ditto.cjs.js:7059-7075`).
  - `Ditto.disableDeadlockDetection()` for debuggers (`types/ditto.d.ts:2800-2816`).
  - `playground.cjs` and `index.html` (a REPL and a page, `package.json` scripts `play:web` / `play:node`).
- Test hooks that exist in core but are not exposed in JS:
  - `dittoffi_ditto_trigger_test_panic`, `dittoffi_alloc_tracking_start/stop` (`react-native/android/dittoffi/src/dittoffi.h:4479-4490`, `:3098-3117`)
  - `UnitTestIdentityConfig` (`node/ditto.darwin-arm64.node@51322832` region)
  - `ditto_transport_unittest`, `ditto_core_test`, `ditto_sync_test_utils` (build manifest crate names)
- The practical way to test multiple peers is several `Ditto` instances with distinct persistence directories, each with `listen.tcp` and `connect.tcpServers` pointed at each other, in `smallPeersOnly` mode with a license token. **UNVERIFIED** as an endorsed pattern.

## 16. Public API catalog

The package is `@dittolive/ditto` 5.1.0, a single package with no separate server package. There are three entry points: `main: node/ditto.cjs.js`, `browser: web/ditto.es6.js`, `react-native: react-native/ditto.es6.js`, all typed by `types/ditto.d.ts` (`package.json:32-36`). The export lists are at `types/ditto.d.ts:3243-3244`. Entries marked *(internal)* are exported but `@internal`. The backend has no npm surface; its HTTP API is listed last.

| package · export | signature (as declared) | purpose |
| --- | --- | --- |
| `Ditto` | `static open(config?: DittoConfig): Promise<Ditto>` (`types/ditto.d.ts:2692`); `static openSync(config?: DittoConfig): Ditto` (`:2718`) | create instance |
| `Ditto` | `readonly store: Store; sync: Sync; presence: Presence; auth: Authenticator; smallPeerInfo: SmallPeerInfo` (`:2753-2769`) | subsystems |
| `Ditto` | `get config(): Readonly<DittoConfig>`; `get deviceName()/set`; `get absolutePersistenceDirectory(): string`; `get isActivated(): boolean`; `get isClosed(): boolean` (`:2731-2791`) | state |
| `Ditto` | `setOfflineOnlyLicenseToken(licenseToken: string): void` (`:2853`) | activate smallPeersOnly |
| `Ditto` | `get transportConfig(): TransportConfig`; `setTransportConfig(t: TransportConfig): void`; `updateTransportConfig(update: (t) => void): Ditto` (`:2865-2881`) | transports |
| `Ditto` | `observeTransportConditions(callback: (condition: TransportCondition, source: ConditionSource) => void): Observer` (`:2891`) | radio health |
| `Ditto` | `close(): Promise<void>` (`:2898`) | shutdown |
| `Ditto` | `static VERSION`, `static DEFAULT_ROOT_DIRECTORY`, `static disableDeadlockDetection()`, `static hasDeadlockDetection()`, `static isEnvironmentSupported()` (`:2631-2843`) | statics |
| `DittoConfig` | `constructor(id: string, connect: DittoConfigConnect, persistenceDirectory?: string)`; `static get default`; `static get DEFAULT_DATABASE_ID`; `databaseID; connect; persistenceDirectory?`; `freeze()`, `copy()`, `isFrozen` (`:627-741`) | config |
| type `DittoConfigConnect` | `DittoConfigConnectServer { mode: 'server'; url: string } \| DittoConfigConnectSmallPeersOnly { mode: 'smallPeersOnly'; privateKey?: string \| null }` (`:584-619`) | topology switch |
| `Store` | `execute<T = any, U extends DQLQueryArguments = DQLQueryArguments>(query: string, queryArguments?: U): Promise<QueryResult<T>>` (`:1285`) | all DQL |
| `Store` | `registerObserver<T = any>(query: string, observationHandler: StoreObservationHandler<T>, queryArguments?: DQLQueryArguments): StoreObserver` (`:1247`) | live query |
| `Store` | `registerObserverWithSignalNext<T = any>(query, observationHandler: StoreObservationHandlerWithSignalNext<T>, queryArguments?): StoreObserver` (`:1284`) | backpressured live query |
| `Store` | `transaction<T = TransactionCompletionAction>(scope: (transaction: Transaction) => Promise<T>, options?: TransactionOptions): Promise<T>` (`:1501`) | atomic local txn |
| `Store` | `newAttachment(pathOrData: string \| Uint8Array, metadata?: AttachmentMetadata): Promise<Attachment>` (`:1347`) | create blob |
| `Store` | `fetchAttachment(token: { id: string; len: number \| bigint; metadata: AttachmentMetadata }, eventHandler?: (event: AttachmentFetchEvent) => void): AttachmentFetcher` (`:1402-1406`) | fetch blob |
| `Store` | `get observers(): Readonly<Array<StoreObserver>>`; `readonly attachmentFetchers` (`:1205`, `:1214`) | introspection |
| `Transaction` | `execute<T, U>(query: string, queryArguments?: U): Promise<QueryResult<T>>`; `get info(): TransactionInfo`; `readonly store` (`:1159-1169`) | in-txn DQL |
| `TransactionInfo` | `id: string; hint?: string; isReadOnly: boolean` (`:1126-1141`) | txn metadata |
| type `TransactionOptions` | `{ isReadOnly?: boolean; hint?: string }` (`:1174-1184`) | |
| type `TransactionCompletionAction` | `'commit' \| 'rollback'` (`:1146`) | |
| interface `QueryExecuting` | `execute<T, U>(query: string, args?: U): Promise<QueryResult<T>>` (`:1090-1120`) | Store/Transaction contract |
| `QueryResult` | `readonly items: QueryResultItem<T>[]`; `mutatedDocumentIDsV2(): any[]`; `get commitID(): bigint \| null` (`:957-1001`) | result |
| `QueryResultItem` | `get value(): T`; `isMaterialized`; `materialize()`; `dematerialize()`; `cborData(): Uint8Array`; `jsonString(): string` (`:867-947`) | row cursor |
| `StoreObserver` | `queryString`, `queryArguments`, `queryArgumentsCBORData`, `queryArgumentsJSONString`, `isCancelled`, `cancel()`, `[Symbol.dispose]()`, `readonly ditto` (`:1034-1084`) | observer handle |
| types | `StoreObservationHandler<T> = (queryResult: QueryResult<T>) => void`; `StoreObservationHandlerWithSignalNext<T> = (queryResult, signalNext: () => any) => void` (`:1009`, `:1019`) | |
| `Differ` | `constructor()`; `diff(items: QueryResultItem<any>[]): Diff` (`:2363-2381`) | result diffing |
| `Diff` | `readonly insertions: number[]; deletions: number[]; updates: number[]; moves: { from: number; to: number }[]` (`:2337-2356`) | diff |
| `Sync` | `start(): void`; `stop(): void`; `get isActive(): boolean`; `get subscriptions(): Readonly<Array<SyncSubscription>>`; `registerSubscription(query: string, queryArguments?: DQLQueryArguments): SyncSubscription` (`:1953-2026`) | replication control |
| `SyncSubscription` | `queryString`, `queryArguments`, `queryArgumentsCBORData`, `queryArgumentsJSONString`, `isCancelled`, `cancel()`, `[Symbol.dispose]()`, `readonly ditto` (`:1880-1946`) | subscription handle |
| `Authenticator` | `login(token: string, provider: string): Promise<LoginResult>`; `logout(cleanupFn?: (ditto: Ditto) => void): Promise<void>`; `setExpirationHandler(handler: AuthenticationExpirationHandler \| null): Promise<void>`; `get expirationHandler`; `get status(): AuthenticationStatus`; `observeStatus(cb): Observer`; `readonly loginSupported: boolean`; `static get DEVELOPMENT_PROVIDER(): string` (`:480-577`) | server-mode auth |
| types | `AuthenticationStatus { isAuthenticated: boolean; userID: string \| null }`; `LoginResult { clientInfo: string \| null; error: DittoError \| null }`; `AuthenticationExpirationHandler = (ditto: Ditto, timeUntilExpiration: number) => Promise<any> \| any` (`:425-475`) | |
| `Presence` | `get graph(): PresenceGraph`; `observe(didChangeHandler: (presenceGraph: PresenceGraph) => void): Observer`; `connectionRequestHandler: ConnectionRequestHandler \| null` (get/set); `peerMetadata`, `peerMetadataJSONString`, `setPeerMetadata(o): Promise<void>`, `setPeerMetadataJSONString(s): Promise<void>` (`:1740-1867`) | mesh view and admission |
| `ConnectionRequest` | `get peerKey(): string; peerMetadata; peerMetadataJSONString; identityServiceMetadata; identityServiceMetadataJSONString; connectionType: ConnectionType` (`:1537-1599`) | admission input |
| types | `ConnectionRequestHandler = (connectionRequest: ConnectionRequest) => Promise<ConnectionRequestAuthorization>`; `ConnectionRequestAuthorization = 'allow' \| 'deny'` (`:1513`, `:1530`) | |
| types | `PresenceGraph`, `Peer`, `Connection`, `ConnectionType`, `PeerOS` (`:1604-1732`) | mesh data |
| `TransportConfig` | `readonly peerToPeer; connect; listen; global`; `constructor()`; `setAllPeerToPeerEnabled(b)`; `setAvailablePeerToPeerEnabled(b)`; `freeze()`; `copy()`; `isFrozen`; `static areListenTCPsEqual`, `static areListenHTTPsEqual` (`:2277-2330`) | transports |
| interfaces | `TransportConfigPeerToPeer`, `TransportConfigLan`, `TransportConfigConnect`, `TransportConfigListen`, `TransportConfigListenTCP`, `TransportConfigListenHTTP`, `TransportConfigGlobal` (`:2122-2243`) | |
| types | `TransportCondition`, `ConditionSource` (`:2621-2623`) | |
| `Attachment` | `get id(): string; get len(): number \| bigint; get metadata(): {[k]: string}; data(): Promise<Uint8Array>; copyToPath(path: string): Promise<void>` (`:2975-3010`) | blob |
| `AttachmentFetcher` | `implements PromiseLike<Attachment \| null>`; `readonly attachment: Promise<Attachment>`; `stop(): void` (`:804-850`) | blob fetch |
| types | `AttachmentFetchEvent = Completed \| Progress \| Deleted`, `AttachmentFetchEventType`, `AttachmentMetadata = { [key: string]: string }` (`:753-797`, `:2966-2968`) | |
| `SmallPeerInfo` | `isEnabled: boolean` (get/set); `metadata: Record<string, any>` (get/set); `metadataJSONString` (get/set) (`:2038-2101`) | telemetry |
| `Observer` | `get isStopped(): boolean; stop(): void; [Symbol.dispose]()` (`:38-65`) | generic handle |
| `DittoError` | `readonly code: ErrorCode; readonly stack?: string` (`:327-359`) | error |
| `ERROR_CODES`; type `ErrorCode` | `declare const ERROR_CODES: {…42 keys…}`; `type ErrorCode = keyof typeof ERROR_CODES` (`:200-301`) | error catalog |
| `Logger` | `static enabled; minimumLogLevel; logFile; customLogCallback; setCustomLogCallback(cb?): Promise<void>; exportToFile(path): Promise<number>; log(level, msg); error/warning/info/debug/verbose(msg)` (`:3081-3213`) | logging |
| types | `LogLevel = 'Error' \| 'Warning' \| 'Info' \| 'Debug' \| 'Verbose'`; `CustomLogCallback = (logLevel, message) => void` (`:3061-3066`) | |
| `init` | `init(options?: InitOptions): Promise<void>`; `InitOptions { webAssemblyModule?: WebAssemblyModule }` (`:3044-3058`) | WASM bootstrap (no-op on Node: `node/ditto.cjs.js:1285-1296`) |
| `getBridgeLoad` | `getBridgeLoad(): { [bridgeName: string]: number }` (`:3223`) | leak check |
| types | `DQLQueryArguments`, `DQLQueryArgumentValue` (`:3031-3039`) | query args |
| *(internal)* | `AttachmentToken`, `CBOR`, `KeepAlive`, `checkAPIs`, `disableDeadlockTimeoutWhenDebugging`, `fromFFICBORData`, `getDefaultTransportConfigFromCore`, `mapFFIErrors`, `mapFFIErrorsAsync`, `transportConfigFromDeserializable`, `transportConfigToSerializable`, `validateAttachmentMetadata`, types `ObserverOptions`, `TypedAttachmentTokenV1`, `UntypedAttachmentToken`, `WebAssemblyModule` (`:3243-3244`) | plumbing |
| backend · HTTP API | `POST /api/v{4,5}/store/execute` `{ statement, args }` → `{ queryType, items, mutatedDocumentIds, warnings, totalWarningsCount, transactionId?, error? }`; header `X-DITTO-TXN-ID` (**UNVERIFIED-from-docs** https://docs.ditto.live/cloud/http-api/api/post-storeexecute) | server-side DQL |
| backend · auth webhook | `POST {databaseID, version, provider, token}` → `{authenticated, expirationSeconds, userID, permissions{read,write{everything,queriesByCollection}}, clientInfo?, identityServiceMetadata?, version?}` (**UNVERIFIED-from-docs**, §3) | identity and permissions |
| backend · CDC | Kafka or webhook events `{txnId, type, collection, change{method, …}}` (**UNVERIFIED-from-docs** https://docs.ditto.live/cloud/cdc) | change feed |

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

### Steal

1. **The receiver-enforced write gate as the mesh primitive (§4, §7.2 point 5).**
   - Every peer checks "did the *sender* have write permission for this document?" before integrating. Relays without write authority therefore can't launder data.
   - Syncmesh's per-fold `allow` rules should run on **every** receiving peer, not just the authority.
   - Keep Ditto's "mutual write permission for relayed data" rule as the default for BLE relays and couriers. Then allow explicitly signed custody: our grants plus authored events beat Ditto's "trust only direct writers".
2. **Sender-side read filtering keyed on a permission hash, with scan invalidation on change (§4, §9).**
   - Storing `remote_permission_hash` in session state, and rescanning when it changes, is a cheap correct way to handle revocation mid-session.
   - It maps onto our per-scope cursors: invalidate the cursor when the peer's grant set changes.
3. **Store and sync as separate verbs (§5).**
   - `execute`/`registerObserver` never touch the network; `registerSubscription` never returns rows.
   - This keeps local reads honest. It matches our `retain()` as the replication boundary and our REST-verb reads.
4. **`signalNext` backpressure on live queries plus coalescing (§5).**
   - It is cheap, explicit and fits React render cadence.
   - Our observers should offer the same "deliver latest after I'm ready" mode instead of queueing every intermediate result.
5. **`commitID` plus a per-peer `synced_up_to_local_commit_id` watermark (§6, §7.4).**
   - A monotonic local commit counter that any peer reports back is a clean primitive for "has X reached the server?"
   - We have custody receipts. We should also expose the watermark form for UI ("3 unsent").
6. **The `ConnectionRequestHandler` shape (§4, §13).**
   - Per-transport admission with signed identity metadata, a hard timeout, and deny-on-throw.
   - It belongs in our link-admission budgets (E28) as the app hook.
7. **`TransportCondition` × `ConditionSource` enum (§12).**
   - It is the right granularity for radio health UX ("BLE permission denied", "app in background").
   - Copy it into our transport SPI's status channel.
8. **A `PlatformDependent` default transport config computed by core (§12).**
   - One source of truth for "what radios exist here".
   - JS only toggles.
9. **Sync scopes as per-collection peer-class routing (§4)**, for example "server only" for telemetry. Our `$routes` could express `serverOnly` / `localOnly` per table.
10. **RIBLT-based reconciliation (§9).**
    - Worth evaluating for our cursor exchange on lossy, high-fan-out links (BLE, multicast).
    - It reconciles sets without per-peer queues.

### Avoid

1. **Silent refusal (§7.3-7.6).**
   - A write that violates permissions resolves successfully, stays on the author's device forever, never syncs, and produces no error or event.
   - It is also likely re-offered every session, and probably still advances the "synced" watermark.
   - This is the anti-pattern syncmesh exists to fix: rejection = throw before `mesh.tx` on the authority, plus a correction or recovery record that reaches the author.
   - Never let "acked transport" stand in for "accepted write".
2. **`_id`-only permissions (§4).**
   - Access-controlled attributes must be baked into the immutable id, so ownership can't change and roles can't follow mutable fields.
   - Keep our column/role/owner rules.
3. **No server logic in the sync path (§1, §7.8).**
   - Server authority in Ditto means CDC → your backend → HTTP API compensating write: eventually consistent, racy, LWW against the device.
   - Our oRPC procedures on the authority are strictly better. Don't add a CDC-only escape hatch as the primary path.
4. **An in-memory-only browser replica (§10, §11).**
   - The browser loses everything on reload and shares nothing across tabs.
   - Our OPFS replica plus tab coordination is a real advantage. Keep it.
5. **A shared-key offline mode with no per-device identity or revocation (§3).** Our issuer-signed per-device grants are the right answer. Don't offer a "shared key" shortcut.
6. **Stringly-typed DQL with a cosmetic `T` (§5)**: "neither inferred from the `query` parameter nor validated against it". Our typed schema-as-module-const plus procedures should stay.
7. **Auth failures swallowed into logs (§3).**
   - The expiration handler's errors and a missing handler at expiry are `Logger.error` only.
   - We should surface auth state as values or events.
8. **Tombstone TTL resurrection (§8).** A device offline longer than 7 days can resurrect deletes. Our compaction floor and retention rules must make "too stale to merge" an explicit recovery state, not silent resurrection.
9. **Doc and code drift (§3).** The docs show `{ type: 'server' }` and `startSync()`; the code uses `mode` and `sync.start()`. The d.ts also swallowed `mutatedDocumentIDs()` in a malformed comment (§6). Generate our docs from source.
10. **Fixed `retryInterval` with no exposed backoff (§12).** Use jittered exponential backoff per link.

### Open questions (to verify with a two-peer experiment, Node SDK)

1. **(§7.4)** After a write that violates permissions, does `system:data_sync_info.synced_up_to_local_commit_id` for the Big Peer advance past that write's `commitID`? Test: a webhook with `write.queriesByCollection` excluding the `_id`, then compare.
2. **(§7.6)** Is the refused diff re-sent on every session or reconnect, and does the receiver log on each attempt? Is there any persisted "refused" marker?
3. **(§7.2)** Does a "did not have write permission" diff drop only that document's diff, or the whole update file, or the session? What if it is mixed into a transaction with authorized documents? Is the transaction then partially integrated?
4. **(§4)** With `qlVersion: 1` (DQL permissions), are non-`_id` predicates actually accepted? The docs contradict each other, and core compiles DQL permissions.
5. **(§4)** What are `roles` in the permissions certificate, and can the webhook set them?
6. **(§4)** Does a small peer enforce *read* permissions of a peer it relays to, using that peer's certificate, in a pure small-peer hop where no Big Peer is reachable?
7. **(§8)** What is the LWW tie-break order (HLC, then site id?), and how do concurrent `COUNTER` `RESTART` and increment interleave?
8. **(§9)** Is the RIBLT diffcaster used over unicast links or only multicast? What happens to causal ordering under it?
9. **(§12)** Is Apple Wi-Fi Aware (iOS 26) supported in 5.1.0 React Native? The glue enables Wi-Fi Aware on Android only.
10. **(§7.8)** Do HTTP API writes that violate the API key's permissions return 401, a 200 with `error`, or partial success?

## Sources (docs, tertiary)

- https://docs.ditto.live/sdk/latest/auth-and-authorization/data-authorization
- https://docs.ditto.live/sdk/latest/auth-and-authorization/cloud-authentication
- https://docs.ditto.live/key-concepts/authentication-and-authorization
- https://docs.ditto.live/key-concepts/syncing-data
- https://docs.ditto.live/key-concepts/mesh-networking
- https://docs.ditto.live/sdk/latest/sync/sync-scopes
- https://docs.ditto.live/sdk/latest/sync/monitoring-sync-status
- https://docs.ditto.live/sdk/latest/crud/transactions
- https://docs.ditto.live/sdk/latest/crud/delete
- https://docs.ditto.live/sdk/latest/deployment/troubleshooting
- https://docs.ditto.live/dql/types-and-definitions
- https://docs.ditto.live/dql/strict-mode
- https://docs.ditto.live/dql/evict
- https://docs.ditto.live/cloud/http-api/api/post-storeexecute
- https://docs.ditto.live/cloud/http-api/auth-and-params
- https://docs.ditto.live/cloud/cdc
- https://docs.ditto.live/cloud/mongodb-connector
