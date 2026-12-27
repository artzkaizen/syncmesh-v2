# What Syncmesh should take from TanStack DB and oRPC

Completed source investigation, 2026-09-06. No runtime implementation, dependency upgrade or architecture decision was made.

- [Assignment 1: TanStack DB — configuration keys, construction, queries, transactions, persistence, offline execution and hooks](tanstack-db.md)
- [Assignment 2: oRPC v2 beta.33 — builders, OpenAPI keys, contracts, errors, invocation, middleware assessment and integrations](orpc.md)
- [Exact registry versions and local source commits](versions.json)

## Verified versions

| Package | Registry channel | Version |
| --- | --- | --- |
| `@tanstack/db` | latest | 0.8.7 |
| `@tanstack/react-db` | latest | 0.3.7 |
| `@tanstack/offline-transactions` | latest | 1.0.53 |
| `@tanstack/query-db-collection` | latest | 1.2.12 |
| `@tanstack/db-sqlite-persistence-core` | latest | 0.2.20 |
| `@orpc/server`, `@orpc/contract`, `@orpc/client`, `@orpc/openapi` | latest | 1.15.0 |
| Main oRPC packages | beta | 2.0.0-beta.33 |

**Selected oRPC research target: v2.0.0-beta.33, as requested.** Stable v1 is retained only for historical comparison. The registry was queried directly and the oRPC channels rechecked for this update. Search results mentioning TanStack DB 0.6 were stale. The public oRPC docs can describe the beta while `latest` remains 1.x. Earlier conversation mixed these generations; future examples must name the version or clearly identify Syncmesh-only proposed syntax.

## V2 corrections to the earlier report

- Use v2 reusable `error()` classes and `isInferableError`; `safe` now exposes `error`, `data`, `inferableError`, and `isSuccess`.
- Keep HTTP error status mapping at the handler/spec boundary.
- `.input/.output` stack schemas; they do not replace earlier schemas.
- Evaluate modular contract client factories and live Query utilities.
- Keep client/server wire versions compatible; v1 clients cannot be assumed compatible with v2.
- Continue omitting public middleware chains from the proposed Syncmesh API.

## Recommended ownership boundaries

```text
Application
  existing ORM tables + existing table permissions
  shared local command handlers + separate private authority reviewers
          ↓
Syncmesh
  verified actor/scope database context
  atomic SQLite/Postgres event capture
  pending operations, accepted base, authority decisions
  durable recovery and multi-transport routing
          ↓ optional projections / API adapters
TanStack DB                    oRPC
  live UI collections           contracts and builders
  query identity/observers       errors and OpenAPI
  SSR/hydration                  typed clients and query options
```

One component must own durable operations and their IDs: Syncmesh. Do not simultaneously let TanStack offline execution and Syncmesh independently enqueue and replay the same mutation. Do not treat oRPC HTTP retry as operation-level deduplication.

## Adopt / adapt / omit

| Source feature | Decision proposed | Why |
| --- | --- | --- |
| TanStack `DbClient` and descriptor materialization | Adapt | Matches the requested class/provider experience; separate declarations from per-user state |
| Explicit stable collection IDs | Adapt | Needed for persistence, restoration and SSR; namespace for scope |
| `getKey` and Standard Schema | Derive behind ORM adapter | No duplicate table or primary-key definitions |
| Structured query identity and explicit `queryKey` | Adapt | Stable subscriptions/caches; include authorization context |
| Live observers, windowing, last-good snapshot | Evaluate reuse | Useful without forcing developers to abandon Drizzle |
| `useLiveQuery`/provider/SSR patterns | Evaluate reuse | Avoid inventing redundant hooks |
| Offline idempotency, versioned jobs, per-key scheduling | Adapt | Directly helps restart-safe recovery |
| `$synced` as acceptance | Reject | It means absence of pending local optimistic writes, not authority approval |
| Permanent failure removes outbox work | Reject | Conflicts with recoverable editable offline products |
| Storage fallback to online-only | Reject as implicit behavior | Local durable success must remain truthful |
| Synchronous `transaction.mutate()` capture | Do not use as async ORM boundary | Handler awaits must remain in the same database transaction |
| oRPC plain nested objects | Reuse | No repeated `router()` constructors |
| `.input/.output/.errors/.handler/.route` | Reuse/adapt facade | Covers the requested builder and OpenAPI experience |
| Contract/implementation separation | Reuse | Public contracts without private server imports |
| Typed errors and optional safe client | Reuse | Clean promises by default, structured handling when desired |
| In-process procedure invocation | Reuse with scoped runtime | Local handlers run without HTTP; still validate inputs/outputs |
| Rich OpenAPI metadata and converters | Reuse | No hand-maintained API specification |
| Query/mutation option factories | Reuse with local source binding | Familiar hooks; generated keys need scope isolation |
| Public middleware `.use()` chains | Omit from recommendation | User did not ask for this; core checks must not be optional |
| oRPC private internal descriptor mutation | Avoid | Fragile against release differences |

