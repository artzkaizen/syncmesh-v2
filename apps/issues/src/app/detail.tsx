import { useCan, useQuery } from "syncmesh/react";

import type { IssueRow, Panel } from "./view.js";

import { ISSUE_STATUS, PRIORITY_NAME } from "../domain.js";
import { Avatar, Identifier, LabelChip, Section, StatusMark } from "./atoms.js";
import { useCatalog, useShownRows } from "./context.js";
import { useDeleted } from "./deleted.js";
import { say } from "./say.js";
import { SyncBadge } from "./sync-badge.js";
import { api } from "./sync.js";
import { Thread } from "./thread.js";
import {
  BUTTON,
  CAPTION,
  COLOR,
  DETAIL_WIDTH,
  HAIRLINE,
  RADIUS,
  SPACE,
  TEXT,
  ago,
  statusStyle,
} from "./ui.js";
import { issuePanel } from "./view.js";

/**
 * Everything you can change about one issue. Each control is one procedure call and waits for
 * nothing: the write lands on this device's copy, and the row under the panel is read again.
 */

function StatusPicker({ row }: { readonly row: IssueRow }) {
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: SPACE.xs }}>
      {ISSUE_STATUS.map((status) => (
        <button
          key={status}
          onClick={() => say(api.issues.setStatus({ id: row.id, status }))}
          style={{
            ...BUTTON,
            alignItems: "center",
            background: row.status === status ? COLOR.raised : "transparent",
            color: row.status === status ? COLOR.text : COLOR.textDim,
            display: "inline-flex",
            gap: SPACE.xs,
          }}
          type="button"
        >
          <StatusMark status={status} />
          {statusStyle(status).label}
        </button>
      ))}
    </div>
  );
}

/**
 * Assignment, and the one control on this panel that is not a button.
 *
 * It hands the keyboard back the moment it commits, which reads like a flourish and is not. A
 * `<select>` that still holds focus with its list shut is a live control: the browser answers a
 * plain letter key with typeahead, moves the selection and fires `change`, with no list on screen
 * to say so. Everywhere else on the web that is harmless, because the form has a submit button
 * between the stray keystroke and the record. Here `change` *is* the write — it is logged,
 * attributed and synced before the finger is off the key — so a picker left focused after a
 * mouse pick turns the next letter typed anywhere on the page into an assignment nobody made.
 * Three of them were traced to exactly this. Blurring costs a keyboard user their place in the
 * panel, which is the lesser harm of the two by some distance.
 */
function AssigneePicker({ row }: { readonly row: IssueRow }) {
  const catalog = useCatalog();
  return (
    <div style={{ alignItems: "center", display: "flex", gap: SPACE.sm }}>
      <Avatar who={row.assigneeId === null ? undefined : catalog.member.get(row.assigneeId)} />
      <select
        onChange={(event) => {
          const assigned = say(
            api.issues.assign({
              id: row.id,
              assigneeId: event.target.value === "" ? null : event.target.value,
            }),
          );
          event.target.blur();
          return assigned;
        }}
        style={{ ...BUTTON, color: COLOR.text }}
        value={row.assigneeId ?? ""}
      >
        <option value="">Unassigned</option>
        {catalog.members.map((who) => (
          <option key={who.id} value={who.id}>
            {who.name}
          </option>
        ))}
      </select>
    </div>
  );
}

function PriorityPicker({ row }: { readonly row: IssueRow }) {
  return (
    <div style={{ display: "flex", gap: SPACE.xs }}>
      {PRIORITY_NAME.map((name, level) => (
        <button
          key={name}
          onClick={() =>
            say(
              api.issues.edit({
                id: row.id,
                priority: level,
              }),
            )
          }
          style={{
            ...BUTTON,
            background: row.priority === level ? COLOR.raised : "transparent",
            color: row.priority === level ? COLOR.text : COLOR.textDim,
          }}
          type="button"
        >
          {name}
        </button>
      ))}
    </div>
  );
}

/** Attach and detach, as a row of every label with the attached ones lit. Both are one row written. */
function LabelPicker({ row }: { readonly row: IssueRow }) {
  const catalog = useCatalog();
  const attached = new Set(
    catalog.tags.filter((tag) => tag.issueId === row.id).map((tag) => tag.labelId),
  );
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: SPACE.xs }}>
      {catalog.labels.map((label) => (
        <button
          key={label.id}
          onClick={() => {
            const input = {
              issueId: row.id,
              labelId: label.id,
            };
            return say(
              attached.has(label.id)
                ? api.issueLabels.detach(input)
                : api.issueLabels.attach(input),
            );
          }}
          style={{
            ...BUTTON,
            border: "none",
            opacity: attached.has(label.id) ? 1 : 0.35,
            padding: 0,
          }}
          type="button"
        >
          <LabelChip of={label} />
        </button>
      ))}
    </div>
  );
}

