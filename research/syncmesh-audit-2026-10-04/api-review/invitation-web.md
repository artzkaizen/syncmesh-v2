# Invitation and membership lifecycle: official web evidence

Reviewed **5 October 2026**. This is documentation research, not an implemented SyncMesh invitation API. No dependencies were installed, examples executed or tests run. Facts about upstream systems below do not establish that SyncMesh already supplies the same behavior.

## Sources and version boundary

Fresh official documentation, retrieved 2026-10-05:

- [Better Auth organization plugin](https://better-auth.com/docs/plugins/organization): invitations, email ownership, account binding, membership operations, reactive organization views and plugin options.
- [Jazz invitation links](https://jazz.tools/docs/recipes/access-control/invite-links): bearer link creation, authority redemption, single-use consumption and revocation.
- [Jazz group permissions](https://jazz.tools/docs/recipes/access-control/group-permissions): membership roles, member removal and leaving.
- [Jazz shared access](https://jazz.tools/docs/recipes/access-control/shared-access): reads driven by membership rules.
- [Jazz permissions](https://jazz.tools/docs/auth/permissions): authority enforcement and advisory client permission checks.
- [Jazz authentication](https://jazz.tools/docs/auth/authentication): authenticated session/account context.

Better Auth's page is unversioned; its current documented verification policy is recorded explicitly below rather than generalized to every installed release. Jazz's pages describe its **v2 alpha SQL/schema API**, not the stable historical CoValue API. The [earlier release-channel check](web-references.md#release-channel-cross-check) found `latest: 0.20.19` and `alpha: 2.0.0-alpha.58` on 2026-10-04. Temporary fetched responses are under `/tmp/syncmesh-invitations-review`; links, excerpts and qualifications in this file are the durable evidence.

## Two different invitation contracts

| Question | Better Auth organization invitation | Jazz bearer-link recipe |
| --- | --- | --- |
| What is passed in the link? | Invitation ID supplied to the application's mail callback | Resource ID plus a separate unpredictable bearer code |
| Who can redeem? | Logged-in session whose email matches the invitation, subject to verification policy | Authenticated account holding the bearer code |
| Who writes membership? | Organization plugin's authorized server endpoint | Privileged backend transaction with verified requester attribution |
| Who sends email? | Application's `sendInvitationEmail` callback | No email service is supplied by the recipe |
| Expiry | Configurable `invitationExpiresIn`, default 48 hours | Application must add expiry fields and check them in redemption transaction |
| Consumption/replay | Plugin lifecycle; do not infer its retry semantics from endpoint names | Single-use invite deleted atomically with insertion; existing membership checked first for repeat acceptance |
| How does a view update? | Reactive organization hooks exist; arbitrary application queries need their own declared refresh contract | Membership read rules make the resource appear in subscriptions |

An invitation ID, bearer code, organization/workspace ID, membership row ID, authenticated account ID and device grant are different values. The examples should trace each from its actual producer. Neither reference justifies generating application record IDs from a SyncMesh identity key.

## Better Auth: what is actually documented

The server config supplies `sendInvitationEmail(data)`. The application builds an acceptance link using `data.id` and delivers it to `data.email`; the callback also receives inviter and organization context. Creation is `authClient.organization.inviteMember({ email, role, organizationId?, resend?, teamId? })`; the server equivalent is `auth.api.createInvitation({ body, headers })` with session headers. Client examples return `{ data, error }`.

The upstream email example invokes its sender without awaiting it. **It does not prove successful delivery, durable retry or an atomic database-and-mail transaction.** A complete product example must specify what creation success means, what happens when mail fails, and whether an outbox/provider retries delivery. A successfully accepted mail-provider request still does not prove inbox delivery.

| Lifecycle action | Documented API or option | Qualification for the SyncMesh walkthrough |
| --- | --- | --- |
| Invite selected recipient | `inviteMember` | Organization ID should come from the selected organization, email/role from validated input |
| Inspect link | `getInvitation` | Applies the by-ID verification policy; ID must come from the actual acceptance route |
| Sender/admin list | `listInvitations({ query: { organizationId } })` | Returned IDs are action-capable; visibility is part of authorization, not harmless metadata |
| Recipient inbox | `listUserInvitations()` | Client always requires a verified session email |
| Accept | `acceptInvitation({ invitationId })` | Call after sign-in; matching recipient email and verification rules apply |
| Recipient declines | `rejectInvitation({ invitationId })` | Distinct from sender cancellation; same by-ID verification policy |
| Sender cancels | `cancelInvitation({ invitationId })` | Requires authorization to cancel invitations |
| Resend mail | `inviteMember` with `resend: true` | Does not establish credential rotation or expiry reset |
| Supersede previous pending invitation | `cancelPendingInvitationsOnReInvite: true` | Default false; docs describe cancelling prior pending invitation when a new one is issued |
| Expire | `invitationExpiresIn` | Seconds, default 48 hours; hooks may customize `expiresAt` |
| List/change/remove members | `listMembers`, `updateMemberRole`, `removeMember` | Use returned member identity; role change, removal and cancellation are separate actions |
| Leave | `leave({ organizationId })` | Self-service membership exit has its own contract |

Current documented verification rules are precise:

- Default acceptance needs the invitation ID plus a logged-in session with the invited email. Built-in opaque IDs, including default generation and `generateId: "uuid"`, retain this emailed-link flow.
- Externally controlled or predictable IDs (`"serial"`, `false`, custom generation) require verified email unless `requireEmailVerificationOnInvitation` is explicitly false.
- Setting `requireEmailVerificationOnInvitation: true` is recommended when IDs are visible beyond the recipient's mailbox, invitation lists are exposed to members, delivery is custom or sensitive membership is combined with unverified sessions.
- `getInvitation` and `rejectInvitation` follow the same by-ID policy. Client `listUserInvitations` always needs verified email because it enumerates action-capable IDs from the session email.

The documented default roles are owner/admin/member. A member cannot mutate organization/member/invitation resources; owner and admin differ on organization deletion and changing the owner. Custom roles and permissions exist, so a UI cannot establish authorization by comparing a display label alone. The plugin also supplies before/after create, accept, reject and cancel invitation hooks; extension hooks alone are not proof of atomic external side effects.

`useListOrganizations()` and `useActiveOrganization()` expose reactive organization state. Their existence does not prove that a separate SyncMesh workspace query, membership subscription or local device's grant updates automatically. Better Auth is an auth/membership authority, not evidence for peer-to-peer grant synchronization or offline revocation.

## Jazz: authority transaction and its limits

The recipe keeps invitation codes in a private table, with no client read rule. Its link creator gets the resource ID from the created chat row (`chat.id`), gets the current account from authentication, and generates a separate full `crypto.randomUUID()` bearer code. The link is `/#/invite/${chat.id}/${joinCode}`. Keeping the secret in the fragment avoids normal server/CDN/referrer URL logging; it does not protect it from browser JavaScript or every form of browser leakage.

The backend verifies requester identity with `client.forRequest(req)` and obtains privileged writes attributed to that requester through `client.withAttributionForRequest(req)`. Redemption then uses one `exclusiveTransaction`:

1. Look up membership for the verified account and resource; return `already-member` if present.
2. Look up the private invitation using the supplied resource ID and code; return `invalid` if absent.
3. Insert membership for the verified account and record `inviteId` provenance.
4. Delete the invitation in the same transaction if `singleUse` is true.
5. Await `result.wait()` at the authority before returning success.

This ordering makes reopening a successfully redeemed single-use link idempotent for the existing member. Consuming the invitation atomically with membership insertion prevents two distinct successful single-use redemptions. A multi-use bearer is deliberately redeemable by anyone holding it; do not describe it as email-bound.

The docs explicitly say to add expiry, role-scoping and audit fields for richer requirements and check them in that same transaction. The minimal HTTP example casts JSON input rather than validating it at runtime. Its React handler catches errors with `console.error` and otherwise renders a joining screen. **Those snippets are mechanism evidence, not a complete production validation/error/retry UX.** They should not be copied as the proposed polished client experience.

Deleting a membership stops server synchronization under the documented read rules. The recipe also explicitly warns that a retained reusable invitation can admit the removed member again: revoke or rotate the private invite as well if future redemption must stop. Revocation cannot make a recipient unlearn downloaded data or immediately notify a disconnected device.

The permissions guide says structural-only client runtimes stay permissive locally for offline reads/writes; compiled grants can add local enforcement. Servers still reject violating writes and filter reads. `canInsert`, `canRead`, `canUpdate` and `canDelete` return `allowed`, `denied` or `unknown`, and the docs call these **advice, not enforcement**. A stale local permission indicator cannot authorize invitation redemption or guarantee a later write will succeed.

## Required coverage in the SyncMesh document

These are acceptance criteria for a proposed integration, not claims of existing exports:

- Trace IDs from selected workspace, authenticated session, returned invitation/member rows and parsed acceptance link. Show email delivery's producer separately from the SDK consumer. Define validation and avoid hard-coded fixture IDs.
- Declare whether invitations are recipient-bound or bearer links. Specify expiry, role/workspace scope, one-use/multi-use behavior, simultaneous acceptance, retry after lost response, already-member handling and stale/cancelled links.
- Separate invitation creation, delivery attempt, delivery failure/retry, resend and credential reissue. Do not use one `success` notification for every stage.
- Show owner/admin management, recipient acceptance/decline, invitation inbox/list, pending/expired/cancelled views, membership role changes, removal and leaving. An API table without these actions' inputs, results and visible outcomes is incomplete.
- Explain the boundary between accepted organization membership and SyncMesh device authorization. Who resolves an account to an admitted device? Who issues/installs a workspace grant? What happens before the device has the grant, when authority is offline or when admission fails? Upstream membership recipes do not answer this protocol.
- Distinguish revoking an invitation, removing membership, revoking a device grant and locally detaching a workspace. Describe already-cached data and offline devices accurately.
- Use the selected direct action/result/notification style. Do not introduce `useMutation`, parallel saving/error/write React state or a new public SDK hook to cover missing lifecycle definitions. Query-driven views must identify their actual source and refresh/subscription behavior.
- Mark any unimplemented authority endpoint, notification integration, delivery service or membership/grant bridge as proposed. Names and types become defensible only after their source, authorization, return value, failure and retry contracts are explicit.
