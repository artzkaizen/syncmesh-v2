import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

import { isApiCall, memberName, unwrapped } from "./api-call.ts";

/**
 * `api.notes.add(input).status` reads a member off a call, and a call hands back a promise.
 *
 * A write resolves to `Result<Write<T>, WriteError>` once this device has committed it, so there is
 * nothing on the call expression itself to read: no `id`, no `committed`, no `status`. What became
 * of a write is on the write the call resolves to (`status()`, `subscribe`, `accepted`), and that
 * exists only after `await`. `.then` is reported too, because `await` is the one way a call's
 * answer is read.
 *
 * Without types a read or a rehearsal looks like any other call, so the one member either is read
 * through, the adapter key `["~mesh"]`, is the exemption.
 */
export const noMemberOnMutationCallRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow reading a property off a procedure call expression; a write resolves to the write, and only `await` reads it.",
		},
		messages: {
			member:
				"This reads `{{name}}` off a procedure call, which hands back a promise and no handle. Await the call and read its `Result`; what became of a write is on the write it resolves to (`status()`, `subscribe`, `accepted`).",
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