## What changes in the API proposal

### 1. Keep the user's preferred surface

```ts
// Proposed Syncmesh facade, not a claim these methods exist in oRPC.
const createProduct = command()
  .route({
    method: 'POST',
    path: '/products',
    summary: 'Create a product',
    tags: ['Products'],
  })
  .input(createProductInput)
  .output(productOutput)
  .errors({
    PRICE_NOT_ALLOWED: {
      message: 'This price cannot be accepted',
      data: publicPriceIssueSchema,
    },
  })
  .handler(createProductLocally);

export const api = { products: { create: createProduct } };
```

`command()` and `.onAuthority()` are Syncmesh extensions, not oRPC exports. V2 supports `.route` through its official OpenAPI extension; our facade can expose it directly. V2 errors omit HTTP status: configure `errorStatusMap` consistently on the HTTP handler and OpenAPI generator. Ordinary command handlers ship with the client. Server-only authority reviewers are separate registrations. HTTP route metadata never contains `execution` or `offline` keys. Actual authority-only contracts may use `.authority().offline('queue')`; ordinary offline product creation does not.

No `read(products)` wrapper returns. The adapter owns automatic scoped authorization on `context.db` and transaction handles. Unsupported queries fail closed before execution.

### 2. Use table-local ORM extraction

```ts
// Proposed convenience; retain existing policy combinators.
tables: {
  products: drizzleTable(products, {
    partition: 'workspace',
    allow: productPermissions,
  }),
}
```

Extract schema and key metadata. Do not auto-sync every table in a pool. Private Postgres and auth tables remain excluded unless explicitly projected with appropriate visibility. Do not force TanStack's entire collection config into this application declaration.

### 3. Separate three different error experiences

- An invalid local call rejects its promise; optional safe conversion can return structured data/error.
- A durable command waiting on the network remains saved locally; a timeout is a wait/route issue.
- A later authority rejection is persisted operation state. It does not retroactively reject a resolved promise or silently erase the product.

Copy oRPC's typed error contract, not the assumption that one request/response is the entire operation lifetime. Copy TanStack's typed issue and last-good-data patterns, not permanent outbox removal.

### 4. Decide hook names only after the binding is real

TanStack DB's current live-query hooks and oRPC's Query option factories are different capabilities. A promise-based query factory does not subscribe to local SQL changes. V2 also offers `liveOptions` for async-iterable snapshots; a scoped SQLite subscription could feed it, but that bridge still needs implementation. A proposed `useQuery(api...queryOptions())` example must prove how local folds invalidate/update it. A TanStack DB adapter can drive `useLiveQuery`, but should remain optional if it adds another in-memory database layer without sufficient benefit.

### 5. Keep distinct identity fields

| Identity | Required meaning |
| --- | --- |
| Scope/table ID | Stable collection ownership and access boundary |
| Row ID | Same product across client/server and retries |
| Query key | View identity including relevant scope/actor/policy/schema/input |
| Operation ID | Durable user action, reused across retries |
| Attempt ID | One delivery attempt, not a new operation |
| Authority epoch | Trusted service incarnation/fencing boundary |
| Storage incarnation | Custody receipt lineage; not authority identity |

An HTTP `operationId` in OpenAPI names an endpoint. It is **not** the per-invocation durable operation ID. Neither library's query key should become an idempotency token.

## Concrete validation work before adoption

| Prototype | Pass condition |
| --- | --- |
| Scoped ORM → live projection | Same typed table/query surface; no manual read wrapper; unauthorized sources cannot affect joins/counts |
| Client descriptor reuse | Two actors/scopes in separate clients cannot share rows, hydration, credentials or query results |
| Offline product create/edit/restart | Product, edits and IDs survive; no network required to read/edit |
| Private authority rejection | Client retains original work and actionable decision; later dependent edits remain recoverable |
| Multi-table async command | All awaited reads/writes/events/receipt commit together or roll back |
| oRPC validation/commit ordering | Invalid output cannot look like a clean pre-commit failure after changes already committed |
| Reconnect on a different transport | Same durable operation reaches authority once logically; no duplicate insert or effect |
| Old command version | Durable work remains parked with upgrade/migration options, not removed from outbox |
| OpenAPI generation | V2 route metadata, input/output/error schemas and matching errorStatusMap, auth and queued-operation responses match runtime |
| Storage pressure | No durable-success response unless the local event/intent transaction committed |

## Evidence and limits

Reviewed released TypeScript sources, public type declarations, package entry points, local docs and selected regression tests. Selected tests cover invocation validation, middleware context/short-circuit behavior, cancellation, storage failure and offline recovery. This was a read-only source study of those libraries, not test execution or a production readiness audit. Source paths and immutable commit links are embedded in each report.

Only research files and fresh source checkouts were created. Existing reference checkouts, runtime source and lockfiles were left unchanged. The next step is a bounded compatibility prototype, not a wholesale rewrite or automatic adoption of both runtimes.
