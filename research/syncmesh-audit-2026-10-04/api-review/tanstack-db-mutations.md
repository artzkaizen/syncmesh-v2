# TanStack DB mutation state: pinned local evidence

Reviewed 2026-10-05 by static source inspection only. No tests, installs, builds, or application execution. Repository: `/Users/jeffersonchukwuka/Developer/kaitosec/.repos/tanstack-db`, revision **`4c5a8de61843d6964a2580aded8a2d027b78e135`**. Paths below are relative to that repository. This is TanStack **DB**, not TanStack Query, and not a claim about later releases.

## What exists—and what does not

**There is no `useMutationState` or `useTransactionState` in this checkout.** A repository-wide symbol search found neither. `packages/react-db/src/index.ts:1–26` exports live-query/provider/hydration hooks and `usePacedMutations`, and re-exports `@tanstack/db`. The DB barrel (`packages/db/src/index.ts:6–29`) exports transaction, optimistic-action, and paced-mutation primitives; it does not provide a mutation-state React hook. There is also no generic React Query-style `useMutation` export in the inspected barrels.

| Actual API | Signature / behavior | Source |
| --- | --- | --- |
| Collection insert/update/delete | Returns `Transaction<T>`; applies configured optimistic mutations and invokes `onInsert/onUpdate/onDelete` through the transaction mechanism | `packages/db/src/collection/index.ts:810–960` |
| `createTransaction` | `<T extends object = Record<string, unknown>>(config: TransactionConfig<T>): Transaction<T>` | `packages/db/src/transactions.ts:316` |
| Transaction config | `id?`, required `mutationFn`, `autoCommit?`, `metadata?` | `packages/db/src/types.ts:183` |
| `transaction.mutate` | `(callback: () => void): Transaction<T>`; grouping scope is synchronous; work after an `await` is outside that ambient scope | `packages/db/src/transactions.ts:393–472` |
| `transaction.commit` | `(): Promise<Transaction<T>>`; starts persistence; separate settlement caveats below | `packages/db/src/transactions.ts:651` |
| `transaction.rollback` | `(config?: { isSecondaryRollback?: boolean }): Transaction<T>` | `packages/db/src/transactions.ts:567` |
| `createOptimisticAction` | `<TVariables>(options) => (variables: TVariables) => Transaction`; wraps synchronous `onMutate` and asynchronous `mutationFn` | `packages/db/src/optimistic-action.ts:54–79` |
| `usePacedMutations` | `<TVariables = unknown, T extends object = Record<string, unknown>>(config: PacedMutationsConfig<TVariables,T>): (variables: TVariables) => Transaction<T>` | `packages/react-db/src/usePacedMutations.ts:93–138` |

`usePacedMutations` returns a stable **function**, not `{ mutate, isPending, error, reset }`. Its implementation uses refs for fresh callbacks and memoization for the pacing strategy; it does not subscribe to a transaction's changing state. It supplies timing/optimistic mutation behavior, not a form mutation-state hook.

## Transaction state and errors

The actual fields are (`packages/db/src/transactions.ts:337–362`; state union in `packages/db/src/types.ts:64`):

```ts
id: string
state: 'pending' | 'persisting' | 'completed' | 'failed'
mutations: Array<PendingMutation<T>>
isPersisted: Deferred<Transaction<T>>
error?: { message: string; error: Error }
metadata: Record<string, unknown>
```

The transaction owns this state; an app should not reconstruct it with unrelated booleans. However, reading `transaction.state` in render does **not** make it reactive: these are mutable fields, and the inspected `Transaction` class has no public `subscribe`/`snapshot` method or mutation-state store. Retaining the object in React state only retains its identity; it does not guarantee rerender on later field mutation.

`isPersisted.promise` is the normal transaction settlement observation. Its source comment at lines 342–352 explicitly says it does **not** inherently prove backend upload, confirmation, or read-back unless `mutationFn` waits for that observation. An empty transaction completes without invoking the mutation function (`transactions.ts:658–662`).

If the active mutation function throws, the transaction normalizes the error, stores `{ message, error }`, rolls back, and rethrows (`transactions.ts:673–689`). Explicit rollback instead rejects the deferred with `this.error?.error`, which can be `undefined`; it is not guaranteed to populate `transaction.error` (`:567–590`). Consequently, `state === 'failed'` does not imply a populated error object.

Two distinctions matter (`docs/guides/error-handling.md:337–347`, backed by `transactions.ts:674,692,695–700`):

- Explicit rollback while persistence is running settles `isPersisted.promise` as rejected; a later mutation result/rejection is ignored, and the outstanding `commit()` call may resolve. Rollback does not undo an already dispatched server side effect.
- A publication listener can throw after persistence succeeded: `commit()` may reject while the transaction stays completed and `isPersisted.promise` resolves. Do not report that listener failure as a failed persisted mutation.

Existing-style usage, with application-selected row identity and a configured collection:

```ts
// `selected` came from a collection query; `todos` has its persistence handler.
const transaction = todos.update(selected.id, draft => {
  draft.completed = true
})

transaction.isPersisted.promise.then(
  () => reportSettlement(transaction.state),
  reason => reportFailure(transaction.error?.error ?? reason),
)
```

This demonstrates the real promise contract. The callbacks are application presentation; they do not require a mutation hook or mirrored saving/error/write state.

## Optimism, rollback, and reactive subscriptions

