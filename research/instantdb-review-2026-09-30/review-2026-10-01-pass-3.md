# Syncmesh / InstantDB — third evaluation, 2026-10-01

Worktree: `/Users/jeffersonchukwuka/.t3/worktrees/syncmesh-v2/t3code-8d5681ce`, HEAD `638eed6` plus the current uncommitted source. Instant remote HEAD remains `b97a1164fdc51f13498df68c3188801576c7b27d`. This report supersedes the findings status in the second evaluation.

## Current verdict

The previous kernel type errors and repository check failures have been addressed. The persistent-map implementation now has a deliberate `ReadonlyMap` adapter, and lint/type checking reports zero errors. The SQL-null and overlay fixes continue to pass their original reproductions. All four scale gates continue to pass.

**The ownership/admission convergence failure is still present.** It is the remaining reproduced correctness blocker for the claimed peer-to-peer model, despite the now-passing full CI gate. The contested-key test remains a todo and RFC-0025 remains proposed.

## Remaining actionable finding

### P1 — receivers still retain different rows from the same colliding inserts

`packages/engine/src/ruling.ts:189`; `packages/engine/src/__tests__/overwrite.test.ts:249`.

Reran `reproduce-collision.ts` using validating writers and valid member grants. After both histories arrive and quarantine is retried:

```
Alice then Mallory: sender=acct_alice, body=hello, quarantine=[PolicyDenied]
Mallory then Alice: sender=acct_mallory, body=other, quarantine=[]
```

No central authority adjudication or enforced creator namespace has been implemented for this case. The arrival-time update permission check still excludes a later winning insert on one receiver while the opposite arrival order admits it on another. A merge that converges for the same event set cannot repair different accepted sets.

**Required:** implement the chosen admission/key model and make the current todo an executing regression. Validate opposite orders, one versus multiple batches, restart and snapshot history. Account-namespaced keys alone mitigate cross-account collisions but leave the same-account collision explicitly identified by RFC-0025; do not label that partial mitigation a universal convergence guarantee.

## What improved since the second review

- `packages/kernel/src/persistent.ts` wraps Immutable.js storage and implements `ReadonlyMap` through real generators and a `forEach` callback receiving the adapter itself. This addresses the two previous type errors without concealing them behind assertions.
- A direct adapter smoke check verified predecessor immutability, insertion order after updating an existing key, callback map identity, `thisArg` binding and iterable entries/keys/values. The source-based kernel tests also pass.
- The repository's check phase now reports **0 errors and 84 warnings**, rather than 39 errors. Formatting passes.
- Build, recursive typecheck and recursive test phases complete in the initial CI run. The task runner replays many cached successes; this is useful validation but is not a fresh execution of every suite.
- Native app and transport/relay code have been split into smaller modules to satisfy the checks. This review inspected the extraction seams and used the existing test gates; it does not establish that native radio hardware was exercised.
- SQL-null and overlay reproductions remain fixed.
- The separate scale command passes all four gates. Representative measurements: `applyChange` 0.49/0.57/0.89 μs at 1k/4k/16k rows; CBOR 12.59 μs at 256 KiB; wide-row merge 0.30/0.31/0.33 μs at 8/32/128 columns. These are local harness measurements, not a benchmark against Instant.

## CI environment finding

The initial `bun run ci` exits 1 at Node consumer verification, specifically the first `bun pm pack`. Homebrew Bun **1.3.10** is selected from the shell PATH and rejects `bun.lock` version 2. The repository declares Bun **1.4.0**, which Vite+ already has installed. `vp env doctor` identifies that `bun`, `node` and other package-manager commands resolve outside the configured shims.

This is a runtime-selection problem, not evidence of a defective package tarball. It fails before package installation and consumer import tests. A second run places `/Users/jeffersonchukwuka/.vite-plus/bin` first on PATH for that command only. No global configuration, package manifest or lockfile was changed by this review. **With the configured Vite+ runtime first on PATH, the complete CI command passes, exit 0.** Package tarballs install with npm, runtime-compatible packages import under Node, the client durable-mesh smoke test passes, and the final scale step passes all four gates. Bun-only and React Native packages are installed but deliberately not imported in the Node check.

## Validation scope

- Fresh source-based core run: **512 pass, 1 todo, 0 fail**, across 73 files, using `bun --conditions=@syncmesh/source test`.
- Original SQL/overlay and contested-key reproductions rerun.
- Direct persistent-map smoke check passes.
- Separate scale run: **4/4 pass**, exit 0.
- Full initial CI: check/build/typecheck/tests pass, consumer pack fails on old Bun.
- Full managed-runtime CI: **passes, exit 0**, including consumer packaging/import/smoke verification and the final scale gate.

The full task test gate includes Rust crate tests and conformance paths; outputs include substantial cache replays. The separate core run is fresh. No Instant server tests, real native radio trials or comparative production load tests were performed. The remaining product differences in `gap-analysis.md` should still be treated as design proposals, not newly implemented capabilities.

**Assessment against Instant:** Syncmesh's implementation is substantially cleaner and better verified now. Instant's central transactional authority still provides an ordering point that Syncmesh's independent admission lacks in the reproduced case. Keep the mesh design, but close that guarantee before broadening the product surface or presenting the system as generally convergent under row-dependent ownership policies.

No implementation files were changed by this evaluation. Logs accompany this report.
