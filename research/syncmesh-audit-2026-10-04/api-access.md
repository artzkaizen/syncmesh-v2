# Workspace, invitation, membership, and device APIs

**Proposed API contract, 5 October 2026. Documentation only.** These are application procedures and runtime corrections to build, not exports that already work. This companion replaces the short `workspaces.join` sketch in [the connected guide](api-examples.md). It defines the inputs, returned records, permissions, transitions, errors, and connected usage for access management. The rest of the client API remains in [the main proposal](api.md), [connected examples](api-examples.md), and [current export inventory](api-review/current-api.md).

The current Issues `members.invite` inserts a member row. Current `mesh.requestGrant(invite?)` broadcasts an untrusted string and returns `void`. Neither implements the lifecycle below. See [current source evidence](api-review/invitation-source.md), [local references](api-review/invitation-references.md), and [official documentation](api-review/invitation-web.md).

## 1. Ownership and identifiers

`api.workspaces`, `api.invitations`, `api.joinLinks`, `api.memberships`, and `api.devices` are this application's named business procedures. They are not mandatory SyncMesh built-ins. SyncMesh owns `client.$session`, `$operations`, and `$sync`; the `$` stays on runtime members. Local `api.members.list/me` in the issue guide reads replicated member profiles. Authority `api.memberships.*` manages actual access. A profile row cannot grant membership.

| Value | Source | Meaning |
| --- | --- | --- |
| `workspaceId` | `workspaces.list/create/resolve`, accepted invitation, or validated route resolved by authority | Application workspace primary key |
| `invitationId` | `invitations.create/list/inbox/inspect` | Application invitation primary key; possession grants nothing |
| `linkId` | `joinLinks.create/list/inspect` | Application join-link primary key; distinct from its bearer token |
| `membershipId` | `memberships.list/me`, workspace creation, or invitation acceptance | Authority membership primary key |
| `memberId` | `Membership.memberId`, then local `members.list/me` | Application member-profile primary key, used by issue assignment |
| `accountId` | Verified request identity; displayed member record when allowed | Authentication identity; not a caller-supplied impersonation field |
| `deviceId` | Runtime signing identity, then authority `devices.list` | Device public identity; never substituted for a row's application ID |
| Invitation/link `token` | Application-generated invitation URL, read by the route owner | High-entropy redemption secret; not an invitation ID or device grant |
| `enrollment` | `workspaces.resolve` after current membership and device checks | Short-lived account/device/workspace-bound provisioning material |
| Request/operation ID | Runtime request envelope or returned uncertain-outcome error | Deduplication/recovery identity; never an application primary key |

Application authority handlers allocate workspace, invitation, link, membership, and member-profile IDs through their database/domain allocation policy. Clients pass IDs obtained from records. Tokens are generated separately using cryptographic randomness; only token digests belong in ordinary authority tables. Token-bearing outbox payloads require protected storage and short retention.

Accepting an invitation establishes an **account's membership**. Opening a workspace separately provisions **this device**. That separation allows acceptance to succeed even if enrollment subsequently fails, and allows a returning member to enroll a new device without another invitation.

## 2. Record and result definitions

The following TypeScript describes the proposed wire contract, not a second client implementation. The ordinary client is generated from `query`/`mutation` procedure declarations. `Result` has the `isErr()/isOk()` usage used throughout the existing guide. IDs here use the application's UUID policy; authentication and device identifiers are opaque strings. Runtime validators must reject invalid IDs, roles, timestamps, cursor/limit values, and unknown discriminants before the handler runs.

```ts
type Id = string
type Timestamp = number // UTC milliseconds; authority time decides expiry.
type Role = 'owner' | 'admin' | 'member' | 'viewer'
type InviteRole = Exclude<Role, 'owner'>
type PageInput = { cursor?: string; limit?: number } // default 50, maximum 100
type Page<T> = {
  rows: T[]; nextCursor: string | null; revision: string; evaluatedAt: Timestamp
}
type Scope = { workspaceId: Id }
type Versioned = { expectedVersion: number }

type Workspace = {
  id: Id; name: string; state: 'active' | 'archived'; version: number
}
type Membership = {
  id: Id; workspaceId: Id; memberId: Id; accountId: string
  name: string; role: Role; state: 'active' | 'left' | 'removed'; version: number
}
type Delivery = {
  state: 'queued' | 'sent' | 'failed'; attempt: number
  updatedAt: Timestamp; retryAt: Timestamp | null
  // 'sent' means provider accepted the message, not recipient read/delivery proof.
}
type Invitation = {
  id: Id; workspaceId: Id; email: string; role: InviteRole; version: number
  state: 'pending' | 'accepted' | 'declined' | 'revoked' | 'expired'
  expiresAt: Timestamp; createdAt: Timestamp
  delivery: Delivery
}
type InvitationPreview = {
  id: Id; workspace: Pick<Workspace, 'id' | 'name'>; role: InviteRole
  state: Invitation['state']; expiresAt: Timestamp
  recipientHint: string // masked address, not the full administrator record
}
type InboxInvitation = InvitationPreview & { version: number }
type Acceptance = {
  workspace: Workspace; membership: Membership
  disposition: 'joined' | 'already-member'
}
type JoinLink = {
  id: Id; workspaceId: Id; role: 'member' | 'viewer'; version: number
  state: 'active' | 'revoked' | 'expired' | 'exhausted'
  expiresAt: Timestamp; maxUses: number; uses: number
}
type JoinLinkPreview = {
  id: Id; workspace: Pick<Workspace, 'id' | 'name'>
  role: JoinLink['role']; state: JoinLink['state']; expiresAt: Timestamp
}
type Device = {
  id: string; name: string; current: boolean
  state: 'active' | 'revoked'; lastSeenAt: Timestamp | null; version: number
}
type DeviceChallenge = {
  id: string; nonce: string; accountId: string; deviceId: string
  audience: string; expiresAt: Timestamp
}
type DeviceProof = { challengeId: string; deviceId: string; signature: string }
type WorkspaceAccess = {
  workspace: Workspace; membership: Membership
  enrollment: string; expiresAt: Timestamp
}
type AuditEntry = {
  id: Id; action: string; actorAccountId: string; at: Timestamp
  target: { kind: 'workspace' | 'invitation' | 'link' | 'membership'; id: Id }
  // Explicit field allowlist; no tokens, credentials, or enrollment material.
}
type DeviceAuditEntry = {
  id: Id; deviceId: string; action: 'registered' | 'renamed' | 'revoked'
  actorAccountId: string; at: Timestamp
}
```

