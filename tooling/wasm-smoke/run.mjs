import { readFileSync } from 'node:fs';
const bytes = readFileSync(process.argv[2]);
const mod = await WebAssembly.compile(bytes);
console.log('imports:', JSON.stringify(WebAssembly.Module.imports(mod)));
let mem;
const instance = await WebAssembly.instantiate(mod, { host: {
  random: (ptr, len) => crypto.getRandomValues(new Uint8Array(mem.buffer, ptr, len)),
  now_ms: () => Date.now(),
}});
mem = instance.exports.memory;
const r = instance.exports.smoke();
console.log('device B holds device A row via sealed room:', r === 1);
