import type { JsonValue } from "@syncmesh/kernel";

import { ABILITIES } from "@syncmesh/kernel";
import { describe, expect, test } from "bun:test";

import type { Operand, PolicyContext, PolicyNode, TestOp } from "../index.js";

import {
  MAX_OPERATORS,
  NO_ROLES,
  all,
  allow,
  any,
  changed,
  evaluate,
  every,
  explain,
  granted,
  is,
  not,
  owner,
  parsePolicyDoc,
  ruleText,
  some,
  storedColumns,
} from "../index.js";
import { row } from "./fixtures.js";

const of = (value: JsonValue): Operand => ({ of: "const", value });
const stored = (column: string): Operand => ({ of: "row", column });
const next = (column: string): Operand => ({ of: "next", column });
const math = (op: "add" | "sub" | "mul" | "div" | "mod", left: Operand, right: Operand) =>
  ({ of: "math", op, left, right }) satisfies Operand;

const asked = (extra: Partial<PolicyContext> = {}): PolicyContext => ({
  grant: { account: "ada", claims: { team: "red" } },
  roles: NO_ROLES,
  ...extra,
});

/** Both ways round, so a failure is told from a no. */
const said = (node: PolicyNode, ctx = asked()) =>
  evaluate(node, ctx) ? "yes" : evaluate(not(node), ctx) ? "no" : "failed";

const ask = (op: TestOp, left: JsonValue, right: JsonValue) => said(is(op, of(left), of(right)));

describe("what a rule says of two values", () => {
  test("a missing value and two kinds are failures, and not() does not undo one", () => {
    expect(ask("eq", "a", "a")).toBe("yes");
    expect(ask("ne", "a", "a")).toBe("no");
    expect(ask("eq", "1", 1)).toBe("failed");
    expect(ask("ne", null, "a")).toBe("failed");
    expect(ask("lt", true, false)).toBe("failed");
    expect(said(is("isNull", of(null)))).toBe("yes");
    expect(said(is("isNotNull", stored("absent")))).toBe("no");
    expect(said(owner("author"), asked({ row: row({}) }))).toBe("failed");
  });

  test("a failure settles nothing beside a part that does", () => {
    const failed = is("eq", of(null), of(1));
    const no = is("eq", of(2), of(1));
    expect([said(any(failed, allow)), said(any(failed, no))]).toEqual(["yes", "failed"]);
    expect([said(all(failed, allow)), said(all(failed, no))]).toEqual(["failed", "no"]);
  });

  test("texts are ordered by code point, not by UTF-16 unit", () => {
    // U+FF5E sorts before U+1F600 by code point and after it by JavaScript's own <
    expect("\u{ff5e}" < "\u{1f600}").toBe(false);
    expect(ask("lt", "\u{ff5e}", "\u{1f600}")).toBe("yes");
    expect([ask("lt", "ab", "abc"), ask("gte", "b", "abc"), ask("lte", "a", "a")]).toEqual([
      "yes",
      "yes",
      "yes",
    ]);
  });

  test("text and lists", () => {
    expect([ask("startsWith", "INV-7", "INV-"), ask("endsWith", "a.pdf", ".png")]).toEqual([
      "yes",
      "no",
    ]);
    expect([ask("contains", "note", "ot"), ask("contains", "note", 1)]).toEqual(["yes", "failed"]);
    expect([ask("in", "a", ["a", "b"]), ask("in", 1, ["1"]), ask("in", "a", "abc")]).toEqual([
      "yes",
      "no",
      "failed",
    ]);
  });
});

