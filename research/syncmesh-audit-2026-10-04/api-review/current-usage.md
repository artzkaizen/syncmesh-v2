# Using the APIs that exist in this checkout

These are source-derived documentation excerpts, not a new executable example or a claim of typecheck/runtime validation. They use the existing Issues app's definitions. No implementation was changed and no tests were run. The [proposed guide](../api-examples.md) describes a different, explicitly unimplemented target; this page keeps current names and limitations visible for comparison.

Imports such as `./schema.js` below are relative to an application module in `apps/issues/src`: [schema.ts](../../../apps/issues/src/schema.ts), [procedures.ts](../../../apps/issues/src/procedures.ts), [domain.ts](../../../apps/issues/src/domain.ts). The procedures and tables already exist; the snippets do not invent a workspace API or new SyncMesh exports. UI functions and input values are identified where they enter each excerpt.

## 1. Open the current client and give it one owner

Current Node storage-only setup, given `logPath` from the application host's writable data-path configuration:

```ts
import { createClient, sqlite } from "@syncmesh/orpc";
import { Result } from "@syncmesh/result";
import { syncedTables } from "@syncmesh/schema";
import { nodeSqliteDriver } from "@syncmesh/sqlite-node";
import { schemaNameFor } from "@syncmesh/storage";
import { issuesSchema } from "./schema.js";
import { procedures } from "./procedures.js";

const schema = issuesSchema();
const driver = nodeSqliteDriver(logPath, schemaNameFor(syncedTables(schema)));
const api = createClient({ schema, procedures, storage: sqlite({ driver }) });

const opened = await Result.tryPromise({
  try: () => api.$ready,
  catch: cause => cause instanceof Error ? cause : new Error(String(cause)),
});
```

This opens storage and the procedure API; it supplies no hosted login, trust roots, authority link, or network. It is **not** a production membership/authentication setup. An empty new database has no teams or members. `logPath` is a storage path, not an application row ID; its parent directory must already be provisioned by the host. The driver constructor can itself throw on open, so a host wanting one Result for all startup failures includes driver construction inside its outer startup boundary too.

Why the explicit driver: current `createClient` internally reads/mints its signing identity through `deviceIdentity(driver)` when no identity was supplied. `sqlite()` alone does not open an identity store before that step. See [options.ts](../../../packages/orpc/src/options.ts:316). Do not generate another signing identity on each launch or suppress a failure by replacing it. `schemaNameFor` names the derived schema file; it is not an application primary key.

For the configured hosted versions, inspect the actual [browser host](../../../apps/issues/src/app/host.ts:227), [native setup](../../../apps/issues-native/src/mesh.ts:326), and [authority setup](../../../apps/issues/src/server/authority.ts:104). They supply deployment-specific identity/session/trust/transports. That configuration is app/runtime ownership, not something a screen should repeat.

On `opened.isErr()`, the host renders its startup error and disposes any driver it opened. On success it can mount screens using `api`. Do not read `$auth`, `$operations`, or `$mesh` before readiness; their getters can throw. Current `$status` does not reliably expose bootstrap failure, and `syncmeshReact(api)` does not automatically await the synchronous client's `$ready`.

At shutdown, after stopping owned observers and outstanding application tasks:

```ts
await api.$close();
await driver.close?.();
```

The client stops what it owns; the driver passed in remains the application's responsibility. A host must handle cleanup failures too. A browser follower's `$close()` has different ownership: it closes that tab's link, not the origin's shared engine. These snippets are Node examples, not browser worker setup.

## 2. Start with a real workspace selection—or admit it is missing

The current Issues app has no workspace directory/create/join procedure. Its [domain module](../../../apps/issues/src/domain.ts:17) uses the demo fixture `WORKSPACE_ID = "acme"`; its router exposes teams, members, projects, labels, issues, comments, reactions, issue-label links, and history. That constant is not production discovery, and querying `teams.list` does not discover which workspaces an account may enter.