Authority records and replicated profiles are different storage objects. Membership creation allocates the profile's `memberId` once; an outbox/materializer projects that same ID into the workspace. Rejoining restores the existing membership/profile identity with a new version. It does not change past authorship or reuse another person's profile. `Acceptance` can arrive before the local profile; the UI may show the returned membership while local query coverage catches up.

One-shot authority calls return `Promise<Result<T, AccessError>>`; local writes still return `Write` and use `.committed`. No mutation hook or component-owned saving/error/write state is required. `AccessError` is a validated discriminated union with `code` and safe `message`; variants with details are specified below. This common union is a documentation shorthand: generated procedures should narrow it to their applicable errors.

## 3. Entire business surface for access management

All calls below are online one-shot authority procedures. None queues new access decisions while offline. An absent device grant must not prevent an authenticated account from listing or accepting its invitations. Except for the two token-limited `inspect` methods, these bootstrap routes bind verified account identity independently of any workspace replica. `invitations.inspect` and `joinLinks.inspect` explicitly allow a signed-out token holder, expose only their preview shapes, are rate limited, and never establish membership. Workspace administration also checks current authority membership on every call; a cached role or old grant is insufficient.

```ts
type Call<T> = Promise<Result<T, AccessError>>
type SelectedInvitation = Scope & { invitationId: Id }
type SelectedMembership = Scope & { membershipId: Id }
type SelectedLink = Scope & { linkId: Id }
type InvitationCredential =
  | { token: string }
  | { invitationId: Id } // inbox path: still checks verified recipient identity

interface WorkspaceApi {
  list(input: PageInput & { state?: Workspace['state'] }): Call<Page<Workspace>>
  get(input: Scope): Call<Workspace> // metadata only; does not issue enrollment
  create(input: { name: string }): Call<{ workspace: Workspace; membership: Membership }>
  resolve(input: Scope): Call<WorkspaceAccess>
  rename(input: Scope & Versioned & { name: string }): Call<Workspace>
  archive(input: Scope & Versioned): Call<Workspace>
  restore(input: Scope & Versioned): Call<Workspace>
  audit(input: Scope & PageInput): Call<Page<AuditEntry>>
}

interface InvitationApi {
  create(input: Scope & {
    email: string; role: InviteRole; expiresInSeconds: number
  }): Call<Invitation>
  list(input: Scope & PageInput & { state?: Invitation['state'] }): Call<Page<Invitation>>
  get(input: SelectedInvitation): Call<Invitation>
  inbox(input: PageInput): Call<Page<InboxInvitation>>
  inspect(input: { token: string }): Call<InvitationPreview>
  accept(input: InvitationCredential): Call<Acceptance>
  decline(input: InvitationCredential): Call<InboxInvitation>
  revoke(input: SelectedInvitation & Versioned): Call<Invitation>
  resend(input: SelectedInvitation & Versioned): Call<Invitation>
  reissue(input: SelectedInvitation & Versioned & {
    role: InviteRole; expiresInSeconds: number
  }): Call<Invitation>
}

interface JoinLinkApi {
  create(input: Scope & {
    role: 'member' | 'viewer'; expiresInSeconds: number; maxUses: number
  }): Call<{ link: JoinLink; url: string }>
  list(input: Scope & PageInput): Call<Page<JoinLink>>
  get(input: SelectedLink): Call<JoinLink>
  inspect(input: { token: string }): Call<JoinLinkPreview>
  accept(input: { token: string }): Call<Acceptance>
  revoke(input: SelectedLink & Versioned): Call<JoinLink>
  rotate(input: SelectedLink & Versioned & {
    expiresInSeconds: number; maxUses: number
  }): Call<{ link: JoinLink; url: string }>
}

interface MembershipApi {
  list(input: Scope & PageInput & { state?: Membership['state'] }): Call<Page<Membership>>
  get(input: SelectedMembership): Call<Membership>
  me(input: Scope): Call<Membership>
  changeRole(input: SelectedMembership & Versioned & { role: InviteRole }): Call<Membership>
  transferOwnership(input: SelectedMembership & Versioned & {
    expectedWorkspaceVersion: number; previousOwnerRole: InviteRole
  }): Call<{ previousOwner: Membership; owner: Membership; workspace: Workspace }>
  remove(input: SelectedMembership & Versioned): Call<Membership>
  leave(input: Scope & Versioned): Call<Membership> // expectedVersion is own membership version
}

interface DeviceApi {
  challenge(input: { name: string }): Call<DeviceChallenge>
  register(input: DeviceProof): Call<Device>
  list(input: PageInput): Call<Page<Device>> // this authenticated account only
  get(input: { deviceId: string }): Call<Device>
  audit(input: PageInput): Call<Page<DeviceAuditEntry>> // own account security history
  rename(input: { deviceId: string; name: string } & Versioned): Call<Device>
  revoke(input: { deviceId: string } & Versioned): Call<Device>
}
```

`workspaces.list` defaults to active workspaces where the caller is active; archived workspaces remain discoverable with `state: 'archived'`. `memberships.list` defaults to active members; inactive history requires administrator permission. All list responses use opaque server cursors bound to account, filters, sort, directory revision and fixed `evaluatedAt`. Rows are ordered deterministically by creation time then ID. If the revision changes between pages, return `CursorExpired` and restart rather than silently skipping entries. Computed expiry/status filters use the first page's fixed evaluation time; authority/issuer changes advance the revision. Cursor snapshots have bounded retention; expiration returns `CursorExpired`. Displayed state is explicitly “as of” that time, while actions recheck current time and authority. The bounded page limit applies everywhere; counts are never inferred from one page.

`invitations.inbox` lists pending, unexpired invitations matching this account's verified addresses. An expired/terminal link can still be inspected using a valid retained token, with masked details. Invalid, purged, or superseded tokens return `InvitationUnavailable`. Inspecting never consumes an invitation; crawlers and email link scanners cannot accept it. Pending `accept` and `decline` require a signed-in account with the verified target address; terminal retries use the recorded consuming account as specified below. Caller-supplied email/account fields cannot satisfy those checks.

Procedure builders retain `.input(...).output(...).errors(...).authority()`. The exact bootstrap/global binding syntax is still a library design gap; the contract above requires explicit authenticated account binding, rather than silently treating missing `workspaceId` as global authorization. These interfaces specify the complete endpoint shapes for this access model; they are not deployable server handlers.

## 4. Permissions and transitions

This proposal chooses **one owner per workspace**. Creation makes the authenticated account owner. Transfer atomically changes both memberships; ordinary role editing never creates/demotes an owner. The replicated policy ladder becomes `owner, admin, member, viewer` so owner includes admin privileges. Authority membership remains the source of role issuance.

