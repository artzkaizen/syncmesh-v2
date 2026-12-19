# `syncmesh` oxlint plugin

Repository-specific lint rules, written the same way as the vendored `anti-slop` plugin next door
(`defineRule` + `eslintCompatPlugin`) but kept in their own plugin so re-vendoring `anti-slop` from
its skill cannot clobber them.

## `syncmesh/no-floating-result`

Reports a `Result` whose value is thrown away — in an expression statement, in a non-final operand
of a comma expression, or under the `void` operator — because a discarded `Result` turns a failure
the type system made you carry into silence.

### What it can and cannot see

Oxlint's JS plugin API is untyped: `@oxlint/plugins` states plainly that "Oxlint does not offer any
parser services", so a rule sees an ESTree AST and nothing else. `typescript/no-floating-promises`
is type-aware because it is a built-in Rust rule; a JS plugin cannot ask the same questions.

So the rule proves a value is a `Result` from evidence in the file it is linting:

- a call to `ok` / `err` / `Ok` / `Err` imported from `@syncmesh/result` or `better-result`, under
  whatever local name;
- a `Result.<static>` call, for the statics that return a `Result` rather than fold one;
- a chain of `Result`-preserving methods (`map`, `andThen`, `tap`, …) on top of either — a chain
  ending in `unwrap`, `match` or `isErr` is consumed, not floating;
- a call to a function declared in the same file whose return annotation is `Result<…>`,
  `Promise<Result<…>>`, `AsyncResult<…>`, or a union containing one.

That evidence stops at the module boundary. `await store.append(entry)` — the shape this rule exists
for — is a call through an imported interface, and its type lives in another package.

### The `callees` option

`callees` closes that gap by naming calls known to return a `Result`, either as `receiver.method`
(matched against the last two segments, so `a.engine.mutate` matches `engine.mutate`) or as a bare
function name. It is a hand-maintained list and it is matched by name, so add an entry only when no
unrelated `receiver.method` in the repo shares it: `store.delete` is deliberately absent because the
blob store's `delete` does not return a `Result`.

Two cheaper heuristics were measured against the whole repository and rejected. Flagging every call
name that some file declares with a `Result` return annotation scored 11 true positives against 160
false ones — `Map.delete` and `Set.clear` collide with real port methods. Flagging every bare
`await` statement would have scored 30 out of 597.

### Checking the rule

`fixture/cases.ts` holds one statement per shape the rule accepts and rejects. Nothing under
`tools/oxlint` is linted by `vp check`, so run it directly:

```
cd tools/oxlint/syncmesh/fixture
../../../../node_modules/.bin/oxlint --config .oxlintrc.json cases.ts     # 11 diagnostics
../../../../node_modules/.bin/oxlint --config .oxlintrc.json shadowing.ts # 0 diagnostics
```

Eleven is correct for `cases.ts`: ten "should report" statements, with the comma expression counted
twice because both of its operands are discarded. `shadowing.ts` is the other half of the contract —
a name the rule matches on is redeclared in a nested scope, so it forgets that name for the whole
file and stays quiet rather than reporting the local one.

## `syncmesh/no-of-for-suffix`

Reports any name this code *declares* with a camelCase `Of`/`For` suffix — a `const`, `let`,
function, parameter, destructured local or import alias, an interface or class member, and an
object literal's key (an option key, a member of a returned object). Test files and fixtures are
held to it like everything else, and there is no allowlist. A *reference* is never reported: the
rule looks at where an identifier is declared, so `list.indexOf(x)` and `toBeInstanceOf` — names a
library chose — pass. Types are out of its reach (`TablesOf<C>`), because they start uppercase.

The fix is a rename, never a suppression: `.agents/skills/naming/SKILL.md` has the table.

### Checking the rule

`fixture/naming.ts` holds one declaration per position the rule covers, and the references and
English endings it must leave alone:

```
cd tools/oxlint/syncmesh/fixture
../../../../node_modules/.bin/oxlint --config .oxlintrc.json naming.ts   # 12 diagnostics
```

## `syncmesh/no-server-import-in-app`

Reports a runtime import of a server-only module from a file under `app/`: a module under a
`server/` directory, or a `*.server.ts` file under any of the extensions an import spells
(`.server`, `.server.js`, `.server.ts`, …). An authority body imported into a screen ships to the
client bundle; the shared part belongs in the contract, and the call behind the authority link.
Type-only imports are left alone, because the mirror type is meant to be shared.

### Checking the rule

`fixture/app/imports.ts` is the case file; it sits under `app/` because the rule keys on the file's
own path, and imports from `fixture/server/` and a `*.server.ts` sibling:

```
cd tools/oxlint/syncmesh/fixture
../../../../node_modules/.bin/oxlint --config .oxlintrc.json app/imports.ts   # 3 diagnostics
```

Three is correct: the named import, the namespace import and the `.server.js` import each report
once; the `import type` and the sibling under `app/` do not.

## `syncmesh/no-api-call-in-effect`, `syncmesh/no-void-api-call`, `syncmesh/no-member-on-mutation-call`

Three rules about one rule (D27, superseded 2026-10-30): a procedure call returns plain data, a
render never causes a write or a network call, and an authority's duty is the authority reacting to
what it folds, never a client asking.

- `no-api-call-in-effect` reports any procedure call anywhere inside a `useEffect`,
  `useLayoutEffect` or `useInsertionEffect` callback (or `React.useEffect`), nested functions
  included. A write belongs to the event that means it; `useEffect(() => { void
  api.issues.claimNumber(…) })` is what it was written from.
- `no-void-api-call` reports `void <call>` and `void (await <call>)`: a call resolves to
  `Result<Output, CallError>`, and `void` is the spelling a dropped refusal hides behind.
- `no-member-on-mutation-call` reports any property read directly off a call expression —
  `api.issues.move(input).id`, `.committed`, `.then` — because a call hands back no handle. A query
  descriptor is read through `["~mesh"]`, which is the one exemption and how a read is told apart.

### What counts as a procedure call

Syntactic, because a JS plugin has no types (see `no-floating-result` above). `rules/api-call.ts`
calls a call a procedure call when its callee is a member chain of at least one step rooted at an
identifier named `api`, at a member named `api` (`mesh.api.…`, `server.api.…`), or at a `useApi()`
call. A chain through a `$` or `~` member is framework or adapter surface (`api.$operations.get(id)`)
and is left alone. A client bound under another name (`client.books.add(…)`, as the package tests
do) is out of reach — the heuristic reads the names this repository's apps use, and nothing else.

### Checking the rules

```
cd tools/oxlint/syncmesh/fixture
../../../../node_modules/.bin/oxlint --config .oxlintrc.json calls.tsx   # 11 diagnostics
```

Eleven is correct: four effects (one also `void`, so five), two `void`s, four member reads. The
ledger subscription in an effect, a call on `client`, a write handed on from `onClick`, a query read
through `["~mesh"]`, an awaited answer and a `.can(…).run()` rehearsal do not report.
