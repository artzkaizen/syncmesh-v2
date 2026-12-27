/** A set of listeners, and the call that tells them all. */
export const createListeners = () => {
  const held = new Set<() => void>();
  return {
    add: (listener: () => void): (() => void) => {
      held.add(listener);
      return () => void held.delete(listener);
    },
    tell: (): void => {
      for (const listener of held) listener();
    },
  };
};
