# Source challenge of the access-management proposal

Reviewed `api-access.md` on 5 October 2026 against the source evidence in [invitation-source.md](invitation-source.md). The main guide was being reconciled concurrently. Findings reference section/member names so they remain identifiable as line numbers move. Documentation review only; no tests, installs, typechecking, builds, or implementation changes.

Severity here measures the documentation/design consequence. **High** means a foundational prerequisite is hidden or the advertised contract cannot be implemented with the stated primitives. **Medium** means an important lifecycle/API decision remains ambiguous. A proposed label prevents a false claim that code already ships; it does not make contradictory or missing target contracts complete.

## IS1 — High: per-workspace roles require an unacknowledged grant-model change

Sections 1, 4, and 7 allow one device to resolve and attach several workspaces, with distinct membership roles, and describe renewal of a selected workspace's capability. The document does not state that the current [Grant](../../../packages/wire/src/grant.ts:15) has one optional role for all its partitions and that the [registry](../../../packages/wire/src/grant-registry.ts:42) retains one grant per device.

A user who is owner in workspace A and viewer in B cannot attach two ordinary current grants independently: registering B's newer grant replaces A's. Putting both partitions in one owner grant would instead misstate the intended role in B. Current `issue/renew` do not fix this representation problem.

**Required correction:** explicitly name per-scope role evidence and grant replacement/registry semantics as a required protocol change, or select a supported explicit claims/policy design. Explain renewal and removal across several scopes, and label legacy grants incompatible with this multi-role example until that design lands. [RFC-0024](../../rfcs/0024-accounts-and-offline-grants.md:71) identifies the source limitation and proposes scoped roles; it is not already implemented by an enrollment string. Include this prerequisite in the final design-work list.

## IS2 — Medium: public token inspection and authenticated bootstrap routes conflict

Section 3 says bootstrap routes bind verified account identity. Section 6 inspects an invitation token before login, then says login has completed only inside the acceptance callback. The final paragraph explicitly distinguishes token-holder preview from authenticated inbox access. The types have no route-level authentication classification to resolve the ambiguity.

**Required correction:** explicitly classify `invitations.inspect` and `joinLinks.inspect` as token-limited public preview routes if that is the choice; all invitation inbox/redemption and business administration routes remain authenticated as specified. State the limited response policy for invalid/terminal resources. Do not make successful preview establish account membership or device admission.

## IS3 — Medium: mandatory device registration has no defined connected contract

Section 7 requires a new installation to complete a host registration challenge before `workspaces.resolve`. The `DeviceApi` defines list/rename/revoke only. The guide supplies neither challenge/completion shapes nor a concrete external host integration. This is honestly described as host work, but it is still a missing step in the claimed complete new-device journey.

The current [`requestGrant`](../../../packages/client/src/surface.ts:224) is a void untrusted request, and [`$accounts.link`](../../../packages/client/src/accounts.ts:32) requires the separate account signing key; neither implements server-authenticated registration automatically.

**Required correction:** supply a host integration contract for challenge creation and proof completion, including request identity, response, replay/expiry, verified account binding, and newly allocated device-key persistence; or mark new-device onboarding as a contract-only dependency rather than a complete code path. Preserve the device ID's runtime provenance and do not request a user-entered replacement key.

## IS4 — Medium: scope lifecycle has state fields but no observation/retry contract

`$sync.scopes.attach` returns eligibility without waiting for data. `ScopeEntry` can report materialization `missing/opening/ready/failed` and access `expired/revoked`, but only list/attach/detach are defined. A screen can receive `opening` and has no stated way to observe readiness or the failure reason, restart local materialization without re-consuming enrollment, or refresh a selected entry after a role change. The table's `Result` notation also leaves the asynchronous return type implicit.

**Required correction:** define selected-entry rereading/subscription or an explicit bounded refresh approach, failure detail ownership, and retry behavior. State the actual asynchronous result signatures. Keep store readiness distinct from remote query completeness, as the current text already does. These may remain explicitly unresolved, but the surface should not be called complete while the only route out of `opening` is assumed.

## IS5 — Medium: one-shot recovery expands the operation model and requires cross-document integration

Section 5 adds persisted one-shot invocations and overloads `$operations.resume` by procedure kind. This is useful explicit proposed work, but the main examples originally described operation `kind` as `replicated | authority` and resume as restoring a durable command. The new invocation lifecycle (`sending/uncertain/accepted/rejected`) also differs from both a committed local event and a durable queued command.

**Required correction:** reconcile the main operation union, snapshot/error semantics, list filters, and typed resume return with this third record family. An authority read/preview need not acquire a durable mutation record merely because the generic client supports authority calls. Define local validation/storage failure before dispatch separately from server rejection; the listed invocation states do not currently explain that boundary. Do not claim current event storage supplies the new records: [OperationRow](../../../packages/storage/src/operation-store.ts:24) has committed-event fields, and the proposal correctly acknowledges that difference.

The exact stored-request protection/retention mechanism may remain proposed. Its fail-before-dispatch promise is material and must be included in startup/capability requirements, particularly for an in-memory browser runtime or a thin HTTP consumer.

