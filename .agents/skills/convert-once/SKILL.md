---
name: convert-once
description: A value is converted where it changes type, never again — no String() on a branded string, no String()/Number() inside a template literal, no conversion to launder undefined. Use when writing any template literal, map key, or log line, and when reviewing a diff for String(...) or Number(...) around a value that already has that type.
---

# Convert once

`String(x)` and `Number(x)` are **conversions**. A value that is already that type has nothing
to convert, and a template literal has already called `ToString` on whatever you put in it. Both
forms read as "this might not be a string" — which is a claim about the type, and here it is
false. Every example below is real code from this repo.

## A branded string is a string

`Brand<T, Tag> = T & { readonly __brand: Tag }` (`packages/kernel/src/primitives.ts`). `PeerId`,
`TableName`, `RowKey`, `ColumnName`, `PartitionKey`, `EventId` and `AccountId` are all
`Brand<string, …>` — assignable to `string` everywhere a `string` is wanted. The brand stops
`string → PeerId`, never `PeerId → string`. `SeqNum` is the one `Brand<number, …>`, and is
assignable to `number` the same way.

```ts
held.set(String(key), row);                    // ✗ key is a RowKey. It is already a string
held.set(key, row);                            // ✓ Map<string, Row> takes it as-is

table: String(change.table),                   // ✗ packages/storage/src/writer.ts:105
table: change.table,                           // ✓ the field is `string`; the brand is assignable

seqNum: Number(event.seqNum),                  // ✗ chaos/src/world.ts:118 — SeqNum is a number
seqNum: event.seqNum,                          // ✓
```

## A template literal converts for you

```ts
`${entry.author}#${String(entry.seqNum)}: ${entry.reason}`   // ✗ chaos/src/analyze.ts:59
`${entry.author}#${entry.seqNum}: ${entry.reason}`           // ✓

`${String(change.table)}.${change.kind}`                     // ✗ packages/storage/src/writer.ts:102
`${change.table}.${change.kind}`                             // ✓

`authored ${String(report.authored)} rejected ${String(report.rejected)}`   // ✗ analyze.ts:102
`authored ${report.authored} rejected ${report.rejected}`                   // ✓
```

`typescript/restrict-template-expressions` is on (`vite.config.ts`) and permits numbers; it has
never asked for these. The wrapper is not lint appeasement, it is noise — and unlike `String(s)`
on a string, which returns the same primitive, `${String(n)}` allocates an intermediate string
the template then concatenates.

## Comparison needs no unwrapping either

```ts
if (Number(chunk.from) !== Number(at.seq))     // ✗ packages/wire/src/feed.ts:132 — both are SeqNum
if (chunk.from !== at.seq)                     // ✓

String(change.table) === CDC                   // ✗ packages/cdc/src/__tests__/capture.test.ts:38
change.table === CDC                           // ✓ where CDC is a TableName
```

If two branded values *won't* compare, that is the brands telling you the types differ. Unwrap
both and the type error goes away along with the bug it was reporting — fix the mismatch instead.

## The two conversions that earn their place

```ts
// A · A genuinely non-string value needing a string method, outside any template.
String(++counter).padStart(20, "0")            // ✓ packages/cdc/src/manual.ts:70

// B · An `unknown` / `JsonValue` / caught error whose type really is not known.
message: `decode failed: ${String(cause)}`     // ✓ cause is unknown — the conversion is the point
```

Neither is a brand, and neither is a value the template already handles.

## Never convert to launder undefined

`String(undefined)` is the string `"undefined"`, and `${maybe}` prints it just as happily. A
possibly-absent value needs a stated fallback, not a conversion:

```ts
`peer ${String(peer)}`                         // ✗ prints "peer undefined" when absent
`peer ${peer ?? "none"}`                       // ✓ says what absent means
```

## Review checklist

1. `String(` or `Number(` inside `${…}` → delete the call, keep the expression.
2. `String(x)` where `x` is a `Brand<string, …>` → delete it.
3. `Number(x)` where `x` is `SeqNum` → delete it.
4. `String(a) === String(b)` → compare the values; if that won't typecheck, the brands differ
   and that is the finding.
5. A conversion left standing should be answerable with "it was `unknown`" or "it needed
   `.padStart`". Anything else goes.
