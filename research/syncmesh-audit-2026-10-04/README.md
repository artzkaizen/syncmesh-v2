# SyncMesh: architecture, correctness, and API audit

**Audit date: 4 October 2026. Proposed design; no product API changes implemented.**

The follow-up [API evidence and correction review](api-review/README.md) is documentation-only: three independent agents reviewed current source, six local reference repositories, and primary web documentation. Its proposed examples were not executed or typechecked. The execution results below belong to the earlier architecture audit, not this API review.

SyncMesh has a valuable foundation: signed origin events, a small merge kernel, transport-independent replication, SQL integration, explicit device grants, an operation ledger, and substantial conformance and fault-injection infrastructure. It should retain those strengths. It should **not yet promise secure, convergent, durable end-to-end synchronization across every advertised runtime**. The admission, checkpoint, persistence, authentication, and runtime contracts do not currently support that promise.

The central recommendation is to separate three kinds of work:

1. **Replicated changes:** offline writes whose admissibility and merge are deterministic from immutable evidence.
2. **Commands:** requests whose business invariants require an authority, with durable pending intent and explicit accepted/rejected outcomes.
3. **Local and ephemeral work:** drafts, caches, files, and presence, each with an honest persistence and privacy contract.

An API that makes these distinctions visible is more important than adding another fluent query builder. A delivery acknowledgment must never masquerade as business acceptance; a connected socket must never masquerade as query completeness; a signed checkpoint must authenticate the exact coverage being installed.

## Read the audit

| Document | What it answers |
| --- | --- |
| [Findings](findings.md) | What is broken, how it was established, impact, and required repair |
| [Competitor research](research.md) | Current architectures, documentation, public incidents, and what to adopt or reject |
| [API evidence and review record](api-review/README.md) | Current API inventory, local/web sources, original mistakes, and independent objections |
| [Current API usage](api-review/current-usage.md) | Source-traced usage of the existing Issues procedures and client, including known gaps |
| [API proposal and contracts](api.md) | ID provenance, public entry points, execution models, lifecycle contracts, alternatives, and migration |
| [Connected API examples](api-examples.md) | Documentation examples from workspace discovery through list, board, detail, commands, restart, files, and recovery |
| [Invitations, membership and device API](api-access.md) | Proposed definitions and connected views for invitations, share links, roles/ownership, archive, device registration/enrollment, errors and recovery |
| [Subsystem review](subsystems.md) | Coverage across every package, adapter, runtime, examples, and tooling category |
| [Validation and migration](validation.md) | Invariants, fault schedules, release gates, compatibility, and ordered implementation |
| [Evidence and method](evidence/README.md) | Crawl boundaries, source versions, commands, counts, and limitations |
| [Executable reproductions](reproduce.test.ts) | Ten tests that deliberately assert the current defective behavior |

## Release-blocking observations

- The same events produce different state depending on batch boundaries. A losing insert changes the policy overlay and enables a subsequent update in only one delivery schedule.
- A valid checkpoint certificate for empty coverage can authenticate a separate manifest claiming sequence 999. The receiver adopts that unsigned coverage and reports the snapshot as verified.
- Snapshot rows persist with the previous coverage; replay after restart can double a counter.
- A failed atomic store transaction leaves engine memory and its cursor advanced despite returning an error.
- A delayed auth-provider result restores a principal after sign-out.
- The Rust client explicitly lacks the TypeScript schema/policy admission ladder. Wire compatibility does not establish security parity.

The first five are reproduced in this audit. The Rust gap is source-confirmed. Additional findings cover HTTP idempotency, sequence holes, resource bounds, grants, quarantine, relay recovery, query coverage, files, documents, SQL policy semantics, CDC, and browser lifecycle races.

## What was actually checked

The review covers the **working tree**, anchored to HEAD `638eed6020d34540b35c4b0777b27cb75cc28f59`; pre-existing uncommitted changes mean HEAD alone does not identify the reviewed source. The inventory records 1,212 repository-owned files and 161,104 lines, including tests and configuration. Critical paths received detailed source review; the subsystem matrix states where assessment is structural or requires further execution. This is not a claim that every line has been formally verified.

The public research fetched 887 distinct URLs across the initial crawl and targeted follow-ups: 871 successful responses and 16 HTTP 404s. These include documentation, marketing, duplicate content at different URLs, sitemaps, and public discussion endpoints. **Fetched is not the same as deeply reviewed.** The research document identifies the sources used for conclusions. No private Discord/Slack archives or inaccessible vendor internals were inspected. This was a bounded domain crawl, not a claim to have exhausted the web.

Historical validation results from the earlier architecture audit (not rerun for the API review):

| Check | Result |
| --- | --- |
| `vp install` | Passed |
| `vp check` baseline | Passed: 0 errors, 84 warnings |
| `vp test` | Failed to load 318 test files: Vitest cannot import this repository's `bun:test` suites; no functional tests executed through this command |
| `vp run test` | Passed, mostly cached |
| `vp run --no-cache --concurrency-limit 2 -r test` | Passed, 0/58 task cache hits; log summaries contain 2,363 Bun passes, 161 Rust passes, 34 skips, 4 TODOs; these are executions, not deduplicated unique test cases |
| Sequential `vp run --concurrency-limit 2 -r typecheck` | Passed; 57/60 task cache hits |
| `vp env doctor` | Passed; nvm advisory |
| Standalone forensic suite | 10 passed, 23 assertions, demonstrating defects rather than certifying fixes |

Some existing chaos tests intentionally pin divergence and carry TODOs for desired behavior. A green suite must therefore be interpreted alongside its assertions. An earlier typecheck run overlapped dist rebuilding and failed; the sequential rerun passed, so that transient output is not reported as a product defect.

No production data, external messages, commits, deployments, or broad library refactors were made. The implementation roadmap remains a proposal for owner review; existing draft decisions have not been promoted to accepted decisions.

## Decision to make first

Approve the semantic boundary before finalizing names: **mutable cross-row authorization and global invariants belong to authority-validated commands; offline replicated writes must use a restricted, deterministic capability model.** Without that decision, polishing the current API will preserve the ambiguity responsible for the most serious failures.
