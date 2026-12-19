# Backend dossier template

A dossier records how one backend platform or framework solves each part of running a backend, read
from its **source code**, and what of that `research/engine-complete.md` (EC) doesn't have yet.
Engine dossiers (`research/engines/`) covered sync. These cover everything else a production
backend needs.

Rules:
- Answer every section, in this order, with these headings. If a section doesn't apply, write
  "n/a — <why>". Don't skip it.
- Evidence is code. Docs may only help you find the code. Cite `path:line`, relative to the clone
  root, and name each clone root once in the header with a short tag (`sb-auth:`, `nest:` …).
  Mark anything you couldn't trace to code as **UNVERIFIED**.
- Quote short real snippets of the public API exactly as a user writes it.
- Plain English: short sentences, tables where they help, no marketing words.

Header: platform name, repo URLs, commit SHAs, clone paths, the version of each main package.

1. **What it is and its processes.** Platform, framework or library. Which services or processes
   run, and how they talk to each other.
2. **Programming model.** How you declare an endpoint, function or service. Context and
   dependency injection. Middleware, guards, interceptors, pipes, hooks: the exact order a request
   passes through them, with code.
3. **Data.** Database access. Migrations: how they are written, run, ordered and rolled back.
   Seeds. Database branching or preview databases. Database functions and triggers. Transactions.
4. **Identity.** Sign-in methods (password, OAuth, magic link, OTP, passkeys, anonymous,
   SSO/SAML), MFA, sessions, refresh and revocation, API keys and service accounts,
   impersonation, the user admin API, auth hooks.
5. **Authorization and tenancy.** The permission model and where it is enforced. Organizations,
   teams, invitations, roles.
6. **Background work.** Jobs and queues, cron, durable workflows and steps, retries and backoff,
   idempotency, concurrency and rate keys, dead letters, the transactional outbox, exactly-once
   versus at-least-once.
7. **Events and integrations.** Pub/sub, database change events, outgoing webhooks (signing,
   retries, delivery log), verifying incoming webhooks.
8. **Messaging.** Email (templates, providers), SMS, push notifications, in-app notifications.
9. **Files.** Uploads (resumable, multipart), signed URLs, image transforms, access rules,
   scanning, CDN, quotas.
10. **Realtime.** Broadcast, presence, database changes to clients.
11. **Functions and compute.** Serverless or edge functions, runtime, isolation, cold start,
    limits.
12. **Configuration, secrets and environments.** Loading and validating config, secrets storage
    and rotation, environments, preview environments.
13. **Reliability.** Rate limiting, caching, timeouts, retries, circuit breakers, graceful
    shutdown, health and readiness checks, backpressure.
14. **Errors.** The error model, typed errors, mapping to HTTP status codes, exception filters,
    what the client receives.
15. **Observability.** Logging, tracing, metrics, audit logs, request ids, dashboards.
16. **API surface.** REST, GraphQL, RPC. OpenAPI. Client SDK generation. Versioning. CORS and
    CSRF.
17. **Operations.** Admin dashboard or studio, CLI, local development, deployment, backups and
    point-in-time recovery, import and export, self-hosting.
18. **Testing.** Test utilities, fakes, time control, real infrastructure in tests.
19. **Everything else.** Search, vectors and AI, i18n, feature flags, payments, analytics, data
    erasure (GDPR), anything that doesn't fit above.
20. **Public API catalog.** The main exported entry points, with signatures as declared (table:
    package · export · signature · one-line purpose).
21. **Gaps for syncmesh.** Read EC (`research/engine-complete.md`) before writing this. For each
    capability above that EC doesn't specify, or specifies thinly: what this platform does (cite
    your section), the nearest EC section, and a verdict: **steal** (and the shape it would take
    in syncmesh's `procedure()` / `createServer` / `createClient` world), **adapt for the mesh**
    (what changes when writes are offline-first, signed and judged later by the authority), or
    **skip** (and why). Also list anything EC already does better.