For the following excerpts, `workspaceId` is an explicit host/screen input that must come from an already authorized workspace selection. A production app must implement that directory and membership flow. A URL parameter alone is a claim that needs validation and authorization. Without that application facility there is no honest current example of fetching all allowed workspace IDs from SyncMesh.

Once a workspace is selected, team and member IDs are already fetchable through current procedures:

```ts
const teams = await api.teams.list({ workspaceId });
if (teams.isErr()) return teams;

const members = await api.members.list({ workspaceId });
if (members.isErr()) return members;

// The UI renders teams.value.data and members.value.data.
// A selection callback receives an actual selected row from those arrays.
```

Sources: [teams.list](../../../apps/issues/src/procedures/catalog.ts:19), [members.list](../../../apps/issues/src/procedures/catalog.ts:51). Each answer includes `{ data, coverage }`. `teams` filters archived rows; `members` filters deactivated rows. An empty local result is not proof that no remote team/member exists.

`selectedTeam.id` and `selectedMember.id` below come from those returned rows. Their names/handles are display values, not substitute IDs. An `actorId` required by current write inputs is attribution. The sample table intentionally makes member IDs equal account IDs ([tables.ts](../../../apps/issues/src/tables.ts:39)); that is an application convention, not a generic SyncMesh rule. The host must resolve its verified session to the relevant member, not assume every application's account and member IDs are identical.

## 3. Create, get the generated ID, then navigate

The existing [create handler](../../../apps/issues/src/procedures/writes.ts:49) generates `crypto.randomUUID()`, inserts the issue plus an activity record, and returns `{ id }`. The caller does not supply an issue ID or a mesh key. The issue's human number is initially null and is assigned through a separate authority procedure.

This excerpt belongs in the form's submit callback. `title` is form input; `selectedTeam` is the fetched team row; `actorId` is the application's resolved attribution identity:

```ts
const write = api.issues.create({
  workspaceId,
  teamId: selectedTeam.id,
  actorId,
  title,
});
const operationId = write.id; // Different from the issue ID; available immediately.

const attempted = await Result.tryPromise({
  try: () => write.committed,
  catch: cause => cause instanceof Error ? cause : new Error(String(cause)),
});
if (attempted.isErr()) return attempted;
const committed = attempted.value;
if (committed.isErr()) return committed;

const issueId = committed.value.data.id;
// Navigate using { workspaceId, issueId }; save operationId if recovery UI needs it.
```

The outer Result boundary is necessary to show current rejection paths honestly; `.committed` is not uniformly nonrejecting despite its comment. A library repair should remove that extra application burden. The successful result also contains `eventId`, the replicated transaction identity, not another issue ID. One event can carry multiple row changes.

The older comment in `writes.ts:15` claiming handlers cannot read the caller is stale. Current handler context includes `principal`. The current Issues procedure still requires `actorId`; passing it does not authenticate the caller. Its issue schema uses role-based insert permission, so the example's ordinary UUID is not subject to owner-key inference. Other tables, such as its owner-guarded comment table, have different current constraints; do not generalize this create flow to them without checking the schema.

## 4. The same fetched IDs feed different views

These excerpts are alternative hook calls inside React components. Imports are current:

```tsx
import { useQuery, useLiveQuery, useCan, useOperation } from "@syncmesh/react";

// List, with a stable local window; teamId came from selectedTeam.id.
const list = useQuery(api.issues.list({ workspaceId, teamId, limit: 50 }), {
  pages: true,
});
// list.data is undefined before an answer or while disabled.
// list.canLoadNextPage and list.loadNextPage belong to this paged result.
```

The current paging plan requires a supported one-table factory query with LIMIT and ORDER BY ending in its key. Do not assume arbitrary joins/aggregates or the per-status window branch can use the same paging flag. Source: [list](../../../apps/issues/src/procedures/reads.ts:104), [paging preconditions](../../../packages/drizzle/src/pages.ts:16).

