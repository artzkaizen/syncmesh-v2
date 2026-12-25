# Proposed usage guide: design and completeness review

Reviewed 4 October 2026 against the rewritten `api-examples.md` and `api.md`. This pass checks connected usage, ID provenance, lifecycle, failure paths and coverage claims. Another reviewer checks current library signatures; the author is concurrently aligning operation, no-op and locator snippets. No code was executed, installed, built or tested. Findings below identify the text as first read and can be closed in a follow-up record.

**Assessment:** the rewrite is substantially more useful than the old isolated calls. It defines the application tables and procedures, explains generated versus fetched IDs, uses ordinary domain calls, and acknowledges unresolved protocol obligations. However, “a section exists” still must not be confused with a complete implemented or connected journey. The coverage index needs explicit completeness labels, and the concrete defects below should be corrected before final delivery.

## Findings sent to the author

### P1. Eager mutation reappears in a React render example

Section 7, “Local operation versus durable command,” shows:

```tsx
const write = api.issues.edit({ workspaceId, id: selectedIssue.id, title })
const operation = useOperation(write)
```

This starts the eager mutation during component rendering. The same issue was fixed in the main proposal and must not return in the usage guide. Keep a `Write` in component state, create it in `onSave`, and pass that state to `useOperation`. The create form already demonstrates this better pattern.

### P1. File-transfer authorization is asserted without a route to the scope

Section 10 calls `files.download(selectedAttachment.contentHash)` but says download authorization checks the attachment's current scope. A content hash does not identify one authorized attachment or scope; a client may hold several scopes or several references to identical content.

Specify the transfer's authorization input: a typed attachment/scope locator, a bound service, or an explicit lookup of eligible readable references. Alternatively keep that routing contract unresolved and do not claim this call already supplies it. This is not a request to encode scope or identity into application IDs.

Successful `retain` also needs an explicit ownership handoff to the committed attachment row, so an application knows when to release a staging owner and how removing one reference preserves another. The existing text already admits orphan/GC and non-atomic SQL+filesystem windows; retain those limits.

### P1. Selecting a recovery row triggers retry immediately

Section 12 gives an async selection callback to `showRecoveryPicker`, displays the explanation, then invokes `recovery.run()`. A comment says the user presses Retry, but the code contains no separate action boundary. Selecting an entry therefore retries as part of the selection callback.

Pass an explicit `onRetry` callback to the explanation view or define a separate button handler. State that current `run()` retries eligible parked events generally; selecting one event for explanation does not make `run()` a targeted retry of only that event.

### P2. The history example selects an API the main proposal leaves unresolved

Section 12 introduces `client.sync.history({table: issue,id:selectedIssue.id,scope})`. The main proposal instead recommends application history procedures, retaining advanced log primitives, with the typed generic history accessor unresolved.

Remove that selected-looking method from the guide, label it an unselected alternative, or align both documents around a concrete decision. Prefer an actual application history read when the point is a user-facing activity view. Its retention/cost/permission limits must remain visible.

### P2. Scope mapping is repeated rather than showing the promised shared declaration

The main proposal says related procedures reuse a scoped builder after input validation. The guide repeats `.scope(workspace, input => input.workspaceId)` on almost every procedure. That still eliminates repeated per-call scope handles, but it does not demonstrate the advertised declaration reuse.

Show a scoped base builder that related procedures extend, or explicitly leave the reusable declaration syntax unsettled. Account-bootstrap authority calls are labeled in prose; ensure their exception/explicit host binding is consistent with the main proposal's requirement that scopes be declared rather than guessed.

### P2. Basic edit/delete/no-op definitions need corresponding consuming actions

The guide defines `edit`, `remove`, and `createWithComment`, but initially shows no complete ordinary edit/delete action consuming their outcomes. The eager render example is not an acceptable substitute. `edit` can return `null`; deletion returns `{ removed }`; no-op has a changed discriminator. These should be visible in the application callbacks, with the selected row supplying its ID.

A short `onSave` and `onDelete` example can close this gap without more framework machinery. Compare bulk requested IDs to returned IDs as described, and state partial-match behavior; do not imply every chosen row moved just because the operation committed.

### P2. The coverage index needs to classify incomplete journeys

Several sections contain contracts or prose rather than complete examples: offline directory, deep links, account switching, document journal/error state, upload cancellation, history/undo, full server binding, exports and SSR. That is acceptable if marked. It is not evidence that the requested comprehensive guide implements or completely demonstrates each flow.

