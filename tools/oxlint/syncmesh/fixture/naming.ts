// Cases for `syncmesh/no-of-for-suffix`. The repository lints nothing under tools/oxlint, so run
// this by hand from this directory and read the output:
//
//   ../../../../node_modules/.bin/oxlint --config .oxlintrc.json naming.ts   # 12 diagnostics
//
// Every name under "should report" must produce one diagnostic, and nothing under
// "should NOT report" may produce any.

import { readFile as readFileOf } from "node:fs";

// ---- should report ----

export function grumbleOf(peer: string): string {
	return peer.slice(0, 8);
}

export const wobbleFor = (scope: string): string => `${scope}.db`;

function localOf(): number {
	const countFor = 1;
	return countFor;
}

const withParam = (peerFor: string): string => peerFor;

const [settledFor] = [0];

interface Ring {
	readonly keyFor: (partition: string) => string | undefined;
	epochOf(partition: string): number;
}

const ring: Ring = { keyFor: () => undefined, epochOf: () => 0 };

const options = { validFor: 60 };

// ---- should NOT report ----

export function peerHint(peer: string): string {
	return peer.slice(0, 8);
}

export function resolvePartition(row: string): string | undefined {
	return row.length > 0 ? row : undefined;
}

// a library's own names are references, never declarations
const at = ["a", "b"].indexOf("b");
const shown = String(at).valueOf();

// English that merely ends in the letters: lowercase, so not a suffix
const before = 1;
const therefore = before;

export { localOf, options, readFileOf, ring, settledFor, shown, therefore, withParam };
