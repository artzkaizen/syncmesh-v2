import { expect, test } from "bun:test";

import { decodeRelayFrame } from "../frame-decode.js";
import { comingFrame } from "../frames.js";
import { createSender } from "../sender.js";

test("a room says a large frame before it sends it, and a small one it just sends", () => {
  const sent: Uint8Array[] = [];
  const sender = createSender(
    { close: () => undefined, send: (frame) => (sent.push(frame), "sent") },
    10,
    undefined,
    comingFrame,
  );
  const [small, large] = [new Uint8Array(2000), new Uint8Array(40_000)];
  sender.send(small);
  sender.send(large);
  expect(sent).toEqual([small, comingFrame(40_000), large]);
  expect(decodeRelayFrame(comingFrame(40_000)).unwrap()).toEqual({ bytes: 40_000, kind: "coming" });
});

test("behind a socket that is full the two stay together and in order", () => {
  const sent: Uint8Array[] = [];
  let isFull = true;
  const sender = createSender(
    { close: () => undefined, send: (frame) => (isFull ? "dropped" : (sent.push(frame), "sent")) },
    10,
    undefined,
    comingFrame,
  );
  const large = new Uint8Array(40_000);
  sender.send(large);
  isFull = false;
  sender.drain();
  expect(sent).toEqual([comingFrame(40_000), large]);
});

test("a sender that carries what is somebody else's says nothing of its own", () => {
  const sent: Uint8Array[] = [];
  const sender = createSender(
    { close: () => undefined, send: (frame) => (sent.push(frame), "sent") },
    10,
  );
  const sealed = new Uint8Array(40_000);
  sender.send(sealed);
  expect(sent).toEqual([sealed]);
});