Use the coverage table below as the review standard. Replace unqualified “covers” with the actual level: connected proposed example, partial excerpt/contract, or unresolved/unsupported.

### P3. File-picker reading has a non-Result failure before storage

`file.arrayBuffer()` can reject before `files.put` returns its typed Result. Show the application's browser/file-read error boundary, or explicitly state this outer boundary is omitted. Otherwise the file form's advertised error handling covers only the library stages.

## Coverage ledger at first review

These statuses refer to the guide as initially read, before the author's concurrent corrections. Every proposed API remains unimplemented regardless of example completeness.

| Journey | Coverage found | Status / limit |
| --- | --- | --- |
| One client, construction and readiness | Explicit dependency/owner table, `ready` error, close order and follower distinction | Partial integration example; actual host adapter/auth implementation intentionally external |
| SQL/schema/model and IDs | Defined tables, Drizzle defaults, supported PK assumptions, declared document/topic fields | Substantial model example; assignment-at-insert and contested creation explicitly unresolved |
| Workspace directory and picker | Authority SQL, procedure outputs, selected-row resolver, enrollment result | Connected proposed online path; enrollment verifier/provisioning remains protocol work |
| Create/join workspace | Actual returned workspace ID feeds attach/navigation | Representative one-shot path; uncertain response reconciliation and invitation expiry/idempotency are contracts, not implemented flows |
| Offline directory and deep link | Cache format, schema-validation and membership requirements described | Partial prose contract; no complete cache/route consumer |
| Team/member discovery and my work | Queries return rows; session account maps through member query before assignee filter | Connected ID path, pending/missing states described |
| Create issue and navigate | Form selects returned team row, local create returns application row, operation ID separated | Connected proposed ordinary path; draft/commit crash association remains unresolved |
| Edit/delete/no-op/batch | All relevant handlers; create-with-comment returns actual created relation IDs | Partial consumption at first review; needs ordinary event callbacks and null/no-op handling |
| List and paging | Loading/error/data, selection, load-more action, deterministic order and local-window limit | Connected local-window example; cursor export is explicitly not supplied |
| Search/board/count/report/detail | Real procedures and hook calls, selected detail drives comments/attachments, joins preserve missing relation | Broad view coverage; most rendering omitted as normal app presentation; no shared frontier across separate reads |
| Durable authority command | Declaration, selected issue/member IDs, enqueue/outcome/cancel discussion, typed restart | Proposed protocol; outcome/hook shape alignment under author review |
| Local create recovery | Main proposal now specifies captured row locators | Guide update pending at first review; typed handler return is not automatically durable |
| Session refresh/sign-out/switch | Auth owns login, fenced refresh/sign-out, old client closed before account replacement | Partial integration contract, not a full auth provider implementation |
| Collaborative text | Defined engine/document field, real text adapter methods, row/document transaction alternative | Partial lifecycle example; journal state and rejected-text recovery described without a complete state consumer |
| Presence/cursors/typing/broadcast | Derived entity topic paths, hook/plain observation, publish/clear and teardown | Connected observation example subject to signature review; payloadless overload and relative cursor limitations acknowledged |
| Attachment create/upload/download | File → hash → application attachment row → transfer; download progress and byte retrieval | Partial end-to-end example; scope authorization input, upload cancel/progress and staging ownership need explicit treatment |
| Draft restore/update/forget | Declared string payload, validation/selection checks, save errors and submit caveat | Partial connected flow; atomic draft-operation association explicitly unresolved |
| Recovery | Actual list → selected entry → explanation → run/report | Mostly connected; separate Retry event missing at first review |
| History/correction/undo | Current log scan and correction meanings explained | Contract only; proposed generic history accessor conflicts with main decision |
| Non-React read/watch/observe | Same descriptor, Result, callback or snapshot and cleanup | Connected consumer excerpts; `observe` is clearly proposed |
| TanStack and raw adapter | Collection options/cleanup/key extractor; policy-aware `handle.read` | Adapter excerpts, not another full application initialization |
| Server auth/transaction/outbox | Directory SQL and command transaction pseudocode, auth before dedup | Protocol contract only; real convenience-host defects explicitly retained |
| SSR/multi-workspace/native/follower | Ownership and capability table; per-scope coverage statement | Constraints only; no claim of complete SSR hydration, platform parity or cross-scope transaction |
| Export/migration/advanced admin | Export caveat and current-to-proposed links | Explicit unresolved/advanced work, not covered by a list hook or new client facade |

