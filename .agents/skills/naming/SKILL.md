---
name: naming
description: Name Syncmesh functions by product. Use methods for views and verbs for logic. No exported *Of/*For helpers. Use when naming any new function, reviewing a diff for naming, or renaming a helper. Pairs with the no-of-for-suffix lint rule.
---

# Naming

Name a function for the result its caller needs. A device lookup on the grant registry
reads as `grants.get(device)`. A projection of a peer ID reads as `peerHint(peer)`.
Use distinct names for distinct products, even across packages.

## The decision table

| Case | Do | Never |
|---|---|---|
| View of one object | Method/property on the owner: `table.columns` | `columnsOf(table)` |
| Lookup in a collection | The collection's own API: `entries.get(name)` | `entryOf` Map wrappers |
| Logic that can fail | Verb: `resolve*` (Result), `parse*` (validation) | `partitionOf`, `scopeOf` |
| Construction | `create*`, always | `custodyFor`, `mintFor` |
| Pure total projection | Noun first: `peerHint(peer)`, `storeName(scope)` | `hintOf`, `storeNameFor` |

`resolve` means it can fail (returns `Result`). `parse` means it validates untrusted
input. `create` means it constructs. A bare noun means total and pure. If none fits,
the abstraction is wrong — split it until one does.

## Before/after, from this repo

```
hintOf(peer)                 -> peerHint(peer)
storeNameFor(scope)          -> storeName(scope)            # For adds nothing: delete it
partitionOf(row)             -> resolvePartition(row)       # fails -> Result
scopeOf(rows) [storage/sql]  -> parseScope(rows)            # validates wire rows
custodyFor(opts)             -> createCustody(opts)          # factory
mintFor(device, account)     -> createPeerGrant(device, account)
entryOf (Map wrapper)        -> entries.get(name)           # delete the function
columnsOf(table)             -> table.columns               # view -> owner
bodyOf [3 modules]           -> eventBody / frameBody / peerBody  # qualify: collisions are bugs
epochOf [relay and wire]     -> relayEpoch(driver) / payloadEpoch(bytes)
identityOf [tree, devtools]  -> queryIdentity(query) / identitySnapshot(mesh)
scopeOf [procedures] vs [storage]  -> callScope(input) / rowScope(rows)  # two meanings must differ
```

## Recipes

- **Map/object wrapper**: inline `.get`/property access at the call site, delete the helper.
- **Factory**: `create<Noun>(deps)`. If it takes an owner plus options, it is still a factory.
- **Validation of one value**: `parse<Noun>(raw)` returning `Result`, check beside the kind check.
- **Derivation that cannot fail**: noun-first pure function, no `Of`: `peerHint`, `lockPath`.

## Enforcement

- `syncmesh/no-of-for-suffix` rejects exported helpers ending in `Of` or `For`, including
  test fixtures, re-exports and methods on exported interfaces. There is no allowlist.
- Name mathematical projections by the value they produce, just like other projections.
- Update callers when renaming an export. Avoid aliases that restore the old spelling.
- Data fields such as `undoOf` and `validFor` describe event relationships and durations.
  Preserve these field names when updating helpers.
