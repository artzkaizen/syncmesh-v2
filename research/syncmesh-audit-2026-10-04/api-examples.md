# Connected API usage: proposed correction

**Entire guide: proposed target API, not an executable example of today's exports.** Read [the design](api.md) and [current source inventory](api-review/current-api.md) alongside it. The proposal preserves existing procedure/query concepts but changes the client facade, explicit scope declaration, startup/error contracts, operation lookup, and several service lifecycles. No snippets here were executed or typechecked. No implementation or tests are part of this document.

The application is an issue tracker. Its database owns issue IDs. Authentication owns account identity. The replication runtime owns device/event/operation identities. Every view below follows IDs returned by a prior query or creation; a scope is never discovered by guessing a string.

## Coverage index

| Flow | Where to look | Coverage status |
| --- | --- | --- |
| Storage, identity, auth/link dependencies, capability differences, opening/close | [1. Runtime](#1-one-runtime-owner-explicit-dependencies) | Construction and lifecycle contract; host integrations supplied explicitly |
| SQL tables, ID defaults, roles, document/presence declarations | [2. Model](#2-the-application-model-and-its-identifiers) | Concrete declarations; contested creation/authority fields remain unresolved |
| Directory query, create/join, picker, offline cache, route validation | [3. Workspace discovery](#3-fetch-and-select-workspaces) | Procedures/SQL/picker/create/join; cache/offline/bootstrap binding contract |
| Invitations, share links, membership/owner administration, archive, devices, grant renewal | [Access API companion](api-access.md) | Full proposed method/record definitions, transitions, errors and connected views; protocol prerequisites explicit |
| Team/member discovery, list, search, board, my work, count, join/report, detail, pagination | [4. Read definitions](#4-define-the-reads-before-rendering-views), [6. Views](#6-render-different-views-of-the-same-records) | Definitions and consumers; export/SSR are limits, not implemented flows |
| Creation, editing, deletion, no-op, multi-row atomic write, forms/errors | [5. Writes](#5-local-writes-and-their-results) | Concrete handlers, form, edit/delete/no-op outcomes; proposed error guarantees |
| Durable authority declaration, queue/outcome/cancel, restart/operation listing | [7. Authority and operations](#7-authority-work-operations-and-restart) | Concrete queue/outcome/restart flow; persistence protocol proposed |
| Session refresh/sign-out, account isolation, advisory access, membership versus peers | [8. Session](#8-session-access-and-account-change) | Hook and lifecycle contract; auth SDK UI belongs to the host |
| Document editor, atomic document/row write, presence/cursors/typing/broadcast cleanup | [9. Collaboration](#9-documents-and-presence) | Declarations/edit/save/presence cleanup; journaling protocol proposed |
| Byte storage, attachment row, upload/download/progress/failure/retention/orphans | [10. Files](#10-attachments-local-bytes-and-transfer) | Put/metadata/upload/download/progress/failure; atomic byte ownership unresolved |
| Local form restoration, submission/recovery, forgetting | [11. Drafts](#11-drafts-restore-submit-and-forget) | Restore/save/submit/forget; crash-safe submit association unresolved |
| Recovery list → selected event → explanation → retry; history/correction | [12. Recovery](#12-recovery-history-and-corrections) | Concrete recovery selection/retry; generic history placement unresolved |
| One-shot read, watch, proposed observe, TanStack collection, safe low-level read | [13. Other consumers](#13-framework-neutral-and-collection-consumers) | One-shot/watch/collection/low-level examples; observe proposed |
| Authenticated server directory, durable dedup transaction, ordinary HTTP, deployment ownership | [14. Server](#14-server-and-deployment-contract) | SQL plus authority transaction contract; no invented deployable host |
| Actual existing counterparts and unsupported promises | [15. Current counterpart map](#15-current-counterparts-and-limits) | Source-linked migration/limitation inventory |

Code blocks share the declarations in earlier sections. UI callbacks/components such as `showError`, `navigate`, `IssueTable`, and `renderDownload` are application presentation, not SyncMesh exports. They receive the data shown; they do not conceal database, identity, permission, or transport work. Integration contracts explicitly labeled below must be implemented by the host application; a convenient import does not make them exist.

## 1. One runtime owner, explicit dependencies

The proposed facade keeps `$` on every SyncMesh-owned client member. Application procedures remain under the unprefixed `api` tree; nested service methods need no additional prefix (`client.$sync.recovery.list()`). The proposed facade is:

```ts
const client = createClient(options)
const { api } = client
// Runtime members: client.$ready, client.$status, client.$session, client.$operations,
// client.$documents, client.$presence, client.$files, client.$drafts, client.$sync, client.$close.
```

Here is the construction boundary. The function's arguments are supplied by the platform owner; they are not arbitrary strings or a mystery `deployment` module.

```ts
// PROPOSED return shape and Result-based readiness.
// createClient/sqlite/loroWasm exist; the resulting facade changes.
import { createClient, sqlite } from '@syncmesh/orpc'
import { loroWasm } from '@syncmesh/loro/wasm'

function openIssueClient({
  driver, identity, sessionProvider, authorityLink, trust, transports,
}) {
  return createClient({
    schema,
    procedures,
    storage: sqlite({ driver }),
    identity,
    auth: sessionProvider,
    link: authorityLink,
    trust,
    transports,
    documents: loroWasm(),
  })
}
```

| Dependency | Where it comes from / required contract | Owner |
| --- | --- | --- |
| `driver` | An opened supported SQL adapter, e.g. `bunSqliteDriver(databasePath)` from `@syncmesh/sqlite-bun`; `databasePath` comes from the installed application's persisted data directory. Browser storage requires actual worker/OPFS setup. | This example borrows the driver; its opener closes it after the client. An adapter-opened driver can instead belong to the client. |
| `identity` | Existing device signing identity restored from that installation's protected storage; first enrollment mints and persists it before use. Alternatively the corrected storage adapter owns this boot. | Storage/keychain integration. Never a bundled shared identity or one regenerated on render. |
| `sessionProvider` | Existing `SessionProvider(ask)` bridge obtains a verified `{ principal, expiresAt }` from the app's auth integration for `initial`, `refresh`, or `expired`. | Auth integration owns interactive login and credential storage. The runtime fences obsolete refresh responses. |
| `authorityLink` | Authenticated HTTP link to the app server; refresh-aware request adapter attaches the current credential, request identity, cancellation and timeout. | Client owns runtime observation; host owns its transport configuration. Current `httpLink` headers are static unless a custom fetch adapter reads current credentials. |
| `trust` | Deployment-pinned issuer public identity and correction authorities. | Application deployment. No issuer private key in the client bundle. |
| `transports` | Configured relay/nearby adapters plus any foreground/network wake signals. | Runtime starts/stops its subscriptions; platform adapter states radio/storage availability. |
| Document engine | `loroWasm()` for the `loro` document definition below. | Client lifetime. Alternative engines need their own reader/writer adapters. |

These inputs are deliberately explicit: this guide does **not** provide a production identity store, auth provider, or trusted server by inventing an `openSecureHost()` helper. Current setup needs an explicit identity **or** a supplied SQL driver from which identity boot can work; `sqlite()` alone is not sufficient evidence of working defaults ([options.ts](../../packages/orpc/src/options.ts:316)).

Proposed startup consumption:

```ts
const opened = await client.$ready
if (opened.isErr()) {
  showCannotOpen(opened.error)
  return
}
const snapshot = client.$status.snapshot()
// snapshot.phase: opening | ready | failed | closed
// snapshot.storage states persistent/memory and supported services.
```

Expected failures settle `$ready` as `Err`. Status and readiness must agree. A memory-backed store never displays “saved to disk.” A storage failure, missing optional capability, and an unopened service are separate states.

React can use `useStatus(client)` with its proposed facade-compatible input. An optional proposed `<SyncmeshProvider client={client}>` observes the same status and renders opening/failure states. It does not construct another client or close a shared client when one screen unmounts. Query descriptors can be constructed while opening; writes wait or receive the same typed failure.

The application runtime closes in this order: remove application-owned listeners, stop its view/editor observers, `await client.$close()`, then close the borrowed driver through its adapter's close method. Closing observers does not cancel queued work. Closing a browser follower releases its port, not the shared host's database. Native foreground/background transitions trigger transport reassessment, not a promise of delivery while the OS has suspended the app.

## 2. The application model and its identifiers

The schema below uses text UUID application keys, supported scalar fields, and one primary key per table. `id` defaults are application policy declared through Drizzle; they are unrelated to device keys. `$defaultFn` runs through Drizzle at insertion, not as a DDL default for arbitrary SQL writers.

```ts
import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core'
import { and, asc, desc, eq, inArray, count, sql } from 'drizzle-orm'
import * as z from 'zod'
import { query, mutation } from '@syncmesh/orpc'
import { Result } from '@syncmesh/result'
import { drizzleTable, document, ladder, partition, syncSchema, t } from '@syncmesh/schema'
import { loro } from '@syncmesh/loro'

const applicationId = () => text('id').primaryKey().$defaultFn(() => crypto.randomUUID())
const IssueStatus = z.enum(['open', 'doing', 'done'])
const Id = z.string().uuid()
const Scoped = z.object({ workspaceId: Id })
const SelectedIssue = Scoped.extend({ id: Id })

const team = sqliteTable('team', {
  id: applicationId(), name: text('name').notNull(),
})
const member = sqliteTable('member', {
  id: applicationId(),
  accountId: text('accountId').notNull(), // Auth account need not be a UUID/member PK.
  name: text('name').notNull(), active: integer('active', { mode: 'boolean' }).notNull(),
})
const issue = sqliteTable('issue', {
  id: applicationId(),
  teamId: text('teamId').notNull().references(() => team.id),
  title: text('title').notNull(),
  status: text('status').notNull().default('open'),
  assigneeId: text('assigneeId').references(() => member.id),
  updatedAt: integer('updatedAt').notNull(),
})
const comment = sqliteTable('comment', {
  id: applicationId(), issueId: text('issueId').notNull().references(() => issue.id),
  body: text('body').notNull(), createdAt: integer('createdAt').notNull(),
})
const attachment = sqliteTable('attachment', {
  id: applicationId(), issueId: text('issueId').notNull().references(() => issue.id),
  contentHash: text('contentHash').notNull(), name: text('name').notNull(),
  mediaType: text('mediaType').notNull(), byteLength: integer('byteLength').notNull(),
})

const workspace = partition('workspace', {
  roles: ladder('owner', 'admin', 'member', 'viewer'), // Senior first.
})
const body = loro.document({ text: loro.text() })
const memberEditable = ['teamId', 'title', 'status', 'updatedAt']
const collaborativeRows = ({ role }) => ({
  read: role('viewer'), $default: role('member'),
})

const schema = syncSchema({
  tables: {
    team: drizzleTable(team, {
      partition: workspace,
      allow: ({ role }) => ({ read: role('viewer'), $default: role('admin') }),
    }),
    member: drizzleTable(member, {
      partition: workspace,
      allow: ({ role }) => ({ read: role('viewer'), $default: role('admin') }),
    }),
    issue: drizzleTable(issue, {
      partition: workspace,
      allow: ({ role, any, all, patchOnly }) => ({
        $default: role('member'), read: role('viewer'), insert: role('member'), delete: role('admin'),
        update: any(role('admin'), all(role('member'), patchOnly(memberEditable))),
      }),
      documents: {
        body: document(body, { allow: ({ role }) => ({ write: role('member') }) }),
      },
      presence: {
        viewing: { ttlMs: 15_000 },
        typing: { ttlMs: 3_000 }, // Hook clears after idle; heartbeat stays on while active.
        cursor: { value: { offset: t.integer() }, ttlMs: 10_000 },
        reaction: { value: { emoji: t.text() }, ttlMs: 3_000 },
      },
    }),
    comment: drizzleTable(comment, { partition: workspace, allow: collaborativeRows }),
    attachment: drizzleTable(attachment, { partition: workspace, allow: collaborativeRows }),
  },
})
```

This is a deliberately collaborative workspace: members can edit comment/attachment metadata; only admins can delete issues or shape team/member rows. It is not an author-private comment policy. Assignee updates are reserved to admins/authority. **The existing policy grammar shown does not fully protect assignment-at-insert or contested creation**; a hostile writer could bypass the ordinary procedure. A production authority-owned field needs explicit insertion constraints and conflict/admission rules, not only `patchOnly` on updates. This remains a design gap rather than a claim that hiding the field in a form secures it.

The typed issue-status input is not a wire-level enum guarantee by itself. The manifest must also add its supported column `.check(IssueStatus)` equivalent for remote-event validation; source example [apps/issues/src/schema.ts](../../apps/issues/src/schema.ts:176) shows that pattern. Foreign-key behavior across late offline children needs a documented domain policy; SQL references alone do not supply global offline consistency.

No insert rule uses `owner()` here. Today's inference can require an owned-key encoding when an insert/write rule does; `keys: 'natural'` is the current explicit opt-out, not a solution to competing creators. The proposed correction separates creation evidence from the application's PK format. Preserve imported/numeric IDs only where the supported schema and application allocation policy permit them; independent offline auto-increments are not promised.

## 3. Fetch and select workspaces

Workspace membership is an application authority directory. It cannot be fetched from “whatever partitions this device knows.” The directory's SQL schema is server-owned and distinct from the replicated team/member tables above:

```sql
CREATE TABLE workspace_directory (id TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE account_membership (
  workspace_id TEXT NOT NULL REFERENCES workspace_directory(id),
  account_id TEXT NOT NULL,
  active BOOLEAN NOT NULL,
  PRIMARY KEY (workspace_id, account_id)
);
-- $1 is authenticated request context, never a UI-supplied account ID.
SELECT w.id, w.name
FROM workspace_directory AS w
JOIN account_membership AS m ON m.workspace_id = w.id
WHERE m.account_id = $1 AND m.active = TRUE
ORDER BY w.name, w.id;
```

Composite keys here belong to the authority's own directory database; they are **not** a claim of replicated SyncMesh composite-PK support.

```ts
// Authority contracts are fully enumerated in api-access.md:
// workspaces.list({ cursor?, limit?, state? }) -> Page<Workspace>
// workspaces.create({ name }) -> { workspace, membership }
// invitations.accept({ token } | { invitationId }) -> Acceptance
// workspaces.resolve({ workspaceId }) -> WorkspaceAccess
// Creation/acceptance returns membership; resolve separately enrolls this device.
```

The SQL above is only the directory lookup; the [access companion](api-access.md#8-authority-data-and-transaction-contract) defines the additional authority membership/invitation/version/outbox records. Its procedure contracts replace the earlier `workspaces.join` placeholder. `enrollment` is opaque application provisioning material, not a PK. `resolve` creates it for the authenticated account/device after checking current membership. Proposed `client.$sync.scopes.attach(enrollment)` verifies issuer/audience/expiry and installs the eligible grant/materialization relationship. It does not trust a plain workspace ID. This attach API, scoped-role grants, and enrollment encoding are unimplemented protocol proposals.

```ts
const listed = await api.workspaces.list({})
if (listed.isErr()) return showDirectoryUnavailable(listed.error)

// Application view passes the complete selected row to its owner.
function WorkspacePicker({ rows, onSelect }) {
  if (rows.length === 0) return <p>Create a workspace or redeem an invitation.</p>
  return <nav>{rows.map(row =>
    <button key={row.id} onClick={() => onSelect(row)}>{row.name}</button>
  )}</nav>
}

async function enterWorkspace(selected) {
  const access = await api.workspaces.resolve({ workspaceId: selected.id })
  if (access.isErr()) return showAccessError(access.error)
  const attached = await client.$sync.scopes.attach(access.value.enrollment)
  if (attached.isErr()) return showAccessError(attached.error)
  navigate({ workspaceId: access.value.workspace.id })
}
```

Create/accept use the same continuation, with the workspace returned by the authority:

```ts
const created = await api.workspaces.create({ name: submittedName })
if (created.isErr()) return showCreateError(created.error)
await enterWorkspace(created.value.workspace)

// Separate recipient action; token comes from the invitation route.
const accepted = await api.invitations.accept({ token: invitationToken })
if (accepted.isErr()) return showAccessError(accepted.error)
await enterWorkspace(accepted.value.workspace)
```

These one-shot authority actions fail offline. Membership creation/acceptance remains successful if subsequent resolve/attach fails: retry resolve, not creation. The [access recovery contract](api-access.md#5-errors-and-uncertain-outcomes) defines runtime request IDs, direct Result errors, protected retry storage and typed resume after an uncertain outcome; it is additional proposed work, not current behavior.

**Offline directory:** the app serializes `{ rows, revision, fetchedAt }` into `client.$drafts` under an account-qualified directory key after success. Restore with schema validation and display “cached directory”; a cached row names a workspace but does not grant access. The proposal's scope registry can tell whether an existing eligible local grant/store supports opening it offline. A revoked/expired grant or absent local materialization gets a distinct unavailable state. No `resolve` request is falsely presented as having succeeded offline.

**Deep link:** parse the route's `workspaceId` and `issueId` with `Id.safeParse`, then resolve the workspace online or match a cached directory entry plus eligible stored scope offline. Only then construct the issue query. A UUID that parses is not proof of membership or existence. The route owner increments its view generation on workspace/account change; late directory responses cannot overwrite a newer selection.

## 4. Define the reads before rendering views

Proposed `.scope(workspace, input => input.workspaceId)` binds each procedure once. It is absent today; current procedure routing infers scope from input conventions. Its function receives **parsed** input, does not authenticate the caller, and does not add `workspaceId` as a fabricated SQL column. Directory authority calls above are account-bootstrap operations; the host binds them to verified request identity. **Their exact explicit bootstrap/global declaration syntax remains unresolved**: plain `.authority()` in that block shows the retained RPC grammar, not a complete proposed bootstrap-scope declaration. The proposed implementation must reject ambiguous scope binding instead of inferring global authority.

```ts
const IssueFilter = Scoped.extend({
  teamId: Id.optional(), status: IssueStatus.optional(), assigneeId: Id.optional(),
  text: z.string().trim().max(200).optional(),
})
// SQL parameters, not string concatenation. instr treats %, _ as literal text.
const matchesIssue = input => and(
  input.teamId ? eq(issue.teamId, input.teamId) : undefined,
  input.status ? eq(issue.status, input.status) : undefined,
  input.assigneeId ? eq(issue.assigneeId, input.assigneeId) : undefined,
  input.text ? sql`instr(lower(${issue.title}), lower(${input.text})) > 0` : undefined,
)

// Proposed reusable scope-bound builders; later .input refines the shared input.
const workspaceQuery = query.input(Scoped).scope(workspace, input => input.workspaceId)
const workspaceMutation = mutation.input(Scoped).scope(workspace, input => input.workspaceId)

class SessionRequired extends Error {
  readonly _tag = 'SessionRequired'
  constructor() { super('Sign in to read your member profile') }
}
class InsertFailed extends Error {
  readonly _tag = 'InsertFailed'
  constructor() { super('Insert did not return the expected row') }
}
class IssueUnavailable extends Error {
  readonly _tag = 'IssueUnavailable'
  constructor() { super('Issue is unavailable') }
}

const teams = {
  list: workspaceQuery.handler(({ db }) => db.select().from(team).orderBy(asc(team.name), asc(team.id))),
}
const members = {
  list: workspaceQuery.handler(({ db }) => db.select().from(member).where(eq(member.active, true))
      .orderBy(asc(member.name), asc(member.id))),
  me: workspaceQuery.handler(({ db, principal }) => {
      if (!principal) throw new SessionRequired()
      return db.select().from(member)
        .where(and(eq(member.accountId, principal.account), eq(member.active, true))).limit(1)
    }),
}
const issueReads = {
  list: workspaceQuery.input(IssueFilter)
    .handler(({ db, input }) => db.select().from(issue).where(matchesIssue(input))
      .orderBy(desc(issue.updatedAt), asc(issue.id)).limit(50)),
  board: workspaceQuery.input(IssueFilter)
    .handler(({ db, input }) => db.select().from(issue).where(matchesIssue(input))
      .orderBy(asc(issue.status), desc(issue.updatedAt), asc(issue.id)).limit(500)),
  detail: workspaceQuery.input(SelectedIssue)
    .handler(({ db, input }) => db.select().from(issue).where(eq(issue.id, input.id)).limit(1)),
  counts: workspaceQuery.input(IssueFilter)
    .handler(({ db, input }) => db.select({ status: issue.status, total: count() })
      .from(issue).where(matchesIssue(input)).groupBy(issue.status)),
  report: workspaceQuery.input(IssueFilter)
    .handler(({ db, input }) => db.select({
      id: issue.id, title: issue.title, status: issue.status,
      teamName: team.name, assigneeName: member.name,
    }).from(issue).leftJoin(team, eq(issue.teamId, team.id))
      .leftJoin(member, eq(issue.assigneeId, member.id))
      .where(matchesIssue(input)).orderBy(asc(issue.id)).limit(100)),
}
const comments = {
  list: workspaceQuery.input(SelectedIssue)
    .handler(({ db, input }) => db.select().from(comment).where(eq(comment.issueId, input.id))
      .orderBy(asc(comment.createdAt), asc(comment.id))),
}
const attachmentReads = {
  list: workspaceQuery.input(SelectedIssue)
    .handler(({ db, input }) => db.select().from(attachment)
      .where(eq(attachment.issueId, input.id)).orderBy(asc(attachment.id))),
}
```

Each local query returns its unexecuted SQL expression. An `async` handler that returns already-fetched rows would lose the intended lazy query/dependency contract. Joins and grouped queries need a supported maintenance plan or explicit recomputation; the SQL is not proof that every current adapter incrementally maintains it. Count queries count filtered rows, not the current 50-item page. The report's left joins retain an issue with a missing/invisible related record; UI renders the absent name accordingly.

`members.me` maps verified account identity to an application member row. An absent mapping means “no visible active member mapping,” not “member ID equals account ID.” Profile/membership updates that must enforce uniqueness or protect invariants belong to authority work. Team/member IDs for pickers come from these queries.

## 5. Local writes and their results

These handlers define all ordinary issue actions called below. They run under one captured local SQL transaction. They must not send email, fetch external data, or mutate a global object; `can` rehearsal and transaction rollback cannot undo those effects.

```ts
const NewIssue = Scoped.extend({ teamId: Id, title: z.string().trim().min(1).max(300) })
const EditIssue = SelectedIssue.extend({ title: z.string().trim().min(1).max(300) })
const MoveIssues = Scoped.extend({ ids: z.array(Id).min(1).max(100), status: IssueStatus })

const issueWrites = {
  create: workspaceMutation.input(NewIssue)
    .handler(async ({ db, input }) => {
      const [created] = await db.insert(issue).values({
        teamId: input.teamId, title: input.title, status: 'open', updatedAt: Date.now(),
      }).returning()
      if (!created) throw new InsertFailed()
      return created // Application PK default ran at this insert; result contains id.
    }),
  edit: workspaceMutation.input(EditIssue)
    .handler(async ({ db, input }) => {
      const [edited] = await db.update(issue).set({ title: input.title, updatedAt: Date.now() })
        .where(eq(issue.id, input.id)).returning()
      if (!edited) throw new IssueUnavailable()
      return edited
    }),
  move: workspaceMutation.input(MoveIssues)
    .handler(({ db, input }) => db.update(issue)
      .set({ status: input.status, updatedAt: Date.now() })
      .where(inArray(issue.id, input.ids)).returning()),
  remove: workspaceMutation.input(SelectedIssue)
    .handler(async ({ db, input }) => {
      await db.delete(attachment).where(eq(attachment.issueId, input.id))
      await db.delete(comment).where(eq(comment.issueId, input.id))
      const removed = await db.delete(issue).where(eq(issue.id, input.id)).returning({ id: issue.id })
      return { removed: removed.length !== 0 }
    }),
  createWithComment: workspaceMutation.input(NewIssue.extend({ firstComment: z.string().min(1) }))
    .handler(async ({ db, input }) => {
      const [created] = await db.insert(issue).values({
        teamId: input.teamId, title: input.title, updatedAt: Date.now(),
      }).returning()
      if (!created) throw new InsertFailed()
      const [added] = await db.insert(comment).values({
        issueId: created.id, body: input.firstComment, createdAt: Date.now(),
      }).returning()
      if (!added) throw new InsertFailed()
      return { issue: created, comment: added }
    }),
  setBody: workspaceMutation.input(SelectedIssue.extend({ text: z.string() }))
    .handler(async ({ db, docs, input }) => {
      const [held] = await db.select().from(issue).where(eq(issue.id, input.id)).limit(1)
      if (!held) throw new IssueUnavailable()
      docs(body, input.id).text.update(input.text)
      await db.update(issue).set({ updatedAt: Date.now() }).where(eq(issue.id, input.id))
      return { id: input.id }
    }),
}
```

The database capture publishes effects, including the generated PK. Transport retry resends those effects; it must not rerun `crypto.randomUUID()`. Independent repeated submission is still a new operation unless a deliberate application idempotency key is supported. A title/time default can likewise execute once per successful captured write, not during receiver replay.

`remove` is one transaction over currently held children and the parent. It is not a global cascade promise over unseen offline children. A late-child tombstone/admission policy remains necessary. `move` returns changed/selected rows; if some requested IDs are absent, the app compares returned IDs rather than reporting that every selected item moved. If “all selected IDs must exist” is the business rule, the handler needs an explicit checked failure before applying changes.

### Submit directly; the write owns its result

No mutation hook is required. The earlier form copied mutation lifecycle into `saving`, `error`, and `write` React state. That was the wrong responsibility boundary. A form owns editable fields; the data layer owns the write and its result. This native form requires no React state at all:

```tsx
function NewIssueForm({ workspaceId, teams, onCreated }) {
  async function submit(event) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const saved = await api.issues.create({
      workspaceId,
      teamId: String(fields.get('teamId') ?? ''),
      title: String(fields.get('title') ?? ''),
    }).committed

    if (saved.isErr()) return showSaveError(saved.error)
    onCreated(saved.value.data)
  }

  return <form onSubmit={submit}>
    <select name="teamId" defaultValue="" required>
      <option value="" disabled>Choose team</option>
      {teams.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
    </select>
    <input name="title" required maxLength={300} />
    <button>Create issue</button>
  </form>
}
```

`showSaveError` is the app's existing notification/error presentation callback, not a state setter, a wrapper that executes writes, or a SyncMesh export. The write supplies the actual error. The procedure schema validates the input; this component does not maintain a second validation/error state. Inputs remain in the form after failure. `onCreated` receives the inserted application row; its `id` supplies navigation.

This follows the responsibility split in [TanStack DB's transaction examples](api-review/tanstack-db-mutations.md): call the operation directly, let the data layer manage its state/rollback, and handle its settlement for navigation or an error notification. DB uses a rejecting `tx.isPersisted.promise`; SyncMesh uses its explicit `Write.committed` Result boundary. This target example relies on the proposed repair that normalizes current startup/scope rejection paths; the [current-usage guide](api-review/current-usage.md) shows today's extra rejection boundary.

There is deliberately no invented `useMutation`, hidden mutation hook, or component-owned pending/error/write mirror. This simple form does not implement duplicate-submission suppression; separate submissions remain separate operations until an explicit domain idempotency policy is provided. A form library can manage input behavior without becoming the owner of write state.

**Reactive data is distinct from error presentation.** TanStack DB live queries update for optimistic rows and rollback, but its inspected transaction fields are not a standalone reactive error store. Likewise, current SyncMesh `useOperation` cannot expose every failed invocation: validation/opening failures can have no ledger row. Reliable library-owned invocation state/error observation remains a data-layer correction, not something to conceal by adding five `useState` calls or requiring a new mutation hook. This guide does not claim an unimplemented global error view already exists.

Local save errors preserve form input. Validation, policy refusal, missing grant, unavailable storage, and stale/missing target are distinct UI cases. An absent edit/body target raises the application's `IssueUnavailable`, which the procedure boundary maps into the write error. The illustrative tagged application errors require inclusion in the final inferred/declared error union; they are not library exports. A deliberate successful no-op returns `{ changed: false, eventId: null, data }`; a changed commit returns `{ changed: true, eventId, data }`. Its live `Write` completes as `no-change` without a durable replicated-operation row. An absent required target must produce a domain failure, not be quietly treated as a successful no-op. Current `NothingWritten` is a tagged error whose semantics must change before the successful no-op example is valid. A multi-row error rolls back the transaction; several independent `api.issues.edit(...)` calls are not automatically a batch.

## 6. Render different views of the same records

Imports for these screens are `useQuery`, `useLiveQuery`, `useOperation`, and `useCan` from `@syncmesh/react`, with React state hooks as needed. Queries are the definitions above; `workspaceId` is the selected authorized directory row's ID.

### Team list, member list, and “my work”

```tsx
const teams = useQuery(api.teams.list({ workspaceId }))
const members = useQuery(api.members.list({ workspaceId }))
const me = useQuery(api.members.me({ workspaceId }))
const myMember = me.data?.[0]
const myWork = useQuery(myMember
  ? api.issues.list({ workspaceId, assigneeId: myMember.id })
  : undefined)
```

Do not pass an empty fabricated ID while the member query is pending. Disabled, pending, failed, no member mapping, and an answered empty task list have different messages. Picker labels are names; submitted IDs are `row.id`. A selected member may become inactive between rendering and submission, so the authority rechecks assignment.

### List and paging

```tsx
const list = useQuery(api.issues.list({ workspaceId, teamId }), { pages: true })
if (list.status === 'pending') return <p>Loading this device's issues…</p>
if (list.status === 'error' && list.data === undefined) return <ReadError error={list.error} />
if (list.status === 'disabled') return <p>Select a workspace.</p>

return <>
  {list.error && <ReadError error={list.error} />}
  <CoverageNotice coverage={list.coverage} />
  <IssueTable rows={list.data ?? []} onSelect={row =>
    navigate({ workspaceId, issueId: row.id })
  } />
  <button disabled={!list.canLoadNextPage} onClick={() => list.loadNextPage()}>
    Load more
  </button>
</>
```

The declaration's `limit(50)` is the page size, and ordering ends in unique `issue.id`. The hook expands the live local window. “No next local page” is not proof that every remote source was exhausted. For a point-in-time export, use an authority export endpoint with snapshot/cursor retention semantics; none is claimed implemented here. Loading thousands of rows through a hook is not an export contract.

### Search and filtered list

```tsx
const results = useQuery(api.issues.list({ workspaceId, teamId, text: searchText }))
const open = useQuery(api.issues.list({ workspaceId, status: 'open' }))
```

Search uses the parameterized `instr` expression above, literal substring semantics, and the current scope's visible local data. It is not a full-text index, typo search, or global-server completeness claim. Input changes create a different query generation; old results must not arrive under the new search label.

### Board and counts

```tsx
const board = useQuery(api.issues.board({ workspaceId, teamId }))
const totals = useQuery(api.issues.counts({ workspaceId, teamId }))
const columns = Object.fromEntries(IssueStatus.options.map(status => [
  status, (board.data ?? []).filter(row => row.status === status),
]))

async function moveSelected(selectedRows, status) {
  const saved = await api.issues.move({
    workspaceId, ids: selectedRows.map(row => row.id), status,
  }).committed
  if (saved.isErr()) return showMoveError(saved.error)
  showMovedRows(saved.value.data)
}
```

Columns derive from one board snapshot, so a cross-column move cannot be represented by mismatched independent status subscriptions. The board is explicitly bounded to 500 rows; show that bound when full. Totals use a separate aggregate over the same filter. These two subscriptions are not a shared atomic render snapshot; if exact count/list alignment is required, the proposed read contract must expose a common frontier or the app must request one combined read plan. Empty local board data is not “this team has no issues” without sufficient coverage.

### Joined report and detail

```tsx
const report = useQuery(api.issues.report({ workspaceId, teamId }))
const detail = useQuery(api.issues.detail({ workspaceId, id: routeIssueId }))
const selected = detail.data?.[0]
const comments = useQuery(selected
  ? api.comments.list({ workspaceId, id: selected.id }) : undefined)
const attachments = useQuery(selected
  ? api.attachments.list({ workspaceId, id: selected.id }) : undefined)
```

`routeIssueId` is parsed and authorized through section 3. The report is one joined SQL view with declared aliases. Related lists use the fetched issue's ID. An empty detail response can mean not present locally, deleted, or not visible; do not leak a forbidden row's existence by promising a separate “forbidden” diagnostic unless the authority permits it. Show “unavailable on this device” under partial coverage and retry/read-authority choices where defined.

`useLiveQuery` is an alternative existing hook, not a third query language:

```tsx
const live = useLiveQuery(api.issues.list({ workspaceId, teamId }))
// live.data is [] before the first answer; check live.answered === 'none'.
// live.state and live.diff support keyed widgets/animations after an answer.
```

A multi-workspace dashboard constructs one answer per authorized workspace and displays each scope's coverage independently. It does not quietly use a local cross-partition join. SSR must open request-scoped resources and dispose them; current hooks alone do not establish hydration or request isolation.

## 7. Authority work, operations, and restart

Assignment is authority work because the business rule checks current active membership and may enforce a concurrent workload limit. A local rehearsal cannot certify that global invariant.

```ts
const AssignIssue = SelectedIssue.extend({ memberId: Id })
const Assignment = z.object({ issueId: Id, memberId: Id })
const assignment = workspaceMutation.input(AssignIssue).output(Assignment)
  .errors({ MemberUnavailable: { message: 'Member cannot receive this assignment' } })
  .authority({ delivery: 'durable', version: 1, offline: 'queue' })

const attachmentWrites = {
  add: workspaceMutation.input(SelectedIssue.extend({
    contentHash: z.string().min(1), name: z.string().min(1),
    mediaType: z.string(), byteLength: z.number().int().nonnegative(),
  })).handler(async ({ db, input }) => {
      const [created] = await db.insert(attachment).values({
        issueId: input.id, contentHash: input.contentHash, name: input.name,
        mediaType: input.mediaType, byteLength: input.byteLength,
      }).returning()
      if (!created) throw new InsertFailed()
      return created
    }),
}

const attachmentAuthority = {
  transferAccess: workspaceQuery.input(Scoped.extend({
    attachmentId: Id, direction: z.enum(['upload', 'download']),
  })).output(z.object({
    hash: z.string().min(1), authorization: z.string().min(1), expiresAt: z.number().int(),
  })).authority(),
}

// Core issue procedure tree. Access definitions are enumerated in api-access.md;
// these names refer to their authority declarations, not library built-ins.
const procedures = {
  workspaces, invitations, joinLinks, memberships, devices,
  teams, members, comments,
  issues: { ...issueReads, ...issueWrites, assign: assignment },
  attachments: { ...attachmentReads, ...attachmentWrites, ...attachmentAuthority },
}
```

The enhanced `.authority({...})` is proposed. There is no new `command` export. Ordinary `.authority()` remains one-shot `Promise<Result<Output, CallError>>`; this statically declared durable variant returns `Promise<Result<Command<Assignment, AssignmentError>, EnqueueError>>`. The definition decides the return type, not whether the radio happens to be online.

The direct call below belongs in an assignment event handler or service workflow. It creates no component-owned pending/error state. Enqueue and business outcome are separate results; the application chooses which completion its user feedback describes.

```ts
const enqueued = await api.issues.assign({
  workspaceId, id: selectedIssue.id, memberId: selectedMember.id,
})
if (enqueued.isErr()) return showQueueError(enqueued.error)
const command = enqueued.value
// command.id is allocated by the operation ledger, not an issue/member ID.
showPendingAssignment(command.id)

const wait = new AbortController()
const outcome = await command.outcome({ signal: wait.signal })
if (outcome.isErr()) return showOutcomeUnavailable(outcome.error)
if (outcome.value.status === 'rejected') return showAssignmentRefusal(outcome.value.error)
if (outcome.value.status === 'cancelled') return showAssignmentCancelled()
if (outcome.value.status === 'accepted') showAssignment(outcome.value.data)
```

An expired retained outcome returns `OutcomeExpired`, not evidence that the command never executed. An accepted outcome can precede this device's materialized assignment update. Aborting `wait` stops that observer, not delivery. Cancel explicitly with `await command.cancel()`: success means the durable sender atomically established that dispatch had not occurred. Otherwise show the typed already-dispatched/uncertain result and continue observing. An accepted assignment is reversed by another authorized domain operation, not by erasing its request. There is no arbitrary optimistic execution of the server body; this first design shows pending intent alongside the last accepted assignment.

### Local operation versus durable command

```tsx
async function saveTitle() {
  const saved = await api.issues.edit({
    workspaceId, id: selectedIssue.id, title,
  }).committed
  if (saved.isErr()) return showEditError(saved.error)
  showLocalSave(saved.value.changed ? 'Saved here' : 'No change needed')
}
async function deleteIssue() {
  const saved = await api.issues.remove({ workspaceId, id: selectedIssue.id }).committed
  if (saved.isErr()) return showDeleteError(saved.error)
  showRemoved(saved.value.data.removed)
  navigate({ workspaceId })
}
<button onClick={saveTitle}>Save title</button>
<button onClick={deleteIssue}>Delete issue</button>

// For an operation selected from persisted history, not a second stateful mutation API:
const recovered = useOperation(selectedOperation
  ? client.$operations.get(selectedOperation.id) : undefined)
```

Each returned write owns its completion. There is no `setWrite`, `setError`, or `setSaving`. The feedback functions only present the result. A deliberate no-op succeeds with `changed === false`; later delivery/correction facts belong to operation history. Several independent calls do not become atomic merely because they came from one component; use the declared multi-row procedure for an atomic batch.

The proposed hook returns `{ state: 'disabled' | 'loading' | 'missing' | 'error' | 'found', ... }`, with `error` on the error branch and `operation` on the found branch. The record's `kind` distinguishes `replicated`, durable `authority`, and the access companion's one-shot `request`; UI renders each family's facts independently. This changes today's record-or-undefined result and `.status()` source to the proposed `.snapshot()` contract. A local write's `committed` answers local persistence. Delivery cursors, signed custody, peer refusal, authority correction, and command business acceptance are separate fields/messages. Do not label a relay receipt “approved.” `useOperation` remains a one-object hook; no `.ref()` and no `(ledger, id)` replacement are introduced.

### Reload: find IDs in persisted state

These ledger extensions are proposed with explicit shapes:

```ts
const page = await client.$operations.list({
  procedure: api.issues.assign,
  workspaceId,
  limit: 50,
  // cursor is previous page.nextCursor, never synthesized by the UI.
})
if (page.isErr()) return showLedgerError(page.error)
showOperationPicker(page.value.rows, async selectedOperation => {
  const record = await client.$operations.get(selectedOperation.id).read()
  if (record.isErr()) return showLedgerError(record.error)
  if (record.value === null) return showOperationMissingOrUnretained()
  const restored = await client.$operations.resume(api.issues.assign, selectedOperation.id)
  if (restored.isErr()) return showResumeError(restored.error)
  showPendingAssignment(restored.value.id)
})
```

`workspaceId` comes from the selected workspace, exactly as in the business call. `api.issues.assign` carries its declared procedure identity and scope binding. Passing that method to `list` or `resume` does not invoke it. The runtime resolves the internal partition; application code supplies no `kind`, generic `id`, partition string or schema declaration.

The shared builder retains the input schema present when `.scope(...)` is declared (`Scoped`) as its scope-input contract. Subsequent inputs add business fields without changing that contract. Listing validates only this retained schema, not the complete assignment input; omitting a required workspace returns an input error rather than listing every workspace. Client metadata and schema retention are proposed additions; they cannot be inferred by inspecting an arbitrary JavaScript projection function.

`resume` validates procedure, version, the stored scope, current account, and outcome schema before returning a typed command. It does not resubmit a new request. The [access companion](api-access.md#5-errors-and-uncertain-outcomes) additionally proposes typed recovery for one-shot authority invocations: those resume to their output Result rather than a durable command. No JavaScript object from the previous process is needed. The ledger is implicitly restricted to the session's account; diagnostics for another account require a separate privileged boundary. `list` returns `{ rows, nextCursor }`; missing/expired history is distinct from storage failure.

### Recover the row created by an earlier local write

The proposal records capture-derived `created: readonly { scope: string; table: string; key: string | number }[]` atomically with a changed local operation. It does **not** retain arbitrary handler `data`. List local creation operations using `{ procedure: api.issues.create, workspaceId, limit: 50 }`, select the operation, and inspect its created locators:

```ts
const read = await client.$operations.get(selectedOperation.id).read()
if (read.isErr()) return showLedgerError(read.error)
if (read.value === null) return showHistoryUnavailable()
if (read.value.kind !== 'replicated') return showWrongOperationKind()
const candidates = (read.value.created ?? []).filter(row => row.table === 'issue')
showCreatedRowPicker(candidates, async selectedLocator => {
  // Scope must match the selected authorized workspace's registry entry.
  // Registry resolution does not grant access; the ordinary detail query checks it.
  const id = Id.safeParse(selectedLocator.key)
  if (!id.success) return showStoredSchemaMismatch()
  const detail = await api.issues.detail({ workspaceId, id: id.data })
  if (detail.isErr()) return showReadError(detail.error)
  showRecoveredIssue(detail.value.data, detail.value.coverage)
})
```

The owner verifies each locator's scope against the selected authorized scope before displaying it or issuing that query. Multiple created issues produce candidates, never an assumption that the first captured row is the desired result. A numeric key stays numeric and uses that table's numeric validator; this example's issue keys are UUID strings. A retained locator establishes historical creation, not current visibility or existence. No-op invocations have no durable replicated record, and expired retention may also produce a missing entry; missing is not evidence of failure.

Current `.get(id)` is thenable and `.status()`-based, and current `unsettled()`/`soleCustody()` already discover delivery/custody populations. The proposed explicit `read/snapshot/subscribe`, bounded listing and command restoration are changes, not absent features renamed as discoveries.

## 8. Session, access, and account change

```tsx
// Proposed facade-compatible useSession signature; today's hook expects $auth.
const session = useSession(client)
const principal = session.principal
const canEdit = useCan(api.issues.edit.can({
  workspaceId, id: selectedIssue.id, title: editedTitle,
}))
```

`principal.account` comes from verified session claims. It is not `selectedMember.id`. `canEdit` is advisory: current `useCan` is a boolean, false before its first rehearsal, and does not distinguish loading from refusal. The proposed invalidation must include relevant account/policy/data changes; current rehearsal subscriptions are narrower. Always handle the actual write result even when the button was enabled.

Interactive sign-in is the host auth SDK's UI. On verified same-account refresh, bridge the resulting session through `client.$session.update(session)`. On sign-out, `await client.$session.signOut()` fences writes and old provider completions before the host clears its credentials. Pending intent and drafts remain account-owned by default. On explicit account change, finish that fence, close the old account-bound runtime/storage view, open the new one, then rebuild directory selections. Never retag old pending operations as belonging to the new account.

A user directory, a signed grant registry, and the peer graph answer different questions: members are people allowed in a workspace; grants bind admissible device writes; peers are reachable devices. Online presence is not a member directory or evidence of permission. Issuance/revocation/private signing methods belong in an issuer/admin workflow, not in the screen's client.

## 9. Documents and presence

The body and row topics were declared in section 2. The proposed generated accessors take typed scope/row input:

```ts
const document = client.$documents.issue.body({ workspaceId, id: selectedIssue.id })
const here = client.$presence.issue({ workspaceId, id: selectedIssue.id })
// here.viewing, here.typing, here.cursor, here.reaction match schema names.
```

Current spelling is `$documents(instance).issue(id).body` / `$presence(instance).issue(id).topic`; the new accessors remove application construction of `workspace:<id>` strings. Accessors do not grant permission.

### Editing a document and observing save failure

```tsx
const text = useRichText(document, value => value.text)
const visibleText = useDocument(document, value => value.text.toString())
// text.value/runs/insert/delete/replace/format/update come from the text adapter.
<textarea value={text.value} onChange={event => text.update(event.target.value)} />
```

The current hook is useful for text transforms, but its `update` returns void. A corrected journaled editor requires a separate document save-state subscription; inventing a successful receipt from `text.update` would be false. Proposed document snapshot states distinguish loading, clean, pending journal/save, refused, and storage failure. Failed edits keep recoverable text; the view can show it or copy it to a draft.

The following save observer is **proposed**, including its status source; it is not claimed to exist on the current document object:

```ts
const stopSaveState = document.subscribe(() => renderDocumentState(document.snapshot()))
renderDocumentState(document.snapshot())
async function saveDocument() {
  const saved = await document.save()
  if (saved.isErr()) return showDocumentSaveError(saved.error)
  showDocumentSaved({ operationId: saved.value.operationId, changed: saved.value.changed })
}
// Owner/editor teardown releases observation; persisted pending journal remains.
function stopEditorObservation() { stopSaveState() }
```

For a deliberate explicit save, proposed `await document.save()` returns `Result<{ operationId: string | null, changed: boolean }, DocumentError>`; current `save()` returns `Promise<boolean>`. A no-change save has `operationId: null`; it does not imply a retained durable operation. The view must not offer operation lookup for that branch. A successful journal/save commits local data, not peer delivery. Closing the editor releases its subscriptions and flushes or preserves the journal according to that contract; it cannot rely on a page-unload async callback to rescue volatile edits. The library owns stable document handles for the client lifetime; no invented current `document.close()` is required.

The defined `api.issues.setBody({ workspaceId, id, text })` is the alternative when replacing text and updating row metadata must share one local transaction. It uses `docs(body,id)` with the declared engine. Rich text concurrent editing and whole-text replacement are different user actions; automatic form autosave should not overwrite concurrent CRDT edits blindly.

### Presence, typing, cursor, and transient reaction

```tsx
usePublish(here.viewing, {}) // Existing payloadless topic hook uses an empty value.
const others = usePresence(here.viewing)
const typing = useTyping(here.typing)
const cursors = useCursors(here.cursor)

<textarea {...typing.inputProps}
  onSelect={event => cursors.move({ offset: event.currentTarget.selectionStart })} />
```

Payloadless topics use `set()` at the lower level; the hook uses its existing empty-value structural interface. The complete neutral form is:

```ts
here.viewing.set()
const stop = here.viewing.subscribe(() => renderViewers(here.viewing.others()))
const stopReaction = here.reaction.onEmit(({ value }) => showReaction(value.emoji))
here.reaction.emit({ emoji: '🎉' })
function leaveEditor() {
  stop()
  stopReaction()
  here.viewing.clear()
  here.typing.clear()
  here.cursor.clear()
}
```

TTL handles an unclean disconnect. `useTyping` owns idle clear behavior; `useCursors` owns leave cleanup. Presence state is conflated; `emit/onEmit` are transient broadcasts, not a durable chat log. Reconnect republishes currently active presence, not historical reactions. Topic values have declared size/rate budgets and scope visibility; encryption/relay visibility must be chosen in deployment. A character offset is a simple presence demo, not a conflict-stable CRDT relative cursor.

## 10. Attachments: local bytes and transfer

`attachment.id` is the app PK from its insert. `contentHash` identifies bytes and comes from storage. Neither is an operation ID.

The proposed file contract separates these stages:

| Method | Proposed result |
| --- | --- |
| `$files.put(bytes)` | `Result<{ hash, byteLength }, FileError>` after durable local byte storage, independent of carriers |
| `$files.upload({ hash, authorization })` | `Result<Transfer, FileError>`; transfer exposes `snapshot`, `subscribe`, `result({signal})`, `cancel` |
| `$files.download({ hash, authorization })` | Same transfer observation; verifies fetched bytes/content hash before success |
| `$files.fetch(hash)` / `$files.stream(hash)` | Whole bytes / incremental verified-read contract; error/cancellation semantics explicit |
| `$files.retain(hash)` / `release(hash)` | Proposed `Promise<Result<void, FileError>>` for persisted local retention ownership; not a remote custody certificate. Current methods return `void`, so this is a semantic migration. |

The `transferAccess` authority handler must also enforce size/retention constraints and token audience; its declared response is not itself an implementation. For a newly local attachment, it can legitimately remain unavailable until the authority observes the attachment row. Keep the locally retained bytes and retry access after that synchronization; offline upload access is not invented. These transfer APIs/results are proposed; current blob `put` also attempts upload and can fail after local storage, and current `stream` is not proof of true incremental fetching.

```ts
async function attachSelectedFile(file, selectedIssue) {
  const read = await Result.tryPromise({
    try: () => file.arrayBuffer(), catch: cause => new Error('Could not read selected file', { cause }),
  })
  if (read.isErr()) return showFileError(read.error)
  const bytes = new Uint8Array(read.value)
  const stored = await client.$files.put(bytes)
  if (stored.isErr()) return showFileError(stored.error)
  const kept = await client.$files.retain(stored.value.hash)
  if (kept.isErr()) return showFileError(kept.error)

  const saved = await api.attachments.add({
    workspaceId, id: selectedIssue.id, contentHash: stored.value.hash,
    name: file.name, mediaType: file.type, byteLength: stored.value.byteLength,
  }).committed
  if (saved.isErr()) {
    // No attachment row owns the retained bytes; release that ownership.
    const released = await client.$files.release(stored.value.hash)
    if (released.isErr()) showFileError(released.error)
    return showAttachmentError(saved.error)
  }
  const access = await api.attachments.transferAccess({
    workspaceId, attachmentId: saved.value.data.id, direction: 'upload',
  })
  if (access.isErr()) return showUploadUnavailable(access.error)
  if (access.value.hash !== stored.value.hash) return showAttachmentChanged()
  const started = await client.$files.upload({
    hash: access.value.hash, authorization: access.value.authorization,
  })
  if (started.isErr()) return showUploadUnavailable(started.error)
  const upload = started.value
  const stopProgress = upload.subscribe(() => renderUpload(upload.snapshot()))
  showUploadControls({
    onCancel: () => upload.cancel(),
    onUnmount: stopProgress,
  })
  // The committed attachment now owns this retained hash until removal.
  return upload // Persisted transfer resumes independently of the component.
}
```

`arrayBuffer` is an explicit small-file example. Large files require a streaming/chunked ingestion contract and size limits; this example does not promise that API. A crash between put/retain/row creation leaves an orphan. Retention bookkeeping needs persisted pending attachment ownership and a delayed reconciliation/GC policy; this sequence is **not** an atomic SQL+filesystem transaction. A failed release is surfaced for reconciliation. Metadata success can coexist with upload failure: show “stored here, not available elsewhere” and keep a retry using the **same hash**.

```ts
// selectedAttachment comes from api.attachments.list in the detail view.
const access = await api.attachments.transferAccess({
  workspaceId, attachmentId: selectedAttachment.id, direction: 'download',
})
if (access.isErr()) return showDownloadError(access.error)
const transfer = await client.$files.download({
  hash: access.value.hash, authorization: access.value.authorization,
})
if (transfer.isErr()) return showDownloadError(transfer.error)
const stopProgress = transfer.value.subscribe(() =>
  renderDownload(transfer.value.snapshot()))
const downloaded = await transfer.value.result({ signal: downloadObserver.signal })
stopProgress()
if (downloaded.isErr()) return showDownloadError(downloaded.error)
const content = await client.$files.fetch(access.value.hash)
if (content.isErr()) return showDownloadError(content.error)
showFile(content.value, selectedAttachment.mediaType)
```

`downloadObserver` is an application-owned `AbortController`; abort stops the wait unless explicitly cancelling transfer. Progress is byte counts/stage from a transfer snapshot, not percentage guessed from elapsed time. The owner releases `stopProgress` on unmount even if the wait is pending. The application-defined `attachments.transferAccess` verifies current caller access and actual attachment→hash linkage in the selected workspace, then returns a scoped, directional, audience-bound expiring authorization. Carriers verify that authorization. The generic file service receives the hash and authorization; it does not know the app's workspace or attachment schema. A denied or expired authorization is distinct from unavailable bytes; obtain a new authorization through that declared procedure, not by extending a token locally. The token/carrier protocol remains proposed. Local `fetch(hash)` consumes already-authorized local bytes within this account-bound client; it is not a network authorization endpoint. Display only supported media safely; uploaded MIME/name is untrusted metadata.

A remote durable-holder acknowledgment is needed before evicting irreplaceable local bytes. “Upload promise fulfilled” alone must state which storage/retention guarantee it represents. Removing an attachment row eventually releases that row's ownership; another row with the same hash can keep it retained. Operation custody and file custody are separate facts.

## 11. Drafts: restore, submit, and forget

Drafts are device-local form state, not a presence payload or replicated issue. Existing draft storage is string-valued with `save/get/forget/onChange/sweep`. The proposed account-isolated facade must enforce ownership, not rely only on a naming convention.

```ts
const Draft = z.object({
  title: z.string(), teamId: Id.optional(), operationId: z.string().optional(),
})
// All values come from session/directory/form selection; JSON avoids delimiter ambiguity.
const draftKey = JSON.stringify(['new-issue', principal.account, workspaceId])
const restored = await client.$drafts.get(draftKey)
if (restored.isErr()) return showDraftError(restored.error)
if (restored.value !== undefined) {
  const decoded = Result.try({
    try: () => JSON.parse(restored.value),
    catch: cause => new Error('Could not decode saved draft', { cause }),
  })
  if (decoded.isErr()) return showDraftError(decoded.error)
  const parsed = Draft.safeParse(decoded.value)
  if (!parsed.success) return showDraftError(parsed.error)
  restoreDraftFields(parsed.data) // UI setter; selected team is revalidated below.
}
const savedDraft = await client.$drafts.save(draftKey, JSON.stringify({ title, teamId }))
if (savedDraft.isErr()) showDraftError(savedDraft.error)
```

`restoreDraftFields` only sets UI state; before allowing submission, verify the saved team ID still appears in the current team's authorized query. An unavailable team preserves the title but requires a fresh selection. Corrupt/older payload offers discard/migration, not a silent empty draft. Save on meaningful edits with app debounce; an expiry policy is optional and must be visible to the user.

```ts
async function submitDraft() {
  const committed = await api.issues.create({ workspaceId, teamId, title }).committed
  if (committed.isErr()) return showDraftError(committed.error)
  const forgotten = await client.$drafts.forget(draftKey)
  if (forgotten.isErr()) showDraftCleanupNeeded(forgotten.error)
  navigate({ workspaceId, issueId: committed.value.data.id })
}
async function discardDraft() {
  const forgotten = await client.$drafts.forget(draftKey)
  if (forgotten.isErr()) return showDraftError(forgotten.error)
  clearDraftFields()
}
```

Draft cleanup is a separate operation after success; its failure must not turn an already committed issue into a failed create or cause automatic resubmission.
On submission, keep the draft while awaiting local commit. If `committed` succeeds, navigate using the returned row ID and `await client.$drafts.forget(draftKey)`; if forgetting fails, show/reconcile the stale draft instead of silently creating another issue on restore. A queued authority workflow stores its returned operation ID alongside the draft and restores the outcome through the ledger after restart.

There is a crash window between an eager local write and a separate draft update carrying its operation ID. A complete “submit once across crashes” form needs atomic draft→operation association or an explicit idempotent submission key in the domain. That is not supplied by two adjacent awaits. Until implemented, restored drafts with uncertain submission state require reconciliation against operation history, not automatic resubmission. `forget` discards the local draft only; it never retracts an already queued/committed operation.

## 12. Recovery, history, and corrections

The proposed `client.$sync.recovery` groups existing recovery concepts. List first, select an actual row, then explain its event:

```ts
const issues = client.$sync.recovery.list()
showRecoveryPicker(issues, selected => {
  const plan = client.$sync.recovery.explain(selected.event)
  if (!plan) return showAlreadyRecovered()
  showRecoveryCause({
    verdict: plan.issue.verdict, message: plan.issue.message, next: plan.next,
    retryDisabled: !plan.retryWorthwhile,
    onRetry: async () => {
      // Explicit Retry button invokes this, not merely selecting a recovery row.
      const retried = await client.$sync.recovery.run()
      if (retried.isErr()) return showRecoveryError(retried.error)
      showRecoveryReport(retried.value)
    },
  })
})
```

`run()` reoffers eligible parked events globally, not only the selected event; it does not fabricate a new author signature or discard refused payload. Current causes include missing-capability and refused. `stranded()` is a separate persisted-write diagnostic; a reset device identity cannot safely re-sign old history and pretend it is the original.

History for the selected row and corrections are separate views. Current `mesh.history(table,key,{partition})` scans the event log; the facade placement of generic history remains unresolved. An application can define an authorized domain history procedure, with retained-range/cost limits, once its supported result contract is selected; this guide does not invent a selected `client.$sync.history` method. Correction display uses the correcting authority, reason, and displaced event; reverting edits submits a new policy-checked mutation and can lose to later concurrent edits.

A view unsubscription, scope detach, membership leave, and destructive forgetting are distinct actions. Detach stops eligible sync interest; it does not revoke membership or erase someone else's copy. Rebuild/eviction are explicit operational actions requiring pending-work and custody checks. Recovery export contains application data and needs an intentional destination; it is not automatic diagnostic telemetry.

## 13. Framework-neutral and collection consumers

The local query descriptor is the same across consumers:

```ts
const call = api.issues.list({ workspaceId, teamId })
const answer = await call
if (answer.isErr()) return showReadError(answer.error)
renderRows(answer.value.data, answer.value.coverage)
```

Existing `watch` is enough for a simple reaction and has explicit cleanup:

```ts
import { watch } from '@syncmesh/orpc'
const stop = watch(api.issues.list({ workspaceId, teamId }), rows => renderRows(rows))
// Owner teardown:
stop()
```

Its callback does not supply the full loading/error/coverage state. Do not replace a user-facing error view with silence when a watch produces no rows. Cancelling observation does not necessarily interrupt an asynchronous reaction already running.

A proposed standalone adapter handles full framework-neutral state without adding `client.$queries`:

```ts
const view = observe(api.issues.list({ workspaceId, teamId })) // PROPOSED export.
const stop = view.subscribe(() => renderQueryState(view.snapshot()))
renderQueryState(view.snapshot())
function disposeView() { stop(); view.release() }
```

`observe` owns one live handle, stable snapshots and idempotent release. It uses the same query/coverage/error contract as the hooks; no `.ref()` converts it into a second object model.

Existing collection integration:

```ts
import { createCollection } from '@tanstack/db'
import { syncmeshCollection } from '@syncmesh/tanstack-db'
const issuesCollection = createCollection(syncmeshCollection(
  api.issues.list({ workspaceId, teamId }),
  { getKey: row => row.id },
))
// TanStack view can derive a selection/projection from this source collection.
// Owner calls issuesCollection.cleanup() when the collection is no longer needed.
```

`syncmeshCollection` returns options, not a constructed collection. Mutations are the defined `api.issues.*` calls; this adapter does not infer inverse writes from an arbitrary joined result. A limited source only supports derivations over that limited source. Its readiness does not represent all read errors or complete global coverage. Pin the TanStack version: its `isPersisted.promise` means the configured mutation function settled, not universal backend acceptance.

For a lower-level adapter author with an already authorized, scope-bound handle, the safe read is:

```ts
const live = handle.live(() => {
  const visibleIssues = handle.read(issue)
  return handle.db.select().from(visibleIssues)
})
const stop = live.subscribe(() => renderQueryState(live.snapshot()))
renderQueryState(live.snapshot())
// Current low-level ready may reject; observe the rejection as well as live state.
const ready = await Result.tryPromise({
  try: () => live.ready, catch: cause => new Error('Live query could not open', { cause }),
})
if (ready.isErr()) showReadError(ready.error)
function dispose() { stop(); live.release() }
```

`handle` belongs to the adapter's scope/caller acquisition path, not to a UI scope string. Direct `handle.db.select().from(issue)` bypasses the procedure layer's automatic read projection. This low-level excerpt is not another recommended client setup or a reason to expose raw `mesh` at every call site.

## 14. Server and deployment contract

The directory's `list` body executes the SQL in section 3 using the verified caller account. `resolve` verifies the caller/device's active membership before issuing scoped enrollment. `create` allocates the **application** workspace ID and inserts its directory and owner membership transactionally. `invitations.accept` verifies recipient identity, token, expiry and redemption rules, then returns membership separately from device enrollment. The [access companion](api-access.md#8-authority-data-and-transaction-contract) defines these transactions, role changes, ownership transfer, links, delivery and revocation outboxes. A typed `.authority()` declaration does none of those things by itself.

The assignment handler's domain operation is concrete: verify caller authority within `workspaceId`; verify issue visibility and that `memberId` identifies an active member of the same workspace; check the workload rule with an isolation/locking strategy that prevents races; update `issue.assigneeId`; return `{ issueId, memberId }`. The server uses its authoritative database, not the sender's optimistic cache.

The proposed durable host protocol is a transaction contract, not an imaginary `serveSecureCommands()` import:

```text
Authenticate request and bind verified account/device/scope.
Validate procedure version, input schema, request identity and authorization context.
Begin authority transaction with isolation sufficient for the assignment invariant.
  Lookup outcome by (account, device, procedure, version, request ID).
  If found: require the same input digest; return the recorded outcome.
  Otherwise: check membership/invariant and compute accepted or rejected outcome.
  If accepted: write assignment effects.
  Persist the typed outcome and optional external-effect outbox row atomically.
Commit transaction before responding.
Retry/replay returns that retained outcome; differing input under the same ID is a conflict.
```

Authentication happens before outcome lookup, so another account cannot read a cached result. The digest is checked within the record; it is not part of a key that would allow a different payload to create another record under the same request ID. Expired outcome retention produces an explicit unknown/expired result, not blind re-execution. Emails/payments outside this database require recipient idempotency/outbox processing; the contract does not claim generic exactly-once execution.

Current `createServer`, `createHandler`, `withMesh`, `httpLink`, and `queuedLink` are real integrations. Their actual server context and transaction shortcomings are in the inventory. `withMesh` requires verified caller context; it is not itself the verifier. `queuedLink` persists retryable requests and exposes pending/drain/settlement, but does not establish the above business transaction. Current convenience HTTP handling of local `Write` results must also be corrected before claiming complete route/mutation parity.

| Runtime | Required ownership decision / limitation |
| --- | --- |
| Browser full host | Own worker/database/identity once; inspect actual OPFS versus memory capability; tabs acquire/release views. |
| Browser follower | Current port client has narrower services. Do not execute the document/file/draft examples on it until those capabilities are implemented. |
| Bun/Node | Open named durable SQL storage once; borrowed driver closes after the client. |
| Expo/native | Native driver, entropy/crypto integration, foreground/network signals; hardware radios may be unavailable. |
| Thin HTTP consumer | Authority procedures only; no fake local SQLite guarantees or offline local mutations. |
| SSR | Per-request authenticated context/resources; no cross-user singleton; hydration/streaming transfer is a separate unsupported contract today. |
| Postgres/Cloudflare DO | Platform transaction, identity, and storage semantics must meet the selected contract; SQLite examples do not prove portability. |

## 15. Current counterparts and limits

These are locators into the existing code, not claims that the proposed blocks above run against it:

| Target example | Existing counterpart | Gap/change |
| --- | --- | --- |
| `client.api`, `$ready/$status/$session` | [client.ts](../../packages/orpc/src/client.ts:40), [options.ts](../../packages/orpc/src/options.ts:316), [auth.ts](../../packages/client/src/auth.ts:35) | Domain root plus `$` members today; proposed runtime members retain `$`; readiness can reject; status/factory opening mismatch. |
| `.scope` / durable `.authority({...})` | [procedures.ts](../../packages/orpc/src/procedures.ts:133), [api.ts](../../packages/orpc/src/api.ts:282) | New declarations/protocol, not supported method overloads. |
| Invitations/membership/device enrollment | [Access source review](api-review/invitation-source.md), [proposed complete surface](api-access.md) | Existing `members.invite` only inserts a row; `requestGrant` returns void; scoped-role grants, atomic enrollment and account-bound invitation lifecycle are proposed. |
| PK default/returning | [from-drizzle.ts](../../packages/schema/src/from-drizzle.ts:164), [manifest.ts](../../packages/schema/src/manifest.ts:352), [keys.ts](../../packages/engine/src/keys.ts:19) | Supported PK restrictions and conditional owner-key inference remain; proposal does not certify arbitrary defaults/PKs. |
| Read hooks/page/window | [use-query.ts](../../packages/react/src/use-query.ts:17), [use-live-query.ts](../../packages/react/src/use-live-query.ts:47) | Existing; stronger coverage and some query maintenance semantics remain proposed. |
| Direct write error handling | [write.ts](../../packages/orpc/src/write.ts:28), [source review](api-review/mutation-source-review.md) | Keep direct procedures and Result settlement; no mutation hook selected. Invocation errors before ledger persistence need an explicit core lifecycle contract. |
| Local write/result/no-op | [write.ts](../../packages/orpc/src/write.ts:28), [api.ts](../../packages/orpc/src/api.ts:359) | Existing eager write; rejection and `NothingWritten` need correction. |
| Operation history/restoration | [operations.ts](../../packages/client/src/operations.ts:28), [use-operation.ts](../../packages/react/src/use-operation.ts:16) | Existing ledger/get/hook; explicit nonthenable lookup, paged list and durable command resume are proposed. |
| Document/presence | [document-types.ts](../../packages/client/src/document-types.ts:9), [presence-types.ts](../../packages/client/src/presence-types.ts:47) | Existing services/hooks; typed accessors/journaling/save result differ. Current broadcast is `emit/onEmit`. |
| Bytes/drafts | [blobs.ts](../../packages/client/src/blobs.ts:11), [drafts.ts](../../packages/client/src/drafts.ts:17) | Existing services; local put versus transfer, persistent ownership and automatic account isolation need design/implementation. |
| Recovery | [recovery.ts](../../packages/client/src/recovery.ts:24) | Existing list/explain/run/stranded; grouped facade is proposed. |
| Watch/collection/raw handle | [watch.ts](../../packages/orpc/src/watch.ts:19), [tanstack adapter](../../packages/tanstack-db/src/index.ts:32), [sqlite handle](../../packages/drizzle/src/sqlite.ts:63) | Existing; full-state `observe` is proposed, low-level read projection is explicit. |
| Server/queue | [server.ts](../../packages/orpc/src/server.ts:82), [http.ts](../../packages/orpc/src/http.ts:65), [queue.ts](../../packages/orpc/src/queue.ts:39) | Existing, with unresolved authenticated transaction/durable outcome contract. |

The remaining gaps are substantive: contested application-key creation, server auth/transaction guarantees, durable command retention/cancellation, query-qualified completeness, document journaling, atomic draft submission association, durable file ownership, and platform capability parity. These examples make those gaps reviewable. They do not make them implemented, safe, or accepted by spelling a plausible method name.