/**
 * The panel before it has an issue to draw, which is five different sentences and not one.
 *
 * Only `missing` is a claim about this device's storage, and it is the only one that needs every
 * source to have answered first. Three of the rest are a read still running, a read that fell
 * over, and a mesh this device has not finished hearing from — each of them a reason not to know,
 * and none of them a reason to say no.
 *
 * `deleted` is the odd one out: it is the only sentence here that reports something this device
 * *knows*, rather than something it has failed to find. See `view.ts`'s `Panel`, and `useDeleted`
 * for where the fact comes from.
 */
const SAID = {
  "catching-up": "Not on this device yet — still being received.",
  deleted: "That issue was deleted.",
  missing: "That issue is not on this device.",
  waiting: "Opening\u2026",
} satisfies Record<Exclude<Panel, { kind: "open" | "unreadable" }>["kind"], string>;

function Blank({ panel }: { readonly panel: Exclude<Panel, { kind: "open" }> }) {
  return (
    <aside style={{ borderLeft: HAIRLINE, flex: "none", padding: SPACE.lg, width: DETAIL_WIDTH }}>
      <p style={{ ...TEXT.sm, color: COLOR.textFaint }}>
        {panel.kind === "unreadable"
          ? `This device could not read that issue: ${panel.reason}`
          : SAID[panel.kind]}
      </p>
    </aside>
  );
}

/**
 * Mounted once per issue, so switching issues replaces the panel. Were it updated in place, the
 * `<select>` the last issue was assigned with would stay the focused element under the next one, and
 * it writes on `change`.
 *
 * It opens on the row the list already has, and its own read adds what the list does not carry: what
 * became of the last write to it.
 */
export function Detail({ id, onClose }: { readonly id: string; readonly onClose: () => void }) {
  const catalog = useCatalog();
  const found = useQuery(api.issues.get({ id }));
  const panel = issuePanel(id, found, useShownRows(), useDeleted(id, found.data));

  /**
   * Both gates rehearse the write they guard: the handler runs against this copy, the rules judge
   * what it staged, and it is rolled back. So this panel keeps no second copy of a rule.
   */
  const mayDelete = useCan(api.issues.remove.can({ id }));
  const mayEdit = useCan(api.issues.edit.can({ id }));

  if (panel.kind !== "open") return <Blank panel={panel} />;

  const { row } = panel;
  const team = catalog.team.get(row.teamId);
  return (
    <aside
      style={{
        borderLeft: HAIRLINE,
        display: "flex",
        flex: "none",
        flexDirection: "column",
        overflowY: "auto",
        width: DETAIL_WIDTH,
      }}
    >
      <div style={{ display: "grid", gap: SPACE.lg, padding: SPACE.lg }}>
        <div style={{ alignItems: "center", display: "flex", gap: SPACE.sm }}>
          <Identifier number={row.number} teamKey={team?.key ?? "???"} />
          <SyncBadge sync={panel.sync} />
          <span style={{ ...TEXT.xs, color: COLOR.textFaint, marginLeft: "auto" }}>
            {row.views} views · updated {ago(row.updatedAt)}
          </span>
          <button onClick={onClose} style={BUTTON} type="button">
            Close
          </button>
        </div>

        <h1 style={{ ...TEXT.md, color: COLOR.text, fontSize: 17, fontWeight: 500, margin: 0 }}>
          {row.title}
        </h1>
        <p style={{ ...TEXT.sm, color: COLOR.textDim, margin: 0, whiteSpace: "pre-wrap" }}>
          {row.description}
        </p>

        {mayEdit ? (
          <>
            <Section title="Status">
              <StatusPicker row={row} />
            </Section>
            <Section title="Assignee">
              <AssigneePicker row={row} />
            </Section>
            <Section title="Priority">
              <PriorityPicker row={row} />
            </Section>
            <Section title="Labels">
              <LabelPicker row={row} />
            </Section>
          </>
        ) : (
          <span style={CAPTION}>Read-only: this device holds no grant that may edit issues.</span>
        )}

        <button
          disabled={!mayDelete}
          onClick={() => {
            onClose();
            return say(api.issues.remove({ id: row.id }));
          }}
          style={{
            ...BUTTON,
            borderRadius: RADIUS.sm,
            color: mayDelete ? COLOR.text : COLOR.textFaint,
            cursor: mayDelete ? "pointer" : "not-allowed",
            justifySelf: "start",
          }}
          title={
            mayDelete
              ? "Deleting an issue is an admin's"
              : "The manifest refuses this to the grant this device holds"
          }
          type="button"
        >
          Delete
        </button>
      </div>
      <Thread issueId={row.id} />
    </aside>
  );
}
