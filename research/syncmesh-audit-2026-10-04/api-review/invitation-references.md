# Invitation and membership references: Better Auth and Jazz

Reviewed 2026-10-05 against pinned local source. This is documentation research: no implementation changes, installs, builds, application execution, or tests. Reading upstream test source below is evidence of client argument shapes, not a claim that those tests were run. Recommendations are distinguished from upstream behavior.

## Revisions and scope

| Repository | Local checkout | Revision |
| --- | --- | --- |
| Better Auth | `/Users/jeffersonchukwuka/Developer/kaitosec/.repos/better-auth` | `229a02a652185ed32e87eab0c77c09d58532e0f1` (2026-09-24, release v1.7.6) |
| Jazz | `/Users/jeffersonchukwuka/Developer/playground/syncmesh/syncmesh/internal/exisiting/jazz` | `d612165acff51728179859607d73406b2e7efbc6` (2026-05-11) |

These revisions are reproducible baselines, not claims about the latest published API. Better Auth's organization plugin implements an addressed invitation lifecycle. The pinned Jazz chat example implements a share-code join flow using relational tables. Do not blend this Jazz checkout with historical `Group`/CoValue invitation APIs from another version.

## Better Auth: distinct sender and recipient views

The source distinguishes organization invitations from the authenticated recipient's inbox. An organization ID comes from a listed/created organization or active session; an invitation ID comes from creation, an authorized list, or the delivered link. A member ID comes from membership data, and is distinct from the member's user ID. The application does not manufacture any of these IDs to perform an invitation action.

