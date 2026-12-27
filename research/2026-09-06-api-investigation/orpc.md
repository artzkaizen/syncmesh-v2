# oRPC v2 source investigation for Syncmesh

Research target: **2.0.0-beta.33**, explicitly selected by the user. Rechecked npm's beta tag for server, contract, client, openapi and tanstack-query on 2026-09-06. All resolve to this version. Stable 1.15.0 is historical comparison only; it is not the recommended baseline for this research.

Local checkout: `.research-sources/2026-09-06/orpc`, release commit `9e4d6eeafc9dc4eba80bb93691d1d96cc5f3dd7b`. Registry provenance is in [versions.json](versions.json). The TanStack DB investigation is unchanged.

This replaces the earlier stable-first report. Facts below refer to the pinned v2 source. Syncmesh proposals are explicitly identified. This is source inspection, not a claim that an integration has been implemented or tested.

## 1. Builder construction and composition

| V2 surface | Behavior | Syncmesh decision |
| --- | --- | --- |
| `os`, `oc` | Server and contract builder entry points | Keep our preferred `command()` facade if useful; do not call it an oRPC export |
| `.input(schema)` | Adds a schema; stacked object inputs compose into a flat value | Useful for common inputs without repeating declarations |
| `.output(schema)` | Adds an output schema pipeline | Adopt deliberately; a stripping schema can remove fields a later schema requires |
| `.errors(map)` | Declares typed public errors, including reusable error constructors | Adopt |
| `.handler(fn)` | Attaches implementation | Local implementation must actually ship to the client; descriptor metadata cannot execute missing business logic |
| `.meta(plugin)` | Typed metadata plugins, built with `defineMeta` | Internal extension mechanism; no requirement to expose this chain to application developers |
| `.$context<T>()` | Types the invocation context | Derive our scoped actor/database context centrally |
| `.$config(...)` | `disableInputValidation`, `disableOutputValidation` | Do not expose disabling mandatory checks as an ordinary Syncmesh command option |
| Plain nested objects | Group procedures into a typed API | Keep `{ products: { create, list } }`; repeated router constructors are unnecessary |
| `.router(...)`, `.lazy(...)` | Apply builder configuration and defer loading | Optional composition tools, not mandatory wrappers around every group |
| `call`, `createRouterClient` | Invoke procedures in process | Evaluate as the local invocation bridge |

Builder variants preserve the types through chaining. V2 removes core `.$meta`, `.$input`, `.$route`, `.prefix`, and `.tag`. `.callable` is also an optional extension rather than a core method. Repeated `.input/.output` calls must not be interpreted as replacement semantics.

