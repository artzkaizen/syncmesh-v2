/**
 * Asks for a read of something that moves: one is out at a time, and asking meanwhile makes one
 * more once it lands, however often it was asked. An older reading so never lands after a newer
 * one, and the last one made began after the last ask.
 */
export const createLatestRead = (read: () => Promise<void>): (() => void) => {
  let reading: Promise<void> | undefined;
  let queued = false;
  const refresh = (): void => {
    queued = reading !== undefined;
    reading ??= read().finally(() => {
      reading = undefined;
      if (queued) refresh();
    });
  };
  return refresh;
};
