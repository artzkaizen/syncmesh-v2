// Instantiates the smoke the way Exact instantiates a Rust data module: with an empty import
// object (exact:host/web-js/rust-data.js). A module that imports anything fails right here.
import { readFileSync } from "node:fs";
const bytes = readFileSync(process.argv[2]);
const mod = await WebAssembly.compile(bytes);
const imports = WebAssembly.Module.imports(mod);
console.log("imports:", JSON.stringify(imports));
const { exports } = await WebAssembly.instantiate(mod, {});
// Entropy and the clock go in as data, never as imports.
crypto.getRandomValues(new Uint8Array(exports.memory.buffer, exports.seed_buffer(), 32));
const passed = exports.smoke(Date.now());
const checks = ["B got A", "held until persisted", "A got B", "undo kept B", "reloaded"];
for (const [i, name] of checks.entries())
  console.log(`${passed & (1 << i) ? "ok  " : "FAIL"} ${name}`);
console.log(`size: ${(bytes.length / 1024 / 1024).toFixed(2)} MB`);
if (imports.length !== 0 || passed !== 31) process.exit(1);