| Action | Allowed caller / constraint |
| --- | --- |
| Create workspace; own inbox; list/rename/revoke own devices | Authenticated account; device registration/revocation additionally requires the host's account security checks |
| Read workspace metadata, resolve workspace, read active members | Active member; workspace must be active to resolve |
| Inspect invitation or link token | Signed-out or signed-in token holder; masked preview only, no account/device grant required |
| Rename; invitations/list/get/resend/revoke; links | Owner or admin; admin may grant only member/viewer, owner may also invite admin |
| Role change or removal | Owner may change/remove non-owners; admin may manage only member/viewer and never grant admin; self-removal uses leave |
| Transfer ownership, archive, restore | Owner only; transfer target must be another active member of this workspace |
| Leave | Any active non-owner; owner transfers ownership first |
| Inactive membership history and audit | Owner/admin; account identities and email details follow explicit administrative visibility policy |
| Consume pending email invitation | Verified recipient, regardless of current membership; terminal retries use the recorded consuming account |
| Accept join link | Authenticated verified account possessing active token; issuance policy explicitly permits possession-based admission |

The authority serializes role, owner, archive, invitation acceptance, and capacity changes on the workspace plus relevant records. Every administrative write checks `expectedVersion`; stale panels get `VersionConflict`, then reload the selected record with its corresponding `get`. Version checks supplement authorization. The server rechecks current caller rank inside the same transaction. Except for token preview, account access management endpoints fail closed if verified identity or authority connectivity is unavailable. An admin may revoke an outstanding admin invitation to stop admission, but cannot resend/reissue it with admin privilege; resend checks the stored role as well as issuer validity. Owner-only grant authority is not inherited from selecting another owner's invitation.

### Email invitations

```text
create -> pending + delivery queued
pending -> accepted | declined | revoked | expired
resend(pending) -> pending, new token generation, delivery queued
reissue(pending/declined/revoked/expired) -> NEW invitation ID, pending
accepted -> terminal; membership changes use memberships.*
```

`create` rejects active existing members (`AlreadyMember`) and another live pending invitation for the normalized recipient/workspace (`InvitationPending`, with the authorized existing invitation ID). Email comparison follows the authentication provider's verified-address normalization policy; arbitrary provider-specific alias rewriting is not assumed. Only one live invitation may exist per workspace/recipient, checked under transaction/unique reservation; expired reservations are cleared during creation as well as by maintenance.

Invitations and links retain the issuing membership ID and its authorization revision. Every role change, leave, or removal advances that issuer revision, invalidating all outstanding credentials they issued; transfer also invalidates credentials from both changed memberships. Redemption checks the current active issuer and matching revision in the same transaction. The UI reports those credentials as revoked, even before a maintenance job stamps their rows. This deliberately conservative policy makes downgrade semantics deterministic. Another authorized administrator creates/reissues a replacement under their own issuer revision.

Expiry defaults to the host's policy when the UI supplies its configured default; accepted input range here is 60 seconds through 7 days. The API requires the value explicitly, so the form shows the chosen duration. Current authority time determines expiration on detail reads and redemption; paged snapshots use their fixed `evaluatedAt`. A delayed sweeper cannot extend validity.

`resend` keeps the invitation ID, recipient, role, and original expiry, rotates its token, increments version, and queues another delivery. Earlier URLs stop working. It is rate limited and refused after expiry; use `reissue` then. `reissue` never edits historical acceptance: it creates a new invitation ID and expiry, links the replacement internally for audit, and revokes a still-pending predecessor atomically. It rejects accepted invitations and currently active members. Changing recipient means revoking and creating for the new address. Delivery failure leaves a pending invitation with `delivery.state: 'failed'`; it does not mean creation failed.

The selected rotation policy is our proposal, not a claim about Better Auth's resend behavior. The UI action says “Send replacement email” and explains that previous links stop working. `resend` cannot change the original issuing membership or revive an issuer-invalidated invitation; that requires `reissue`.

Automatic provider retry keeps the same current token generation. Delivery-only updates change `delivery.attempt/updatedAt`, not the invitation's administrative `version`; token, role, terminal-state or expiry changes increment that version. A delayed provider-accepted email cannot be recalled and may contain an already superseded link.

Acceptance consumes the pending invitation and creates/reactivates membership atomically. Existing active members keep their present role: an invitation cannot silently downgrade or elevate them. It becomes accepted with `disposition: 'already-member'`. A repeated acceptance by the recorded recipient returns the same membership identity while current access is valid. After removal it returns `MembershipInactive`; it cannot resurrect access using an old accepted token. A different account cannot claim an accepted invitation even if it later obtains the same email address. Decline applies only to pending invitations; repeating the same decline by the recorded recipient is idempotent. Revocation of an accepted invitation returns `InvitationConsumed`; use membership removal to revoke access.

Accept/revoke races have one transaction winner. If acceptance wins, revocation cannot pretend to have removed the membership. If revocation wins, acceptance gets `InvitationRevoked`. The same rule covers expiry and concurrent owner/admin changes. Invitation delivery is an authority outbox operation; the app supplies its email provider and URL origin. This research does not send any invitations.

Terminal-state precedence is explicit: authenticate the recipient and credential generation first; then resolve accepted/declined terminal retries; only a still-pending invitation is evaluated against expiry and issuer eligibility for new consumption. Accepted-token retry never admits a new member and returns `MembershipInactive` or `WorkspaceArchived` if current access is gone. An accepted credential retained for outcome recovery is not made reusable by an old expiry timestamp. Superseded/purged tokens remain unavailable even if the underlying invitation has an accepted outcome; recover via the protected request record or current membership instead.

Pending consumption requires the current verified target address. For an already accepted/declined record, the recorded consuming account is the identity check even if its email later changes; another account acquiring that address cannot inherit the terminal result. `inspect` still exposes only its token-holder preview. A fresh invitation-ID action and request-ID recovery remain different checks.

### Shareable join links

Links are a separate API because forwarding is intentionally allowed. They cannot grant owner/admin. `maxUses` is a positive bounded admission count (host-configured maximum); expiry uses the same 60-second–7-day bounds. Each distinct successful account admission increments usage under lock; retries and already-active members do not consume another slot. Store `(linkId, accountId)` redemption evidence. A removed/left account cannot reuse its prior redemption to rejoin; a new invitation or newly issued link is required.

Record the workspace's monotonically increasing admission revision at each link's creation and at each account's leave/removal. Re-admission through a link requires its creation revision to be newer than that account's last removal revision. Thus an older link the account never redeemed cannot bypass removal either. New links intentionally permit re-admission; a permanent ban would be a separate deny policy, not an implied behavior of remove. Removal and redemption lock the same membership/admission records.

