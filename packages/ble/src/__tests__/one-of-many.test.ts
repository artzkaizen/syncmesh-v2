import { describe, expect, test } from "bun:test";

import { bleLink } from "../link.js";
import { virtualAir } from "../testing/index.js";

describe("a phone that several others dialled", () => {
  test("notifies the one it writes to, and no other", async () => {
    const air = virtualAir();
    const phone = air.createRadio("phone");
    const heard: string[] = [];
    for (const name of ["one", "two"]) {
      const radio = air.createRadio(name);
      radio.onCharacteristicValueChanged(() => heard.push(name));
      const { connectionId } = await radio.connect("phone");
      await radio.subscribe(connectionId, "s", "c");
    }
    await air.settle();
    const link = bleLink({
      central: "one",
      characteristicUuid: "c",
      limit: () => 100,
      peer: "one",
      radio: phone,
      serviceUuid: "s",
    });
    // it answers under the tag it was written to with
    const dialler = bleLink({
      characteristicUuid: "c",
      connectionId: "x",
      limit: () => 100,
      peer: "phone",
      radio: { ...phone, write: async (_id, _s, _c, value) => void link.accept(value) },
      serviceUuid: "s",
    });
    dialler.send(Uint8Array.of(1));
    link.send(Uint8Array.of(2));
    await air.settle();
    expect(heard).toEqual(["one"]);
  });

  test("hears at once that one of them hung up", async () => {
    const air = virtualAir();
    const phone = air.createRadio("phone");
    const listening: (readonly string[])[] = [];
    phone.onSubscribersChanged(({ centralIds }) => listening.push(centralIds));
    const one = air.createRadio("one");
    const { connectionId } = await one.connect("phone");
    await one.subscribe(connectionId, "s", "c");
    await one.disconnect(connectionId);
    await air.settle();
    expect(listening).toEqual([["one"], []]);
  });
});