Sources: [server builder](https://github.com/middleapi/orpc/blob/9e4d6eeafc9dc4eba80bb93691d1d96cc5f3dd7b/packages/server/src/builder.ts), [contract builder](https://github.com/middleapi/orpc/blob/9e4d6eeafc9dc4eba80bb93691d1d96cc5f3dd7b/packages/contract/src/builder.ts), [migration guide](https://orpc.dev/docs/migrations/from-v1).

## 2. Keep `.route({...})` without an extra `.meta(...)`

Actual upstream v2 syntax, with illustrative application schemas and handler:

```ts
import { os } from '@orpc/server';
import '@orpc/openapi/extensions/route';

const createProduct = os
  .route({
    method: 'POST',
    path: '/products',
    operationId: 'products.create',
    summary: 'Create a product',
    tags: ['Products'],
    successStatus: 201,
  })
  .input(createProductInput)
  .output(productOutput)
  .handler(createProductHandler);

export const api = { products: { create: createProduct } };
```

V2's core implementation uses `.meta(openapi({...}))`. The official route extension delegates to that mechanism. Syncmesh can expose `.route` directly through its own supported facade so the application does not need another chain or extension import. This is an adapter design choice, not an argument for returning to v1.

### Complete top-level `OpenAPIMeta` key inventory at this pin

| Keys | Meaning |
| --- | --- |
| `method` | `HEAD`, `GET`, `POST`, `PUT`, `DELETE`, `PATCH`, `QUERY`; default POST. OPTIONS is not in this type |
| `path` | HTTP path, including `{id}` and `{+path}`; otherwise derived from router segments |
| `operationId` | Endpoint identity in the specification, otherwise dot-joined router path |
| `summary`, `description`, `deprecated`, `tags` | Documentation and grouping |
| `successStatus`, `successDescription` | Successful response status and documentation |
| `paramsStyles` | Per-parameter `primitive`, `comma-delimited-array`, `comma-delimited-object` |
| `queryStyles` | `primitive`, `array`, comma/space/pipe-delimited arrays or objects, `json`; undefined uses bracket notation |
| `requestBodyHint`, `responseBodyHint` | Standard Server body parsing hints |
| `inputStructure` | `compact` merges parameters with query/body; `detailed` separates params/query/headers/body |
| `outputStructure` | `compact` returns the body; `detailed` supports status/headers/body |
| `spec` | Whole operation override or transformation of the generated operation |
| `prefix` | Common HTTP path prefix |

Tags and prefixes accumulate; styles merge per key; explicit undefined resets them. `spec` has composition rules: two objects replace, two functions compose, and object/function combinations apply the function to the object. A plain `spec` object is not a safe assumption of shallow patching.

V2 prefixes apply to every procedure, including routes whose path is derived. HTTP `operationId` is not Syncmesh's per-invocation operation ID. HTTP method describes transport semantics, not where an offline handler runs. Keep execution/offline settings out of this object.

Sources: [route extension](https://github.com/middleapi/orpc/blob/9e4d6eeafc9dc4eba80bb93691d1d96cc5f3dd7b/packages/openapi/src/extensions/route.ts), [all metadata fields and merge implementation](https://github.com/middleapi/orpc/blob/9e4d6eeafc9dc4eba80bb93691d1d96cc5f3dd7b/packages/openapi/src/meta.ts).

## 3. Error patterns worth copying

V2 errors describe business failure independently of HTTP. `ORPCError` has code, message, data, defined and inferable flags; it no longer has `status`. Error factories produce reusable typed classes:

```ts
import { error, os } from '@orpc/server';

const PriceNotAllowed = error('PRICE_NOT_ALLOWED', {
  message: 'This price cannot be accepted',
  data: publicPriceIssueSchema,
});

const createProduct = os
  .errors({ PRICE_NOT_ALLOWED: PriceNotAllowed })
  .input(createProductInput)
  .output(productOutput)
  .handler(async ({ input }) => {
    // Illustrative rule; a private authority rule belongs in server-only code.
    if (input.priceCents < 0) {
      throw new PriceNotAllowed({ data: { reason: 'negative' } });
    }
    return createProductHandler({ input });
  });
```

The illustrative data schema must accept the shown payload. The factory validates data synchronously; async error-data schemas are unsupported. Its custom `instanceof` checks the oRPC error code and validates data, rather than relying only on the original JavaScript prototype. Export public error contracts, not secret inputs or private decision details.

For HTTP, configure the same `errorStatusMap` on the handler and spec generator, for example `{ ...COMMON_ERROR_STATUS_MAP, PRICE_NOT_ALLOWED: 422 }`. Do not put `status: 422` back into `.errors` examples. The generator and runtime need matching custom error body definitions too.

Default client calls resolve data or reject. V2 optional safe handling is:

```ts
const { data, error, inferableError, isSuccess } =
  await safe(client.products.create(input));
// Equivalent tuple: [error, data, inferableError, isSuccess]
```

Use `isInferableError` for typed narrowing; `isDefinedError` remains a deprecated alias. `createSafeClient` wraps an entire nested client if the application prefers result-style calls. It is unnecessary to force every caller to unwrap `{ data }` and check an error manually.

**Syncmesh must still distinguish:** immediate local validation/storage failure; a locally committed operation pending delivery; and a later durable authority rejection. A later decision cannot retroactively reject a resolved promise. Preserve editable work, structured issues, and recovery actions. Neither `safe` nor an oRPC error class implements that operation lifecycle.

Sources: [error factories](https://github.com/middleapi/orpc/blob/9e4d6eeafc9dc4eba80bb93691d1d96cc5f3dd7b/packages/contract/src/error-factory.ts), [error class](https://github.com/middleapi/orpc/blob/9e4d6eeafc9dc4eba80bb93691d1d96cc5f3dd7b/packages/client/src/error.ts), [safe result implementation](https://github.com/middleapi/orpc/blob/9e4d6eeafc9dc4eba80bb93691d1d96cc5f3dd7b/packages/client/src/utils.ts).

## 4. Contracts, private code and local invocation

Adopt contract/implementation separation: public input/output/error/route schemas can be imported independently of private server handlers. V2 names include `ProcedureContract`, `RouterContract`, `RouterContractClient`, `getRouterContract`, and `minifyRouterContract`. `implement(contract)` attaches implementation; it also accepts procedure configuration.

V2 adds `createContractClientFactory(link, options)` for importing individual procedure/router contracts instead of one giant root client. Options include `interceptors`, `scoped`, and optional `contractRef`. The contract must have base-path metadata matching its position in the root contract. That logical client path is distinct from an OpenAPI URL. Syncmesh should derive it from registration rather than asking users to maintain two unrelated path declarations.

`call(procedure, input, { context })` and `createRouterClient` support in-process invocation. They do not automatically provide SQLite, ORM portability, scoped permissions, durable storage, or event capture. Our local facade must inject those facilities and keep output validation within the commit boundary. Otherwise a handler may commit writes before output validation fails.

Client-safe handlers execute locally against SQLite and can atomically check and modify multiple tables. Private authority reviewers execute on Postgres separately. Public contracts alone cannot create an offline product; local business logic must be present. Do not ship the private reviewer or blindly rerun its external side effects during replay.

Sources: [contract client factory](https://github.com/middleapi/orpc/blob/9e4d6eeafc9dc4eba80bb93691d1d96cc5f3dd7b/packages/contract/src/client-factory.ts), [procedure invocation](https://github.com/middleapi/orpc/blob/9e4d6eeafc9dc4eba80bb93691d1d96cc5f3dd7b/packages/server/src/procedure-client.ts).

## 5. OpenAPI generation

`OpenAPIGenerator` constructor options are `converters` and `serializer`. Its `generate(router, options)` options are:

- `base`: document information, servers, components/security definitions and other root fields.
- `customComponentName`: naming hoisted schema definitions.
- `filter(contract, path)`: positional arguments; false excludes the procedure.
- `customErrorResponseBodySchema`: documents a custom error format.
- `errorStatusMap`: maps business codes to HTTP responses.

`OpenAPILink` is now in `@orpc/openapi`, with the Fetch entry point `@orpc/openapi/fetch`. Use schemas for actual validation; TypeScript-only types cannot supply runtime validation or complete OpenAPI schemas. Match the converter to the schema library; the v2 Zod integration requires Zod 4.

Generate documentation from the same public contract. Security metadata documents authentication; it does not enforce table permissions. Syncmesh's automatic scoped database authorization stays mandatory. A 201 product response and a 202 queued server-only operation need different truthful contracts.

Source: [generator options and implementation](https://github.com/middleapi/orpc/blob/9e4d6eeafc9dc4eba80bb93691d1d96cc5f3dd7b/packages/openapi/src/openapi-generator.ts).

## 6. TanStack Query integration in v2

`createRouterUtils` is exported, also as `createTanstackQueryUtils`. Procedure utilities provide query, mutation, infinite, streamed and live options/key builders: `queryOptions/queryKey`, `mutationOptions/mutationKey`, `infiniteOptions/infiniteKey`, `streamedOptions/streamedKey`, `liveOptions/liveKey`.

Configuration includes `prefix`, per-operation interceptors, per-procedure `scoped` options, and `plugins`. Procedure-level modifiers can customize the corresponding keys and option objects. `path` is an internal base-path option; use public `prefix` for cache namespacing.

Generated keys contain optional string prefix, logical procedure path, and an options object with type/input/stream options where relevant. Bind the facade to a scope/actor/policy identity so different authorized views cannot collide. Never put bearer tokens into query keys.

`createContractUtilsFactory` builds utilities from individual contracts via a contract client factory. `createContractJsonifiedUtilsFactory` supplies the JSON-shaped client variant. The same base-path requirement applies.

V2's `liveOptions` is particularly relevant: it consumes an async iterable and replaces cached data with each yield. This is not automatically a SQLite live query; Syncmesh must supply a scoped database subscription emitting snapshots. `streamedOptions` serves a different accumulation use case. Normal promise queries also need explicit invalidation after local commits.

Recommendation: prototype established TanStack hooks with generated utilities before inventing `useMeshQuery/useMeshCommand` names. Do not add another independent durable mutation queue behind these hooks.

Sources: [router utilities](https://github.com/middleapi/orpc/blob/9e4d6eeafc9dc4eba80bb93691d1d96cc5f3dd7b/packages/tanstack-query/src/router-utils.ts), [procedure utilities](https://github.com/middleapi/orpc/blob/9e4d6eeafc9dc4eba80bb93691d1d96cc5f3dd7b/packages/tanstack-query/src/procedure-utils.ts), [contract utilities](https://github.com/middleapi/orpc/blob/9e4d6eeafc9dc4eba80bb93691d1d96cc5f3dd7b/packages/tanstack-query/src/contract-utils.ts), [live snapshots](https://github.com/middleapi/orpc/blob/9e4d6eeafc9dc4eba80bb93691d1d96cc5f3dd7b/packages/tanstack-query/src/live-query.ts).

## 7. Transport, streams and recovery

| V2 capability/change | What Syncmesh can take | What it does not solve |
| --- | --- | --- |
| Unified `@orpc/server/websocket` adapter | Common socket integration across runtimes | Mesh route discovery or authority trust |
| WebSocket link `connect` factory and reconnect options | Re-establish a transport | Durable operation replay and authority acceptance |
| RPC link separates `origin` and path-prefix `url` | Clear transport endpoint configuration | Multi-hop delivery policy |
| `AsyncIteratorObject`, `asyncIteratorObject` | Typed streams and cancellation | Durable signed event-log semantics |
| `@orpc/publisher` with Memory/Redis adapters; Cloudflare durable publisher | Candidate distribution adapters | SQLite/Postgres command transaction ownership |
| Retry, dedupe, retry-after, timeout link plugins | Request mechanics | Exactly-once effects or persistent idempotency receipts |
| Batch supports streams and binary responses | Delivery efficiency | Atomic multi-command transactions |
| Serializer instances shared between link and handler | Consistent wire encoding | Canonical event hashing/signing format |

The v2 wire/error formats differ from v1. Keep client and server protocol versions compatible. RPC GET is rejected by default; enabling it is distinct from choosing GET for an OpenAPI route. Batch `filter` has the inverse meaning of the removed `exclude`. Hibernation-dependent responses cannot use batching. CORS defaults changed; configure credentialed origins explicitly for session-based deployments.

These details matter when implementing the bridge, but adopting oRPC does not replace Syncmesh's durable outbox, authority bindings, recovery state, or SQLite/Postgres event transactions.

Source: [pinned v2 migration guide](https://github.com/middleapi/orpc/blob/9e4d6eeafc9dc4eba80bb93691d1d96cc5f3dd7b/apps/content/docs/migrations/from-v1.mdx).

## 8. Middleware assessment: do not inherit the public pattern

V2 still has middleware. `.concat` became `.use`; `.mapInput` became `.adaptInput`; short-circuiting uses `done({ output })`; automatic deduplication was removed. Applying middleware at router and procedure levels can run it twice.

The user's requested API should not inherit public `.use` chains. Keep a fixed runtime sequence: verified identity/scope → input validation → scoped transaction → local handler → output validation → durable commit → notification. Private authority review has its own corresponding transaction and authorization boundary. Authentication comes from a session integration; authorization is enforced by the database scope rather than optional middleware ordering.

An oRPC adapter may internally use supported extension points, but no caller should accidentally skip permissions, duplicate event recording, or short-circuit durable command receipt creation by rearranging builder middleware.

## 9. Revised adoption recommendation

Use **oRPC v2 beta.33 as the pinned compatibility target**. Borrow or wrap builders, contracts, reusable typed errors, OpenAPI generation, in-process clients, modular contract clients, and Query option factories. Preserve `.route({...})` and plain object API grouping. Keep public middleware out.

Before choosing runtime reuse versus a narrower compatibility layer, prove four integrations: client-safe bundle separation; local multi-table transaction including output validation; matching HTTP error runtime/spec mapping; and a live SQLite query through v2 Query utilities. Separately prove restart/reconnect/authority-rejection recovery in Syncmesh. Those are product requirements upstream does not supply.

This report inventories the relevant public v2 surfaces, not every internal symbol across all optional integrations. No upstream tests or Syncmesh compatibility prototype were executed for this update.
