import type { Write, WriteStatus } from "syncmesh";
import type { QueryReading } from "syncmesh/react";

import { useMemo, useRef, useState } from "react";
import { useWrite } from "syncmesh/react";

import type { Landing } from "./section.js";
import type { Counted, Filters, IssueRow, Sort } from "./view.js";

import { useCatalog } from "./context.js";
import { Filing } from "./filing.js";
import { FirstLaunch } from "./first-launch.js";
import { Section } from "./section.js";
import { api } from "./sync.js";
import { BUTTON, CAPTION, COLOR, HAIRLINE, SPACE, TEXT } from "./ui.js";
import { useIssueCounts } from "./use-issues.js";
import {
  SORTS,
  SORT_LABEL,
  countText,
  statusCounts,
  moreIn,
  dropBetween,
  groupByStatus,
  isDraggable,
  labelsByIssue,
  shownStatuses,
  sortIssues,
  taggedWith,
  totalCount,
} from "./view.js";

/**
 * The list: one filtered read, grouped into status sections, dragged into order.
 *
 * Search and filter are two different procedures (`issues.search`, `issues.list`) and exactly one
 * of them is live at a time — not because the other is disabled, but because `use-issues.ts`
 * chooses between the two descriptors and passes the one it picked. A descriptor is inert until a
 * hook runs it, so the branch happens on the value rather than around the hook call, which is
 * what keeps this one subscription however the screen is asked.
 *
 * The label filter is applied here rather than in the procedure, because a label is a membership
 * table and filtering by one in SQL would mean a join that re-runs the whole list whenever anyone
 * labelled anything. The attachments are already in the catalog as one small live read; testing a
 * set against them is cheaper than the join and repaints only this component.
 */

function SortBar({
  sort,
  onSort,
  shown,
}: {
  readonly sort: Sort;
  readonly onSort: (next: Sort) => void;
  /** The count read's answer, not the length of the page under it — see `view.ts`'s `Counted`. */
  readonly shown: Counted;
}) {
  return (
    <div
      style={{
        alignItems: "center",
        borderBottom: HAIRLINE,
        display: "flex",
        flex: "none",
        gap: SPACE.xs,
        padding: `${String(SPACE.sm)}px ${String(SPACE.lg)}px`,
      }}
    >
      <span style={{ ...CAPTION, marginRight: "auto" }}>
        {countText(shown)} {shown.kind !== "unknown" && shown.value === 1 ? "issue" : "issues"}
      </span>
      <span style={{ ...CAPTION, color: COLOR.textFaint }}>Sort</span>
      {SORTS.map((option) => (
        <button
          key={option}
          onClick={() => onSort(option)}
          style={{
            ...BUTTON,
            background: sort === option ? COLOR.raised : "transparent",
            borderColor: sort === option ? COLOR.hairlineStrong : COLOR.hairline,
            color: sort === option ? COLOR.text : COLOR.textDim,
          }}
          title={
            option === "manual"
              ? "The workspace's own order — the only sort you can drag"
              : undefined
          }
          type="button"
        >
          {SORT_LABEL[option]}
        </button>
      ))}
    </div>
  );
}

const MOVED = {
  "not-reached": "kept here, not on the server yet",
  waiting: "the server has it and has not decided yet",
  accepted: "on the server",
  refused: "refused",
  corrected: "overruled",
} satisfies Record<WriteStatus["server"], string>;

/** What became of the last drag: what this device wrote, and what the server has said of it since. */
function LastMove({ write }: { readonly write: Write<{ readonly id: string }> | undefined }) {
  const status = useWrite(write);
  if (status === undefined) return null;
  return (
    <div
      style={{
        ...TEXT.xs,
        borderTop: HAIRLINE,
        color: COLOR.textFaint,
        flex: "none",
        padding: `${String(SPACE.sm)}px ${String(SPACE.lg)}px`,
      }}
    >
      last move — {MOVED[status.server]}
      {status.reason === undefined ? "" : ` (${status.reason.message})`}
    </div>
  );
}

export interface ListProps {
  readonly filters: Filters;
  readonly sort: Sort;
  readonly onSort: (next: Sort) => void;
  readonly selectedId: string | undefined;
  readonly onSelect: (id: string) => void;
  /** From `useIssues`, held one level up because the panel is judged against it too. */
  readonly answer: QueryReading<IssueRow>;
  /** Widens every status's window by a step. Held beside the read, in `routes/_shell/route.tsx`. */
  readonly onMore: () => void;
}

