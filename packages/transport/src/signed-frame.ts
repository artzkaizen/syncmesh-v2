import type { CborValue } from "@syncmesh/wire";

import { Result } from "@syncmesh/result";

import { KIND, malformedFrame } from "./frame-parts.js";

/** The frames that carry one signed thing as it was signed, by their tag. */
const SIGNED = new Map<CborValue | undefined, Signed["kind"]>([
  [KIND.grant, "grant"],
  [KIND.presence, "presence"],
  [KIND.receipt, "receipt"],
  [KIND.refusal, "refusal"],
  [KIND.answer, "answer"],
]);

interface Signed {
  readonly kind: "grant" | "presence" | "receipt" | "refusal" | "answer";
  readonly wire: Uint8Array;
}
interface SignedEvent {
  readonly kind: "event";
  readonly wire: Uint8Array;
  /** The ones before it are still to come. */
  readonly ahead?: true;
}

/** Reads such a frame; nothing where the tag is of another kind. */
export const decodeSigned = (
  tag: CborValue | undefined,
  payload: CborValue | undefined,
  extra: CborValue | undefined,
) => {
  const kind = SIGNED.get(tag);
  if (kind === undefined && tag !== KIND.event) return undefined;
  if (!(payload instanceof Uint8Array)) return malformedFrame("payload is not bytes");
  if (kind !== undefined) return Result.ok({ kind, wire: payload } satisfies Signed);
  const event: SignedEvent = { kind: "event", wire: payload };
  return Result.ok(extra === 1 ? { ...event, ahead: true as const } : event);
};
