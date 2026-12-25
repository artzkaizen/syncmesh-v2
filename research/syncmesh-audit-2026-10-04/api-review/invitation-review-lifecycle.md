# Access proposal: invitation lifecycle review

Reviewed **5 October 2026**, against [api-access.md](../api-access.md), using the [official-source review](invitation-web.md) and the repository's [naming skill](../../../.agents/skills/naming/SKILL.md). Documentation review only; no implementation changes or tests. Findings refer to the draft as read, and should be marked resolved only after checking the revised text.

The proposal now distinguishes account membership, device enrollment, application IDs and secrets, and labels unimplemented runtime contracts. Direct Result handling adds no mutation hook or parallel component saving/error/write state. It also makes several defensible choices that differ from upstream examples. The remaining issues below concern contradictions or missing conditions inside those choices, not a requirement to copy a vendor.

## Findings

### 1. Removal does not yet specify which existing join links can readmit the account

**High priority — shareable links and authority records.** Section 4 says a removed/left account cannot reuse its prior redemption and needs a new invitation or newly issued link. The specified unique `(linkId, accountId)` evidence only blocks links that account already redeemed. A person admitted through email can be removed, then redeem an older reusable link for the first time; there is no existing redemption row to reject. A second old link has the same problem.

Choose and state the intended rule. If removal blocks all earlier links, store an admission/removal generation and compare it against link issuance under the same membership transaction; an authority sequence avoids clock-tie ambiguity. Apply the rule to inactive membership, not just existing redemption evidence. If removal only blocks reuse of a previously consumed link, explicitly admit that another still-active bearer link can readmit the account and remove the broader “newly issued link required” claim. Either choice is coherent; the current storage contract does not prove the stronger one.

### 2. Signed-out preview is inconsistent with the blanket identity requirement

**Medium priority — sections 3, 4 and recipient preview.** The draft exposes masked preview to a token holder, renders preview before completing host login, and distinguishes inbox authentication. Elsewhere it says these bootstrap routes bind verified account identity and that access-management endpoints fail closed without verified identity. It never declares whether `invitations.inspect` and `joinLinks.inspect` are exceptions.

Specify both inspect procedures as read-only token-authorized previews with no session requirement, if that is intended. Keep all account-changing procedures authenticated and retain stricter email binding for email acceptance. Alternatively, move preview after login and state that choice. Include rate/response bounds and uniform unavailable behavior for invalid tokens; token possession authorizes only the minimal preview, never membership.

### 3. Idempotent terminal actions need expiry and identity precedence

**Medium priority — email transitions and acceptance transaction.** The prose promises repeated acceptance while membership remains valid, and repeat decline for the recorded recipient. The transaction outline checks expiry before terminal state. It is unclear whether an accepted invitation that later reaches its original expiry returns the recorded success or `InvitationExpired`. It is also unclear whether a consuming account that changes its verified email can retrieve its existing acceptance, since pending-recipient verification is stated globally.

Separate three operations: exact request replay from the retained outcome; a fresh call against an already accepted/declined record; and first consumption of a pending invitation. Declare retention and credential validity for each. For fresh terminal actions, check the bound consuming account and current membership according to the chosen policy; for first consumption, check current verified recipient identity, token generation, expiry and pending state before admitting. If repeat success ends at expiry, qualify the current promise. State that purged/superseded credentials cannot be resurrected by this ordering.

### 4. “Issuer-policy restrictions” has no defined issuer or transition rule

**Medium priority — acceptance transaction and invitation/link authority records.** The transaction rechecks issuer-policy restrictions, but the stored invitation/link fields do not identify an issuer or a policy snapshot/version. Consider an owner who issues an admin invitation and then transfers ownership: does the outstanding invitation stay valid? Consider a member invitation created by an admin who is subsequently removed. The draft serializes the race but never selects either outcome.

Choose whether invitations survive changes to their creator's privileges, as authority-issued capabilities, or require the creator to remain authorized at redemption. The latter needs issuer account identity and a transactional current-role check, with an explicit recipient-facing error or invalidation state. The former should remove the suggestion that creator privilege is automatically rechecked. Archive and explicit revocation remain separate rules in either design. Apply the same decision to join links.

### 5. Rotating on resend is a valid design choice, but its visible action needs the same meaning

**Clarity priority — resend and delivery views.** The proposal explicitly defines `resend` as a token rotation with the same invitation ID/role/expiry. This is internally distinguishable from `reissue` creating a new invitation and expiry; it is not contradicted merely because Better Auth does not promise that behavior. The repository naming rule supports a verb describing the effect but does not require a specific vendor spelling.

Keep the method if desired, but label the administrator action “Send replacement link,” or make the adjacent explanation equally explicit: earlier email links stop working and expiry does not extend. Describe automatic delivery retry as retrying the same current outbox generation, whereas this administrator action rotates it. The worker can skip superseded jobs before dispatch but cannot retract a provider-accepted email. Reordered delivery can therefore make the last-arriving email contain an invalid link. The current outbox/delayed-email qualification is sound; surface an appropriate stale-link response rather than promising newest inbox message equals newest credential.

