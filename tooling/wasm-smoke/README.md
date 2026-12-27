# wasm-smoke

Proves a syncmesh device with a Loro doc column runs as bare wasm (`wasm32-unknown-unknown`)
built the way Exact builds a Rust data module — nightly, `-Zbuild-std`, `panic = "abort"`,
`opt-level = "z"`, fat LTO — and that the module has **no imports**, so it instantiates with `{}`
as `exact:host/web-js/rust-data.js` does. Entropy and the clock go in as data
(`syncmesh_client::platform::hosted`), never as host functions.

Inside one instance: two `host::Device`s and a relay room, sealed handshake and catch-up. Device A
edits a Loro doc, the paced flush is held until its batch is persisted, B applies it, B edits back,
A undoes its own action (B's edit stays on both), and A reopens from its persisted rows.

```sh
cd tooling/wasm-smoke
cargo +nightly-2026-08-21 build --release --target wasm32-unknown-unknown --target-dir ../../target/wasm-smoke \
  -Zbuild-std=std,panic_abort -Zbuild-std-features=optimize_for_size
node run.mjs ../../target/wasm-smoke/wasm32-unknown-unknown/release/syncmesh_wasm_smoke.wasm
# imports: []
# ok   B got A
# ok   held until persisted
# ok   A got B
# ok   undo kept B
# ok   reloaded
```

`.cargo/config.toml` builds with `--cfg getrandom_backend="custom"`: syncmesh-client's `jsonschema`
asks getrandom 0.3 for its `wasm_js` backend, which imports wasm-bindgen; the custom backend draws
from `syncmesh_client::platform` instead. `run.mjs` exits non-zero on any import or failed check. Stable `cargo build --release --target
wasm32-unknown-unknown` works too (prebuilt std, larger module).

Not a workspace member (its own `[workspace]`), so `cargo test` at the root never builds it. It
carries the same `[patch.crates-io]` for `loro-internal` as the root workspace.
