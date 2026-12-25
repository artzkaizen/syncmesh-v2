import { Link, Outlet, createRootRoute } from "@tanstack/react-router";

import { BUTTON, COLOR, FONT, SPACE, TEXT } from "../app/ui.js";

/**
 * The root: an outlet, and what an address nothing answers to says. The page around it is
 * `index.html`, and the client is opened in `main.tsx`.
 */
export const Route = createRootRoute({ component: Outlet, notFoundComponent: NoSuchPage });

/**
 * A URL this app has no view for, said plainly.
 *
 * Deliberately not a redirect to `/`. An address that quietly becomes a different address teaches
 * a reader that the one they had was right, and the next person they send it to sees the same
 * silence — the same objection the header's storage badge is built on. An issue that is merely
 * *absent from this device* is a different sentence and is said by the detail panel, which knows
 * the difference between "not here yet" and "not here".
 */
function NoSuchPage() {
  return (
    <div
      style={{
        alignItems: "center",
        background: COLOR.surface,
        color: COLOR.textDim,
        display: "flex",
        flexDirection: "column",
        fontFamily: FONT.sans,
        gap: SPACE.md,
        height: "100vh",
        justifyContent: "center",
        ...TEXT.sm,
      }}
    >
      <span>This workspace has no page at that address.</span>
      <Link style={{ ...BUTTON, color: COLOR.text, textDecoration: "none" }} to="/">
        Back to the issues
      </Link>
    </div>
  );
}
