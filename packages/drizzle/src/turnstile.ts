/**
 * The handle's turn, taken for the whole of one transaction — its BEGIN through its settle, and a
 * rehearsal's first statement through its rollback. Awaiting the returned promise is the wait;
 * calling what it resolves to is handing the turn on.
 *
 * The queue is extended synchronously, before the wait, rather than after it: two callers arriving
 * in the same tick would otherwise both read the same tail, both believe the handle is theirs, and
 * overwrite each other's open transaction. That is how a rehearsal came to have its `DELETE`
 * committed by an ordinary write's COMMIT — one connection, one transaction, and no way to tell
 * whose statement is whose once the slot has been taken twice.
 */
export const turnstile = () => {
  let tail: Promise<void> = Promise.resolve();
  return (): Promise<() => void> => {
    const ahead = tail;
    let release!: () => void;
    tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    return ahead.then(() => release);
  };
};
