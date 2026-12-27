import { createIdentity } from "@syncmesh/wire";
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";

import type { RelayDial } from "../transport.js";

import { decodeRelayFrame } from "../frame-decode.js";
import { kaFrame } from "../frames.js";
import { createLiveness } from "../liveness.js";
import { createRedial } from "../redial.js";
import { dialTo, openRoom, secureProbe, seed, until } from "./fixtures.js";

/** An event as far as its tag tells, and something else. */
const [EVENT, OTHER] = [Uint8Array.of(0x82, 3, 1), Uint8Array.of(0x82, 2, 1)];
const ACK = { id: "a", kind: "ack", offset: 1 } as const;
const KEEPALIVE_MS = 15_000;

const link = (answers = true) => {
  const said: string[] = [];
  const liveness = createLiveness(
    () => void said.push("over"),
    (question) => {
      const frame = decodeRelayFrame(question).unwrap();
      said.push(frame.kind === "ka" ? `ask ${String(frame.about)}` : frame.kind);
    },
  );
  liveness.forget();
  liveness.announce(KEEPALIVE_MS, answers);
  return { ...liveness, said };
};

describe("a relay that does not answer", () => {
  beforeEach(() => void jest.useFakeTimers());
  afterEach(() => void jest.useRealTimers());

  test("a write that nobody acknowledges is asked about, and eight seconds later the link is over", () => {
    const { sent, said } = link();
    sent(EVENT, "a");
    jest.advanceTimersByTime(2900);
    expect(said).toEqual([]);
    jest.advanceTimersByTime(200);
    expect(said).toEqual(["ask 1"]);
    jest.advanceTimersByTime(5100);
    expect(said).toEqual(["ask 1", "over"]);
  });

  test("an acknowledged write costs nothing, and neither does what is no write", () => {
    const { sent, rearm, said } = link();
    sent(EVENT, "a");
    rearm(ACK);
    sent(OTHER);
    jest.advanceTimersByTime(30_000);
    rearm();
    jest.advanceTimersByTime(30_000);
    expect(said).toEqual([]);
  });

  test("one the room never acknowledges is asked about once, where the room answers", () => {
    const { sent, rearm, said } = link();
    sent(EVENT, "a");
    jest.advanceTimersByTime(3100);
    rearm({ about: 1, kind: "ka" });
    jest.advanceTimersByTime(30_000);
    expect(said).toEqual(["ask 1"]);
  });

  test("much that comes in keeps it for a while, and not for ever; a little does not", () => {
    const comes = (seconds: number, bytes: number): readonly string[] => {
      const { sent, rearm, said } = link();
      sent(EVENT, "a");
      for (let second = 0; second < seconds; second += 1) {
        jest.advanceTimersByTime(1000);
        rearm(undefined, bytes);
      }
      return said;
    };
    expect(comes(15, 10_000)).toEqual(["ask 1"]);
    expect(comes(30, 10_000)).toContain("over");
    expect(comes(9, 300)).toEqual(["ask 1", "over"]);
  });

  test("a large upload over a slow network is given the time it takes", () => {
    const { sent, said } = link();
    sent(EVENT, "a");
    sent(new Uint8Array(100_000));
    jest.advanceTimersByTime(25_000);
    expect(said).toEqual(["ask 1"]);
  });

  test("a late acknowledgement of one write does not hide that the next one was lost", () => {
    const { sent, rearm, said } = link();
    sent(EVENT, "a");
    jest.advanceTimersByTime(3100);
    sent(EVENT, "b");
    // the room says that it is there, and only then acknowledges the first
    rearm({ about: 1, kind: "ka" });
    rearm(ACK);
    jest.advanceTimersByTime(3100);
    expect(said).toEqual(["ask 1", "ask 2"]);
    jest.advanceTimersByTime(5100);
    expect(said).toContain("over");
  });

  test("after a link that ended for no answer the next one waits twice as long for what was sent", () => {
    const said: string[] = [];
    const liveness = createLiveness(
      () => void said.push("over"),
      () => void said.push("ask"),
    );
    /** One link on which 40 KB were sent, on a network whose answer takes 22 seconds: whether it was ended. */
    const tried = (): boolean => {
      said.length = 0;
      liveness.forget();
      liveness.announce(KEEPALIVE_MS, true);
      liveness.sent(new Uint8Array(40_000), "a");
      jest.advanceTimersByTime(3100);
      jest.advanceTimersByTime(22_000);
      return said.includes("over");
    };
    // 5 seconds and 10 for the bytes, then 5 and 20
    expect([tried(), tried()]).toEqual([true, false]);
    liveness.clear();
  });

  test("a room that hangs is left after five seconds each time, however often", () => {
    const said: string[] = [];
    const liveness = createLiveness(
      () => void said.push("over"),
      () => undefined,
    );
    for (let time = 0; time < 4; time += 1) {
      said.length = 0;
      liveness.forget();
      liveness.announce(KEEPALIVE_MS, true);
      liveness.sent(EVENT, "a");
      jest.advanceTimersByTime(3100 + 5100);
      expect(said).toEqual(["over"]);
    }
    liveness.clear();
  });

  test("a large frame the room said is coming is waited for, and twice as long the next time", () => {
    const over: string[] = [];
    const liveness = createLiveness(
      (why) => void over.push(why),
      () => undefined,
    );
    /** One link on which 150 KB are said to come and nothing does for so long: whether it stands. */
    const stands = (quietMs: number): boolean => {
      over.length = 0;
      liveness.forget();
      liveness.announce(KEEPALIVE_MS, true);
      liveness.rearm({ bytes: 150_000, kind: "coming" });
      jest.advanceTimersByTime(quietMs);
      return over.length === 0;
    };
    // 37.5 seconds for nothing at all, and 37.5 more for 150 KB at 4 KB a second
    expect(stands(70_000)).toBe(true);
    expect(stands(80_000)).toBe(false);
    // after a link that ended while it was coming: 37.5 and 75
    expect(stands(105_000)).toBe(true);
    liveness.clear();
  });

  test("an answer that waits behind a large frame is not overdue", () => {
    const { sent, rearm, said } = link();
    sent(EVENT, "a");
    jest.advanceTimersByTime(3100);
    rearm({ bytes: 150_000, kind: "coming" });
    jest.advanceTimersByTime(30_000);
    expect(said).toEqual(["ask 1"]);
    // and is, once the frame has had its time and the answer its own
    jest.advanceTimersByTime(20_000);
    expect(said).toEqual(["ask 1", "over"]);
  });

  test("a room built before it is never asked", () => {
    const { sent, said } = link(false);
    sent(EVENT, "a");
    jest.advanceTimersByTime(20_000);
    expect(said).toEqual([]);
  });

  test("a relay that opens and never says hello is given up", () => {
    const over: string[] = [];
    const { forget } = createLiveness(
      () => void over.push("over"),
      () => undefined,
    );
    forget();
    jest.advanceTimersByTime(16_000);
    expect(over).toEqual(["over"]);
  });
});