Join-link retry precedence: verify retained token digest and account identity, then look for this account's redemption. If it already redeemed and still has active membership in an active workspace, return `already-member` without consuming capacity, even when that last admission exhausted the link or the link later expired/revoked. Inactive membership returns `RedemptionConsumed`, and archived workspace returns `WorkspaceArchived`. This returns current membership only, never new admission or enrollment. Without prior redemption, validate current issuer/link/expiry/removal cutoff before admitting; an already-active member then records the redemption without consuming a slot. A purged token is unavailable; use membership lookup or request recovery instead.

`rotate` revokes the old link and creates a **new link ID** and secret with a fresh use limit. It cannot reset the old record's audit history. `url` is returned only at creation/rotation or secure deduplicated response recovery; list/inspect never reveal it. The application explicitly copies/shares this returned URL. There is no automatic email delivery for a link. Link expiry/revocation stops future admission; existing memberships remain until separately removed. Links have no recipient inbox or meaningful global “decline.” Dismissing a link affects only the current UI.

### Archive, restore, and deletion

Archive preserves records and audit while disabling new invitations, acceptance, enrollment/renewal, and authority business writes. It revokes outstanding invitation/link capabilities and schedules scope grant revocation. Owner/admin management reads remain available; owner can restore. Restore does not reactivate old links, invitations, or grants: active members resolve fresh enrollment. Offline replicas may still hold data and old capabilities until their enforcement boundary catches up. Archive is not remote erasure.

Hard workspace/account deletion is deliberately excluded from this access API: it requires a retention/export/erasure contract covering replicas, attachments, audit, and pending work. Calling archive “delete” would be a false guarantee. Team/project/profile CRUD remains application domain procedures in the main guide; it does not change workspace membership by implication.

## 5. Errors and uncertain outcomes

```ts
type AccessError = { message: string } & (
  | { code: 'InvalidInput'; issues: { path: string[]; message: string }[] }
  | { code: 'InvitationPending'; invitationId: Id }
  | { code: 'AlreadyMember'; membershipId: Id }
  | { code: 'VersionConflict'; currentVersion?: number }
  | { code: 'RateLimited'; retryAt: Timestamp }
  | { code: 'OutcomeUnknown'; requestId: string }
  | { code: 'Internal'; correlationId: string }
  | { code:
      | 'SessionRequired' | 'VerificationRequired' | 'RecipientMismatch'
      | 'Forbidden' | 'WorkspaceUnavailable' | 'MembershipInactive' | 'DeviceRevoked'
      | 'WorkspaceArchived' | 'InvitationUnavailable' | 'InvitationExpired'
      | 'InvitationRevoked' | 'InvitationDeclined' | 'InvitationConsumed'
      | 'LinkUnavailable' | 'LinkExpired' | 'LinkRevoked' | 'LinkExhausted'
      | 'RedemptionConsumed' | 'OwnerTransferRequired' | 'InvalidRoleChange'
      | 'CursorExpired' | 'AuthorityUnavailable' | 'OutcomeExpired' | 'RecoveryUnavailable'
      | 'StorageUnavailable' | 'Closed' | 'CapabilityUnavailable' | 'NotConfigured'
      | 'ChallengeExpired' | 'InvalidDeviceProof' | 'SecurityVerificationRequired'
      | 'RequestConflict' | 'LimitExceeded'
    }
)
```

| Error code | Required details and action |
| --- | --- |
| `InvalidInput` | Field issues; correct submitted fields. No authority write occurred. |
| `SessionRequired`, `VerificationRequired` | Sign in or verify with the host auth provider; retry only in the resulting account context. |
| `RecipientMismatch` | Use the invited account; avoid returning the full target address to the wrong account. |
| `Forbidden`, `WorkspaceUnavailable`, `MembershipInactive`, `DeviceRevoked` | Recheck account/current access; no client-side role override. Unknown and hidden resources share unavailable responses. |
| `WorkspaceArchived` | Show archived status; only owner restore can reopen it. |
| `InvitationUnavailable`, `InvitationExpired`, `InvitationRevoked`, `InvitationDeclined`, `InvitationConsumed` | Invalid/terminal invitation; request a new one or administer membership for an already accepted invite. |
| `InvitationPending` | `invitationId` for authorized admin; load existing invitation instead of producing duplicate email. |
| `AlreadyMember` | `membershipId` for authorized admin; select that membership rather than inviting again. |
| `LinkUnavailable`, `LinkExpired`, `LinkRevoked`, `LinkExhausted`, `RedemptionConsumed` | No new membership; select a new admission path. |
| `OwnerTransferRequired`, `InvalidRoleChange` | Transfer ownership or select an allowed target role; never remove the last/sole owner. |
| `VersionConflict` | Current version when caller may see it; reload, review, and submit against the newly selected record. |
| `CursorExpired` | Restart the same filtered list at its first page. |
| `RateLimited` | `retryAt`; display retry time and preserve existing invitation state. |
| `AuthorityUnavailable` | Proven not dispatched; no change. Reconnect before a new attempt. |
| `OutcomeUnknown` | `requestId`; request may have committed. Resume that exact invocation, not a fresh create/send. |
| `OutcomeExpired`, `RecoveryUnavailable` | Outcome/body retention ended; reconcile domain records. Missing history never proves non-execution. |
| `StorageUnavailable`, `Closed`, `CapabilityUnavailable`, `NotConfigured` | Runtime boundary failures; do not invent business success. |
| `ChallengeExpired`, `InvalidDeviceProof`, `SecurityVerificationRequired` | Restart device challenge or complete host account security verification; no device registration occurred. |
| `RequestConflict` | Same request identity with changed input/version; do not replay or silently allocate a replacement. |
| `LimitExceeded` | Authority's configured workspace/member/device/link capacity refused the action; no partial admission. |
| `Internal` | Safe correlation ID; host logs retain diagnostic cause, not secrets in the UI. |

Every authority mutation receives a runtime-generated, account/device/procedure/version-bound request ID before dispatch. The server authenticates before looking up the ID, rejects changed input under it, and retains the outcome atomically with the effect. Duplicate event delivery is not a new invocation. Retry of a lost response uses the original ID and payload. A fresh button click is a new request; resource uniqueness and version checks remain necessary even with transport deduplication.