describe("values worked out", () => {
  const equals = (left: Operand, right: JsonValue) => said(is("eq", left, of(right)));

  test("arithmetic is exact for whole numbers and fails where it cannot be", () => {
    expect(equals(math("add", of(2), math("mul", of(3), of(4))), 14)).toBe("yes");
    expect(equals(math("div", of(5), of(2)), 2.5)).toBe("yes");
    expect(equals(math("div", of(5), of(0)), 0)).toBe("failed");
    expect(equals(math("mod", of(5), of(0)), 0)).toBe("failed");
    expect(equals(math("add", of(Number.MAX_SAFE_INTEGER), of(1)), 0)).toBe("failed");
    expect(equals(math("add", of("a"), of(1)), 1)).toBe("failed");
  });

  test("length counts code points; size counts items; coalesce takes the first there is", () => {
    expect(equals({ of: "length", text: of("a\u{1f600}") }, 2)).toBe("yes");
    expect(equals({ of: "size", list: of([1, 2, 3]) }, 3)).toBe("yes");
    expect(equals({ of: "coalesce", values: [of(null), of(7), of(8)] }, 7)).toBe("yes");
    expect(equals({ of: "length", text: of(3) }, 1)).toBe("failed");
  });

  test("a column as stored, a column as written, and when", () => {
    const ctx = asked({ row: row({ n: 1, m: 5 }), patch: row({ n: 2 }), at: 90 });
    expect(said(is("eq", stored("n"), of(1)), ctx)).toBe("yes");
    expect(said(is("eq", next("n"), of(2)), ctx)).toBe("yes");
    expect(said(is("eq", next("m"), of(5)), ctx)).toBe("yes");
    expect(said(is("lte", { of: "at" }, of(100)), ctx)).toBe("yes");
    expect(said(is("lte", { of: "at" }, of(100)))).toBe("failed");
    // a column the write empties is missing, whatever was stored
    expect(
      said(is("isNull", next("n")), asked({ row: row({ n: 1 }), patch: row({ n: null }) })),
    ).toBe("yes");
  });

  test("some and every, one inside the other", () => {
    const item = (depth: number): Operand => ({ of: "item", depth });
    const positive = is("gt", item(0), of(0));
    expect([said(some(of([-1, 2]), positive)), said(every(of([-1, 2]), positive))]).toEqual([
      "yes",
      "no",
    ]);
    expect([said(some(of([]), positive)), said(every(of([]), positive))]).toEqual(["no", "yes"]);
    const both = some(of([[1], [2, 3]]), some(item(0), is("eq", item(1), of(3))));
    expect(said(both)).toBe("yes");
    expect(said(every(of("abc"), positive))).toBe("failed");
  });
});

describe("the write, and abilities", () => {
  test("changed is about values: writing the same one again changes nothing", () => {
    const ctx = asked({ row: row({ n: 1, tags: { a: 1, b: 2 } }), patch: row({ n: 1 }) });
    expect(said(changed(["n"]), ctx)).toBe("no");
    expect(said(changed(["n"]), asked({ row: row({ n: 1 }), patch: row({ n: 2 }) }))).toBe("yes");
    const reordered = asked({ row: row({ t: { a: 1, b: 2 } }), patch: row({ t: { b: 2, a: 1 } }) });
    expect(said(changed(["t"]), reordered)).toBe("no");
  });

  test("an ability is held or it is not", () => {
    const claims = { [ABILITIES]: ["notes.delete"] };
    const as = asked({ grant: { account: "ada", claims } });
    expect(said(granted("notes.delete"), as)).toBe("yes");
    expect(said(granted("notes.update"), as)).toBe("no");
    expect(said(granted("notes.delete"))).toBe("no");
  });
});

describe("a rule as data", () => {
  const rule = all(
    is("eq", stored("total"), math("add", stored("net"), next("tax"))),
    some({ of: "user", name: "teams" }, is("eq", { of: "item", depth: 0 }, stored("team"))),
    not(changed(["total"])),
    granted("invoices.approve"),
    is("isNull", { of: "coalesce", values: [stored("a"), of("x")] }),
  );

  test("survives JSON, and is written in the words of an allow block", () => {
    const doc = { invoices: { $default: rule } };
    expect(parsePolicyDoc(JSON.parse(JSON.stringify(doc))).unwrap()).toEqual(doc);
    expect(ruleText(rule)).toBe(
      'all(eq(row.total, add(row.net, next.tax)), some(user.teams, (item) => eq(item, row.team)), not(changed(row.total)), the ability invoices.approve, isNull(coalesce(row.a, "x")))',
    );
  });

  test("a value or a question no build knows is refused, and so is a rule too large to judge", () => {
    const refused = (node: JsonValue) => parsePolicyDoc({ t: { $default: node } }).isErr();
    expect(refused({ kind: "is", op: "matches", left: of("a"), right: of("b") })).toBe(true);
    expect(refused({ kind: "is", op: "eq", left: { of: "now" }, right: of(1) })).toBe(true);
    expect(refused({ kind: "is", op: "eq", left: of("a") })).toBe(true);
    const wide = any(...Array.from({ length: MAX_OPERATORS }, () => allow));
    expect(refused(JSON.parse(JSON.stringify(wide)))).toBe(true);
  });

  test("says which stored columns it rested on, and which part refused", () => {
    expect(storedColumns(is("eq", stored("a"), next("b")), row({ b: 1 }))).toEqual(["a"]);
    expect(storedColumns(is("eq", stored("a"), next("b")), undefined)).toEqual(["a", "b"]);
    const refusal = explain(all(allow, is("gte", stored("net"), of(0))), asked());
    expect(refusal.allowed).toBe(false);
    expect(refusal.because.map((step) => ruleText(step.node))).toEqual(["gte(row.net, 0)"]);
  });
});
