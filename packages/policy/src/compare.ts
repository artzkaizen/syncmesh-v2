import { FAILED, isList, isNumber, isText, scalarKind, type Worth } from "./value.js";

/** How two texts stand by Unicode code point, which is not the order of JavaScript's own `<`. */
export function compareText(a: string, b: string): number {
  const [left, right] = [a[Symbol.iterator](), b[Symbol.iterator]()];
  for (;;) {
    const [x, y] = [left.next(), right.next()];
    if (x.done === true || y.done === true)
      return (x.done === true ? 0 : 1) - (y.done === true ? 0 : 1);
    const apart = (x.value.codePointAt(0) ?? 0) - (y.value.codePointAt(0) ?? 0);
    if (apart !== 0) return apart;
  }
}

/** Whether a rule holds: yes, no, or `undefined` where it failed, which refuses either way round. */
export type Truth = boolean | undefined;

/** The questions a rule may ask of values. */
export type TestOp =
  | "eq"
  | "ne"
  | "lt"
  | "lte"
  | "gt"
  | "gte"
  | "isNull"
  | "isNotNull"
  | "in"
  | "startsWith"
  | "endsWith"
  | "contains";

const ORDERED = {
  lt: (n) => n < 0,
  lte: (n) => n <= 0,
  gt: (n) => n > 0,
  gte: (n) => n >= 0,
} satisfies Partial<Record<TestOp, (n: number) => boolean>>;

/** Whether two scalars of one kind are equal; `undefined` where either is missing or they differ in kind. */
export const sameWorth = (a: Worth | undefined, b: Worth | undefined): Truth => {
  const kind = scalarKind(a);
  if (kind === undefined || kind === "null" || kind !== scalarKind(b)) return undefined;
  return a === b;
};

/** How two scalars of one orderable kind stand; `undefined` for every other pair. */
export const orderWorth = (a: Worth, b: Worth): number | undefined => {
  if (isNumber(a) && isNumber(b)) return a - b;
  return isText(a) && isText(b) ? compareText(a, b) : undefined;
};

const inList = (value: Worth, list: Worth): Truth => {
  const kind = scalarKind(value);
  if (kind === undefined || kind === "null" || !isList(list)) return undefined;
  return list.some((item) => item === value);
};

const onText = (a: Worth, b: Worth, ask: (text: string, part: string) => boolean): Truth =>
  isText(a) && isText(b) ? ask(a, b) : undefined;

/** One question asked of the worths of its operands. */
export function test(op: TestOp, left: Worth, right: Worth): Truth {
  switch (op) {
    case "eq":
      return sameWorth(left, right);
    case "ne": {
      const same = sameWorth(left, right);
      return same === undefined ? undefined : !same;
    }
    case "isNull":
      return left === FAILED ? undefined : left === null;
    case "isNotNull":
      return left === FAILED ? undefined : left !== null;
    case "in":
      return inList(left, right);
    case "startsWith":
      return onText(left, right, (text, part) => text.startsWith(part));
    case "endsWith":
      return onText(left, right, (text, part) => text.endsWith(part));
    case "contains":
      return onText(left, right, (text, part) => text.includes(part));
    default: {
      const order = orderWorth(left, right);
      return order === undefined ? undefined : ORDERED[op](order);
    }
  }
}
