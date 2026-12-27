/**
 * The inline Markdown a block's `md` holds, as segments the editor draws.
 *
 * Live-preview shaped: the segments cover the source **exactly** (their texts join back to `md`,
 * `from`/`to` are UTF-16 offsets into it), and the delimiters are segments of their own marked
 * `syntax`, so a view can dim or hide them while every caret offset stays an offset into `md`.
 *
 * Supported: `**bold**`, `*italic*` / `_italic_`, `~~strike~~`, `==highlight==`, `` `code` ``,
 * `[label](url)`, `[[Page]]` / `[[Page#block|alias]]`, and record ids (`DOC-7`, `TCK-201`,
 * `DOC-7#12@3` for a block) — the ids the graph's text linker reads.
 */

export type Mark = "bold" | "italic" | "strike" | "highlight" | "code";

export interface Segment {
  readonly text: string;
  readonly from: number;
  readonly to: number;
  /** A delimiter (`**`, `[[`, `](url)`), not content. */
  readonly syntax: boolean;
  readonly marks: readonly Mark[];
  readonly link?: string;
  readonly record?: { readonly id: string; readonly block?: string };
  readonly page?: { readonly target: string; readonly block?: string; readonly alias?: string };
}

/**
 * A record id as stored text holds it: a prefix of 2–5 capitals, a dash, 6–16 Crockford base32 characters (the full id
 * is 16, made on the device; a short form is its unique start), and an optional `#block` anchor. Ids are never counted
 * by a server, so a number (`TCK-201`) is not an id. Typed ids in other cases and with O/I/L for 0/1 are converted to
 * this form by the editor when they are typed, so the stored text only ever holds this.
 */
export const RECORD_ID = /[A-Z]{2,5}-[0-9A-HJKMNP-TV-Z]{6,16}(?:#[A-Za-z0-9@_-]+)?/y;

const DELIMITERS: readonly (readonly [string, Mark])[] = [
  ["**", "bold"],
  ["~~", "strike"],
  ["==", "highlight"],
  ["*", "italic"],
  ["_", "italic"],
];

const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);

type Extra = Pick<Segment, "link">;

/** One scan over `md`: where segments go, and the recursion into a delimited run. */
interface Scan {
  readonly md: string;
  readonly push: (
    from: number,
    to: number,
    syntax: boolean,
    marks: readonly Mark[],
    extra?: Partial<Segment>,
  ) => void;
  readonly parse: (from: number, end: number, marks: readonly Mark[], extra: Extra) => void;
}

/** Where a construct may start: `at`, inside `[at, end)`, under `marks`; `flush` ends the plain text before it. */
interface Span {
  readonly at: number;
  readonly end: number;
  readonly marks: readonly Mark[];
  readonly extra: Extra;
  readonly flush: () => void;
}

/** A construct at `span.at`: where scanning resumes after it, or `undefined` when none starts there. */
type Construct = (scan: Scan, span: Span) => number | undefined;

/** Finds a closing delimiter for one opened before `from`, within `[from, end)`. */
const closing = (md: string, delim: string, from: number, end: number): number => {
  for (let i = from; i <= end - delim.length; i++) {
    if (md[i] === "`") {
      const close = md.indexOf("`", i + 1);
      if (close >= 0 && close < end) i = close;
      continue;
    }
    if (!md.startsWith(delim, i) || isSpace(md[i - 1])) continue;
    // `*` must not be the start of `**`, `_` must end a word
    if (delim === "*" && (md[i + 1] === "*" || md[i - 1] === "*")) continue;
    if (delim === "_" && isWord(md[i + 1])) continue;
    return i;
  }
  return -1;
};

/** `` `code` ``: literal inside. */
const codeSpan: Construct = ({ md, push }, { at, end, marks, extra, flush }) => {
  if (md[at] !== "`") return undefined;
  const close = md.indexOf("`", at + 1);
  if (close <= at + 1 || close >= end) return undefined;
  flush();
  push(at, at + 1, true, marks, extra);
  push(at + 1, close, false, [...marks, "code"], extra);
  push(close, close + 1, true, marks, extra);
  return close + 1;
};

