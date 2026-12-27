/**
 * Some of the devices of a storm, in a process of their own: each signs in while a server is up,
 * writes while none is, and comes back with all the others. Told what to do on stdin.
 */
import { openDevice } from "./world.js";

const [, , first = "0", count = "0", writes = "0", organizations = "1", port = "0"] = Bun.argv;
const say = (word: string): void => void process.stdout.write(`${word}\n`);

const devices = await Promise.all(
  Array.from({ length: Number(count) }, async (_, n) => {
    const at = Number(first) + n;
    const device = await openDevice(`user${String(at)}`, () => Number(port));
    return { ...device, at, about: { organizationId: `org${String(at % Number(organizations))}` } };
  }),
);
say("joined");
for await (const word of console) {
  if (word === "write") {
    for (const { api, about, at } of devices)
      for (let n = 0; n < Number(writes); n += 1) {
        const id = `d${String(at)}-${String(n)}`;
        (await api.notes.add({ ...about, id, body: `note ${id}` })).unwrap();
      }
    say("written");
  }
  if (word === "accepted") {
    const held = await Promise.all(devices.map(async (device) => (await device.accepted()).length));
    say(`accepted ${String(held.reduce((sum, each) => sum + each, 0))}`);
  }
}
