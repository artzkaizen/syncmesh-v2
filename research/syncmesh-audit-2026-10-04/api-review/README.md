# API review: evidence, corrections, and decisions

**4 October 2026. Source review and documentation design only. No implementation changes, installation, builds, application execution, or tests in this review round.** The worktree is anchored at `638eed6020d34540b35c4b0777b27cb75cc28f59` and contains substantial pre-existing changes; that commit alone does not identify the reviewed source.

The earlier API proposal is not a trustworthy reference for implemented behavior. It mixed declarations with actual behavior, introduced features that already existed under different signatures, treated planned APIs as usable, and exposed replication identity as an application key. This review treats both the code and the previous proposal as subjects of investigation.

## Independent assignments

| Review | Assignment and artifact | Evidence standard |
| --- | --- | --- |
| Existing API | [Current API inventory](current-api.md): public entry points, members, results, lifecycle, implementation gaps, stale prior fixes | Follow exports into implementation; cite file/line; distinguish source findings from executed evidence |
| Local reference repositories | [Local reference review](local-references.md): client construction, IDs, queries, mutations, identity and lifetime | Record repository path and revision; read implementation/examples, not package descriptions |
| Public primary documentation | [Web reference review](web-references.md): current external API examples and limitations | Record exact page, retrieval context and maturity; do not equate current docs with released stable packages |
| Current usage | [Existing API excerpts](current-usage.md) | Source-traced calls using the existing Issues schema and procedures; no execution claimed |
| Synthesis | [Correction proposal](../api.md) and [usage examples](../api-examples.md) | Every adopted pattern has a current problem, rationale and compatibility consequence |

The primary agent owns synthesis and resolves disagreements. Agent agreement is not proof. A claim needs a source, and a proposed guarantee still needs implementation before an application can depend on it.

## Evidence labels

- **Current:** located in the working-tree public surface and followed into the relevant implementation. Read-only inspection does not establish crash/race behavior.
- **Source finding:** a specific control-flow/type/ownership mismatch visible in source. No runtime reproduction is claimed in this round.
- **Reference:** a pattern observed at a pinned local revision or named public documentation page; its architecture and version constrain its relevance.
- **Proposed:** an API or semantic change recommended here, not an existing export.
- **Unresolved:** a decision lacking a complete mechanism or evidence. It stays visible rather than being hidden behind sample syntax.

Historical test results elsewhere in this audit describe earlier work. They do not validate this API proposal and were not rerun for this review.

## Corrections to earlier statements

| Earlier claim/example | Finding | Required correction |
| --- | --- | --- |
| `id: mesh.newKey()` is the normal create input | Application keys and protocol identities were conflated | Application schema/domain owns the PK; create returns it; separately specify contested creation |
| Every ordinary ID conflicts with owned-key mode | `keyMode` only infers ownership from explicit insert/write owner rules, with a natural-key opt-out | Explain conditional current behavior; no blanket claim of incompatibility |
| `createClient({ schema, procedures, storage: sqlite() })` provides default identity storage | `named` needs an identity or a supplied driver/stores driver | Show actual configured storage today; make default boot a proposed repair |
| `syncmeshReact(createClient(...))` necessarily gates database opening | Factory sees the synchronously returned client as ready; it does not automatically await `$ready` | Do not present this wrapper as a reliable database readiness boundary |
| `$status` reports startup failure | Rejection records `refused`, while status still falls back to `OPENING` | Propose one observable startup state including failure |
| `Write.committed` never rejects | Boot rejection and pre-boundary handle opening can reject | Normalize those paths as a correction; do not claim the current guarantee |
| `useOperation` is new | It is already exported and takes one operation object | Preserve the one-object hook; stop inventing `(ledger, id)` as current |
| `mesh.on(key).db` reads are automatically policy filtered | Low-level `db` and `read(table)` are separate; procedure context wraps reads | Remove unsafe direct-table examples; retain low-level documentation with its actual boundary |
| Server handlers already receive a verified caller and one atomic command transaction | Convenience `createServer` and separate `withMesh` integration have different contracts | Mark request authentication, caller binding, transaction and idempotency integration as concrete repair work |
| All planned operations are additive | Key semantics, facade shape, ledger thenability and coverage changes break contracts | State migration/version costs explicitly |
| A coverage field makes the query complete | Current coverage is weaker than a predicate-qualified proof | Preserve honest local/partial display; no settled-to-global-existence shortcut |
| File/document/presence APIs can be summarized as “stay as shipped” | Their behavior, failure and durability differ substantially | Document each existing member and proposed delta, including ownership and cleanup |

