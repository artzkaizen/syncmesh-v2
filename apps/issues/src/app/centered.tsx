import type { ReactNode } from "react";

import { COLOR, FONT, SPACE, TEXT } from "./ui.js";

/** One line in the middle of an otherwise empty window. */
export const Centered = ({ children }: { readonly children: ReactNode }) => (
  <div
    style={{
      alignItems: "center",
      background: COLOR.surface,
      color: COLOR.textDim,
      display: "flex",
      flexDirection: "column",
      fontFamily: FONT.sans,
      gap: SPACE.sm,
      height: "100vh",
      justifyContent: "center",
      ...TEXT.sm,
    }}
  >
    {children}
  </div>
);
