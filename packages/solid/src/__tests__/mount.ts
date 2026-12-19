import { createRoot } from "solid-js";

/**
 * Runs `fn` under a fresh root (the owner a component would give it) and returns what it built,
 * a `dispose` that runs every cleanup, and a `settle` that waits out a tick — long enough for a
 * fold to land and a subscription to deliver. One copy, so "settled" means one thing in every test.
 */
export const mount = async <T>(fn: () => T) => {
  let dispose: () => void = () => undefined;
  const value = createRoot((done) => {
    dispose = done;
    return fn();
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 15));
  await settle();
  return { value, dispose, settle };
};
