# Evidence and method

Everything in the audit traces to one of three sources: the working tree, the executed suites, or a fetched public URL. This file says how each was gathered and what the counts mean.

## Source under review

- Worktree HEAD `638eed6020d34540b35c4b0777b27cb75cc28f59`, with pre-existing uncommitted modifications across engine, client, storage, transport, relay, adapters, apps, crates, chaos, conformance and bench. HEAD alone does not identify the reviewed source; `git status` at audit time is the reference.
- `code-inventory.json`: 1,212 repository-owned files (node_modules, build output and caches excluded), 161,104 lines including tests and configuration. The inventory is a listing, not a claim that every file was read.

## Executed commands

| Command | Result |
| --- | --- |
| `vp install` | passed |
| `vp check` | passed, 0 errors, 84 warnings (baseline, not introduced) |
| `vp test` | failed to load 318 files: Vitest against `bun:test` suites; no functional tests ran |
| `vp run test` | passed, mostly cached |
| `vp run --no-cache --concurrency-limit 2 -r test` | passed; 0/58 task cache hits; summaries sum to 2,363 Bun passes, 161 Rust passes, 34 skips, 4 TODOs. These are per-file execution counts, not deduplicated unique cases. |
| `vp run --concurrency-limit 2 -r typecheck` (sequential rerun) | passed; 57/60 cache hits. An earlier run overlapped a dist rebuild and failed; treated as transient. |
| `vp env doctor` | passed; nvm advisory |
| `bun test ./research/syncmesh-audit-2026-10-04/reproduce.test.ts` | 10 passed, 23 assertions; each asserts current defective behaviour |

The reproduction file imports from package `src` paths and runs outside the normal suite on purpose: it must not be picked up by `vp run test` as evidence of health.

## Public web crawl

`crawl.py` (stdlib only, no credentials, bounded to the listed hosts and a topic regex) wrote raw responses to `/tmp/syncmesh-audit-web` and manifests here:

| File | Entries | Status | Hosts |
| --- | --- | --- | --- |
| `web-manifest.json` | 864 | 848 × 200, 16 × 404 | docs.powersync.com 120, docs.ditto.live 120, electric.ax 120, docs.livestore.dev 120, powersync.com 110, zero.rocicorp.dev 81, instantdb.com 73, ditto.com 61, jazz.tools 26, www.powersync.com 15, livestore.dev 9, electric-sql.com 9 |
| `web-targeted.json` | 15 | all 200 | docs.powersync.com 8, docs.ditto.live 7 |
| `web-followup.json` | 8 | all 200 | api.github.com 5, raw.githubusercontent.com 1, instantdb.com 1, hn.algolia.com 1 |

Across the three files: 887 distinct URLs, 871 successful. Each record holds `url`, `retrieved_utc`, `status`, `final_url`, `content_type`, `sha256`, `bytes`, `text_chars`, `links`, and the local `text_file`. The per-host cap of 120 is a crawl bound, not a statement that those sites have 120 relevant pages.

`community-search.json` holds six GitHub issue searches (one per product) with the raw item bodies; `community-followup.json` holds the comment threads fetched for the issues cited in `research.md`. Issue status is a point-in-time observation. No private community, Discord, Slack, or paywalled source was accessed. The Zero issue search returned no matches, which is a search limitation.

## How findings were classified

- **R** (reproduced): a test in `reproduce.test.ts` demonstrates the behaviour against package source.
- **S** (source-confirmed): the behaviour or the absence of an implementation was read in the named file and function; no execution beyond the existing suite.
- **V** (validation needed): a contract or exposure risk that requires real infrastructure (device, Postgres, OPFS) to confirm.

Severity (P0–P2) describes impact under the deployment conditions stated in each finding, not likelihood of exploitation in every configuration.

## Limitations

- Fetched is not reviewed. `research.md` names the pages actually used for each conclusion.
- Rust review was source-level with the existing 161 test passes; no new Rust tests were written.
- No real device, real Postgres instance, or real browser OPFS was exercised.
- No competitor incident was independently reproduced.
- The audit ran across more than one model session; an earlier session's tool runs were interrupted by a provider content filter and resumed. Nothing from the interrupted runs was lost from the written files, but the tool transcript for those runs is incomplete.