After possible dispatch, any failure without an authenticated terminal result becomes `OutcomeUnknown` with the original request ID. That includes response decoding, connection close, local result-store failure, and an unclassified server error after possible commit. `Internal`, `StorageUnavailable` or `Closed` alone may indicate no effect only when dispatch is proven not to have occurred or the authority proves rollback. A received, validated business rejection is terminal. A successfully received result remains the result even if persisting its local history fails; the history failure is separately reported by runtime status and does not encourage resubmission.

**Additional proposed recovery contract:** extend the main guide's typed `$operations.resume(procedure, id)` beyond durable commands. For a one-shot authority mutation it returns the original `Result<Output, AccessError>` after retrieving the retained outcome or safely retransmitting the same envelope. For a durable procedure it continues to return the command handle described in the main guide. The declared procedure determines the type. Resume checks account/device/version/retention and current authorization before revealing sensitive results; it does not mint a new request ID or elevate revoked access.

One-shot invocations are discoverable through `$operations.list({ procedure, limit, ... })` and tagged separately from replicated operations and durable commands. Their library-owned lifecycle is `sending | uncertain | accepted | rejected`; callers need no mirrored React state. This is a proposed invocation record, not today's event ledger mislabeled as capable of observing precommit failures. The stored record excludes raw secrets. Sensitive retry bodies/results require a protected request store with explicit expiry; if that store is unavailable, a secret-bearing call must fail before dispatch rather than silently disable safe recovery. Account sign-out fences access to that store. Pending replay-body retention must be shorter than the token's validity and agreed server dedup retention; after expiry there is no automatic replay.

The envelope contains an authority-validated replay deadline. After full outcome retention expires the server retains a consumed-request tombstone through that deadline, and refuses expired envelopes even after tombstone collection. A late retry can never become an apparently new request. Recovered output is the **historical response**, not a fresh role/version read: re-read the selected resource before another administrative write. Current authorization gates recovery of sensitive results, so losing access can prevent retrieval of an earlier successful output without reversing that effect.

Resume first attempts read-only outcome lookup. Only if no retained outcome exists and the body, account/device binding and replay deadline are still eligible may it retransmit. Protected **replay body** lifetime and retained **completed outcome** lifetime are separate: consuming or expiring an invitation prevents new redemption, not authorized lookup of its prior successful request. The examples show result handling and operation-history recovery; they do not promise automatic per-button loading/disable state. Association of a still-running one-shot promise with a particular form's progress display remains a separate client contract, not a reason to add a mutation hook or mirrored component state.

```ts
// selectedRequest is from the account-restricted operation history.
const restored = await client.$operations.resume(
  api.invitations.create, selectedRequest.id,
)
if (restored.isErr()) return showAccessError(restored.error)
showInvitation(restored.value)
```

This defines the intended recovery behavior, including the extra storage requirement. The current library has not implemented it. Resource reads are the fallback after retained outcomes expire: invitation list/get, membership me/list, workspace list, or device list. Creation that cannot be unambiguously reconciled stays uncertain; matching a workspace name is not proof of identity.

Operation selection uses the client method and normal domain scope fields: `client.$operations.list({ procedure: api.invitations.create, workspaceId: selectedWorkspace.id, limit: 50 })`. Its declared scope-input contract supplies the runtime mapping; callers do not import partition declarations or construct `{ kind, id }` objects. Account-wide invitation acceptance history instead uses `{ procedure: api.invitations.accept, limit: 50 }`, because that procedure is account-bound rather than workspace-input-bound. Required filters follow the declaration; omission never widens a workspace-scoped lookup. These are proposed typed metadata contracts on client methods, not calls that execute the selected procedure.

## 6. Connected administration and recipient views

These snippets use the contract above and the main guide's configured `client`, `api`, and `procedures`. `showAccessError`, navigation, rendering and notifications are presentation callbacks. They do not create sessions, allocate IDs, send emails, or provision devices. Async loaders are called by the screen/route owner; callbacks run on user actions, never during render.

Each paged view uses this application-owned loader. `read` is the explicitly bound API call shown below; `render` receives rows plus a next-page action. A missing next cursor disables that action. This owns query pagination only, not mutation state. The route's account/view-generation guard wraps `read/render`, as described below.

```ts
async function loadAccessPage(read, render, cursor) {
  const page = await read(cursor)
  if (page.isErr()) {
    if (page.error.code === 'CursorExpired') {
      return showListChanged(() => loadAccessPage(read, render))
    }
    return showAccessError(page.error)
  }
  render(page.value.rows, page.value.nextCursor === null ? undefined
    : () => loadAccessPage(read, render, page.value.nextCursor), page.value.evaluatedAt)
}
```

`showListChanged` displays a reload action, which restarts at the first page with the same filters. It does not loop automatically under continuous changes. Empty rows render an empty-list state; an error never masquerades as an empty list. This example replaces the current page; a UI that appends pages must clear old pages on a revision change. A view displaying freshness uses the third `evaluatedAt` argument. Local scope pages have no authority evaluation time and leave that argument undefined.

### Workspace picker and creation

```ts
await loadAccessPage(
  cursor => api.workspaces.list({ limit: 50, cursor }),
  (rows, next) => showWorkspacePicker(rows, enterWorkspace, next),
)

async function enterWorkspace(selectedWorkspace) {
  const access = await api.workspaces.resolve({ workspaceId: selectedWorkspace.id })
  if (access.isErr()) return showAccessError(access.error)
  const attached = await client.$sync.scopes.attach(access.value.enrollment)
  if (attached.isErr()) return showEnrollmentError(attached.error)
  navigate({ workspaceId: access.value.workspace.id })
}

async function createWorkspace(form) {
  const fields = new FormData(form)
  const created = await api.workspaces.create({ name: String(fields.get('name') ?? '') })
  if (created.isErr()) return showAccessError(created.error)
  // Created workspace/membership already exist if subsequent enrollment fails.
  await enterWorkspace(created.value.workspace)
}
```

The route owner captures account/view generation before these calls and discards presentation from an obsolete generation after every await. The runtime independently rejects stale credentials/enrollment; ignoring stale UI alone is not an account-isolation mechanism. The selected directory row supplies `workspaceId`; no hard-coded workspace constant appears.

### Invite form and administrator table