/** `[[Page#block|alias]]`. */
const pageLink: Construct = ({ md, push }, { at, end, marks, extra, flush }) => {
  if (!md.startsWith("[[", at)) return undefined;
  const close = md.indexOf("]]", at + 2);
  if (close <= at + 2 || close > end - 2) return undefined;
  const [targetPart = "", alias] = md.slice(at + 2, close).split("|", 2);
  const [target = "", block] = targetPart.split("#", 2);
  flush();
  push(at, at + 2, true, marks, extra);
  push(at + 2, close, false, marks, {
    ...extra,
    page: {
      target,
      ...(block !== undefined && { block }),
      ...(alias !== undefined && { alias }),
    },
  });
  push(close, close + 2, true, marks, extra);
  return close + 2;
};

/** `[label](url)`. */
const urlLink: Construct = ({ md, push, parse }, { at, end, marks, flush }) => {
  if (md[at] !== "[") return undefined;
  const mid = md.indexOf("](", at + 1);
  const close = mid < 0 ? -1 : md.indexOf(")", mid + 2);
  if (mid <= at + 1 || close <= mid || close >= end || md.slice(at + 1, mid).includes("\n"))
    return undefined;
  const link = md.slice(mid + 2, close);
  flush();
  push(at, at + 1, true, marks, { link });
  parse(at + 1, mid, marks, { link });
  push(mid, close + 1, true, marks, { link });
  return close + 1;
};

/** `**bold**`, `*italic*`, `_italic_`, `~~strike~~`, `==highlight==`. */
const emphasis: Construct = ({ md, push, parse }, { at, end, marks, extra, flush }) => {
  const opened = DELIMITERS.find(([delim]) => md.startsWith(delim, at));
  if (opened === undefined) return undefined;
  const [delim, mark] = opened;
  if (marks.includes(mark) && mark !== "italic") return undefined;
  if (isSpace(md[at + delim.length])) return undefined;
  if (delim === "_" && isWord(md[at - 1])) return undefined;
  const close = closing(md, delim, at + delim.length + 1, end);
  if (close < 0) return undefined;
  flush();
  push(at, at + delim.length, true, marks, extra);
  parse(at + delim.length, close, [...marks, mark], extra);
  push(close, close + delim.length, true, marks, extra);
  return close + delim.length;
};

/** A record id (`DOC-7`, `DOC-7#12@3`), standing as a word of its own. */
const recordId: Construct = ({ md, push }, { at, end, marks, extra, flush }) => {
  const c = md[at];
  if (c === undefined || c < "A" || c > "Z" || isWord(md[at - 1])) return undefined;
  RECORD_ID.lastIndex = at;
  const m = RECORD_ID.exec(md);
  if (m === null || at + m[0].length > end || isWord(md[at + m[0].length])) return undefined;
  const [id = "", block] = m[0].split("#", 2);
  flush();
  push(at, at + m[0].length, false, marks, {
    ...extra,
    record: { id, ...(block !== undefined && { block }) },
  });
  return at + m[0].length;
};

/** In the order they are tried at each offset: the first that starts there wins. */
const CONSTRUCTS: readonly Construct[] = [codeSpan, pageLink, urlLink, emphasis, recordId];

/** Whether `last` and a plain run with `marks` and `extra` draw alike, so the run joins it. */
const joins = (last: Segment, from: number, marks: readonly Mark[], extra: Partial<Segment>) =>
  !last.syntax &&
  last.to === from &&
  last.record === undefined &&
  last.page === undefined &&
  extra.record === undefined &&
  extra.page === undefined &&
  last.link === extra.link &&
  last.marks.join() === marks.join();

export function inline(md: string): Segment[] {
  const out: Segment[] = [];
  const push: Scan["push"] = (from, to, syntax, marks, extra = {}) => {
    if (to <= from) return;
    const last = out.at(-1);
    // adjacent plain text with the same marks joins into one segment
    if (!syntax && last !== undefined && joins(last, from, marks, extra)) {
      out[out.length - 1] = { ...last, text: md.slice(last.from, to), to };
      return;
    }
    out.push({ text: md.slice(from, to), from, to, syntax, marks, ...extra });
  };

  const parse: Scan["parse"] = (from, end, marks, extra) => {
    let i = from;
    let text = from;
    while (i < end) {
      const at = i;
      const span = { at, end, marks, extra, flush: () => push(text, at, false, marks, extra) };
      let next: number | undefined;
      for (const construct of CONSTRUCTS) {
        next = construct(scan, span);
        if (next !== undefined) break;
      }
      if (next === undefined) {
        i += 1;
        continue;
      }
      i = next;
      text = i;
    }
    push(text, end, false, marks, extra);
  };
  const scan = { md, push, parse };

  parse(0, md.length, [], {});
  return out;
}
