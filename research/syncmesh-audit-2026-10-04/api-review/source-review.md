# Adversarial review of the correction proposal

Reviewed `api.md` and `api-review/README.md` on 4 October 2026, after the current-source inventory was written. This review used read-only source inspection. No tests, installs, builds, or application execution. Findings refer to the reviewed draft's line numbers; the owning agent may subsequently change them. This is a challenge record, not a second proposed API.

## Must correct before treating the draft as source-faithful

### S1. Current presence member names are wrong

`api.md:261` labels `publish` and `onMessage` as current topic members. The actual `Topic` has `emit` and `onEmit`, alongside `set`, `clear`, `peers`, `others`, and `subscribe` (`packages/client/src/presence-types.ts:47–75`). `usePublish` is a React hook, not a topic's `publish` member.

**Correction:** show `emit/onEmit` in the current column. If renaming them is intended, put that explicitly in the proposed column and document migration. The recommendation need not rename working methods merely to avoid a suffix the user criticized elsewhere.

### S2. The current scalar merge-strategy list invents families

`api.md:132` describes existing field merge strategies as “LWW, counter, set/order/numeric/JSON/document strategies as supported.” The actual scalar `StrategyName` is `"lww" | "max" | "min" | "counter" | "merge"` (`packages/kernel/src/strategy.ts:22`). Numeric columns allow the first four; JSON allows `lww`/`merge` (`packages/schema/src/strategy.ts:5–17`). Documents have a separate engine contract. A set modeled as rows and fractional ranking modeled as a column are application patterns, not exported scalar strategies named set/order.

**Correction:** use the exact supported scalar matrix and explain row-set/order patterns and document CRDT engines separately. “As supported” does not rescue a list that implies missing strategies exist.

### S3. No-op motivation reopens a problem already repaired

`api.md:193` correctly marks `changed: false` as a proposed change from `NothingWritten`, but ends by saying applications should not parse an error message for “already done.” The current `NothingWritten` is a publicly exported tagged error with a `path` (`packages/orpc/src/errors.ts:38–54`; `packages/orpc/src/index.ts:57–63`). `research/api-friction.md:60` already records this old untagged-string problem as closed.

**Correction:** describe the actual tradeoff: `Err(NothingWritten)` already permits a typed no-op branch; the proposal moves no-op into a success variant and preserves useful handler output even with no event. State the migration rather than implying typed no-op detection is absent. Also do not assume every no-op is successful business completion; a handler that silently finds no target is an application decision unless it explicitly throws a domain failure.

### S4. The operation object change also changes the React hook contract

`api.md:232–240` preserves the one-object hook and proposes `Operation.read/snapshot/subscribe` instead of a thenable entry with `status`. This is a sensible explicit proposal, but the current hook requires and calls `.status()`, not `.snapshot()` (`packages/react/src/use-operation.ts:16–19`, `:54`). The new example cannot use the shipped hook unchanged. It also cannot display new structured missing/loading/storage-error states if the hook continues returning only `OperationRecord | undefined`.

**Correction:** explicitly list `useOperation`'s accepted structural type and result-state migration beside ledger thenability. Preserve the one-object call convention while acknowledging the implementation/type change. Specify whether `Write` retains `status` for compatibility, gains `snapshot`, or an adapter bridges it; do not claim all three already satisfy one shape.

### S5. Known primary-key importer overstatement

`api.md:91` says unsupported/composite/auto-increment arrangements are rejected. The parent agent already identified this correction: specific PostgreSQL serial/generated-identity columns are rejected (`packages/schema/src/from-drizzle.ts:101–115`), but `DrizzleColumnInfo` does not inspect SQLite `autoIncrement` (`packages/schema/src/drizzle-runtime.ts:11–21`).

**Correction:** keep separate (a) one supported nonnullable text/UUID/integer primary key, (b) explicitly rejected importer features, and (c) unsafe offline-generation strategies that are not comprehensively detected. Do not label all unsafe patterns mechanically rejected.

## Proposed-contract gaps to resolve or label explicitly

### S6. Cancellation is terminal in one place but absent from outcome semantics

`api.md:220` includes `cancelled` as a lifecycle state, while `:221` defines `outcome({signal})` as observing accepted/rejected outcomes only. A successful cancellation followed by restart/reopen leaves no specified answer for an outcome waiter. This is not an implementation claim; it is an internal omission in the proposed contract.

**Correction:** say whether cancellation produces an explicit terminal outcome or a typed wait result such as `CommandCancelled`. Keep cancellation distinct from aborting the wait. The same rule must apply to live observation and restored operations.

### S7. Removing the mesh escape hatch leaves several ordinary capabilities without target names

