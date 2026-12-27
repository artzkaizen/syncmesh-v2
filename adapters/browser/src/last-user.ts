import { Result } from "@syncmesh/result";

/** Who last acted in this browser, per copy: whose copy a reload opens before any server answers. */
export const lastUser = (directory: string) => {
  const key = `syncmesh:user:${directory}`;
  // SAFETY: `localStorage` where the runtime has one; a browser may also refuse it outright
  const storage = Result.try({
    try: () => (globalThis as { readonly localStorage?: Storage }).localStorage,
    catch: () => undefined,
  }).unwrapOr(undefined);
  let held = Result.try({
    try: () => storage?.getItem(key) ?? undefined,
    catch: () => undefined,
  }).unwrapOr(undefined);
  return {
    read: () => held,
    write: (user: string | undefined): void => {
      held = user;
      // a storage that refuses (a private window, a full quota) leaves it in memory
      return Result.try({
        try: () => (user === undefined ? storage?.removeItem(key) : storage?.setItem(key, user)),
        catch: () => undefined,
      }).unwrapOr(undefined);
    },
  };
};
