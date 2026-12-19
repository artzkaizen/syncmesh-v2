# RFC 0026 — Sealed event content over a relay

## Compatibility

A v3 socket encrypts the link between each device and the relay. The relay can open that link. A sealed partition also needs encryption from author to reader, including offline writes sent on reconnect. An older reader can accept an opaque event as carried history without applying its changes. To avoid silently mixing such readers with new writers, a dedicated sealed room and its clients select **4 alone**. Ordinary rooms still default to 3.

The authenticated link hello, join, peer proof, frame tags, cursor rules and signature format stay the same. A peer and room with no common version refuse the join before any catch-up page. Never retry a sealed join at v3. A version is a compatibility signal. Room admission must still authenticate the device and enforce current rights.

## Bytes and ownership

The author encodes the changes as canonical CBOR. The encrypted payload consists of a two-byte big-endian epoch, a fresh 24-byte nonce and the XChaCha20-Poly1305 ciphertext with its tag. Associated data encodes the author's public key bytes, sequence number and partition as a CBOR array. The author signs the resulting event core. A relay stores and forwards those exact signed bytes. It can observe metadata including partition, author and sequence. Blob bytes, presence and local projections need their own protections.

A device verifies the signature and opens the changes with the key for that epoch. It keeps the original core for forwarding. A device without a send key must keep its own sealed write local. A forwarder cannot sign another author's old clear history. A Rust v4 reader refuses an unreadable page before acknowledging coverage. TypeScript also supports opaque custody for partitions whose keys the device lacks. Deliver grants and historical keys before serving a newly admitted reader.

## Configuration and migration

- TypeScript hosts set the room's `versions` option to `[4]`. A client whose schema declares any sealed partition kind selects v4 on all its relay links. Use a dedicated replica and room for that workspace. Keep unsealed traffic in a different replica when connecting Rust v4 clients, which expect every event on this link to have sealed changes.
- Rust hosts set `RoomOptions.versions` to `vec![4]`. Use a keyless store for the opaque room. On a device, obtain its signed grant from the authenticated grant service. Pass the device identity, pinned issuer peer ID, grant bytes and current Unix time in milliseconds to `EventKeys::from_grant`. Handle a failed verification before dialing. Supply the verified key history to `RelayLink::with_event_keys` and, for SQLite recovery, `SqliteEventStore::with_event_keys` before reading the log. Refresh the key history and rebuild the link at credential changes. Grant decoding alone does not check the host's current membership or withdrawal feed.
- Fence writers, preserve verified backups and unsent edits, distribute the new client and keys, then provision a fresh v4 room. Have original authors upload their histories. Check signed coverage and projections before resuming writes. A new protocol version cannot erase earlier plaintext at a relay. Keep legacy history protected where authors are unavailable. Do not copy a clear log into a sealed room.
- Version refusal requires a compatible room and client. A confirmed policy withdrawal closes the socket with `Workspace access ended`. Stop redialing and revalidate out of band. A temporary decision failure closes with `Workspace authority unavailable` and permits a retry with backoff. The WebSocket close reason sits outside the authenticated Syncmesh frames. A pinned link key cannot authenticate that reason. Use WSS and verify the authority’s signed cutoff independently. Rust reports the refusal to the host. The TypeScript transport can also run [notice recovery](../foundations/README.md#relay-and-recovery).

The [join vectors](../../conformance/relay-vectors.json) cover negotiation. The [sealing vectors](../../conformance/sealing-vectors.json) cover the wrapped key and event bytes. The [WebSocket interop test](../../crates/syncmesh-client/tests/interop.rs) obtains a TypeScript grant and exchanges writes in both directions. The [room tests](../../crates/syncmesh-client/tests/relay_link.rs) exercise opaque storage, replay, missing keys and a legacy join.
