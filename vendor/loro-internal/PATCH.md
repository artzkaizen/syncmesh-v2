# loro-internal 1.17.1, patched for bare wasm

Upstream: crates.io `loro-internal` 1.17.1 (MIT, https://github.com/loro-dev/loro). Only `src/`, `VERSION`,
`Cargo.toml` and `README.md` are vendored; examples, tests and benches are dropped from the
manifest.

Why: on `wasm32-unknown-unknown` upstream always depends on `wasm-bindgen` (for `Date.now`) and on
`getrandom` 0.2 with its `js` backend, whatever features are chosen. A module built that way
imports ~30 `__wbindgen_*` functions, and an Exact web data module must have **no imports**
(`exact:host/web-js/rust-data.js`, `exact:logic/src/wasm.rs`).

The diff (everything else is byte-identical to the crate):

- `Cargo.toml`: on wasm32 (not emscripten/wasi), `getrandom` 0.2 takes `features = ["custom"]`
  instead of `["js"]`, and the unconditional `wasm-bindgen` target dependency is gone (it still
  comes with the crate's own `wasm` feature). `syncmesh-loro` registers the custom getrandom
  source, routed to `syncmesh_client::platform::fill`.
- `src/change.rs`: the `wasm-bindgen` `get_sys_timestamp` is gated on `feature = "wasm"`. Without
  it, the time comes from `change::set_timestamp_source(fn() -> f64)`, which `syncmesh-loro`
  installs from `syncmesh_client::platform::now_ms`; 0 until installed.

Every workspace that builds `syncmesh-loro` for bare wasm needs the patch:

```toml
[patch.crates-io]
loro-internal = { path = "<syncmesh>/vendor/loro-internal" }
```

Without it, `syncmesh-loro` does not compile for `wasm32-unknown-unknown` (it names
`set_timestamp_source`), so a missing patch fails loudly instead of shipping imports.
Drop this directory once upstream gates its JS bindings behind a feature.
