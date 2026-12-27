import type { Bench } from "./pair";

/** One number for all the notes a phone holds: the same on every phone that holds the same. */
const sum = (ids: readonly string[]): string => {
  // FNV-1a, 32-bit
  let hash = 0x81_1c_9d_c5;
  for (const id of [...ids].sort())
    for (let at = 0; at < id.length; at += 1)
      hash = Math.imul(hash ^ id.charCodeAt(at), 0x01_00_01_93) >>> 0;
  return hash.toString(36);
};

/** How long after the last write a phone says what it holds, and how often after that. */
const [SETTLE_MS, AGAIN_MS, TIMES] = [5000, 5000, 9];

/**
 * Plays the phone's part of a run: from the moment the computer named it writes a note every so often,
 * and when it is done it says what it holds, a few times, since the last notes of the others come
 * late.
 *
 * @param say What the screen shows of it.
 */
export const runTrial = ({ client, record, trial }: Bench, say: (line: string) => void): void => {
  if (trial === undefined || record === undefined) return;
  const { name, beginsAt, writeMs, everyMs, aheadMs } = trial;
  const now = (): number => Date.now() - aheadMs;
  let count = 0;
  const write = (): void => {
    count += 1;
    void client.api.add({ from: name, id: `${name}-${String(count)}` });
  };
  const show = async (times: number): Promise<void> => {
    const held = await client.api.list();
    if (held.isOk()) record.shows(sum(held.value.data.map(({ id }) => id)));
    say(`holds ${String(held.isOk() ? held.value.data.length : 0)} notes`);
    if (times > 1) setTimeout(() => void show(times - 1), AGAIN_MS);
  };
  say(
    `trial ${name} ${trial.ranking}: begins in ${String(Math.round((beginsAt - now()) / 1000))} s`,
  );
  setTimeout(
    () => {
      record.act("begin");
      say("writes");
      write();
      const writing = setInterval(write, everyMs);
      setTimeout(() => {
        clearInterval(writing);
        say(`wrote ${String(count)}`);
        setTimeout(() => void show(TIMES), SETTLE_MS);
      }, writeMs);
    },
    Math.max(0, beginsAt - now()),
  );
};