The facade table (`api.md:49–63`) maps many services and explicitly removes public `client.mesh`. The current inventory includes `history`, `deletedAt`, `revert`, `canRevert`, `corrections`, `delivered`, `received`, and diagnostics (`onTelemetry`, `inspect`). Sections 6/8 discuss some behavior, but a reader cannot find the proposed public member through which a detail screen gets tombstone/history evidence or performs undo. The draft must not imply that putting source exports in an inventory makes the target API complete.

**Correction:** add a current-to-target disposition table for every remaining app-facing family: retained under a named namespace, replaced by a procedure/operation method, advanced-only, removed, or unresolved. Privileged issuer controls can move to admin; row history and tombstone evidence are not inherently privileged admin operations. The user asked for an exhaustive usable interface, so these holes matter even when the underlying behavior is described.

### S8. The facade comparison mixes a naming preference with lifecycle repair

`api.md:69` says retaining the flat client preserves machinery and multiple readiness doors, making it “compatibility surface only.” Yet `:79–83`'s single startup state, consistent optional capability availability, and explicit ownership can also be implemented with the existing flat client and `$` services. Moving application methods under `.api` does not itself fix those defects. The alternate design is being dismissed partly on a problem shared by both candidates until repaired.

**Correction:** label the namespace choice an ergonomic recommendation, and compare migration cost/collision avoidance/import readability separately from startup semantics. Retain the explicit sentence that references do not prove one exact facade. A user can reject `$` while still deserving an accurate explanation of what the breaking change buys.

### S9. A no-op success needs an exact result shape before examples rely on it

`api.md:193` proposes `changed: false` with no event but does not show the full discriminated union against changed writes, whether handler output survives, or whether an operation record is persisted for a no-op. Those decisions affect `write.id` lookup after restart and the examples that navigate using `committed.value.data.id`.

**Correction:** state the complete shape, or label the no-op return contract unresolved. In particular, distinguish a no-op with a meaningful returned existing row ID from a failed create that produced no row. Avoid implying an operation ID always maps to a durable record when nothing was recorded.

## Coverage observations

The current-source inventory is broad enough to cover the assigned package boundary and clearly excludes full engine/wire/security verification. The proposal points to it instead of pretending a short summary covers every export. That is appropriate. Source-fidelity problems above are localized; the stronger improvements are explicit current/proposed labels, corrected identity provenance, existing `queuedLink` acknowledged, server caller-binding limits, current `useQuery`/collection integration, and explicit unresolved creation/durability protocols.

`api-review/README.md` correctly distinguishes working-tree source from its HEAD anchor. The recorded HEAD matches `638eed6020d34540b35c4b0777b27cb75cc28f59`. Its evidence labels and no-execution statement match this review. No additional factual blocker was found in that file. Its synthesis row promises a current problem/rationale/compatibility consequence for every adopted pattern; S4, S7, and S8 identify where the main proposal has not yet completely fulfilled that promise.

The new examples were not reviewed in this pass; their owning agent was still rewriting them. No claim is made that every cross-document reference or proposed usage block is already consistent.

## Resolution review after the primary agent's revision

Re-read the modified main proposal and inspected the relevant source signatures again. These dispositions concern documentation only; none means the proposed behavior is implemented.

| Finding | Disposition |
| --- | --- |
| S1 presence names | Resolved: current column now says `emit/onEmit`. |
| S2 merge strategies | Resolved: exact scalar strategy list, document engine separated. |
| S3 typed no-op | Resolved: current tagged `NothingWritten` acknowledged; proposed success is a semantic choice; absent required targets still domain failures. |
| S4 operation hook migration | Resolved: hook/type and `Write.status` migrations explicit, new observation-state union specified. |
| S5 primary-key importer | Resolved: specific refusals versus uninspected SQLite metadata distinguished. |
| S6 cancelled outcome | Resolved: terminal union includes cancellation and separates observation abort/error. |
| S7 target dispositions | Addressed as a scoped proposal: mapping now assigns/defers remaining families, with generic history/tombstone/undo destination still explicitly unresolved. That is honest incompleteness, not a finished target API. |
| S8 facade rationale | Resolved after a second edit: both paragraph and candidate table separate namespace ergonomics from readiness/ownership repair. |
| S9 no-op receipt/journal | Resolved: explicit changed/event union, handler data preserved, no durable no-op operation row promised; creation locators are separately proposed and typed. |

[Current usage](current-usage.md) was added as a separate source-derived comparison, using the existing Issues app's actual procedure signatures. It does not conceal absent workspace discovery, rejected startup/commit promises, attribution inputs, local count limits, or missing typed result recovery. The proposed example rewrite remains a separate review pass.

The primary agent also corrected the current-usage shutdown excerpt to `await driver.close?.()`: `nodeSqliteDriver` returns the public `SqlDriver` type, whose close member is optional even though this concrete implementation supplies it. This is a documentation type-fidelity correction, not evidence of a typecheck run.
