// Cases for `syncmesh/no-of-for-suffix`. The repository lints nothing under tools/oxlint, so run
// this by hand from this directory and read the output:
//
//   ../../../../node_modules/.bin/oxlint --config .oxlintrc.json naming.ts
//
// Expect nine diagnostics, including a formerly allowed name, a re-export and a default export.

export function grumbleOf(peer: string): string {
	return peer.slice(0, 8);
}

export const wobbleFor = (scope: string): string => `${scope}.db`;

export function peerHint(peer: string): string {
	return peer.slice(0, 8);
}

export function resolvePartition(row: string): string | undefined {
	return row.length > 0 ? row : undefined;
}

// A library's own names are references, and lowercase English is not a suffix.
const at = ["a", "b"].indexOf("b");
export const shown = String(at).valueOf();
const before = 1;
export const therefore = before;

// Three diagnostics for callable members. The duration and action ID are data.
export interface Registry {
  readonly wireFor: (device: string) => Uint8Array | undefined;
  grantOf(device: string): string | undefined;
  readonly roleFor: ((peer: string) => string) | null;
  readonly validFor: number;
  readonly undoOf?: string;
  readonly get: (device: string) => string | undefined;
}

// One diagnostic for a method on an exported object type.
export type Lookup = { findFor(id: string): string };

// Neither an existing API name nor another export style bypasses the rule.
export const hintOf = peerHint;
export { peerHint as hintFor };
export default function addressOf(peer: string) {
  return peer;
}