## ID-provenance checks that passed

- Application PKs use an application Drizzle default; no `mesh.newKey()` enters a business row.
- Workspace selection starts from directory rows or creation/join results; the enrollment token is separately named and not presented as an ID or permission-free handle.
- Team/member picker values come from queried rows. My-work filtering resolves account → member instead of equating their identities.
- Creation navigates with the returned row's ID, while `write.id`/`command.id` identify operations.
- Comments and attachments consume a fetched selected issue ID; file hashes come from stored bytes and remain separate from attachment IDs.
- Route parameters are validated and checked against workspace access; parsed UUIDs do not establish membership.
- Statement retry is distinguished from repeat form submission, and random defaults do not rerun on receiver replay.
- Draft crash windows and missing current typed-result recovery are acknowledged rather than hidden behind adjacent awaits.

## Review conclusion

The guide is now a substantial proposed API walkthrough, with useful current counterparts and honest protocol limitations. It should be delivered as such, alongside the separate current-usage page. Close the concrete control-flow/contract mismatches and label partial coverage before calling it exhaustive. More invented names would not resolve missing lifetime, authorization or recovery contracts.

## Resolution pass

Reread the author's revised guide without executing examples or redoing source research. This table supersedes initial findings where resolved. The author is finishing generic file authorization and the coverage table; those rows remain pending until actually reread.

| Finding | Resolution status | Revised evidence |
| --- | --- | --- |
| Eager mutation during render | Resolved | `useState` holds a write created inside `saveTitle`/`deleteIssue`; `useOperation` only observes it |
| Scoped file authorization | Pending final generic authorization contract | The intermediate version supplies workspace/attachment/hash, fixing absent context but incorrectly putting app-specific fields into the generic file service; root requested an application authorization procedure feeding a generic transfer |
| Recovery selection retries immediately | Resolved | Selection displays the cause; explicit `onRetry` starts the action; text states `run()` operates over eligible parked entries generally |
| Invented generic history method | Resolved by explicit limitation | `client.sync.history` is no longer selected; application history and advanced accessor placement remain unresolved |
| Repeated scope declarations | Resolved at proposal level | Shared `workspaceQuery` / `workspaceMutation` builders are shown; bootstrap/global declaration syntax is explicitly unresolved rather than silently inferred |
| Edit/delete/no-op consuming actions | Resolved | Event callbacks consume `.committed`, render changed/no-change or domain errors and use selected row IDs; absent required edit target now has a named app failure |
| Unqualified coverage | Content substantially addressed; formatting pending | Status descriptions distinguish concrete declarations/consumers from contracts and unresolved work; intermediate table is missing one column delimiter per body row |
| File-read rejection | Resolved | `file.arrayBuffer()` has a Result boundary before library storage calls |

Additional improvements were verified: command outcomes use the main document's `status` discriminator and include cancelled/expired results; the richer operation hook is identified as breaking; restart creation recovery selects native-key locators; document save now has explicit state observation/error handling/teardown; draft JSON parsing and submit/discard outcomes are shown; low-level read projection is rebuilt inside the query factory rather than held stale.

The fuller examples do not remove the recorded protocol gaps. Current library usability remains in the separate current-usage guide; the rewritten target should still be described as a proposal with explicit partial integrations.

### Final reread

Confirmed the final two pending corrections in the revised guide:

- The application declares `attachments.transferAccess`, validates the caller's attachment-to-hash relationship and obtains an expiring directional authorization. The generic file API takes `{ hash, authorization }`, without knowing workspace or attachment schema. The text explicitly covers metadata not yet visible at the authority, retaining local bytes, retry after sync, authorization expiry/renewal and the still-proposed carrier protocol. Upload checks that the authorized hash matches the bytes just saved; download fetches `access.value.hash`, exactly the content it verified and downloaded. The file-authorization finding is resolved at proposal level.
- The coverage table now has valid three-column formatting and distinguishes concrete example paths from host integration contracts and unresolved design. The coverage finding is resolved as an honesty/documentation issue. It does not imply that offline bootstrap, server hosting, history/undo, SSR or advanced protocols have become complete implementations.

All concrete findings in this design review have now been corrected or explicitly retained as limitations. The remaining protocol and platform gaps are described in the main proposal and coverage index. This conclusion is from read-only document review, not compilation, execution or proof that the proposed APIs exist.