## IS6 — Medium: proposed detach semantics deliberately differ from existing detach

Section 7's proposed `$sync.scopes.detach` retains rows and pending work while stopping synchronization. Current [`detachScope`](../../../packages/storage/src/detach.ts:28) checks unacknowledged operations, refuses if present, closes stores, and can call a file-removal callback. Current [`ScopedStoreSet.forget`](../../../packages/storage/src/open-stores.ts:304) simply closes/forgets cached stores.

The proposal is allowed to choose the new meaning, but the naming overlaps existing behavior.

**Required correction:** explicitly call this a new high-level sync-interest operation, not a direct renamed wrapper over current storage detach. State whether stopped presence/local observation handles remain usable and how reattachment resumes pending work. Preserve the separate destructive-forgetting contract and do not upgrade the current acknowledgment guard into a signed-custody guarantee.

## Source-faithful and improved parts

- The opening correctly says the existing Issues `members.invite` only inserts a row, and `requestGrant` is not invitation redemption.
- Application workspace/invitation/link/membership/profile IDs are allocated by authority/domain policy and consumed from returned records; device and request identities remain separate.
- Membership acceptance and this-device enrollment are separate results. The retry after attachment failure is resolve/enroll, not accepting a consumed invitation again.
- Membership IDs and profile IDs are distinguished in assignment examples. Presence peers are not a member directory.
- Local registry revoke, account unlink, membership removal, sign-out, local detach, and destructive forgetting are not collapsed into one operation.
- The document distinguishes authority commits from asynchronous projection/revocation propagation, does not promise remote erasure, and labels enrollment and invocation recovery as proposed.
- Direct result handling respects the user's rejection of mutation hooks and component saving/error/write state.

## Review outcome

No new broad false present-tense claim about invitation primitives was found. The most significant source-fidelity omission is IS1: the current single-role/single-grant model is incompatible with the multi-workspace target unless the grant protocol changes. The other findings concern exposed incompleteness and cross-document consistency. They should be resolved or explicitly carried as limitations before calling the connected access API fully specified.

## Disposition after the access document revision

Re-read the revised access document after the primary agent addressed IS1–IS6. These dispositions assess documentation corrections, not implementation completion.

| Finding | Disposition |
| --- | --- |
| IS1 grant model | Addressed as an explicit prerequisite: section 7 now describes one role/one device grant today, rejects strongest-role partition union, requires a versioned scoped-role/registry or equivalent claims protocol, and names migration of issuance/renewal/validation/persistence/old peers. The protocol remains a declared design gap. |
| IS2 token preview | Resolved: both inspect methods explicitly admit signed-out token holders with masked responses/rate limits and no membership assertion; other bootstrap/admin routes require verified identity. |
| IS3 registration | Addressed: `DeviceChallenge`/`DeviceProof`, `devices.challenge/register`, and proposed runtime proof have defined boundaries and connected usage. Account/session/device binding, single-use expiry, domain separation, and platform key custody are explicit. This is proposed protocol work, not a renamed current grant request. |
| IS4 scope observation | Substantially addressed: list polling/focus refresh, account/view fencing, stopped timers, domain query coverage, and materialization retry are specified. One signature detail remains below. |
| IS5 operation families | Main proposal reconciliation is in progress by the owning agent. The access document now distinguishes historical outcome lookup from safe retransmission, specifies uncertain dispatch and retained-request deadlines, and separates protected replay bodies from completed outcomes. Do not treat the old cross-document mismatch as a final unresolved finding until that revision is reviewed. |
| IS6 detach | Addressed: a new paragraph explicitly contrasts retain-data runtime detach with existing storage detach's close/check/optional-delete behavior. Destructive forgetting remains separate; pending work may not be erased. |

**Remaining concrete signature detail (low severity):** `$sync.scopes.list/attach/detach` and `$sync.enrollment.prove` still describe bare `Result` returns, whereas examples await them and registry persistence is asynchronous. Specify `Promise<Result<…>>` for asynchronous methods, or explicitly choose a synchronous proof method if intended. Awaiting a synchronous result happens to work in JavaScript; it does not resolve the public return-type contract. A single shared statement or exact interface is sufficient.

No new high-severity source-fidelity objection emerged in this recheck. The corrected document now exposes the underlying grant-model limitation instead of making enrollment appear to solve it implicitly.

## Final narrow verification

Verified the two final corrections only:

- **IS4 signature remainder resolved.** The access companion explicitly says all three scope methods return `Promise<Result<…, ScopeError>>` and that enrollment proof returns `Promise<Result<DeviceProof, ScopeError>>`; the table displays the inner result shape.
- **IS5 cross-document reconciliation resolved.** The main proposal now names `RequestOperation` with `kind: 'request'` beside replicated operations and durable authority commands. Its resume contract is statically selected by procedure delivery mode: durable command restoration versus retained one-shot output/safe same-request retransmission. The connected guide recognizes all three record kinds and distinguishes their resume results. Both documents identify this as new runtime work and link to the access companion's authorization, retention, and replay requirements.

All IS1–IS6 documentation findings are now addressed or explicitly retained as design prerequisites. This disposition does not establish that the proposed protocol or API is implemented, compiled, or executed.