```tsx
function InviteForm({ selectedWorkspace }) {
  async function submit(event) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const input = CreateInvitation.safeParse({
      workspaceId: selectedWorkspace.id,
      email: fields.get('email'), role: fields.get('role'),
      expiresInSeconds: Number(fields.get('expiresInSeconds')),
    })
    if (!input.success) return showFieldErrors(input.error)
    const created = await api.invitations.create(input.data)
    if (created.isErr()) return showAccessError(created.error)
    showInvitation(created.value) // Contains ID, version, expiry and delivery state.
    await reloadInvitations()
  }
  return <form onSubmit={submit}>
    <input name="email" type="email" required />
    <select name="role"><option value="member">Member</option>
      <option value="viewer">Viewer</option></select>
    <select name="expiresInSeconds"><option value="86400">1 day</option>
      <option value="604800">7 days</option></select>
    <button type="submit">Invite</button>
  </form>
}

// Shared input validator belongs with the procedure definition.
const CreateInvitation = z.object({
  workspaceId: z.string().uuid(), email: z.string().email(),
  role: z.enum(['admin', 'member', 'viewer']),
  expiresInSeconds: z.number().int().min(60).max(604800),
})

async function reloadInvitations(cursor) {
  await loadAccessPage(
    cursor => api.invitations.list({
      workspaceId: selectedWorkspace.id, state: 'pending', limit: 50, cursor,
    }),
    (rows, next) => renderInvitationTable(rows, next),
    cursor,
  )
}

async function revokeInvitation(selectedInvitation) {
  const revoked = await api.invitations.revoke({
    workspaceId: selectedInvitation.workspaceId,
    invitationId: selectedInvitation.id, expectedVersion: selectedInvitation.version,
  })
  if (revoked.isErr()) return showAccessError(revoked.error)
  await reloadInvitations()
}
```

Here `selectedWorkspace` is the screen's selected directory row and `selectedInvitation` comes from the table; the loader follows the returned cursor. `InviteForm` and its `reloadInvitations` belong to that same workspace screen; its owner binds the selected row for both. An owner view can include the `admin` option; the server enforces the same constraint regardless of form options. The example has no `saving`, `error`, or `write` state and no mutation hook. Result callbacks surface failures. An authority list is one-shot, so it reloads after success and on focus; a host may poll while email delivery is queued. Do not present it as an automatically reactive SQL query.

Resend and reissue buttons use the selected row's ID/version and the exact signatures above. On `VersionConflict`, fetch `invitations.get` and present the changed record. Do not silently retry a revoke against an invitation that was accepted while the dialog was open. A failed send is shown in the delivery column; resend rotates the URL and reloads that same row. Reissue displays the **returned new row**, not the old selected ID.

### Inbox, link preview, accept, and decline

```ts
await loadAccessPage(
  cursor => api.invitations.inbox({ limit: 50, cursor }),
  (rows, next) => renderInbox(rows, acceptFromInbox, declineFromInbox, next),
)

async function acceptFromInbox(selectedInvitation) {
  const accepted = await api.invitations.accept({ invitationId: selectedInvitation.id })
  if (accepted.isErr()) return showAccessError(accepted.error)
  await enterWorkspace(accepted.value.workspace)
}
async function declineFromInbox(selectedInvitation) {
  const declined = await api.invitations.decline({ invitationId: selectedInvitation.id })
  if (declined.isErr()) return showAccessError(declined.error)
  showDeclined(declined.value)
}

// Route owner extracts token from the incoming invitation URL, removes it from
// visible history, retains it only in protected route/auth-continuation storage.
const preview = await api.invitations.inspect({ token: invitationToken })
if (preview.isErr()) return showAccessError(preview.error)
renderInvitationPreview(preview.value, async () => {
  // Host login/verification has completed; acceptance is an explicit button action.
  const accepted = await api.invitations.accept({ token: invitationToken })
  if (accepted.isErr()) return showAccessError(accepted.error)
  await enterWorkspace(accepted.value.workspace)
})
```

`invitationToken` comes from the trusted application's invitation route parser, not from `mesh.newKey()` or an ID entered into a form. The host login continuation validates its return origin and preserves the token securely; raw tokens do not go into analytics, general drafts, request logs, or a query cache shared across accounts. URL cleanup alone does not prevent access-log leakage; token links use a fragment or an equivalent deployment policy, with POST bodies for redemption. Preview exposes minimal information to a token holder; inbox requires authentication.

If acceptance succeeds but attaching fails, the view says “membership accepted; workspace could not open.” Retry `workspaces.resolve`, not invitation consumption. Empty local tables immediately after attach mean hydration is incomplete; use the main guide's query coverage states. If the user chose the wrong account, switch through the host session flow and inspect again under the new account.

### Shared-link and membership settings

```ts
async function createJoinLink(selectedWorkspace, options) {
  // options are validated role/duration/use-count fields from the link form.
  const created = await api.joinLinks.create({ workspaceId: selectedWorkspace.id, ...options })
  if (created.isErr()) return showAccessError(created.error)
  showCopyLink(created.value.url, created.value.link)
}
async function acceptJoinLink(linkToken) {
  const accepted = await api.joinLinks.accept({ token: linkToken })
  if (accepted.isErr()) return showAccessError(accepted.error)
  await enterWorkspace(accepted.value.workspace)
}

await loadAccessPage(
  cursor => api.memberships.list({ workspaceId: selectedWorkspace.id, limit: 50, cursor }),
  (rows, next) => renderMembershipTable(rows, changeRole, removeMember, next),
)

async function changeRole(selectedMember, role) {
  const changed = await api.memberships.changeRole({
    workspaceId: selectedMember.workspaceId, membershipId: selectedMember.id,
    expectedVersion: selectedMember.version, role,
  })
  if (changed.isErr()) return showAccessError(changed.error)
  showMembership(changed.value)
}
async function removeMember(selectedMember) {
  const removed = await api.memberships.remove({
    workspaceId: selectedMember.workspaceId, membershipId: selectedMember.id,
    expectedVersion: selectedMember.version,
  })
  if (removed.isErr()) return showAccessError(removed.error)
  showMembership(removed.value)
}

async function transferOwnership(selectedWorkspace, selectedSuccessor, previousOwnerRole) {
  const transferred = await api.memberships.transferOwnership({
    workspaceId: selectedWorkspace.id, membershipId: selectedSuccessor.id,
    expectedVersion: selectedSuccessor.version,
    expectedWorkspaceVersion: selectedWorkspace.version, previousOwnerRole,
  })
  if (transferred.isErr()) return showAccessError(transferred.error)
  showOwnership(transferred.value)
}

async function leaveWorkspace(selectedWorkspace) {
  const own = await api.memberships.me({ workspaceId: selectedWorkspace.id })
  if (own.isErr()) return showAccessError(own.error)
  const left = await api.memberships.leave({
    workspaceId: own.value.workspaceId, expectedVersion: own.value.version,
  })
  if (left.isErr()) return showAccessError(left.error)
  // Local close/detach is separate. It cannot roll back authority leave.
  showLeftWorkspace(left.value)
}
```