### 6. Recovery retention mixes replayable bodies with read-only outcome lookup

**Clarity priority — section 5.** “Pending request retention must be shorter than the token's validity” cannot by itself govern recovery after successful redemption: consumption invalidates the bearer, while the completed result may still need retrieval after a lost response. These are different storage and authorization decisions.

Separate protected replay-body lifetime from server dedup/outcome lifetime and read-only outcome retrieval. Stop first dispatch/retransmission of secret-bearing admission after its applicable replay deadline; retain enough completed outcome evidence for the agreed recovery period. Read-only lookup must not re-execute redemption. A consumed token should not automatically erase evidence of the successful account-bound request. The current public `$operations.resume` can remain one entry point if these internal branches and their errors are explicit.

## Correct choices to retain

- Invitation IDs are ordinary administrative IDs; recipient verification still gates inbox acceptance. This deliberately differs from Better Auth's action-capable invitation IDs and is clearly explained.
- Email-bound invitations and forwarding-permitted bearer links are separate contracts. Acceptance does not itself install a device grant.
- Pending acceptance, consumption, revocation, profile projection and grant propagation are not falsely described as one distributed atomic operation.
- Automatic authority-list reactivity is not claimed: action completion reloads the one-shot list; local replicated queries have their own coverage contract.
- Delivery failure remains an invitation delivery outcome rather than a false claim that creation never happened.
- Role changes use authority membership, owner transfer is atomic, removed accounts cannot reuse accepted email invitations, and enrollment rechecks device identity.
- Offline revocation and downloaded-data erasure limits are explicitly left as protocol/retention work.
- No `useMutation` or manual saving/error/write state was added. Presentation callbacks consume Result values directly; adding another hook is not a remedy for the lifecycle issues above.

## Scope of this review

The remaining runtime gaps already acknowledged in section 9—authenticated bootstrap binding, protected one-shot invocation recovery, enrollment proof format, projection/revocation integration and offline cutoff—are real design work, not verified implementation. This review does not certify the proposed wire contract as shipped or independently complete. Other reviewers cover current-source compatibility and example completeness.

## Follow-up disposition

Re-read the revised access proposal on **5 October 2026**. The findings above remain as the review history; the following dispositions describe the revised contract.

| Finding | Disposition | Evidence in revised proposal |
| --- | --- | --- |
| 1. Old links bypass removal | **Resolved in the proposed contract** | Workspace admission revision is recorded on link creation and account removal/leave; a link must be newer than the account's last removal, with shared transaction locks. It explicitly covers links never previously redeemed and distinguishes removal from a permanent ban. |
| 2. Signed-out preview | **Resolved** | Both inspect procedures explicitly permit signed-out token holders, limit output to preview records, are rate limited, and are exceptions to verified-account binding. |
| 3. Terminal retry precedence | **Substantively resolved; two older sentences need alignment** | Terminal accepted/declined actions resolve before pending expiry/issuer checks; recorded consuming account remains authoritative after email changes. Superseded/purged credentials stay unavailable. However, the general inbox paragraph still says accept/decline require the verified target address, and the transaction's initial instruction still verifies eligible email before resolving terminal state. Restrict those phrases to pending consumption so they cannot override the detailed rule. |
| 4. Issuer changes | **Resolved in the proposed contract** | Invitations and links record issuing membership and authorization revision. Role change, removal, leave and ownership transfer invalidate outstanding credentials through revision change; another authorized issuer must reissue. Resend cannot revive an invalidated issuer. This is an explicit conservative product choice, not inferred vendor behavior. |
| 5. Resend rotation | **Resolved** | UI uses “Send replacement email,” explains previous links stop working, preserves original expiry, and distinguishes automatic delivery retry of the same generation from administrator rotation. It acknowledges delayed provider-accepted messages cannot be recalled. |
| 6. Replay/outcome retention | **Resolved in the proposed contract** | Resume first looks up a completed outcome without execution, then permits retransmission only while body/binding/deadline remain eligible. Protected bodies and completed outcomes have separate lifetimes; consumed-request tombstones and expired-envelope rejection prevent late re-execution. Historical response is distinguished from current authority state. For consistency, replace the surviving broad phrase “Pending request retention” with “Pending replay-body retention.” |

The remaining edits identified here align introductory wording with already-selected semantics; they do not require a new hook, additional component state or a different public invitation API. Implementation validation and the explicitly listed protocol gaps remain outside this documentation-only review.

### Final narrow verification

Verified the final wording on **5 October 2026**. The general invitation paragraph now restricts target-address verification to pending accept/decline and directs terminal retries to the recorded consuming account. The transaction authenticates the account first, resolves terminal state, and verifies target email only in its new pending-redemption branch. **Finding 3 is now resolved.** Section 5 now says “Pending replay-body retention” and separately preserves authorized completed-outcome lookup, resolving the last wording note on finding 6. All six findings from this review are resolved at the proposed-contract level; no implementation or tests were performed or certified.
