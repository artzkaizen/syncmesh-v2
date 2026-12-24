import { useEffect, useState } from "react";

const megabytes = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** How much the browser keeps for the app, and whether it may drop it by itself, in a sentence. */
const readKept = async (): Promise<string> => {
  const [{ usage = 0 }, persisted] = await Promise.all([
    navigator.storage.estimate(),
    navigator.storage.persisted(),
  ]);
  return persisted
    ? `${megabytes(usage)}, until it is wiped`
    : `${megabytes(usage)}, and the browser may drop it when it runs out of room`;
};

/** {@link readKept}, read as the screen opens. */
export const useKept = (): string => {
  const [kept, setKept] = useState("reading…");
  useEffect(() => {
    let live = true;
    void readKept()
      .catch(() => "this browser does not say")
      .then((said) => {
        if (live) setKept(said);
      });
    return () => {
      live = false;
    };
  }, []);
  return kept;
};
