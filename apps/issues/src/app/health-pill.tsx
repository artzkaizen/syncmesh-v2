import { useStatus } from "syncmesh/react";

import { healthWord } from "../health-word.js";
import { client } from "./sync.js";
import { COLOR, HAIRLINE, RADIUS, SPACE, TEXT } from "./ui.js";

/**
 * One word about this browser and its server, drawn only when there is one to say; the sentence
 * behind it is the title.
 */
export function HealthPill() {
  const status = useStatus(client);
  const word = healthWord(status);
  if (word === undefined) return null;
  return (
    <span
      data-health={word}
      style={{
        alignItems: "center",
        border: HAIRLINE,
        borderRadius: RADIUS.pill,
        color: COLOR.textDim,
        display: "inline-flex",
        gap: SPACE.xs,
        padding: `2px ${String(SPACE.sm)}px`,
        ...TEXT.xs,
      }}
      title={status.message}
    >
      {word}
    </span>
  );
}
