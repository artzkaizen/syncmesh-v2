# Adversarial review of the correction proposal

Reviewed 4 October 2026 against `api.md` as read during this review, the current API inventory, and the local/web reference reviews. Line numbers below refer to that revision and may move during correction. This is documentation and static source review only: no tests, builds, installs or application execution. The usage guide is being rewritten and is deliberately not certified by this review.

**Verdict:** the direction is materially better: preserve the real procedure API, use one client owner, remove implicit application-key encoding, distinguish existing and proposed features, and retain typed local/remote outcomes. The following issues still prevent calling the proposal complete or its examples reliable. They are concrete corrections, not a recommendation to add another framework.

## P1 — Correct before presenting the main examples

### 1. The opening React snippet teaches an eager write during render

**Location:** `api.md:39–43`; `api.md:186` correctly calls writes eager.

The example places `api.issues.edit(...)` directly after `useQuery(...)` under “A screen imports only the API and the hook it uses.” A reader naturally copies both into a component body. That issues a write on render, potentially again on a render caused by that same write.

**Required correction:** put the edit in a named `onSave`/`onSubmit` handler and show the button/form event invoking it. Keep query descriptor construction in render. This is an especially important first impression because the user explicitly objected to the client examples.

### 2. The primary-key support statement overclaims auto-increment rejection

**Location:** `api.md:91` says the schema “rejects unsupported/composite/auto-increment arrangements.”

