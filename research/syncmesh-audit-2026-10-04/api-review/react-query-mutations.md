# React mutation lifecycle: TanStack Query comparison only

Reviewed **5 October 2026**. This evidence was gathered while comparing React Query and TanStack DB after the user rejected manually coordinating React saving/error/write state. **The user subsequently explicitly rejected a `useMutation` hook. A Query-shaped SyncMesh adapter is not selected, and this document is comparison evidence only.** No new public API follows from this research. It does not install dependencies, execute examples or change library source.

The selected correction keeps the existing direct `Write.committed` Result contract and presents expected failures through the application's notification boundary, with no separate saving/error/write state and no mutation hook. TanStack DB's direct transaction completion/error pattern is reviewed separately. The facts below explain what Query does; they do not override that choice or recommend wrapping SyncMesh with another lifecycle layer.

## Sources and version boundary

Official v5 documentation, retrieved 2026-10-05:

- [Mutations](https://tanstack.com/query/v5/docs/framework/react/guides/mutations): mutation states, callbacks, consecutive calls, promises, retry, persistence and serial scopes.
- [Optimistic updates](https://tanstack.com/query/v5/docs/framework/react/guides/optimistic-updates): pending variables, cross-component `useMutationState`, concurrent mutations.
- [PersistQueryClient](https://tanstack.com/query/v5/docs/framework/react/plugins/persistQueryClient): cache lifetime, hydration, persistence/discard behavior.

Pinned `TanStack/query` revision: **`1d2cf91305c11d5e8cfc78355ba9d596c4643628`**, commit timestamp `2026-10-05T03:41:28Z`. Its React Query package declares version **5.104.1**. This is a read of that source revision, not a claim that all unversioned docs or installed SyncMesh dependencies match it. Temporary fetched evidence is in `/tmp/syncmesh-tanstack-query-review`.

| Source at pinned revision | Concrete behavior inspected |
| --- | --- |
| [useMutation.ts](https://github.com/TanStack/query/blob/1d2cf91305c11d5e8cfc78355ba9d596c4643628/packages/react-query/src/useMutation.ts#L187) | One `MutationObserver`, subscribed through React external-store semantics; `mutate` catches its promise rejection; `mutateAsync` exposes the rejecting promise; `throwOnError` can throw during render |
| [mutationObserver.ts](https://github.com/TanStack/query/blob/1d2cf91305c11d5e8cfc78355ba9d596c4643628/packages/query-core/src/mutationObserver.ts#L175) | Reset detaches rather than cancels; each mutate builds a cache mutation and moves this observer to it; result derives pending/error/success/idle flags |
| [mutation.ts](https://github.com/TanStack/query/blob/1d2cf91305c11d5e8cfc78355ba9d596c4643628/packages/query-core/src/mutation.ts#L300) | Calls/awaits `mutationFn`, default retry zero, awaited lifecycle callbacks, success/error state transitions |
| [useMutationState.ts](https://github.com/TanStack/query/blob/1d2cf91305c11d5e8cfc78355ba9d596c4643628/packages/react-query/src/useMutationState.ts#L78) | Selects an array of matching cache mutations; not just the latest hook invocation |
| [hydration.ts](https://github.com/TanStack/query/blob/1d2cf91305c11d5e8cfc78355ba9d596c4643628/packages/query-core/src/hydration.ts#L204) | Default mutation dehydration includes paused mutations; serialized state does not capture executable mutation functions |
| [Network mode guide](https://github.com/TanStack/query/blob/1d2cf91305c11d5e8cfc78355ba9d596c4643628/docs/framework/react/guides/network-mode.md) | Default `online` gates work on connectivity; `always` is appropriate for work that does not require network access |

The older standalone `reference/useMutation` and `reference/useMutationState` documentation endpoints returned HTTP 500 during this retrieval; no claims rely on their unavailable bodies. The guide and pinned implementations supply the cited behavior.

## What the observer already does

- The hook owns `status`, `isPending`, `isError`, `error`, `data`, `variables` and `reset`. Components need form values, not parallel saving/error bookkeeping.
- `mutate(input)` is an event-friendly fire-and-observe call. Its rejection is retained as observer error state; it does not return a promise to await. `mutateAsync(input)` returns a promise that rejects on failure and must be handled by its consumer.
- Hook-level lifecycle callbacks run for each mutation. Per-call callbacks passed to `mutate` apply to the latest observed invocation and do not run after its component has unmounted. Durable bookkeeping cannot live only in those callbacks.
- Multiple calls run concurrently by default. This hook observes its latest call; it does not become a ledger of all prior calls. `useMutationState` selects all matching cached mutations, and `useIsMutating` counts pending ones. A shared `scope.id` serializes matching cache mutations; it does not create a SQL transaction or solve idempotency.
- `reset()` clears the observer's displayed result. It does not cancel an executing mutation, reverse a local commit or delete SyncMesh's durable operation record. Unmounting similarly releases observation, not the underlying application transaction.

These facts explain how Query avoids duplicated lifecycle state when an application elects to use it. They are not a reason to introduce a hook after the user has rejected that interface.

## Why the unselected Query adapter would have added work

The considered `useMutation(api.issues.create)` signature is neither a current SyncMesh export nor the native TanStack Query signature. Native React Query takes an options object with `mutationFn`. **Do not add or document that candidate as the selected application API.**

Its integration costs explain why “use Query” was not merely a cosmetic change:

| Query fact | Consequence for the unselected wrapper |
| --- | --- |
| A fulfilled promise is success | Returning a fulfilled SyncMesh `Result.Err` would incorrectly invoke success handlers; a wrapper would need an error-convention bridge |
| Default network mode is `online` | Ordinary Query scheduling could pause otherwise valid offline local writes or durable enqueue |
| Each mutation execution invokes its function | Retrying a function that starts a new eager write could allocate a new row/operation rather than retry the existing captured work |
| Observer/cache identity differs from operation identity | A wrapper would need a separate association between latest invocation, concurrent cache entries and durable ledger records |
| Success means its configured promise resolved | Query cannot decide whether that boundary means local commit, accepted command, replicated materialization or merely enqueue |
| Cache persistence restores serializable cache state | It cannot replace SyncMesh's transaction/result/intent retention and could accidentally introduce a second retry scheduler |

The direct Result-based action path avoids introducing this bridge. Existing write completion and operation identities remain separate facts; a notification consumes the failure without constructing another public state machine.

## Failure and concurrency traps

**Resolved Result is not failure to Query.** Query decides success from promise resolution. An application deliberately integrating Result-returning work with Query would need to translate its error convention. No such bridge is selected here, and this is not a reason to make SyncMesh's direct Result API throw.

**Observer error does not always prove the write failed.** In the pinned implementation, hook/cache `onSuccess` and `onSettled` callbacks are awaited in the mutation execution path. A callback throwing after the underlying commit can lead to mutation error state even though the database write succeeded. Keep necessary commit bookkeeping in the transaction/protocol; presentation callback failures must not trigger blind resubmission. Async callbacks can also extend `isPending` beyond the underlying commit.

**One observer is not every submission.** Repeated calls detach the observer from prior mutations while those mutations continue. Use one observer per independent form/action, or `useMutationState` for an aggregate pending view. Do not assume a single latest `operation` field represents every bulk item. Use a domain batch mutation for one atomic multi-row operation; `Promise.all` or shared Query scope only orchestrates independent operations.

**Per-call navigation is intentionally ephemeral.** A callback such as `mutate(input, { onSuccess: navigate })` can be appropriate for the still-mounted form. Its absence after unmount is not lost transaction data. Restart recovery comes from SyncMesh's retained operation/created-row locators, not navigation callbacks.

## TanStack DB and cache ownership

TanStack DB's collection/live-query layer can supply list, filter, join and board/detail projections independently of a React Query mutation observer. Direct TanStack DB transactions have their own completion promises. A mutation hook is not required merely because a live view uses TanStack DB.

The default mutation guide's `invalidateQueries` / `setQueryData` examples concern data owned by the Query cache. They should not be copied mechanically for a SyncMesh live collection that already receives committed row changes. Avoid a second `onMutate` optimistic row overlay on top of SyncMesh's local commit unless the product explicitly needs a distinct pre-commit prediction contract. Rejection rollback of an optimistic Query cache is not rollback of an already committed replicated event.

Any TanStack DB `transaction.isPersisted` promise inherits its mutation function's chosen completion boundary. It is not independent proof of remote custody, authority acceptance or offline persistence.

## Persistence is not the operation ledger

The v5 guide describes persistence/resumption of paused mutations, but only serializable mutation state is stored. After reload, a default registered `mutationFn` is required because functions cannot be serialized; `resumePausedMutations` without it can fail. Cache GC, persistence `maxAge` and a changed `buster` can discard state. The default dehydration predicate includes paused mutations, not every successful/error result forever.

Consequently, Query cache persistence is not a substitute for SyncMesh's durable intent/effects and stable operation identity. No Query persistence integration is selected by this correction. Query persistence neither closes the draft-to-operation crash window nor implements command idempotency, typed outcome retention or file custody.

## Selected correction

The replacement examples use the existing direct business call in the event handler, consume its `Write.committed` Result, present a failure through an application notification, and navigate with the returned application row ID when needed. They add neither `useMutation` nor manual saving/error/write state. This file preserves the rejected alternative's source evidence only; the direct TanStack DB transaction/error examples supply the closer comparison for the selected interface.