Membership tables display membership roles, not presence peers. `memberId` in returned rows is the identifier used by `api.issues.assign`; `Membership.id` is only used for membership administration. Link preview calls `joinLinks.inspect` before showing the accept button; the callback above is the actual user acceptance. Rename/archive/restore use the selected workspace's ID/version, return the new versioned workspace, and reload the picker. Audit displays the authority's paged administrative events, separately from local replication operations.

Version conflicts in a member editor use `memberships.get({ workspaceId, membershipId })`; link editors use `joinLinks.get`, devices use `devices.get`, and workspace metadata uses `workspaces.get` without issuing enrollment. Each get rechecks authorization; unavailable results clear the selection and reload its parent list. Ownership transfer success replaces both displayed memberships and the returned workspace version; it does not retain an old owner's enabled admin controls. A fresh membership read decides subsequent affordances. For example, remove a member → their older link acceptance returns `RedemptionConsumed` → an administrator issues a new addressed invitation → recipient acceptance reactivates the stable membership at a new version.

## 7. Device enrollment, renewal, removal, and local cleanup

`workspaces.resolve` reads the verified account and signed current-device proof from the request envelope. The runtime supplies its persisted device identity; the form does not submit a device ID. A new device completes `devices.challenge` → runtime proof → `devices.register` before resolving a workspace. A revoked device must create/register a new protected device identity through the host's account-recovery policy, not change a request field to bypass revocation.

`challenge` binds the authenticated account/session and the envelope's device public identity to a fresh, single-use nonce, name and short expiry. It permits an as-yet-unregistered device, but requires the host's verified account/step-up policy. Proposed `client.$sync.enrollment.prove(challenge)` returns `Result<DeviceProof, ScopeError>` by signing a domain-separated encoding of **all** challenge fields with this installation's persisted key. It refuses mismatched account/device/audience or expiry and never exposes a general signing oracle. `register` validates that signature and session binding, consumes the challenge atomically, and returns the registered device; retained same-request retries return that record. Current primitives do not implement this protocol. Protected key creation/storage and interactive authentication remain explicit platform dependencies from the main guide.

```ts
async function registerThisDevice(deviceName) {
  const challenge = await api.devices.challenge({ name: deviceName })
  if (challenge.isErr()) return showAccessError(challenge.error)
  const proof = await client.$sync.enrollment.prove(challenge.value)
  if (proof.isErr()) return showEnrollmentError(proof.error)
  const registered = await api.devices.register(proof.value)
  if (registered.isErr()) return showAccessError(registered.error)
  showRegisteredDevice(registered.value)
  // The workspace picker can now resolve enrollment for this device.
}
```

**Required grant-format change:** current grants carry one role across their partition list, and the registry retains one newest grant per device. They cannot implement owner in workspace A and viewer in workspace B by independently registering those two grants. This target requires a versioned scoped-role grant/registry protocol (or a separately specified equivalent claims design); simply unioning partitions under the strongest role is invalid. Issuance, renewal, event attribution, relay/peer validation, persistence and old-peer compatibility must migrate together. RFC-0024 proposes scoped roles but implements nothing. Until that protocol is selected and implemented, multi-workspace attach below is a contract proposal, not a working use of current `register`.

Proposed `$sync.scopes` contracts:

All three methods return `Promise<Result<..., ScopeError>>`; the table shows the inner Result shape. `$sync.enrollment.prove` also returns a `Promise<Result<DeviceProof, ScopeError>>` because key access/signing may be asynchronous.

| Method | Result and semantics |
| --- | --- |
| `list({ cursor?, limit? })` | `Result<{ rows: ScopeEntry[]; nextCursor: string | null }, ScopeError>`; account-isolated local registry, not authoritative workspace directory |
| `attach(enrollment)` | `Result<ScopeEntry, ScopeError>`; validates issuer, account, device, audience, expiry, grant and schema compatibility; installs eligibility atomically; idempotent for the same valid material |
| `detach(entry.id)` | `Result<ScopeEntry, ScopeError>`; stops this device's synchronization/presence for that entry, retains local rows and pending work; does not change membership |

`ScopeEntry` is `{ id, workspaceId, state: 'attached' | 'detached' | 'expired' | 'revoked', expiresAt, materialization: 'missing' | 'opening' | 'ready' | 'failed' }`. `id` is the runtime registry's returned identifier; never assemble it by concatenating a workspace string. `ready` describes local store readiness, not complete remote query coverage. `ScopeError` distinguishes invalid/expired enrollment, account/device mismatch, untrusted issuer, incompatible schema, revoked access, storage failure, closed runtime and unsupported capability. Attaching does not wait for all data to arrive.

`list` is a one-shot local read. The scope-settings screen reloads on focus and polls while a displayed entry is opening, fencing responses by account/view generation and stopping its timer on unmount. Domain views use the main guide's live query state for actual hydration. Failed attach is retried with fresh `resolve` material; attach on a retained `materialization: 'failed'` entry must reopen its store or return a typed storage failure, rather than falsely succeeding because a grant already exists. A future registry observer can replace polling, but none is represented as an existing hook here.

```ts
async function revokeDevice(selectedDevice) {
  const revoked = await api.devices.revoke({
    deviceId: selectedDevice.id, expectedVersion: selectedDevice.version,
  })
  if (revoked.isErr()) return showAccessError(revoked.error)
  showDeviceRevoked(revoked.value)
}
await loadAccessPage(
  cursor => api.devices.list({ limit: 50, cursor }),
  (rows, next) => renderDevices(rows, revokeDevice, next),
)

async function detachScope(selectedScope) {
  const detached = await client.$sync.scopes.detach(selectedScope.id)
  if (detached.isErr()) return showEnrollmentError(detached.error)
  showDetached(detached.value)
}
await loadAccessPage(
  cursor => client.$sync.scopes.list({ limit: 50, cursor }),
  (rows, next) => renderLocalScopes(rows, detachScope, next),
)
```