test("the room answers whoever asks whether it is there, with the same number", async () => {
  const room = await openRoom();
  const probe = await secureProbe(dialTo(room).dial, createIdentity(seed(7)).unwrap());
  probe.join();
  probe.send(kaFrame(7));
  expect(await until(() => probe.ofKind("ka").some(({ about }) => about === 7))).toBe(true);
  probe.close();
  room.close();
});

describe("dialling", () => {
  const dialled = () => {
    let open = true;
    return {
      dial: {
        buffered: () => 0,
        close: () => void (open = false),
        onClose: () => () => undefined,
        onFrame: () => () => undefined,
        send: () => undefined,
      } satisfies RelayDial,
      isOpen: () => open,
    };
  };

  test("a dial nobody answers is given up and made again, and its late socket is closed", async () => {
    const [late, second] = [dialled(), dialled()];
    const waiting = Promise.withResolvers<RelayDial>();
    const dials = [waiting.promise, Promise.resolve(second.dial)];
    const opened: RelayDial[] = [];
    const failed: unknown[] = [];
    const redial = createRedial({
      dial: () => dials.shift() ?? Promise.reject(new Error("one too many")),
      done: () => false,
      onDialed: (each) => void opened.push(each),
      onFailed: (cause) => void failed.push(cause),
      patienceMs: 20,
      reconnectMs: 5,
    });
    redial.attempt();
    await Bun.sleep(60);
    waiting.resolve(late.dial);
    await Bun.sleep(10);
    redial.cancel();
    expect(failed).toHaveLength(1);
    expect(opened).toEqual([second.dial]);
    expect(late.isOpen()).toBe(false);
  });

  test("a second attempt while the first is under way leaves one socket", async () => {
    const both = [dialled(), dialled()];
    const opened: RelayDial[] = [];
    let next = 0;
    const redial = createRedial({
      dial: async () => {
        const mine = both[next];
        next += 1;
        await Bun.sleep(10);
        if (mine === undefined) throw new Error("one too many");
        return mine.dial;
      },
      done: () => false,
      onDialed: (each) => void opened.push(each),
      onFailed: () => undefined,
    });
    redial.attempt();
    redial.attempt();
    await Bun.sleep(40);
    redial.cancel();
    expect(opened).toHaveLength(1);
    expect(both.filter(({ isOpen }) => isOpen())).toHaveLength(1);
  });
});