export function List(props: ListProps) {
  const { answer, filters, sort, selectedId } = props;
  const catalog = useCatalog();
  /**
   * The drag lives in refs and is only mirrored into state for the insertion line.
   *
   * A drop has to read what the drag picked up, and `dragstart` and `drop` are two events with a
   * render between them at best — and *no* render between them when the gesture is fast or
   * synthetic. A `useState` value read from `commit`'s closure is the value as of the render that
   * installed the handler, so a drag that outran React would compute its neighbours from
   * `undefined` and silently do nothing. Refs are what the DOM's own event sequence deserves; the
   * state beside them exists only so the line under the cursor moves.
   */
  const lifted = useRef<string>(undefined);
  const landed = useRef<Landing>(undefined);
  const [landing, setLanding] = useState<Landing>();
  const [lastMove, setLastMove] = useState<Write<{ readonly id: string }>>();

  const lift = (id: string) => {
    lifted.current = id;
  };
  const over = (where: Landing) => {
    landed.current = where;
    setLanding((held) =>
      held?.status === where.status && held.beforeId === where.beforeId ? held : where,
    );
  };

  const tags = catalog.tags;
  const rows = useMemo(() => {
    const base = answer.data;
    const wanted = filters.labelId === null ? undefined : taggedWith(tags, filters.labelId);
    return sortIssues(wanted === undefined ? base : base.filter((row) => wanted.has(row.id)), sort);
  }, [answer.data, filters.labelId, tags, sort]);
  /**
   * The statuses on screen, the rows under each, and the badge beside each — three separate
   * facts, because they have three different completenesses. `statuses` is what the filters can
   * reach, `groups` is the page this device is drawing, and `counts` is a `GROUP BY` with no
   * `LIMIT`. Only the last one may be rendered as a number.
   */
  const statuses = useMemo(() => shownStatuses(filters), [filters]);
  const groups = useMemo(() => groupByStatus(rows, statuses), [rows, statuses]);
  const tally = useIssueCounts(filters);
  const counts = useMemo(
    // no page-length inference left: the badge is a GROUP BY with no LIMIT and the rows are a
    // window over the same filters, so `atLeast` survives only where there is no count read
    () => statusCounts(statuses, groups, tally.isPending ? undefined : tally.data, false),
    [statuses, groups, tally],
  );
  const chips = useMemo(() => labelsByIssue(tags), [tags]);
  const movable = isDraggable(sort);

  /**
   * One write for the whole gesture. `issues.move` takes the neighbours rather than a rank,
   * reads their ranks on the device, and sets status in the same transaction — so a card dragged
   * across two columns never exists in neither for the length of a fold.
   */
  const commit = async () => {
    const held = lifted.current;
    const where = landed.current;
    lifted.current = undefined;
    landed.current = undefined;
    setLanding(undefined);
    const moved = held === undefined ? undefined : rows.find((row) => row.id === held);
    if (moved !== undefined && where !== undefined) {
      const section = groups.find((group) => group.status === where.status);
      const order = (section?.rows ?? []).map((row) => row.id);
      const input = {
        id: moved.id,
        ...dropBetween(order, moved.id, where.beforeId),
      };
      if (moved.status !== where.status) Object.assign(input, { status: where.status });
      const written = await api.issues.move(input);
      if (written.isOk()) setLastMove(written.value);
    }
  };

  return (
    <section
      style={{ display: "flex", flex: 1, flexDirection: "column", minWidth: 0, overflow: "hidden" }}
    >
      <SortBar onSort={props.onSort} shown={totalCount(counts)} sort={sort} />
      <Filing teamId={filters.teamId} />
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
        {/* the screen's own gate, inside the list: `answered` walks none → local → settled, and
            each step is a different sentence. An empty *local* answer is the first launch —
            this device holds nothing and nobody else has spoken — and is not "nothing matches" */}
        {answer.answered === "none" ? (
          <Notice>
            {answer.error === undefined
              ? "Opening…"
              : `This device could not read the list: ${answer.error.message}`}
          </Notice>
        ) : rows.length === 0 ? (
          answer.answered === "settled" ? (
            <Notice>Nothing matches these filters.</Notice>
          ) : (
            <FirstLaunch />
          )
        ) : (
          groups.map((group) => (
            <Section
              chips={chips}
              count={counts.get(group.status) ?? { kind: "unknown" }}
              group={group}
              more={moreIn(counts.get(group.status) ?? { kind: "unknown" }, group.rows.length)}
              onMore={props.onMore}
              key={group.status}
              landing={landing}
              movable={movable}
              onDrop={commit}
              onLift={lift}
              onOver={over}
              onSelect={props.onSelect}
              selectedId={selectedId}
            />
          ))
        )}
      </div>
      <LastMove write={lastMove} />
    </section>
  );
}

const Notice = ({ children }: { readonly children: string }) => (
  <p style={{ ...TEXT.sm, color: COLOR.textFaint, padding: SPACE.xl, textAlign: "center" }}>
    {children}
  </p>
);