Source locations and further findings are in the current inventory. The following references require particular caution: local upstream clones can be ahead/behind the web docs; Jazz's SQL API is a version-specific alpha; TanStack documentation contains different generations of construction examples; Zero is not a durable unlimited-offline authority-free system. These facts constrain analogies rather than invalidating all patterns from those projects.

## What would make this proposal trustworthy to use

A reader should be able to move from a proposed call to (1) its current counterpart or explicit absence, (2) the source explaining the gap, (3) the recommended contract, (4) an example with input provenance and ownership, and (5) the unresolved limitations. The public-surface inventory is the coverage boundary. It is not a claim that every platform behavior has been exercised or that an unimplemented protocol has been proven correct.

## Independent challenge and resolution

The synthesis received two independent challenge reviews: [source fidelity](source-review.md) and [design/coherence](design-review.md). These preserve the original objections; follow-up status distinguishes corrected text from unresolved implementation work.

| Objection | Resolution in the proposal |
| --- | --- |
| Application PK conflated with protocol key | App owns generation and PK; create result supplies the live ID; current conditional owned-key enforcement and unresolved contested creation are explicit |
| Presence names / merge families invented | Corrected current names to `emit/onEmit`; exact scalar strategies `lww/max/min/counter/merge`; documents are separate |
| PK importer claims too broad | Specific PostgreSQL serial/generated checks stated; unchecked SQLite autoIncrement metadata disclosed |
| Eager mutation in React render | Moved to a save event handler |
| Typed no-op described as missing | Current `NothingWritten` acknowledged; proposed success union and eventless ledger policy stated |
| Hook compatibility overstated | One-object call retained, but `.status()` to `.snapshot()` and richer hook result explicitly breaking |
| Created ID recoverable after restart without persistence | Current ledger lacks returned data; proposed capture-derived created-row locators persist atomically; arbitrary handler output is not recoverable |
| Cancelled command left outcome wait undefined | Added terminal cancelled outcome, separate wait abortion, and result-expiry behavior |
| New facade hides old capabilities | Added disposition table, including explicitly unresolved advanced accessors |
| Namespacing presented as readiness fix | Stated lifecycle repairs independent of the ergonomic `.api` choice |
| Pre-open service behavior ambiguous | Added stable-object/readiness/capability/closed behavior table; offline is separate from open lifecycle |
| Repeated/inferred scope ceremony | Mapping after validated input, shared scoped declarations, explicit bootstrap/global/local boundary |

