/** Runs what a radio is asked for one after another, whatever became of the one before. */
export type Lane = <T>(task: () => Promise<T>) => Promise<T>;

/**
 * One thing at a time for one radio: a dial, a change of the scan, a change of the announcement.
 *
 * Android's own state of connecting is shaken by either of the others during a dial, and by a dial
 * in the instant after one was called off: it then dials nobody until Bluetooth is switched off and
 * on, and says nothing. Seen on Android 15; iOS queues these itself.
 */
export const createLane = (): Lane => {
  let last: Promise<unknown> = Promise.resolve();
  return (task) => {
    const next = last.then(task);
    last = next.catch(() => undefined);
    return next;
  };
};
