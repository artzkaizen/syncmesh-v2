# Updating callers of Syncmesh lookups

This is a breaking source change. Update the imports, method names and callback keys together,
including in mocks. There are no compatibility aliases. The signed grant and event formats,
stored data and browser worker message names stay the same.

## Grant lookups

The [dispatch queue](../examples/src/workspace.ts) creates a device identity and registers the
backend's signed grant with the client. The device's public peer ID is the registry key.
Use `client.$grants.get(device.peerId)` to read the decoded grant and
`client.$grants.wire(device.peerId)` to retrieve its original signed bytes. Both return
`undefined` for missing or expired grants. Treat the signed bytes as credentials. The example
passes them to `verifyGrant` with the trusted issuer ID and current time. A valid signature
alone cannot establish current workspace membership.

| Owner | Previous name | Current name |
| --- | --- | --- |
| TypeScript grant registry | `grantFor`, `wireFor` | `get`, `wire` |
| Rust grant registry | `grant_for`, `wire_for` | `get`, `wire` |
| Rust `GrantSource` | `grant_for` | `get` |
| Validator and client boot options | `grantFor` | `getGrant` |
| Client grant status type | `StandingOf` | `GrantStanding` |
| Key ring | `keyFor`, `epochFor` | `currentKey`, `currentEpoch` |
| Client factories | `keyRingFor`, `transportContextFor`, `standInFor` | `createGrantKeyRing`, `createTransportContext`, `createTransportStandIn` |

For a validator with grant enforcement, pass the registry's `get` method as `getGrant`.
An explicit `null` still selects ungranted mode and skips grant and policy checks.

## Other callers

| Owner | Previous name | Current name |
| --- | --- | --- |
| Schema | `rolesFor` | `kindRoles` |
| Scope driver factory and scoped store set | `driverFor`, `storeFor` | `openDriver`, `open` |
| Engine document API | `docLogOf` | `docEntries` |
| Document store | `entriesOf`, `snapshotOf` | `readEntries`, `readSnapshot` |
| Operations and browser ledger | `receiptsOf`, `vouchesOf` | `receipts`, `vouches` |
| History and presence | `accountOf` | `peerAccount` |
| Admission facts | `partitionsOf` | `grantedPartitions` |
| Transport admission | `neighboursOf` | `neighbours` |
| Live window | `keyOf` | `rowKey` |
| CDC mapping function | `partitionOf` | `resolvePartition` |
| CDC held row lookup | `partitionOf` | `partition` |
| Virtual transports | `radioFor`, `networkFor`, `fabricFor` | `createRadio`, `createNetwork`, `createFabric` |
| Devtools spark chart | `severityOf` | `bucketSeverity` |

## Formerly exempt helpers

Every exported helper now follows the same naming rule, including those in test fixtures.
Change each import and its calls together. The Issues app also renames a local query from
`issues.labelsOf` to `issues.labels`. Both the web and native clients use the updated
procedure definition.

| Package or app | Previous name | Current name |
| --- | --- | --- |
| Kernel | `hlcOf`, `kindOf` | `createHlc`, `partitionKind` |
| Wire | `epochOf`, `feedHeadOf` | `payloadEpoch`, `parseFeedHead` |
| Engine | `headerOf` | `eventHeader` |
| Storage | `hashOf`, `rowSyncDdlFor` | `blobHash`, `rowSyncDdl` |
| Storage SQL | `syncOfSql`, `operationOfSql` | `rowSyncStateSql`, `rowOperationIdSql` |
| Drizzle | `syncOf`, `operationOf` | `rowSyncState`, `rowOperationId` |
| Drizzle live queries | `stateOf`, `diffOf` | `indexRows`, `rowDiff` |
| BLE | `hintOf` | `peerHint` |
| React Native | `hostOf` | `parseHost` |
| oRPC | `scopeOf`, `replicaFor`, `readOf`, `lazyOf` | `callScope`, `createReplicaSelector`, `createQueryCall`, `createLazyApiMesh` |
| Devtools DOM | `documentOf`, `windowOf`, `localStorageOf`, `framesOf` | `browserDocument`, `browserWindow`, `browserStorage`, `createFramePump` |
| Devtools inspector | `channelsFor`, `refusalFor`, `rowsOf` | `snapshotChannels`, `sqlRefusal`, `peerRows` |
| Devtools snapshots | `grantsOf`, `identityOf`, `linksOf`, `overviewOf`, `schemaOf` | `grantSnapshot`, `identitySnapshot`, `linkSnapshot`, `overviewSnapshot`, `schemaSnapshot` |
| Issues | `identifierOf`, `instantOf`, `scaleOf` | `issueIdentifier`, `dateInstant`, `readScale` |
| Issues views | `countsFor`, `totalOf`, `filtersOf`, `viewOf`, `panelFor` | `statusCounts`, `totalCount`, `viewFilters`, `filteredView`, `issuePanel` |
| Transport fixtures | `bodyOf`, `mintFor` | `peerNoteBody`, `createPeerGrant` |
| Transport contract suite | `bodyOf` | `noteBody` |
| Relay fixtures | `bodyOf`, `mintFor`, `entryOf`, `challengeOf` | `relayNoteBody`, `createRelayGrant`, `decodeTestEntry`, `relayChallenge` |
| Storage and CDC fixtures | `sqlOf`, `rowsOf` | `driverSql`, `partitionRows` |
| Postgres replication fixtures | `schemaFor`, `mappingsFor` | `createReplicationSchema`, `createReplicationMappings` |
| oRPC server fixtures | `schemaFor`, `proceduresFor` | `createServedSchema`, `createServedProcedures` |

For a working example, see [the observations query](../examples/src/rounds/api.ts).
The query handler receives the local peer ID as `self` and imports the `observation`
table from the [practice schema](../examples/src/rounds/schema.ts). It selects
`rowSyncState(self, observation)` as `sync`, which the device reads to show the
delivery state of the observation it just recorded.
