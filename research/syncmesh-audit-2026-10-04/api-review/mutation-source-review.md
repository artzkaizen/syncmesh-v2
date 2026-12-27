# Mutation lifecycle review

Static source review of direct mutation calls and lifecycle ownership. Documentation only; no implementation changes, tests, builds, installs, or example execution. The user explicitly rejected introducing `useMutation`; the earlier hook recommendation is abandoned. This review proposes no replacement observer hook and no component-owned saving/error/write state.

## What exists

- `packages/react/src/index.ts` exports query, operation, and permission hooks, but no mutation lifecycle hook. `useOperation` is a durable-record observer, not a submission controller.
- `packages/orpc/src/api.ts:353` constructs an eager `Write` with an immediately allocated invocation ID. Its `committed` promise waits for client readiness before running input validation and the transaction. Call the procedure from an event handler or application action, not during rendering.
- `packages/orpc/src/api.ts:377` validates before executing the handler, but after readiness. Scope opening and document setup precede the `Result.tryPromise` transaction boundary. Readiness failure, scope acquisition, and an unexpectedly throwing validator can therefore reject `committed`, despite its nonrejecting JSDoc. The proposed nonrejecting contract requires repair at this boundary; documentation must not pass responsibility to every form silently.
- `packages/orpc/src/validate.ts:20` reports `InputInvalid` or `SchemaNotSynchronous`; `InputInvalid` currently retains a joined message, not structured per-field issues. A field-error UI would require preserving those issues in the proposed error contract.
- `packages/orpc/src/write.ts:69` observes ledger rows through `status/subscribe`. It does not expose pending/input/error/output state. A failed write or eventless no-op may never have an operation row, and a failed ledger read does not become a distinguishable operation error. `useOperation` alone cannot manage mutation lifecycle.
- `packages/orpc/src/api.ts:76` returns `{ eventId, data }` on changed success; eventless writes currently produce tagged `NothingWritten`. The main proposal's changed/no-change success union is an explicit semantic correction, not today's receipt.
- `CallError` is currently `Error` (`packages/orpc/src/api.ts:93`). Exact inferred mutation error unions remain a proposal; arbitrary handler errors must not disappear from that claim.
- `packages/orpc/src/authority-call.ts` makes one authority call with one request ID per invocation. It does not create the proposed durable command/outcome contract. The existing queued link must not be described as proof that a command was accepted by the business authority.
- `packages/tanstack-db/src/index.ts` provides collection sync options and accepts explicit mutation bindings. It does not supply an inferred form-submission lifecycle or invert arbitrary query projections into writes.

## Direct result consumption

An event handler can consume its own result without copying lifecycle state into the component:

```ts
// Uses the proposal's corrected nonrejecting committed contract.
async function submit(input) {
  const saved = await api.issues.create(input).committed
  if (saved.isErr()) return showCreateError(saved.error)
  navigate({ workspaceId: input.workspaceId, issueId: saved.value.data.id })
}
```

`showCreateError` is presentation. It is not a hidden query, transaction, or lifecycle controller. The result supplies application output and event metadata; the write's invocation ID must not be used as the created issue ID. The example does not create a loading indicator or a durable error history by implication. Those capabilities require a selected runtime contract; substituting a differently named hook would not meet the user's correction.

In current-source examples, callers must also account for rejected readiness/setup promises. A source-compatible action boundary can use `Result.tryPromise` around the complete call and await, then distinguish its outer failure from the inner returned `Result`. In the proposed API, the library should normalize expected failures once so this wrapper is unnecessary at ordinary call sites. This is an existing boundary defect, not a reason to prescribe component state.

Successful local transactions update live queries through committed folds. Views should render that data rather than maintain a second optimistic row copy. A failure before commit leaves no successful row change for a query to display. Removing local error state does not make that failure inferable from an unchanged issue row.

## Three different records

| Information | Existing source | Limit |
| --- | --- | --- |
| Application row and query result | Captured database transaction and live query | Describes domain state. An unchanged row cannot explain invalid input, startup failure, or an unsuccessful attempted create. |
| Durable operation row | `packages/storage/src/operation-store.ts:24`: event identity, label, timestamp, applied/blocked/superseded status, optional correction | Recorded with a committed event. Does not store every attempted invocation, arbitrary handler output, validation errors, or eventless no-ops. |
| Telemetry | `packages/engine/src/telemetry.ts:6`: mutate/fold counts and durations; mesh transport/presence/blob measurements | Operational measurements, not a retained correlated submission-error record or authoritative business outcome. |

`packages/orpc/src/write.ts:36` says a refusal is reported on telemetry, but the inspected binding has no failure emission and the current engine/mesh telemetry union has no invocation-error payload. Therefore the document must not claim that ignoring `.committed` reliably presents every failure elsewhere. `createWrite` consumes a rejected commit in its internal listener, which prevents that listener's unhandled rejection; it does not publish a usable typed submission failure.

A runtime-owned invocation/error record would be new work. Its requirements include correlation with the already allocated invocation ID, failures before an event exists, account/scope attribution, explicit memory versus disk retention, discovery after an action is no longer mounted, and a policy for sensitive inputs. A storage-open failure cannot be promised durable in the failed store. Its exact public access contract remains undecided; this review does not invent one.

## Semantics to retain without a new hook

- Local `committed` success means durable local commit. Later delivery, custody, correction, and authority refusal remain separate operation facts. An eventless successful no-op in the proposal has no durable event row.
- Each direct call has independent identity and result. Account/navigation changes must suppress obsolete UI continuations at the application owner boundary, without cancelling or retagging committed work. A presentation failure does not turn an already committed transaction into a write failure.
- Retrying a procedure is a new invocation and can mint a new application ID. Retransmitting captured effects is different. Uncertain outcomes require reconciliation; no automatic replay is implied.
- Ordinary authority calls return their validated response. Proposed durable authority calls return an enqueue result containing a command; its later accepted/rejected/cancelled outcome supplies the business decision. Queue persistence is not business success, and unavailable/expired outcome history is not business refusal.
- Existing `useOperation` can observe a selected durable operation. It cannot manufacture missing precommit errors or arbitrary output, and the user has not asked for a second mutation hook around it.

The required correction is to keep direct calls and honest result boundaries, remove redundant component lifecycle state, and identify the missing runtime error record plainly. Renaming an observer or importing a new hook does not satisfy that correction.
