import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

import { isApiCall, unwrapped } from "./api-call.ts";

/**
 * `void api.issues.claimNumber(…)` throws away a `Result` the type system made the caller carry.
 *
 * A write resolves to `Result<Write<T>, WriteError>` and a `.server()` call to
 * `Result<T, CallError>`: a refused input, a rule's refusal or an unreachable server arrives there
 * and nowhere else. `void` is how `no-floating-promises` is
 * told to look away, so it is exactly the spelling a dropped refusal hides behind. Read the
 * answer — `await` it and branch — or hand the promise to something that does.
 */
export const noVoidApiCallRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow `void` on a procedure call, which discards the Result it resolves to unread.",
		},
		messages: {
			voided:
				"This discards a procedure call's Result, so a refusal is never read. Await it and handle the `Err`, or pass the promise to something that reports it.",
		},
		schema: [],
	},
	createOnce(context) {
		return {
			UnaryExpression(node: ESTree.Node) {
				if (node.type !== "UnaryExpression" || node.operator !== "void") return;
				let operand = unwrapped(node.argument);
				// `void (await api.x())` drops the same Result one step later
				if (operand.type === "AwaitExpression") operand = unwrapped(operand.argument);
				if (isApiCall(operand)) context.report({ node, messageId: "voided" });
			},
		};
	},
});