```tsx
// No team selected means there is no team board descriptor to construct.
const board = useQuery(
  selectedTeam === undefined
    ? undefined
    : api.issues.board({ workspaceId, teamId: selectedTeam.id }),
);
```

The existing [board](../../../apps/issues/src/procedures/reads.ts:171) reads open statuses in one rank/id-ordered statement, with no LIMIT. Group that one result by status for columns. Separate queries for each column have independent read lifetimes. For bounded per-status results, `issues.list({ workspaceId, perStatus: 20 })` is a distinct existing window-function branch; its outer limit remains bounded too.

```tsx
const counts = useQuery(api.issues.counts({ workspaceId, teamId, openOnly: true }));
const summary = useQuery(api.issues.summary({ workspaceId }));
const mine = useQuery(api.issues.assigned({ workspaceId, assigneeId: selectedMember.id }));
const search = useQuery(
  searchText.trim() === "" ? undefined : api.issues.search({ workspaceId, text: searchText }),
);
```

These are actual SQL aggregates and queries, not counts of a rendered page. [counts](../../../apps/issues/src/procedures/reads.ts:263) shares list filters, but its old comment that a held partition makes the count globally exact is too strong: the count is exact for locally readable rows at that read. Search is the app's current substring/number-matching procedure, not a promised distributed full-text index. `selectedMember` means the roster row chosen for a workload view; call it “My work” only after verifying it maps to the signed-in principal.

Handle `status === "disabled"`, loading, errors, and data separately. `answered === "settled"` indicates current source progress, not global absence proof. For `useLiveQuery` the starting data is `[]`, so check `answered` before showing an empty state:

```tsx
const visible = useLiveQuery(api.issues.list({ workspaceId, teamId }), { enabled: panelVisible });
// visible.answered: "none" | "local" | "settled"; visible.coverage is a separate fact.
// Preserve visible.error even when an earlier successful data array is still available.
```

## 5. Detail, operation, edit and assignment

`issueId` here comes from a selected list/search row or the successful create result. For deep links, parse the route and bind it to the authorized workspace before constructing this call:

```tsx
const detail = useQuery(api.issues.get({ workspaceId, id: issueId }));
const row = detail.data?.[0];
const ledger = api.$operations; // This component mounts after api.$ready.
const operation = useOperation(
  row === undefined || row.operation === null || ledger === undefined
    ? undefined
    : ledger.get(row.operation),
);
const mayDelete = useCan(api.issues.remove.can({ workspaceId, id: issueId }));
```

[get](../../../apps/issues/src/procedures/reads.ts:185) selects `operation` and `sync` with the row. The current hook takes the returned observable object directly; there is no `.ref()` suffix. `operation?.correction` explains a recorded correction. `sync` is local/delivered/remote row metadata, not accepted/rejected business status. `mayDelete` rehearses and is advisory, not a permission token.

In title-submit and assignment callbacks respectively:

```ts
const edit = api.issues.edit({ workspaceId, id: row.id, actorId, title: nextTitle });
const assign = api.issues.assign({
  workspaceId,
  id: row.id,
  actorId,
  assigneeId: selectedMember.id, // null explicitly unassigns.
});
```

The callbacks require a currently selected `row`; guard absent detail data before enabling them. Observe/await each `.committed` with the current rejection boundary shown above. This current `assign` is a **local mutation**, not the proposed durable authority assignment. Do not copy the proposed `memberId/issueId` input into it: current input is `id/actorId/assigneeId` ([writes.ts](../../../apps/issues/src/procedures/writes.ts:192)).

Existing companion reads are `api.comments.forIssue({ workspaceId, issueId })` and the router's `history` procedures. `comments.forIssue` supports `before: { at, id }`, derived from the oldest returned comment; its table timestamp is a Date through Drizzle, so convert via the app's time bridge rather than inventing a cursor string. See [thread](../../../apps/issues/src/procedures/reads.ts:356) and [time.ts](../../../apps/issues/src/time.ts). Independent detail/thread reads do not promise a shared frontier.

