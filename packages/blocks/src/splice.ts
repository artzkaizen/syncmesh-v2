import type { LoroText } from "loro-crdt";

const isHigh = (u: number | undefined) => u !== undefined && u >= 0xd800 && u <= 0xdbff;
const isLow = (u: number | undefined) => u !== undefined && u >= 0xdc00 && u <= 0xdfff;

/** Turns `text` into `value` with one splice over the differing middle (UTF-16). */
export function spliceTo(text: LoroText, value: string): void {
  const old = text.toString();
  if (old === value) return;
  let start = 0;
  while (
    start < old.length &&
    start < value.length &&
    old.charCodeAt(start) === value.charCodeAt(start)
  )
    start += 1;
  // never split a surrogate pair
  if (start > 0 && isHigh(old.charCodeAt(start - 1))) start -= 1;
  let endOld = old.length;
  let endNew = value.length;
  while (
    endOld > start &&
    endNew > start &&
    old.charCodeAt(endOld - 1) === value.charCodeAt(endNew - 1)
  ) {
    endOld -= 1;
    endNew -= 1;
  }
  if (endOld < old.length && isLow(old.charCodeAt(endOld))) {
    endOld += 1;
    endNew += 1;
  }
  text.splice(start, endOld - start, value.slice(start, endNew));
}
