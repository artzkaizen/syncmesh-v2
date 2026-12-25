import type { Search } from "@syncmesh/transport";

import type { Lane } from "./lane.js";
import type { BleRadio, RadioMode } from "./radio.js";

/**
 * Android answers nothing to an app that starts more than five scans in thirty seconds, and does
 * not say so. Four leaves one for a radio that came back.
 */
const MOST_STARTS = 4;
const WITHIN_MS = 30_000;
/** A scan younger than this is one the platform still runs. */
const FRESH_MS = 60_000;

const MODE = { wait: "lowPower", look: "lowLatency" } satisfies Record<
  Exclude<Search, "off">,
  RadioMode
>;

type Says = Parameters<BleRadio["startAdvertising"]>[0];

/**
 * What this radio puts in the air, and how hard it listens.
 *
 * Only the listening gets harder: it is what costs. The announcement goes on as it is, because
 * Android gives each new one a new address, and whoever was dialling the old one dials nobody.
 */
export function createLooking(
  radio: Pick<BleRadio, "startScan" | "stopScan" | "startAdvertising" | "stopAdvertising">,
  serviceUuid: string,
  onFailed: (why: string) => void,
) {
  let how: Search = "look";
  /** What it is to say of this device; nothing while the radio is not open. */
  let advert: Says | undefined;
  let lane: Lane | undefined;
  /** What is in the air now, and how it listens now. */
  let said: Says | undefined;
  let scanning: Exclude<Search, "off"> | undefined;
  let starts: number[] = [];
  let later: ReturnType<typeof setTimeout> | undefined;

  const say = async (): Promise<void> => {
    if (said === advert) return;
    said = advert;
    // one that is in the air already is changed there, and goes on under the same address
    if (advert !== undefined) await radio.startAdvertising({ ...advert, mode: "balanced" });
  };
  const listen = async (): Promise<void> => {
    const wanted = how;
    // closed, or told otherwise, while the platform answered
    if (advert === undefined || wanted === "off" || scanning === wanted) return;
    const at = performance.now();
    starts = starts.filter((each) => at - each < WITHIN_MS);
    const [oldest] = starts;
    if (scanning !== undefined && starts.length >= MOST_STARTS && oldest !== undefined) {
      clearTimeout(later);
      later = setTimeout(apply, WITHIN_MS - (at - oldest) + 10);
      return;
    }
    if (scanning !== undefined) await radio.stopScan();
    scanning = wanted;
    starts.push(at);
    await radio.startScan({ serviceUuids: [serviceUuid], scanMode: MODE[wanted] });
  };
  /** Brings the radio to what is wanted of it by now, whatever that was when this was asked for. */
  const set = async (): Promise<void> => {
    if (advert === undefined) return;
    if (how !== "off") {
      await say();
      return listen();
    }
    if (scanning !== undefined) await radio.stopScan();
    if (said !== undefined) await radio.stopAdvertising();
    [scanning, said] = [undefined, undefined];
  };
  function apply(): void {
    void lane?.(set).catch((cause: unknown) => {
      [scanning, said] = [undefined, undefined];
      onFailed(`the radio did not take a change of how hard it looks: ${String(cause)}`);
    });
  }
  return {
    search: (next: Search): void => {
      how = next;
      apply();
    },
    /** Begins, with what this device says of itself; a radio that refuses rejects. */
    open: (says: Says, turns: Lane): Promise<void> => {
      [advert, lane, said, scanning] = [says, turns, undefined, undefined];
      return lane(set);
    },
    /** Says something else of this device from now on. */
    say: (says: Says): void => {
      if (advert === undefined) return;
      advert = says;
      apply();
    },
    /** Starts the scan again where the platform may have dropped it. */
    again: (): void => {
      void lane?.(async () => {
        if (scanning === undefined || performance.now() - (starts.at(-1) ?? 0) < FRESH_MS) return;
        await radio.stopScan();
        scanning = undefined;
      }).catch((cause: unknown) => onFailed(String(cause)));
      apply();
    },
    close: (): void => {
      clearTimeout(later);
      [advert, lane, said, scanning] = [undefined, undefined, undefined, undefined];
    },
  };
}