This review does **not** establish implementation readiness. Contested creation, durable authority outcomes, completeness proofs, document/file durability, several advanced API placements and migration mechanisms remain explicitly unresolved in [the proposal](../api.md#12-coverage-and-unresolved-decisions). The source inventory covers the public families reviewed; examples are a separate usage-coverage boundary, not proof that every exported helper has a complete application tutorial.

## Connected-example review

The rewritten [usage guide](../api-examples.md) received separate [source/signature review](examples-source-review.md) and [journey/design review](examples-design-review.md). Findings prompted explicit policy defaults and session guards, supported SQL column naming, corrected typing heartbeat, returning-row guards, effectful actions in event handlers, scoped file authorization supplied by an app procedure, document/draft failure examples, and explicit observer cleanup.

The [coverage index](../api-examples.md#coverage-index) states what each section provides. Ordinary creation/selection/views, command observation/restoration, collaboration, file transfer, drafts and recovery have concrete examples. Host authentication, bootstrap declarations, offline directory routing, SSR, generic history/undo and several crash/retention protocols remain partial contracts or unresolved decisions. Neither reviewer certifies executable compatibility or a finished API implementation.

The [current usage companion](current-usage.md) was separately reviewed for source fidelity and ID provenance. It preserves the current awkward error boundary rather than quietly teaching the proposed guarantee as existing behavior.

## Scope of edits and verification

This follow-up changed research Markdown only. It performed source/document review and local documentation-link inspection; no installs, builds, tests or example execution. The working tree already contained extensive implementation changes, which are not attributed to this API review. Historical execution evidence in the parent audit remains labeled as historical.

The review began on 4 October 2026 and its final documentation pass continued into 5 October in the workspace timezone. Reference retrieval dates and pinned upstream revisions remain as recorded in their evidence files.


## Follow-up: direct mutations and error ownership, 5 October

The previous review missed a basic ownership problem: the form manually copied mutation progress/error/write identity into React state. The user rejected that example and explicitly rejected replacing it with a `useMutation` hook. Both patterns have been removed from the selected guide.

- [TanStack DB mutation evidence](tanstack-db-mutations.md) follows its actual transaction state, handler rejection, optimistic rollback, settlement promise and application toast examples at a pinned local revision. It distinguishes reactive rows from transaction error presentation.
- [React Query comparison](react-query-mutations.md) records the different observer/cache approach; that hook-based interface is not selected.
- [SyncMesh write source review](mutation-source-review.md) identifies which errors never reach an operation row and why current telemetry is not an invocation-error store.

The revised form/edit/delete/batch/draft examples call procedures directly and consume their existing completion boundary. They contain no component-owned saving/error/write state and no mutation hook. Notification callbacks present supplied errors; they do not recreate lifecycle state. The proposed normalization of current rejecting completion paths remains necessary. Library-owned reactive invocation-error records remain an explicit contract gap, not a facility fabricated in the examples. Only research Markdown changed; no implementation, builds, tests or example execution.


## Naming correction: retain the runtime `$` prefix

The user clarified that SyncMesh-owned client operations retain the existing `$` convention. The proposal and connected examples now use `$sync`, `$operations`, `$documents`, `$presence`, `$drafts`, `$ready`, `$status`, `$close`, and the proposed renamed `$session`/`$files`. Application calls remain unprefixed. Nested members inside a runtime namespace remain ordinary methods, such as `client.$sync.recovery.list()`. Configuration keys and actual upstream APIs are unchanged.

Earlier review passages considering unprefixed runtime namespaces are superseded by this naming decision. Grouping services under `$sync`, moving business procedures under `api`, and renaming `$auth`/`$blobs` remain separate proposals; restoring the prefix does not make those changes implemented. Only the research documents changed.

## Follow-up: invitations, membership and device access, 5 October

The user identified the missing invitation lifecycle. The [access API companion](../api-access.md) now defines the complete proposed endpoint shapes for this workspace-access model, plus connected picker, administration, inbox, acceptance, membership, ownership and device views. It replaces `workspaces.join` with explicit invitation acceptance followed by device resolve/attach. The main guide now links and follows that contract.

Three agents supplied fresh evidence and challenged the concrete draft:

| Evidence | Independent draft review |
| --- | --- |
| [Existing invitation/grant/account source](invitation-source.md) | [Source fidelity and runtime prerequisites](invitation-review-source.md) |
| [Pinned Better Auth and Jazz repositories](invitation-references.md) | [API coherence and connected usage](invitation-review-design.md) |
| [Official invitation documentation](invitation-web.md) | [Invitation lifecycle and account boundaries](invitation-review-lifecycle.md) |

The synthesis adds distinctions the previous short example omitted: administrative ID versus redemption secret, account membership versus device grant, resend versus reissue, delivery failure versus failed creation, remove versus detach, and historical request recovery versus current role state. Review prompted explicit public-preview authentication, issuer revision invalidation, removal cutoffs for old links, monotonic profile projection, post-dispatch uncertainty, paginated views and targeted record refresh.

Current grants carry one role and the registry retains one grant per device. Different workspace roles require an explicit protocol/registry migration; the proposed per-workspace API cannot be built by silently registering independent current grants. Device challenge/proof/register and scope attach are also proposed contracts, not hidden working infrastructure. One-shot request recovery extends the proposed operation model to a third `request` family, with protected bodies, replay deadlines and retained outcomes. The review files preserve initial objections and append re-review status.

This addition changes research Markdown only. No installs, implementation edits, tests, builds, typechecking or example execution. Local document links and fence structure are inspected as documentation. Remaining bootstrap/enrollment/grant/revocation/projection protocols, per-form pending association, and the main proposal's broader gaps remain explicit; this review does not certify a finished SDK.

All three reviewers completed a final bounded recheck. The source prerequisites are explicit; the original lifecycle/design contradictions and follow-up pagination/retry ambiguities were corrected. Their appended dispositions distinguish resolved document findings from unimplemented protocols. Local links and paired code fences were inspected across the eleven main/access/review documents with no missing targets or unmatched fences.

## Correction: keep internal scope descriptors out of application calls

The user rejected the operation-list example's caller-constructed scope descriptor. The selected proposal now takes `procedure: api.issues.assign` and the ordinary `workspaceId` field. Client method metadata supplies procedure identity and the declared scope binding; the scoped builder retains its scope-input validator before business inputs are added. Listing never invokes the mutation, requires no imported partition declaration, and rejects missing required scope input. Resume also takes the client method, not the procedure-definition module. This metadata contract is proposed work; it is not inferred from arbitrary projection functions. Main contracts and access/restart examples are aligned. Documentation only; no implementation edits or tests.
