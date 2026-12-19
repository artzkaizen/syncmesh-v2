import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

import { isApiCall, memberName, unwrapped } from "./api-call.ts";

/**
 * `api.issues.move(input).id` reads a handle off a call, and a call hands back no handle.
 *
 * A mutation resolves to plain data — `Result<Output, CallError>` at the local commit — so there
 * is nothing on the call expression itself to read: no `id`, no `committed`, no `status`. What
 * became of a write afterwards is the row's (`syncState`) and the ledger's (`$operations`), never
 * the call's. `.then` is reported too, because `await` is the one way a call's answer is read.
 *
 * Without types a query's descriptor looks like any other call, so the one member it is read
 * through — the adapter key `["~mesh"]` — is the exemption, and that is how a read is told apart.
 */
export const noMemberOnMutationCallRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow reading a property off a procedure call expression; a mutation resolves to plain data and hands back no handle.",
		},
		messages: {
			member:
				"This reads `{{name}}` off a procedure call, which hands back no handle. Await the call and read its `Result`; what became of the write afterwards is the row's sync state, not the call's.",
		},
		schema: [],
	},
	createOnce(context) {
		return {
			MemberExpression(node: ESTree.Node) {
				if (node.type !== "MemberExpression") return;
				const name = memberName(node);
				if (name === "~mesh") return;
				if (!isApiCall(unwrapped(node.object))) return;
				context.report({ node, messageId: "member", data: { name: name ?? "[…]" } });
			},
		};
	},
});
