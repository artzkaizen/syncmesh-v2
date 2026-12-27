import { Link } from "@tanstack/react-router";
import { useQuery } from "syncmesh/react";

import { Avatar } from "./atoms.js";
import { useCatalog } from "./context.js";
import { HealthPill } from "./health-pill.js";
import { useMe } from "./session.js";
import { api } from "./sync.js";
import { BUTTON, COLOR, HAIRLINE, INPUT, RADIUS, SPACE, TEXT } from "./ui.js";

/**
 * The strip across the top: who this is, who *you* are, what is in it, and one search box.
 */

/** One number and its caption, at the density the inspector's stat band uses. */
function Count({
  label,
  value,
  dim,
}: {
  readonly label: string;
  readonly value: number;
  readonly dim?: boolean;
}) {
  return (
    <div style={{ display: "grid", gap: 1 }}>
      <span style={{ ...TEXT.micro, color: COLOR.textFaint }}>{label}</span>
      <span
        style={{
          color: dim === true ? COLOR.textDim : COLOR.text,
          fontVariantNumeric: "tabular-nums",
          ...TEXT.md,
        }}
      >
        {value}
      </span>
    </div>
  );
}

/**
 * The workspace's own heartbeat, live.
 *
 * `unnumbered` is the only number here that an outage can move: numbering an issue is the one
 * thing this tracker leaves to its server. File one with the server stopped and it goes up.
 */
function Summary() {
  const [totals] = useQuery(api.issues.summary()).data;
  return (
    <div style={{ display: "flex", gap: SPACE.xl }}>
      <Count label="Issues" value={totals?.total ?? 0} />
      <Count label="Open" value={totals?.open ?? 0} />
      <Count dim label="Unnumbered" value={totals?.unnumbered ?? 0} />
    </div>
  );
}

/**
 * Who this install is acting as, in the header, on every screen the list is on.
 *
 * It is a link to the picker rather than a menu, and it is drawn even when nothing is unusual —
 * the same argument the storage and role badges make. An app that can be anybody in the workspace
 * and does not say who it currently is, is an app where a comment signed by the wrong person looks
 * exactly like a comment signed by the right one, and the log is what would eventually say so.
 */
function Whoami() {
  const { account, role } = useMe();
  const catalog = useCatalog();
  const me = catalog.member.get(account);
  return (
    <Link
      style={{
        alignItems: "center",
        border: HAIRLINE,
        borderRadius: RADIUS.pill,
        color: COLOR.textDim,
        display: "inline-flex",
        gap: SPACE.xs,
        padding: `2px ${String(SPACE.sm)}px 2px 2px`,
        textDecoration: "none",
        ...TEXT.xs,
      }}
      title="Go in as somebody else, or at another role"
      to="/identity"
    >
      <Avatar size={18} who={me} />
      {me?.name ?? account}
      <span style={{ color: COLOR.textFaint }}>{role}</span>
    </Link>
  );
}

export function Chrome({
  text,
  onText,
}: {
  readonly text: string;
  readonly onText: (next: string) => void;
}) {
  return (
    <header
      style={{
        alignItems: "center",
        borderBottom: HAIRLINE,
        display: "flex",
        flex: "none",
        gap: SPACE.xl,
        padding: `${String(SPACE.md)}px ${String(SPACE.lg)}px`,
      }}
    >
      <div style={{ display: "grid", gap: 1 }}>
        <span style={{ ...TEXT.micro, color: COLOR.textFaint }}>Acme</span>
        <span style={{ ...TEXT.md, color: COLOR.text, fontWeight: 500 }}>Issues</span>
      </div>
      {/* usually not there: one word while this browser is behind or cannot reach the server */}
      <HealthPill />
      {/* the placeholder names the identifier on purpose: `issues.search` matches a ticket
          number as well as text (`procedures/reads.ts`), and that is the thing people actually
          paste in — out of a commit message, a standup, a link somebody sent them. A box that
          only advertised titles would leave the feature undiscovered */}
      <input
        aria-label="Search issues by title, description or number"
        onChange={(event) => onText(event.target.value)}
        placeholder="Search titles, descriptions, or ENG-42…"
        style={{
          ...INPUT,
          ...BUTTON,
          background: COLOR.sunken,
          color: COLOR.text,
          marginLeft: "auto",
          maxWidth: 320,
        }}
        value={text}
      />
      <Summary />
      <Whoami />
      <Link style={{ ...BUTTON, textDecoration: "none" }} to="/people">
        People
      </Link>
      <Link style={{ ...BUTTON, textDecoration: "none" }} to="/settings">
        Settings
      </Link>
    </header>
  );
}
