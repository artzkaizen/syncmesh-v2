import type { ReactNode } from "react";
import type { RecordedWrite } from "syncmesh";

import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useStatus } from "syncmesh/react";

import { Avatar } from "./atoms.js";
import { useCatalog } from "./context.js";
import { forgetBrowser, leave, useMe } from "./session.js";
import { client } from "./sync.js";
import { BUTTON, CAPTION, COLOR, HAIRLINE, SPACE, TEXT } from "./ui.js";
import { useKept } from "./use-kept.js";

/**
 * What is about this browser rather than about the workspace: who is working in it, whether it
 * reaches the server, and what it wrote that the server has not taken yet.
 */

const Section = ({ title, children }: { readonly title: string; readonly children: ReactNode }) => (
  <section style={{ display: "grid", gap: SPACE.sm, marginBottom: SPACE.xl }}>
    <span style={CAPTION}>{title}</span>
    <div style={{ border: HAIRLINE, borderRadius: 6 }}>{children}</div>
  </section>
);

/** A name on the left and a value on the right. Selectable, because a wrong URL gets pasted. */
const Detail = ({ label, value }: { readonly label: string; readonly value: string }) => (
  <div
    style={{
      alignItems: "baseline",
      borderBottom: HAIRLINE,
      display: "flex",
      gap: SPACE.lg,
      padding: `${String(SPACE.sm)}px ${String(SPACE.md)}px`,
    }}
  >
    <span style={{ ...TEXT.sm, color: COLOR.textDim, flex: 1 }}>{label}</span>
    <span style={{ ...TEXT.sm, color: COLOR.text, overflowWrap: "anywhere", textAlign: "right" }}>
      {value}
    </span>
  </div>
);

const Caption = ({ children }: { readonly children: ReactNode }) => (
  <span style={{ ...TEXT.xs, color: COLOR.textFaint }}>{children}</span>
);

/** The writes only this browser holds, read when the screen opens and when the client's status moves. */
const useUnsent = (state: string): readonly RecordedWrite[] | undefined => {
  const [unsent, setUnsent] = useState<readonly RecordedWrite[]>();
  useEffect(() => {
    let live = true;
    void client.writes.unsent().then((read) => {
      if (live && read.isOk()) setUnsent(read.value);
    });
    return () => {
      live = false;
    };
  }, [state]);
  return unsent;
};

/** Empties this browser of the app, once it is asked again with what that loses. */
const Wipe = ({ unsent }: { readonly unsent: number | undefined }) => {
  const [said, setSaid] = useState<string>();
  const wipe = async (): Promise<void> => {
    const lost =
      unsent === undefined
        ? "What was not sent, if anything, is lost."
        : unsent === 0
          ? "Everything here is on the server."
          : `${unsent.toLocaleString()} change(s) not on the server yet will be lost.`;
    if (!window.confirm(`Wipe this browser? ${lost}`)) return;
    setSaid(await forgetBrowser());
  };
  return (
    <div style={{ display: "grid", gap: SPACE.sm, padding: SPACE.md }}>
      <button
        onClick={() => void wipe()}
        style={{ ...BUTTON, color: COLOR.textDim, justifySelf: "start" }}
        type="button"
      >
        Wipe this browser
      </button>
      <Caption>
        {said ??
          "Removes every copy kept here, of everybody who worked in this browser. For a computer that is not yours."}
      </Caption>
    </div>
  );
};

export function Settings() {
  const { account, role } = useMe();
  const catalog = useCatalog();
  const status = useStatus(client);
  const unsent = useUnsent(status.state);
  const kept = useKept();
  const me = catalog.member.get(account);
  return (
    <>
      <Section title="Account">
        <div
          style={{
            alignItems: "center",
            borderBottom: HAIRLINE,
            display: "flex",
            gap: SPACE.sm,
            padding: SPACE.md,
          }}
        >
          <Avatar size={32} who={me} />
          <span style={{ display: "grid", flex: 1, gap: 1 }}>
            <span style={TEXT.sm}>{me?.name ?? account}</span>
            <Caption>
              {me === undefined ? "not in this workspace yet" : `@${me.handle}`} · {role}
            </Caption>
          </span>
          <Link style={{ ...BUTTON, textDecoration: "none" }} to="/identity">
            Switch user or role
          </Link>
        </div>
        <div style={{ padding: SPACE.md }}>
          <button onClick={leave} style={{ ...BUTTON, color: COLOR.textDim }} type="button">
            Sign out
          </button>
          <div style={{ marginTop: SPACE.sm }}>
            <Caption>
              What was written here and has not been sent stays in this browser until the same
              person comes back.
            </Caption>
          </div>
        </div>
      </Section>

      <Section title="Workspace">
        <div style={{ display: "flex", gap: SPACE.sm, padding: SPACE.md }}>
          <Link style={{ ...BUTTON, textDecoration: "none" }} to="/people">
            People ({catalog.members.length})
          </Link>
          <Link style={{ ...BUTTON, textDecoration: "none" }} to="/">
            Issues
          </Link>
        </div>
      </Section>

      <Section title="Sync">
        <Detail label="State" value={status.message} />
        <Detail
          label="Not on the server yet"
          value={unsent === undefined ? "reading…" : unsent.length.toLocaleString()}
        />
      </Section>

      <Section title="This browser">
        <Detail label="Kept here" value={kept} />
        <Wipe unsent={unsent?.length} />
      </Section>
    </>
  );
}