| Event | Required behavior |
| --- | --- |
| Existing member on a new device | Register/verify device with host, list workspaces, resolve selected workspace, attach returned enrollment |
| Grant nearing expiry | Runtime obtains fresh enrollment through the configured authority integration (the same resolve contract), rechecks current membership/device/role, then attaches it; UI can retry resolve directly |
| Offline with unexpired grant | May use local data/capabilities allowed by that grant; no online invitation or membership decision is implied |
| Offline at grant expiry | Writes/admission stop according to explicit scope policy; stale cached reads are separately labeled and governed by retention policy |
| Role upgrade | New authority role/version; resolve fresh capability; old grant does not acquire privileges by editing a local profile |
| Role downgrade, member remove/leave, archive | Authority commits changed membership, denies subsequent authority requests, and records grant revocation/projection outbox; replicas enforce it once observed under the selected protocol |
| Device revoke | Authority denies that device's sessions/enrollment and schedules revocation for its scoped grants; other devices/account membership remain |
| Current-device revoke | Response may be lost as credentials are invalidated; subsequent authenticated requests fail. Reconcile through devices list/get on another trusted device/host account flow; that device cannot replay the old device-bound request. Never reenroll silently |
| Account switch/sign-out | Stop old-account observers/presence, fence late responses/renewals, isolate its stores; signing out is not leaving every workspace |
| Detach | Stop sync on this device; retained data and membership remain |
| Local forget | Separate destructive storage/custody contract; do not implement by member removal or registry detach |

Membership removal does not erase downloaded bytes or make disconnected peers instantly learn a revocation. Formerly valid offline writes require a selected event/admission cutoff policy; wall-clock labels alone cannot reliably prove whether an offline device authored before or after removal. Immediate retroactive revocation across disconnected replicas is not promised. The mechanism for a deterministic cutoff, grant replacement, peer dissemination, and data retention remains protocol work.

Current `$accounts.link/unlink`, `$grants.issue/renew/revoke`, and `requestGrant` are documented in the source companion. They are lower-level account/device or evidence operations. The application must not call local `$grants.revoke` and display “member removed everywhere,” or put an issuer private key in the browser to make these examples work.

Proposed retain-data `$sync.scopes.detach` is not today's storage `detachScope`, which closes stores, checks unsettled acknowledgments and can delete platform files. Its retention and transport behavior need separate implementation. Local scope cursors are account/registry-revision-bound with the same `CursorExpired` reload convention; scope failures carry `code/message` so the shared loader can display them. The runtime must not erase pending local work during detach.

## 8. Authority data and transaction contract

The authority requires the following durable records. These are server tables, not an assertion that SyncMesh supports replicated composite primary keys:

| Record | Required data / invariants |
| --- | --- |
| Workspace | Application ID, state/version/name, sole-owner relationship; owner invariant locked with memberships |
| Membership | ID, workspace/account unique pair, stable profile ID, role/state/version, issuer authorization revision, last removal admission revision; one active owner per active or archived workspace |
| Invitation | ID, normalized verified-address target, role/state/version, expiry, token digest/generation, issuing membership/revision, consuming account/membership, replacement ID; live recipient uniqueness |
| Join link and redemptions | ID, token digest, role/state/version, expiry/use limit, issuing membership/revision, creation admission revision; unique link/account redemption, atomic use counter |
| Account device | Verified account/device binding, security state/version, registration proof and session cutoff |
| Authority request | Account/device/procedure/version/request ID, input digest, outcome, replay deadline and retained tombstone; no replay with changed input or after deadline |
| Outbox | Deduplicated delivery/projection/revocation task IDs, source membership version, bounded retry state, protected short-lived delivery token material |
| Audit | Actor, subject, action, timestamp, request correlation and allowed changes, appended with effect; no credentials |

Email acceptance transaction:

```text
Authenticate account and validate request input.
Bind/deduplicate runtime request envelope without revealing another account's outcome.
Begin authority transaction; lock invitation and workspace/access records.
  Verify token generation or inbox ownership; resolve terminal retry as defined above.
  For a new pending redemption, verify target email, expiry, workspace, issuer identity/revision.
  Check current admission capacity if configured.
  Resolve existing workspace/account membership.
  Create/reactivate membership and stable profile ID, or keep current active role.
  Mark invitation accepted and bind consuming account/membership.
  Persist result, audit entry, and membership projection outbox atomically.
Commit; return workspace + membership + disposition.
Client separately resolves device-bound enrollment, then attaches.
```

Create/reissue/resend atomically write the invitation state and outbox row before returning `delivery: queued`. A worker sends only the current active token generation; superseded work is skipped. Email providers can still deliver a duplicate or delayed message; deduplicated jobs do not prove exactly-once human delivery. Every link is checked again at redemption. Join-link acceptance locks capacity and redemption evidence. Owner transfer locks both memberships and workspace; removal/leave cannot race a transfer into a workspace without an owner. Membership removal records the revocation work in the same authority transaction, but cross-system propagation is observable pending work, not fictitious distributed atomicity.

Projection consumers apply only newer authority membership versions. Removal tombstones survive the maximum replay horizon, so a delayed old active-profile message cannot undo removal or a later rejoin. Replicated member rows are an authority projection for access-related fields: local profile editing must not update `accountId`, active state, or role. The main guide's broad admin member-row policy is illustrative and insufficient to enforce this projection ownership against a malicious writer; admission/correction rules need the same repair as other authority-owned fields. No role or grant is derived from an untrusted projected row.

The host supplies verified per-request authentication, trusted issuer signing outside client bundles, enrollment encoding/proof validation, token hashing/protected outbox handling, database isolation, mail integration, clock/retention/rate policy, and authenticated projection/revocation delivery. Current `createServer` and `.authority()` do not supply this whole contract. This document specifies what implementations must do; it does not hide those responsibilities behind a fabricated `inviteUser()` utility.

## 9. Coverage and remaining design work

| View/journey | Defined path |
| --- | --- |
| Workspace switcher / empty account / creation | list → selected row or create result → resolve → attach → query coverage |
| Invitation administration | create/list/get, delivery queued/sent/failed, resend, expiry, revoke, reissue and version conflicts |
| Recipient inbox and incoming URL | inbox or inspect → verified recipient → accept/decline → membership result → separate enrollment |
| Share-link settings and admission | create/list/inspect/accept/revoke/rotate, use limits, unique redemptions, secret ownership |
| Members and ownership | list/me, role edit, remove, leave, atomic transfer; profile IDs distinguished |
| Archived workspace and audit | archive/list archived/restore, revoked outstanding capabilities, retained paged audit |
| Device settings / returning device / offline | list/rename/revoke, signed registration, resolve renewal, local registry/attach/detach |
| Errors/reload/response loss | direct Result, authority re-read, version conflicts, account-fenced typed invocation recovery |

This access model has a defined business surface and lifecycle. It is not a claim that every SyncMesh subsystem is finished. Explicit bootstrap declaration syntax, protected one-shot invocation recovery, enrollment wire encoding, authority transaction integration, membership projection ownership, deterministic offline revocation, and destructive forgetting still require implementation/design decisions. The main proposal separately tracks contested keys, query completeness, document/file durability, SSR, platform parity, and advanced runtime placements. No implementation, installs, builds, tests, or example execution were performed for this addition.