Current no-op detection is already typed: `NothingWritten` is exported from `@syncmesh/orpc`. Do not parse its message, and do not treat every such result as a successfully existing issue without domain evidence. It means the mutation produced no captured event.

## 6. Restart lookup, history, and a background observer

Current ledger discovery is bounded by what it offers, not a fabricated all-operations list:

```ts
const ledger = api.$operations;
if (ledger !== undefined) {
  const pendingDelivery = await ledger.unsettled();
  // Show returned rows if Ok; a selected row supplies selectedOperation.id.
  const onlyHere = await ledger.soleCustody();
  // Separate custody evidence from delivery; neither is authority acceptance.
}
```

Given a selected or previously saved operation ID, `await ledger.get(operationId)` gives `Result<OperationRow | undefined, StoreFailure>`, while `useOperation(ledger.get(operationId))` observes the enriched record. The current ledger does not recover the typed `{ id }` business return from a prior create; persist the resulting domain ID in app navigation/draft state or query domain data. Saving the returned domain ID separately still leaves a crash window between commit and that save. Do not imply that operation lookup already supplies automatic typed create-result recovery.

Current lower-level history/tombstone calls take table name and row ID: `api.$mesh.history("issue", issueId, { partition: workspaceKey })` and `api.$mesh.deletedAt("issue", issueId)`. `workspaceKey` is the selected workspace's validated partition key, not another ID a screen guesses. History scans retained log data; the tombstone is device-clock evidence and undefined does not prove the row never existed.

```ts
import { watch } from "@syncmesh/orpc";
const stopSummary = watch(api.issues.summary({ workspaceId }), rows => {
  // Update this owner's local summary projection with rows.
});
// When this observer's owner closes:
stopSummary();
```

`watch` is real and releases its live query. It does not expose full error/coverage state, persist callbacks, or cancel work already started by a reaction. React hooks release their own observers on cleanup; neither kind of cleanup cancels a durable write.

## 7. Authority request and the existing optional queue

The existing authority procedure is `api.issues.claimNumber({ workspaceId, issueId })`, yielding an awaited `Result<{ number, identifier }, Error>` rather than a `Write`. Without a configured link it returns `AuthorityUnreachable`. The issue must also have reached the authority; request delivery and replicated-row delivery are separate. See [claimNumber](../../../apps/issues/src/procedures/numbering.ts:25).

An alternate startup configuration may wrap its authority transport before constructing its one client. Inputs here are `authorityRpcUrl`, host-provided `authenticatedFetch`, and an opened SQL driver owned by that host:

```ts
import { httpLink, queuedLink } from "@syncmesh/orpc";
const queue = queuedLink(httpLink(authorityRpcUrl, { fetch: authenticatedFetch }), driver);
// Pass link: queue.link to createClient in place of its ordinary authority link.
const offSettled = queue.onSettled((request, answer) => {
  // request.id/path/input identify the completed request; answer is its Result.
  // Display or persist it in app code; this callback itself is not durable outcome storage.
});
const pendingRequests = await queue.pending();
// On an application-owned connectivity/retry action:
await queue.drain();
// At owner disposal, after stopping/awaiting its drain tasks:
offSettled();
```

`authenticatedFetch` implements the host's session/header policy; it is not a SyncMesh export. Queue methods can reject on SQL/transport defects and need the host's normal async boundary. `AuthorityQueued.requestId` identifies the persisted retry after a retryable failure; the original call has already returned that error. There is no automatic queue scheduler or queue close method, no atomic command/outcome transaction, and no persisted terminal result: drain deletes a finished request before notifying listeners. Do not present this transport queue as the proposed `Command` protocol or claim its callbacks survive process death.

The current convenience server and HTTP mutation adapter have source discrepancies recorded in [current-api.md](current-api.md). The existence of `httpLink`/`createServer` does not establish verified request authentication or production-safe typed mutation transport. These examples deliberately expose those boundaries instead of disguising them behind invented infrastructure.
