# wasm-smoke

Proves the syncmesh device runs as bare wasm (`wasm32-unknown-unknown`, what a browser page and
an Exact web data module load) with no wasm-bindgen: two devices and a room in one instance,
the sealed handshake, catch-up, and device B holding device A's row. The module imports only
`host.random` and `host.now_ms`, which it hands to `syncmesh_client::platform::install`.

```sh
cd tooling/wasm-smoke
cargo build --release --target wasm32-unknown-unknown --target-dir ../../target/wasm-smoke
node run.mjs ../../target/wasm-smoke/wasm32-unknown-unknown/release/syncmesh_wasm_smoke.wasm
# imports: [{"module":"host","name":"random",...},{"module":"host","name":"now_ms",...}]
# device B holds device A row via sealed room: true
```

Not a workspace member (its own `[workspace]`), so `cargo test` at the root never builds it.