**Evidence:** the updated [current API review](current-api.md#3-identity-and-id-provenance) explicitly says a blanket SQLite auto-increment rejection is not established. `packages/schema/src/from-drizzle.ts:101–115` rejects named serial column types and generated/generated-identity metadata. `packages/schema/src/drizzle-runtime.ts` does not include SQLite `autoIncrement` metadata. `packages/schema/src/table.ts:130–173` establishes the one nonnullable text/UUID/integer PK restriction.

**Required correction:** state those exact importer checks separately from the design warning that independent offline sequences collide. Do not replace “unsupported for safe offline allocation” with “the importer rejects it.” The application-owned-ID correction is sound; the supporting compatibility claim still needs precision.

### 3. Restart recovery promises an inserted application ID without specifying durable result retention

**Location:** `api.md:111` says to recover the inserted row ID from the operation result; sections 6–8 discuss `Write`/operation records, but no proposed persisted local-result contract is given.

**Evidence:** `packages/storage/src/operation-store.ts:24–38` stores operation/event identity, label, time, status and correction. It contains no application result or created-row locator. `packages/orpc/src/api.ts:413` returns `{ eventId, data: ran.value }` from the live handler call. An existing operation row therefore cannot simply recreate `committed.value.data` after process loss. Zero's successful mutators cannot return data at all; Drizzle `.returning()` proves a handler-local result, not restart persistence.

**Required correction:** mark typed local-result recovery as a separate proposed addition and specify the minimum mechanism: persist a supported versioned result/created-row locator with the same transaction, or reconstruct through an explicitly defined domain query. Show where the created ID comes from on reopen. Until that choice is made, say that ledger recovery establishes operation status but not arbitrary `T` returned by the old JavaScript handler. Also state retention/expired-result behavior so forgotten output cannot be mistaken for “write did not happen.”

This is central to the user's ID-provenance objection; it cannot remain hidden in “recover its result.”

### 4. `useOperation` is called preserved while its required contract is being changed

**Location:** `api.md:21–22`, `:232–242`.

Preserving the one-object hook call is good. However, proposed `Operation` exposes `snapshot()`, while the current hook calls `status()`. The current hook returns `OperationRecord | undefined`, cannot distinguish loading/missing/read failure, and constrains status to `applied | blocked | superseded`. The proposed durable command statuses are different.

**Evidence:** `packages/react/src/use-operation.ts:3–19`, `:42–57`; current `OperationRef` in `packages/client/src/operations.ts:35–41`.

**Required correction:** say explicitly that the call form is retained but the observable interface and hook result change. Give a small discriminated snapshot shape for disabled/loading/missing/error/found and operation kind, or declare that exact result shape unresolved. Do not claim a command satisfies the current hook structurally. Keeping `useOperation(object)` does not require keeping its current ambiguity.

### 5. The mutation no-op and durable-command terminal-result unions are incomplete

**Location:** `api.md:197`, `:219–224`.

The no-op proposal says `changed: false` and no event, but does not specify the successful changed branch, whether `data` remains available, or how an allocated operation ID appears in the ledger if no event exists. The command lifecycle includes `cancelled`, but `outcome()` is described only as accepted/rejected. A consumer waiting while another screen cancels the command needs a defined settlement.

**Required correction:** show small explicit result unions rather than more prose: changed/no-op with precise `eventId` availability; accepted/rejected/cancelled or a documented cancellation error for the outcome wait. Choose how no-op records are retained or state that they are not durable. A no-op result cannot be forced into today's `OperationRow` with mandatory peer/sequence metadata without a change.

## P2 — Resolve design omissions and reduce migration ambiguity

### 6. The new facade still needs a complete disposition of existing services

**Location:** `api.md:49–63`, `:230–287`, `:291–303`.

`client.sync` currently groups transports, peers, routes, coverage, scopes and recovery by prose. The inventory is exhaustive about current members, but the proposed facade does not say precisely where useful current `$schema`, `$accounts`, grant inspection/renewal, history, corrections, revert, telemetry and flush go. Some belong in a separate privileged surface; others are useful read-only app features. “Core/adapter APIs remain available” does not tell a migration author how to use them after the app object loses `$mesh`.

**Required correction:** add a compact current-member → proposed placement / advanced-only / removed / unresolved table. Do not invent a method for every export. Explicitly classify the omitted services and keep common-screen use small. This would demonstrate actual API correction rather than moving the existing clutter into one `sync` bag.

Suggested dispositions for that table, without inventing an entire new tree:

| Existing service | Recommended disposition | Detail still needing a decision |
| --- | --- | --- |
| `$query` / raw driver query | Remove from ordinary application facade; explicit adapter/driver integration only | Borrowed drivers are already held by their owner; access to an adapter-owned driver needs a deliberate advanced seam. Do not call arbitrary SQL read-only or policy-scoped. |
| `$schema` | Preserve declaration inspection as a read-only advanced capability | Exact accessor can remain unresolved; not required to open every screen or discover workspace instances. |
| `$grants` | Separate read-only grant inspection from issuer-key issue/renew/control | Signed issuer actions belong to privileged integration; local registry `revoke` must not be presented as global revocation. |
| `$accounts` | Device-account linking/attestation integration, distinct from session auth | Explicit authority/caller requirements and accessor needed; do not move it into `session` merely because both say account. |
| `$inspect`, telemetry | Preserve read-only diagnostics/devtools support | Give diagnostics an intentional supported seam if the owned mesh is no longer exposed. |
| `$flush` | A narrowly defined `client.sync.flush()` is a reasonable direct migration candidate | Transport drain only; no authority acceptance/custody promise, and no silent success after failed opening. |
| History, tombstones, corrections | Application-facing queries or explicit read-only history/operation capability | Keep scope/policy and retained-history limits; choose placement rather than exposing raw engine state. |
| Revert/canRevert | Explicit domain compensation/advanced operation capability | State new-write semantics and authorization; no generic rollback guarantee. |

The table should name unresolved access paths honestly; it need not make all of them new client namespaces.

### 7. One startup state is recommended, but pre-open behavior remains a choice rather than a contract

**Location:** `api.md:52–55`, `:79–83`.

The proposal says a pre-ready write “either waits for readiness or returns the same opening failure.” It also promises consistent optional-service availability without specifying what a caller sees for a getter during opening, unsupported adapters or missing configuration. Those are exactly the lifecycle inconsistencies being corrected.

**Required correction:** choose a simple rule for ordinary calls, for example stable descriptors/services with calls awaiting the common readiness result and reporting capability errors afterward; narrower client types omit unavailable services. Alternatively mark this specific decision unresolved and avoid presenting the constructor as a complete contract. Keep client lifecycle (`opening/ready/failed/closed`) distinct from per-transport/offline status: a ready local client can legitimately be offline.

This does not need a large capability framework. A small availability table is enough.

### 8. The scope proposal needs to show which existing ambiguity it removes without duplicating the schema

**Location:** `api.md:117` and schema/procedure sections.

Declaration-time scope mapping addresses a real source defect: routing currently guesses from input names. However, every declaration requiring another mapping can become the same repeated ceremony the user disliked if it duplicates partition information already declared by the table/router group. The text calls generic syntax illustrative while still prescribing it as required.

**Required correction:** show one actual proposed scoped declaration, including a domain input whose ID field has a different name; show whether related procedures share a scoped builder and how bootstrap/global/local procedures differ. State whether mapping runs after input validation/transformation. That proves the new mapping solves real cases instead of adding another mandatory fluent method mechanically. No per-call `.on()` or `.ref()` should be reintroduced.

### 9. The completeness claim runs ahead of the explicit coverage evidence

**Location:** `api.md:293` says examples cover bootstrap, CRUD, batch/no-op, joins, paging, operations/history, collaboration, files/drafts, server/queue and runtimes.

The current inventory records surfaces accurately, but inventory coverage and connected usage-example coverage are different. A topic appearing in a table is not a complete example. In particular, another-device attachment retrieval, recoverable created IDs, browser follower constraints, aggregate coverage, command cancellation races and auth switching need actual flows or a clearly labeled unresolved gap.

**Required correction:** after the example rewrite, link each claimed journey to its exact section and mark it complete, partial/app helper, proposed, or unresolved. Do not claim every low-level export needs a tutorial. Use the declared application-facing scope to show what was covered and what deliberately remains design work.

## Reference and scope checks that passed

- The proposal correctly attributes the exact client wrapper to our design judgment, not an upstream mandate.
- It preserves named business procedures, Drizzle and existing `useQuery`/`useLiveQuery` choices rather than introducing a replacement ORM or third hook.
- It now explains that owner-key inference is conditional and `keys: "natural"` exists, while avoiding the false claim that opting out alone repairs admission semantics.
- Extending the existing authority declaration is a defensible candidate; the text correctly states it is proposed and that `queuedLink` already exists without supplying full command guarantees.
- The main document's reference paragraphs do not mix Jazz local-source signatures with its newer alpha web API. Detailed release-channel caveats remain in the reference files.
- Query completeness, peer custody, authority outcomes and local durability remain distinct. Renaming the facade is not presented as fixing those protocols.
- The unresolved list candidly names the largest protocol decisions. The objections above are narrower places where the examples or concrete result shapes still overrun that caution.

## Review boundary

This review does not request implementation or runtime checks. The next pass should read the rewritten examples against these contracts, checking every imported/proposed symbol, every generated/selected ID path, and disposal/error paths. Resolving an objection requires updating the document or explicitly retaining it as an unresolved limitation; agreement between agents is not validation.

## Resolution pass after the main document revision

Reread `api.md` on 2026-10-04 after the synthesis incorporated the review. The statuses below supersede the initial wording where corrected; they are documentation outcomes, not evidence of implemented behavior. The old usage examples were not reread while their replacement was in progress.

| Objection | Status | Evidence in the revised proposal |
| --- | --- | --- |
| 1. Eager write during render | Resolved in the main snippet | Edit is now inside `onSave`, while only the query description is constructed with the hook |
| 2. Auto-increment overclaim | Resolved | PK type/composite restrictions, explicit serial/generated importer checks and uninspected SQLite metadata are separated |
| 3. Restart application result | Substantially addressed; locator encoding/selection needs precision | Live handler `data` is no longer claimed recoverable; proposed atomic capture-derived created-row locators have retention and authorization limits |
| 4. Operation hook contract | Resolved as a proposed breaking change | The `.status()` → `.snapshot()` migration is explicit; disabled/loading/missing/error/found and replicated/authority kinds are distinguished |
| 5. No-op and cancelled outcomes | Resolved at contract-design level | `Commit<T>` distinguishes changed/no-op; eventless no-op is not a durable event record; cancelled is a terminal command outcome and expired outcome has a distinct error |
| 6. Existing service disposition | Resolved as a common-path design, advanced migration explicitly incomplete | Migration table classifies each omitted service; undecided advanced accessors are not disguised as implemented namespaces |
| 7. Pre-open behavior | Resolved at proposal level | Stable service objects, shared readiness wait/error, unsupported/unconfigured distinction, closed behavior and independent transport health are stated |
| 8. Scope mapping ceremony | Semantics addressed; usage example review pending | Mapping occurs after validation/transformation; related procedures reuse a scoped builder; bootstrap/global scopes remain explicit |
| 9. Completeness claim | Pending final example coverage review | Section 12 still claims journey coverage; verify it against rewritten sections before recording resolution |

### Created-row locator assessment

The revised mechanism is appropriately narrower: capture supplies the application's actual created keys; a restart reopens a normal authorized query rather than reexecuting the mutation or inventing a row key. The document explicitly states that locators are proposed, are retained with operation records, do not recover arbitrary handler `T`, and do not prove current row existence or permission. Those limits address the core provenance objection.

Two details should be made explicit before examples depend on the shape:

1. The stated `key: string` must not become a new user-facing primary-key representation. An integer application key needs lossless decoding back to its integer value. An input validator such as `z.number()` does not itself decode a string. Either preserve the supported native `string | number` key value and validate against table metadata, or define an opaque encoded locator with a versioned table-key codec. Do not silently coerce UUID/text/numeric keys or reintroduce a mesh-prefixed ID.
2. One mutation can create multiple rows in the same table. A locator array does not tell the UI which is the principal created issue. The workflow must select explicitly or show all captured creations; it must not use the first matching table locator as a universal main-row assumption. Single-row create examples may enforce their own cardinality.

A locator design is not required to serialize every custom handler result. Keeping those separate avoids unnecessary result-journal machinery while giving the normal create-and-reopen journey a concrete path.

### Locator follow-up and current-usage review

The subsequent `api.md` revision changes locator keys to native `string | number`, requires type-preserving versioned serialization and table validation, and explicitly rejects choosing the first locator when multiple same-table rows were created. **Objection 3 is now resolved at proposal level.** Arbitrary handler output remains deliberately unrecoverable unless another contract provides it.

Read [current-usage.md](current-usage.md) separately, without rerunning or extending source research. No blocking documentation objection was found. It accurately labels excerpts rather than claiming a runnable end-to-end app; explains storage-only startup and missing hosted configuration; admits the current workspace directory is absent; traces selected team/member IDs and the live create result; distinguishes current local assignment from proposed authority commands; and limits ledger/queued-link recovery claims. The extra Result wrapper is explained as a current implementation burden rather than a desirable final client API.

One nonblocking clarification remains useful: persisting a returned domain ID in application state does not cover the crash window between the local mutation committing and that separate state write. The guide already says current ledger lookup cannot recover typed handler output; it should retain that limitation when discussing navigation/draft persistence. Final proposed-example completeness review remains pending.

### Final scope and coverage follow-up

The completed [example design review](examples-design-review.md#final-reread) resolves the remaining review statuses. Shared scoped query/mutation builders are shown, while bootstrap/global syntax is explicitly unresolved; objection 8 is addressed without pretending the missing syntax exists. The guide's coverage index now marks concrete examples, host contracts and unresolved flows, resolving objection 9 as a documentation-honesty issue. Created-row locators, operation snapshots, no-op receipts and command outcomes are aligned with this proposal. All nine initial objections are now corrected or explicitly represented as design limitations; no implementation or runtime validation is implied.
