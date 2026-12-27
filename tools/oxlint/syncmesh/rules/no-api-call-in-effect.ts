import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

import { isApiCall, memberName } from "./api-call.ts";

/**
 * A procedure call inside an effect is a write — or a network call — that a render caused.
 *
 * `useEffect(() => { void api.issues.claimNumber(…) })` asked an authority for a number every time
 * a panel mounted; `useEffect(() => { api.issues.view(…) })` signed, replicated and kept forever an
 * event per navigation. Both read as "on open", and both were "on render", because that is when an
 * effect runs. A write belongs to the event that means it (a click, a submit), and an authority's
 * duty to the authority reacting to what it folds — never to a component noticing it is on screen.
 *
 * Any api call anywhere inside the callback is reported, nested functions included: a subscription
 * set up in an effect whose listener writes is still a write the mount arranged. Which calls are
 * api calls is `isApiCall`'s heuristic.
 */

const EFFECTS = new Set(["useEffect", "useLayoutEffect", "useInsertionEffect"]);

/** `useEffect(…)` or `React.useEffect(…)`. */
function isEffect(node: ESTree.CallExpression): boolean {
	const { callee } = node;
	if (callee.type === "Identifier") return EFFECTS.has(callee.name);
	if (callee.type !== "MemberExpression") return false;
	const name = memberName(callee);
	return name !== undefined && EFFECTS.has(name);
}

/** Every node under `root`, depth first; `parent` is skipped so the walk stays in the subtree. */
function* descendants(root: ESTree.Node): Generator<ESTree.Node> {
	const stack: unknown[] = [root];
	while (stack.length > 0) {
		const node = stack.pop();
		if (node === null || typeof node !== "object") continue;
		if (Array.isArray(node)) {
			stack.push(...node);
			continue;
		}
		if (!("type" in node)) continue;
		yield node as ESTree.Node;
		for (const [key, value] of Object.entries(node))
			if (key !== "parent" && value !== null && typeof value === "object") stack.push(value);
	}
}

export const noApiCallInEffectRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow procedure calls inside useEffect/useLayoutEffect/useInsertionEffect callbacks, which make a render cause a write or a network call.",
		},
		messages: {
			inEffect:
				"This calls a procedure from an effect, so a render causes the write. Call it from the event that means it (a click, a submit), or — for an authority's duty — from a watchdog on the authority reacting to what it folds.",
		},
		schema: [],
	},
	createOnce(context) {
		return {
			CallExpression(node: ESTree.Node) {
				if (node.type !== "CallExpression" || !isEffect(node)) return;
				const [callback] = node.arguments;
				if (callback === undefined) return;
				for (const inner of descendants(callback))
					if (isApiCall(inner)) context.report({ node: inner, messageId: "inEffect" });
			},
		};
	},
});