| Operation | Actual client surface and input | Source behavior and limitation |
| --- | --- | --- |
| Choose organization | `organization.list()` → selected organization's `id` | Lists the current user's organizations. Explicit selection supplies `organizationId`; some routes also fall back to the session's active organization. [Source](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-org.ts#L964). |
| Create invitation | `organization.inviteMember({ organizationId, email, role })` | Requires membership and invitation-create permission. Normalizes email, checks roles, rejects an existing member, and creates the invitation. The resulting invitation supplies its ID. An optional application callback sends the email. Creation/delivery does not create membership. [Checks](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-invites.ts#L238), [creation/delivery](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-invites.ts#L541). |
| Sender-side list | `organization.listInvitations({ query: { organizationId } })` | Requires organization membership, not the create/cancel permission specifically. Returns organization invitations through the adapter; it is not a recipient inbox. Do not describe it as admin-only. [Source](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-invites.ts#L1257). |
| Recipient inbox | `organization.listUserInvitations()` | Uses the authenticated session's email and requires verified email. A browser cannot choose a different email. Filters to pending status, without an explicit expiry filter in this route; an expired pending invitation can still need expiry handling in the UI. Trusted server SDK usage can supply an email. [Source](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-invites.ts#L1391). |
| Recipient detail | `organization.getInvitation({ query: { id } })` | Requires pending, unexpired invitation and matching session email, plus the verification policy described below. Returns organization name/slug and inviter email. Also checks that the inviter remains a member. This is not an administrative history lookup. [Source](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-invites.ts#L1178). |
| Accept | `organization.acceptInvitation({ invitationId })` | Requires pending, unexpired invitation, matching session email, applicable verification and membership limits. Claims pending → accepted; creates membership using the session user's ID and invitation's organization/role; sets active organization. Returns `{ invitation, member }`. [Checks](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-invites.ts#L655), [membership/result](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-invites.ts#L830). |
| Reject | `organization.rejectInvitation({ invitationId })` | Requires pending and matching recipient, with applicable verification. The inspected route does not explicitly check expiry, and its update has no `fromStatus` compare-and-set guard. [Source](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-invites.ts#L917). |
| Cancel | `organization.cancelInvitation({ invitationId })` | Requires acting membership and invitation-cancel permission. The inspected update does not require pending status and has no `fromStatus` guard. Cancellation is a sender action, distinct from recipient rejection. [Source](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-invites.ts#L1026). |
| Resend | `organization.inviteMember({ organizationId, email, role, resend: true })` | Finds an existing pending invitation by organization/email. Reuses that invitation's ID and role, refreshes expiry, and invokes optional delivery. It is not an update-role operation. The separate `cancelPendingInvitationsOnReInvite` option can cancel an older pending invitation and create another when applicable. [Source](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-invites.ts#L348). |

**Recipient verification is not uniform across these routes.** The inbox always requires verified email. For get/accept/reject by ID, default built-in opaque IDs and UUID generation permit a matching logged-in email plus the delivered ID. External/predictable ID generation requires verified email by default; an explicit option can change this. `requireEmailVerificationOnInvitation: true` requires it for the by-ID flow too. The upstream documentation recommends the stricter setting when IDs can be enumerated or exposed to organization members. See the [verification helper](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-invites.ts#L103) and [documented policy](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/docs/content/docs/plugins/organization.mdx#L943).

**Concurrency is narrower than a universal atomic invitation state machine.** Accept uses a guarded pending → accepted claim, runs membership work through `runWithTransaction`, and compensates back to pending if membership work fails. Adapter transaction support matters. Delivery and after-hooks are not one atomic transaction with all of this work. Retrying an already accepted invitation is not shown as idempotent success: the initial pending check rejects it. Reject and cancel do not use the same guarded transition. See [accept claim/transaction](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-invites.ts#L737) and [compensation](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-invites.ts#L844). These details are evidence boundaries, not runtime race-test results.

### Connected client usage and ID provenance

These are composed Better Auth call fragments, not SyncMesh APIs or a complete UI component. `authClient` is the configured Better Auth client with its organization client plugin. Result errors belong in the invoking screen/action's existing error presentation. The flow does not require an additional mutation hook.

```ts
// Organization picker: render organizations.data after handling organizations.error.
const organizations = await authClient.organization.list()

// selectedOrganization is the organization row the user selected above.
// email and role are validated values from the invitation form.
const invitation = await authClient.organization.inviteMember({
  organizationId: selectedOrganization.id,
  email,
  role,
})
// On success, invitation.data.id identifies this invitation.

// Organization invitations screen, for the selected organization.
const sentInvitations = await authClient.organization.listInvitations({
  query: { organizationId: selectedOrganization.id },
})
// Render sentInvitations.data; selectedSentInvitation is a selected result row.
// Separate user actions, not an unconditional sequence:
const canceled = await authClient.organization.cancelInvitation({
  invitationId: selectedSentInvitation.id,
})
// Or, for a still-pending row whose delivery the user wants to repeat:
const resent = await authClient.organization.inviteMember({
  organizationId: selectedOrganization.id,
  email: selectedSentInvitation.email,
  role: selectedSentInvitation.role,
  resend: true,
})
```

```ts
// Recipient inbox: authenticated session with verified email.
const inbox = await authClient.organization.listUserInvitations()
// Render inbox.data after handling inbox.error.
// selectedInvitation is a selected inbox result, not a locally invented ID.
const detail = await authClient.organization.getInvitation({
  query: { id: selectedInvitation.id },
})
// An emailed route's invitation ID can be used for the same get call instead.
// Parsing that route does not accept the invitation or grant membership.

// Accept button, after presenting the successful detail response:
const accepted = await authClient.organization.acceptInvitation({
  invitationId: selectedInvitation.id,
})
// On success: accepted.data.member.id is the membership ID;
// accepted.data.member.userId identifies the signed-in user;
// accepted.data.member.organizationId identifies the joined organization.

// Decline button is an alternative action, not called after accepting:
const rejected = await authClient.organization.rejectInvitation({
  invitationId: selectedInvitation.id,
})
```

Client names are documented in [organization endpoint mappings](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/organization.ts#L569); the get call's nested query shape appears in [upstream usage](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-invites.test.ts#L143). Handle each `{ data, error }` result before using its data; neither a toast nor clearing a pending indicator establishes membership.

## Members, roles, ownership and devices are separate resources

| Concern | Better Auth evidence | Consequence for the example design |
| --- | --- | --- |
| List members | `organization.listMembers({ query: { organizationId, limit, offset } })` returns `{ members, total }`; supports sort and filter fields; requires membership. [Source](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-members.ts#L927). | Member-list selection supplies `member.id`, not `member.userId`, for role changes. Show pagination and permission failures. |
| Get current membership | `organization.getActiveMember()` resolves the current session's membership in its active organization. [Source](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-members.ts#L800). | Do not imply a generic member-by-ID getter from this particular method. |
| Change role | `organization.updateMemberRole({ organizationId, memberId, role })`; validates role and permission. Only an owner may change an owner or grant owner, and the last owner cannot demote themself. [Source](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-members.ts#L618). | Role change is an authority action against an existing membership, not an invitation resend. Custom roles require configured policy. |
| Remove/leave | `removeMember` accepts `memberIdOrEmail`; `leaveOrganization` acts on the session user. Last-owner checks prevent removal/leave under their respective route rules. [Removal](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-members.ts#L368), [leave](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-members.ts#L871). | Show self-leave separately from administrator removal. Describe retained local data and future authority independently. |
| Add directly | `addMember` is a server-only endpoint helper without a public browser route. [Source](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/plugins/organization/routes/crud-members.ts#L46). | Do not present a trusted server shortcut as the recipient's accept flow. |
| Transfer ownership | No dedicated transfer operation was found in the inspected organization routes/docs. Existing role updates can promote another member and then demote the former owner. | Those are two calls, not an atomic ownership-transfer primitive. A SyncMesh transfer recommendation needs an explicit authority invariant and atomicity contract. |
| Sessions/devices | Core auth has `listSessions()` and `revokeSession({ token })`; listing returns active user sessions and revocation checks the token's session belongs to the caller. [Source](https://github.com/better-auth/better-auth/blob/229a02a652185ed32e87eab0c77c09d58532e0f1/packages/better-auth/src/api/routes/session.ts#L620). | An authenticated login session is not a SyncMesh cryptographic device or offline write grant. This source does not establish device enrollment, key rotation, or revocation semantics for replicated writes. |

## Jazz: an application-defined link-join example

The pinned chat schema stores `chats.joinCode` and `chatMembers` with `chatId`, `userId` and optional `joinCode`. It has no separate invitation record or status lifecycle in this example. [Schema](https://github.com/garden-co/jazz/blob/d612165acff51728179859607d73406b2e7efbc6/examples/chat-react/schema.ts#L8).

| Stage | Actual example | What it does not establish |
| --- | --- | --- |
| Create private chat | Inserts a chat containing a generated share code, awaits the inserted chat, then inserts the creator's membership using `chat.id` and session `user_id`. [Source](https://github.com/garden-co/jazz/blob/d612165acff51728179859607d73406b2e7efbc6/examples/chat-react/src/components/chat-list/ChatList.tsx#L45). | The demo's `crypto.randomUUID().slice(0, 8)` is not a recommended production invitation-secret design. A chat ID and a share secret are different values. |
| Share | Builds `/#/invite/${chatId}/${joinCode}` and offers clipboard, native share and QR actions. [Source](https://github.com/garden-co/jazz/blob/d612165acff51728179859607d73406b2e7efbc6/examples/chat-react/src/components/composer/ShareModal.tsx#L25). | Sharing a link is not recipient-addressed email delivery or a recipient inbox. |
| Preview/load | Route supplies `chatId` and `code`; session supplies `user_id`. A subscription supplies a query-scoped `join_code` claim. [Source](https://github.com/garden-co/jazz/blob/d612165acff51728179859607d73406b2e7efbc6/examples/chat-react/src/components/InviteHandler.tsx#L13). | It is not a generic `jazz.acceptInvitation` SDK method. |
| Join | Once chat/profile/session are available, inserts `chatMembers` and waits for edge durability if configured, otherwise local durability; then reads messages and navigates. Failed joining logs an error and resets its handled flag. [Source](https://github.com/garden-co/jazz/blob/d612165acff51728179859607d73406b2e7efbc6/examples/chat-react/src/components/InviteHandler.tsx#L38). | Local durability is not evidence of remote approval. This effect/ref orchestration is source behavior, not a client-ergonomics recommendation. |
| Members/leave | Queries chat memberships and deletes the current user's membership to leave. [Source](https://github.com/garden-co/jazz/blob/d612165acff51728179859607d73406b2e7efbc6/examples/chat-react/src/components/chat-view/ChatSettings.tsx#L73). | The inspected flow does not provide recipient reject, sender cancel/resend, expiry, roles, owner transfer, or device enrollment. |

**Permission limitation:** chat reads allow public visibility, current membership, or matching `joinCode` claim. The membership insertion rule shown is only `{ userId: session.user_id }`; it does not itself compare the supplied join code. The interaction with any deeper engine enforcement was not evaluated. Consequently this example must not be cited as proof of secure invitation acceptance. It is useful evidence for separating route-provided chat/code values from session-provided user identity, and for distinguishing a share-link flow from an addressed invitation lifecycle. [Exact rules](https://github.com/garden-co/jazz/blob/d612165acff51728179859607d73406b2e7efbc6/examples/chat-react/permissions.ts#L9).

## Recommendations for SyncMesh, not existing upstream guarantees

1. Specify invitation creation, sender list, recipient inbox, recipient detail, accept, decline, sender cancellation and resend separately. Each example needs its actor, input provenance, result, permission failures and subsequent view. Give history a separate contract if recipient detail only works for pending invitations.
2. Distinguish addressed invitations from bearer/share links. Document recipient identity proof, expiry, use limits, token visibility and revocation. An email string, a parsed link, or local possession of a room ID must not silently become membership authority.
3. Define authoritative state transitions and retries. Acceptance should specify how recipient, role, expiry, cancellation and membership creation are checked together; retries should have an explicit outcome. Represent expiry consistently, including whether it is computed from `expiresAt` or persisted as a status. Do not inherit a claim of race safety from Better Auth's accept path for every operation.
4. Keep the identity chain visible: selected organization → returned invitation → accepted membership → separately enrolled device/grant. A user ID, membership ID, room ID, device key and row primary key must never be interchangeable because each happens to be a string.
5. Treat role changes, last-owner preservation, ownership transfer, self-leave and member removal as their own authority operations. Define what removal prevents at the authority and what previously downloaded data can still exist locally.
6. State whether an action needs authority connectivity or can be queued. A locally accepted write, durable queue entry, acknowledged authority change and reflected member list are different observations. Show delayed denial/revocation through the existing action result and live data model; do not introduce a mutation hook solely to compensate for an unspecified authority contract.
7. Explain device enrollment/revocation separately from session login/logout. These references do not provide a ready-made model for signed offline writes, grant expiry or transport authorization; those contracts must be grounded in SyncMesh source and the chosen deployment.