The optimistic collection view recomputes from active transactions. Completed/failed transactions are excluded from active overlays (`packages/db/src/collection/state.ts:656–688`). Rollback updates state, rejects settlement, calls `touchCollection`, and can cascade to other **pending** transactions that touch overlapping global keys (`transactions.ts:103–116,567–609`). This is not unrestricted rollback of all later transactions, and not rollback of remote committed effects.

Concurrent optimistic transactions layer whole-row snapshots; they are not an independent per-field CRDT merge (`docs/guides/mutations.md:270–277`). Do not transplant that behavior into SyncMesh's committed replicated rows. A refused local transaction can fail atomically; a later authority correction is another durable fact, not removal of a local optimistic overlay that never committed.

`touchCollection()` invokes the collection's internal `_state.onTransactionStateChange()` (`transactions.ts:595–608`). Collections publish visible row changes through public `subscribeChanges(callback, options?): CollectionSubscription` (`collection/index.ts:1094–1125`); unsubscribe via the returned subscription. React live queries follow collection results. **This row-change feed is not a complete transaction/error feed**: no-row/no-op errors and transaction-only transitions need not change a visible row. Private `_state.transactions` is not a public mutation-observer contract.

Virtual row `$synced` means no pending local optimistic writes affecting the row, and `$origin` is local/remote change provenance (`packages/db/src/virtual-props.ts:57–85`). Neither provides an individual failed transaction's error or a form's submission state; `$synced` explicitly does not certify backend confirmation. Collection lifecycle events (`collection/events.ts`) likewise must not be mistaken for a transaction status subscription.

## How upstream applications show the error

The documented user journey is **handler rejects → transaction stores the error and rejects `isPersisted.promise` → optimistic rows roll back → the application displays a toast or other feedback from the rejection**. There is no requirement to add a mutation hook or duplicate transaction state into form booleans just to show an error.

### Collection handler rejects the operation

Exact handler excerpt from `docs/guides/error-handling.md:247–258` (inside its `createCollection` example; this excerpt is not a complete collection configuration):

```ts
onInsert: async ({ transaction }) => {
  const response = await fetch("/api/todos", {
    method: "POST",
    body: JSON.stringify(transaction.mutations[0].modified),
  })

  if (!response.ok) {
    // Throwing an error will rollback the optimistic state
    throw new Error(`HTTP Error: ${response.status}`)
  }

  return response.json()
},
```

The same page's `onUpdate` example throws an `Error` containing the failed HTTP status at lines 290–298. Handler failure is not a separate row field the application must set. The transaction implementation records `tx.error`, rejects settlement and removes optimistic contribution as described above. Validation/synchronous collection-operation errors can also throw before an asynchronous transaction exists; the caller's operation/error boundary needs to cover that when applicable.

### User-facing toast without a mutation hook

Exact upstream example from `docs/guides/mutations.md:1484–1498`:

```ts
const handleCreatePost = async (postData) => {
  // Insert without optimistic updates
  const tx = postsCollection.insert(postData, { optimistic: false })

  try {
    // Wait for this transaction's handler to complete.
    await tx.isPersisted.promise

    // This is confirmed and published only if the handler awaited both.
    navigate(`/posts/${postData.id}`)
  } catch (error) {
    // Show error notification
    toast.error("Failed to create post: " + error.message)
  }
}
```

`toast` and `navigate` are application integration, not TanStack DB functions. The shown example chooses `optimistic: false`: it still uses the same error/settlement mechanism. With ordinary optimistic collection mutation, the live data view updates immediately and rolls back on handler rejection; catching the settlement rejection displays the explanation. No `useState(saving)`, `useState(error)`, or `useState(transaction)` is needed for this one-shot feedback pattern.

Caveat in the upstream snippet itself: `insert` is outside `try`, so synchronous insertion/validation errors require the surrounding event boundary or moving insertion inside `try`. This is evidence of the actual documented error pattern, not a claim that every upstream snippet is complete or strict-TypeScript-clean.

The dedicated error guide at `docs/guides/error-handling.md:262–274` does put insertion inside `try`, awaits `tx.isPersisted.promise`, and logs the caught error. Its subsequent `tx.error` example at lines 302–312 accidentally declares `tx` inside `try` then references it in `catch`; preserve the actual transaction-field evidence but do not copy that scope bug. To inspect `tx.error` after failure, retain the transaction in the containing handler scope or use the rejection itself for presentation.

### A richer transaction visualizer is app-owned in the checked example

`examples/react/paced-mutations-demo/src/App.tsx:165–216` uses the returned transaction's `isPersisted.promise.then(...).catch(...)` to update an application-owned transaction history display and logs `Transaction failed:`. That demo manually maintains its visual history; it does not prove an exported reactive transaction hook exists. Its bookkeeping is not necessary just to toast a failure.

The projects route (`examples/react/projects/src/routes/_authenticated/index.tsx:25–35`) awaits the returned transaction's settlement before redirecting. It contains no local toast or catch; errors escape to the route/application error handling. This is another valid propagation boundary, not built-in TanStack DB error UI.

## What row metadata can and cannot show

A live query can render optimistic versus non-pending rows through `$synced`. That answers a **row-state** question. It cannot reconstruct an attempted insert that failed and disappeared after rollback, distinguish the errors of several attempts touching one row, or display the rejection's message. Use the returned transaction's rejection/error for that attempted action. `$origin` is provenance, not an error channel.

There is no `useMutationState`/`useTransactionState` at this pinned revision. A direct read of `tx.error` is not a reactive subscription. TanStack DB does not automatically render a toast, field error, or modal: application presentation consumes the settlement failure. Its normal live collection query supplies the changed/rolled-back data. No new SyncMesh hook is proposed by this evidence review.
