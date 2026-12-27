# Access API design review

Reviewed `api-access.md` on 2026-10-05 by reading the proposed contract, connected guide, and invitation source/reference companions. Documentation review only; no tests, builds, installs or implementation changes. Line references below identify the reviewed draft and may move as corrections land. The parent is already replacing the old `workspaces.join` flow; that known replacement is not a new finding here.

The draft materially improves ID provenance, separates account membership from device enrollment, distinguishes addressed invitations from share links, and names the authority/outbox responsibilities. The following issues remain before describing it as a complete client contract. These are design findings, not claims of exploitable implementation bugs.

## Findings requiring decisions or correction

### 1. Removal and old share links have an ambiguous readmission rule

**Priority: high.** [Shareable join links](../api-access.md#shareable-join-links), reviewed line 215, says a removed/left account cannot reuse its prior redemption and that a new invitation or newly issued link is required. The stored invariant is only unique `(linkId, accountId)` redemption evidence, reviewed lines 508/530.

That blocks repeat use of the same link. It does not block a removed account from redeeming a different, still-active link issued before removal, or a previously invited member from first using an old link after removal. If “newly issued” means after removal, the data/transaction contract cannot enforce the promise as written.

**Correction:** choose explicitly between allowing any unused active link and requiring a link issued after that account's removal/leave. For the latter, persist an admission cutoff/epoch on the stable membership history and a comparable issuance epoch on links; compare them under the same admission transaction. Specify whether voluntary leave follows the same policy as administrator removal. Include one concrete removed-member → old-link rejection → new-invitation acceptance journey.

### 2. The public token preview conflicts with the blanket verified-account binding

**Priority: high.** Section 3, reviewed lines 100/173, requires authenticated account binding for the bootstrap procedures; section 4 says account access endpoints fail closed without verified identity. Yet the incoming-link example inspects first and completes host login before accept, and describes preview information exposed to a token holder. The permissions table has no inspect row.

**Correction:** distinguish token-authenticated preview from authenticated account bootstrap and membership-authorized workspace administration. State explicitly whether `invitations.inspect` and `joinLinks.inspect` work before sign-in. If they do, define rate limits and response redaction for invalid/expired/terminal tokens and state that these routes require no account/device grant. The declaration syntax remains unresolved, but the required authentication category must be unambiguous now.

### 3. Invitation authority after inviter demotion/removal is unspecified

**Priority: high.** The acceptance transaction, reviewed line 521, promises to “recheck issuer-policy restrictions.” The invitation durable record, reviewed line 507, does not require issuing account/membership or issuance policy evidence. “Same rule covers ... concurrent owner/admin changes” at line 211 does not choose the post-change result.

Example: an owner invites an admin, then transfers ownership and becomes a member. Does the unaccepted invitation remain valid? An admin sends a member invite, then is removed: does that invite remain valid? Can another admin resend an owner-issued admin invitation without granting a role they could not originally issue?

**Correction:** choose invitations as workspace-authorized decisions that survive inviter changes, or revocable delegations whose issuer must remain eligible. For the latter, persist issuer identity and check its current role under the acceptance/resend/reissue transaction. For the former, remove the unsupported implication of rechecking the original issuer and specify which workspace policy changes invalidate outstanding invitations. Define resend's permission against the stored role, not merely the role selected by a new form.

### 4. Authority-to-profile projection needs ordering and ownership rules

**Priority: high.** Stable `memberId` and asynchronous projection are described at reviewed line 94, but an outbox with deduplicated task IDs only prevents replay of the same task; it does not order distinct tasks. A removal projection can arrive after rejoin, or a prior activation after removal. The old connected schema also permits administrators to shape member rows, while this draft makes authority the source of identity/access mapping.

**Correction:** require projection payloads to carry the authority membership version (and relevant workspace/admission epoch), and require the materializer to reject older versions. Define which fields are authority-owned (`accountId`, stable identity mapping, active state, any role mirror) and which profile fields can be edited through application procedures. State how authenticated projection enters the replicated data plane and how projection failure/retry is observed. Device-grant/revocation ordering remains protocol work; do not imply monotonic profile projection alone solves it.

### 5. Post-dispatch error codes must preserve uncertainty

**Priority: high.** Section 5 correctly gives `AuthorityUnavailable` a proven-not-dispatched meaning and `OutcomeUnknown` a recovery ID. `Internal`, `StorageUnavailable`, and `Closed` do not specify whether they can occur after the request committed remotely. A reply-decoding failure or local result-store failure after commit must not produce a generic failure that a screen treats as permission to send a new mutation.

**Correction:** define an invariant: after possible dispatch, any failure lacking an authenticated retained terminal result becomes `OutcomeUnknown` with the original invocation identity. A known server rejection may use its declared error; a pre-dispatch runtime failure must say no dispatch occurred. Classify the result-store failure path explicitly. Retained recovered outputs are historical outcomes: after current authorization permits recovery, re-read membership/workspace before presenting historical role/state as current access. This complements the existing rule to resolve fresh enrollment.

### 6. Pagination exists in types but most connected views discard it

**Priority: medium.** The directory picker, recipient inbox, member table, device table and local-scope table pass only `rows` to their render callbacks. The invitation table alone passes `nextCursor`. At the documented limit of 50, the other demonstrated screens cannot reach the rest of the records. The final coverage table currently implies these complete journeys are shown.

**Correction:** demonstrate one reusable page-owner convention, and pass `nextCursor` plus the next-page action in every paged screen. Show `CursorExpired` restarting the same account/filter view, empty versus failed results, and row selection from the resulting pages. This can stay a concise route-loader example; it does not require component-owned mutation state or a new mutation hook.

### 7. One-shot invocation state is promised without a practical observer path

**Priority: medium.** Reviewed line 252 introduces library-owned `sending | uncertain | accepted | rejected` records and says callers need no mirrored state. However, the ordinary call returns only its eventual Result; the examples receive a request ID on `OutcomeUnknown` or use a separately selected history record. They do not show how a currently submitted action identifies/observes its invocation while it is sending, or how the operation history observes changes rather than taking a one-shot snapshot.

**Correction:** either keep the simpler promise-based examples and explicitly scope them to result handling, or define and demonstrate the existing runtime observation primitive plus invocation association needed for loading/duplicate-action UI. Do not solve this by adding `useMutation` or forcing every component to invent saving/error/write state. This is a missing client contract, not an instruction to implement another hook.

### 8. Version-conflict recovery is only concrete for invitations

**Priority: medium.** `invitations.get` supports targeted reload, but memberships, links, devices and workspaces do not expose equivalent selected-record reads. A conflict tells the app to “reload the selected record,” while the only general recovery is searching a paged list; `memberships.me` cannot fetch another selected member, and resolving a workspace also provisions a device.

**Correction:** choose a targeted read for each administrable resource, a safe authorized current-record payload on `VersionConflict`, or explicitly show list reconciliation including the selected row disappearing/becoming inaccessible. Do not use `workspaces.resolve` merely to refresh a rename/ownership dialog. State how transfer success refreshes both membership rows and workspace version, and how stale selection is cleared after removal.

## Additional boundaries to retain or clarify

- Keep the existing one-owner invariant and transaction that locks workspace plus both memberships. An ownership transfer must not be illustrated as two independent role calls.
- Retain separate membership acceptance and device resolve/attach. The recipient example should actually preserve the successful acceptance result when enrollment fails, so retry does not look like another acceptance attempt.
- Define whether repeat acceptance/decline of a consumed record still requires an unexpired token or only valid retained identity evidence. The prose promises idempotent repeat behavior, while the transaction checks expiry before terminal state. A historical request recovery and a fresh repeat action are different contracts.
- Define whether delivery-worker status changes advance the invitation's administrative `version`. If every delivery attempt invalidates a selected row, a revoke can conflict even though recipient, role and token generation are unchanged. Either behavior can work, but it affects the UI and conflict contract.
- `AuditEntry.target.kind` omits devices while device revoke is a described audited access effect. Clarify account-level audit ownership versus workspace audit, rather than forcing device IDs into a workspace target.
- Current-device revocation recovery from another trusted device is reconciliation through `devices.list`, unless cross-device invocation recovery is deliberately allowed. The current recovery envelope is device-bound; do not imply another device can replay that original request automatically.
- Preserve the explicit limits around disconnected revocation, cached bytes, destructive local forgetting, host registration, and bootstrap syntax. These are real design gaps; adding a method name does not complete them.

## Review disposition

The invitation/member/device coverage is substantially broader, and the ID ownership correction is sound. The high-priority items above are contract ambiguities that can be resolved in documentation without touching existing implementation. The medium-priority items address the user's complaint that the examples do not show usable, connected views. After correction, describe the result as a reviewed access-model proposal with named remaining protocol work, not an implemented or exhaustively complete SDK.

## Recheck after corrections — 2026-10-05

Re-read the revised access document after the parent applied the review. The original findings above record the earlier draft; they are not all outstanding defects in the latest document.

| Original finding | Recheck disposition |
| --- | --- |
| Old links bypass readmission cutoff | Addressed: link creation and account removal/leave carry comparable workspace admission revisions; unused older links are rejected too. |
| Public preview/authenticated bootstrap conflict | Addressed: both inspect methods explicitly permit signed-out token holders, have limited preview shapes/rate limits, and appear in the permission table. |
| Inviter demotion/removal policy | Addressed: issuing membership plus authorization revision is retained; role changes/removal invalidate outstanding credentials; resend cannot borrow another owner's role authority. |
| Projection ordering/ownership | Addressed at contract level: monotone authority membership versions, replay-horizon tombstones, protected fields and remaining admission-rule work are explicit. It is still correctly labeled unimplemented protocol work. |
| Post-dispatch uncertainty | Addressed: possible dispatch without a validated terminal result yields the original `OutcomeUnknown`; historical recovery, replay deadline and consumed-request tombstones are specified. |
| Dropped pagination | Addressed: a shared page loader threads next-page actions through picker, inbox, members, devices, scope registry and invitation table; cursor invalidation requires an explicit reload. |
| Automatic per-form state claim | Scoped honestly: examples promise Result handling/history recovery, and explicitly leave running-invocation association to a separate client contract. No mutation hook was added. |
| Selected-record conflict reload | Addressed: metadata-only workspace get and targeted membership/link/device gets are present, including inaccessible-selection clearing and ownership refresh. |

Terminal email retry identity/expiry precedence, delivery-only versus administrative versions, account device audit and cross-device reconciliation were also clarified. Device challenge/proof/registration and the required scoped-role grant-format change are now named rather than hidden in enrollment helpers. No remaining high-priority contradiction was found in this bounded reread.

### Residual: define join-link repeat-action precedence

**Priority: medium.** The new email terminal-retry precedence is precise; the join-link equivalent remains implicit. If an account consumes the final slot, the link becomes exhausted. A fresh repeat `joinLinks.accept` has a new request ID, so request-level recovery does not choose whether it returns the already-established membership or `LinkExhausted`. The same ambiguity occurs for prior redemptions after link expiry/revocation/issuer invalidation, and for an unrelated already-active member presenting an exhausted link.

**Concrete correction:** state the order of credential lookup, prior account redemption, current membership, removal cutoff, and link eligibility checks. Choose whether a recorded successful redeemer with current membership can obtain a non-mutating acceptance result after the link stops admitting new accounts; distinguish that from an account with no recorded redemption. Keep removed-member refusal and secret visibility intact. Alternatively, explicitly limit such retries to protected request recovery and make fresh repeat actions return the link-state error. Either choice is implementable; the document should select one.

### Residual: cursor revision must include computed membership in filtered lists

**Priority: medium.** The inbox excludes expired invitations, and invalid issuer revisions produce computed revoked state even before maintenance updates invitation/link rows. A cursor bound only to a directory revision can otherwise retain the same revision while time passage or a related issuer change moves records into/out of its filter. The promise to restart on revision change needs to account for these derived state changes.

**Concrete correction:** define the revision as covering every dependency that affects the selected view, and either bind an evaluation instant/snapshot to the cursor or expire the cursor at the next relevant temporal transition. Preview/redemption must still use current authority time, regardless of a list snapshot. This is a pagination consistency detail, not evidence that an expired invitation can be accepted under the revised contract.

The remaining named bootstrap, grant-format, protected recovery, projection admission and offline-revocation work is correctly disclosed. Closing this documentation review should not relabel those requirements as shipped behavior or require implementation/tests for this docs-only task.

## Final narrow verification — 2026-10-05

Both residual corrections are verified in the revised document:

- Join-link acceptance now resolves retained same-account redemption before eligibility for new admission. An active member of an active workspace receives `already-member` despite later exhaustion/expiry/revocation; inactive membership and archived workspace have explicit errors. No-prior-redemption and purged-token paths are separately defined. This closes the repeat-action precedence finding.
- `Page<T>` now includes `evaluatedAt`; authority cursors bind that fixed evaluation time and dependency revision. Computed expiry uses the snapshot time, authority/issuer changes advance revision, bounded snapshot retention yields `CursorExpired`, and actions recheck current authority/time. This closes the temporal pagination finding.

No outstanding finding remains from this bounded design review. The disclosed implementation/protocol gaps remain gaps, rather than reviewed working behavior. This final pass inspected only these corrections and did not execute examples or tests.
