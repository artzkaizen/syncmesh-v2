import type { ESTree } from "@oxlint/plugins";

/**
 * Whether a node is a call on an app's procedure api — syntactically, because a JS plugin gets no
 * type information (see the README's `no-floating-result` section).
 *
 * The heuristic: a call whose callee is a member chain (`a.b.c(…)`, at least one step) rooted at
 *
 * - an identifier named `api` — `api.issues.move(…)`, `const { api } = mesh`;
 * - a member named `api` — `client.api.notes.add(…)`, `server.api.numbering.assign(…)`;
 * - a call to `useApi()` — `useApi().issues.move(…)`.
 *
 * A chain that steps through a `$` or `~` member is framework or adapter surface
 * (`api.$operations.get(id)`, `call["~mesh"].live()`), not a procedure, and is not one; nor is a
 * `.can(…)` rehearsal, which is inert until it is awaited or handed to `useCan`. The client's own
 * members (`client.writes.get(id)`, `client.active.set(…)`) are not rooted at `api`, so they are
 * not procedure calls either. A client bound under another name (`client.books.add(…)`) is out of
 * reach; that is the price of reading names instead of types, and the reason the three rules that
 * use this are narrow.
 */
export function isApiCall(node: ESTree.Node): node is ESTree.CallExpression {
	if (node.type !== "CallExpression") return false;
	if (node.callee.type === "MemberExpression" && memberName(node.callee) === "can") return false;
	let current: ESTree.Node = node.callee;
	let steps = 0;
	while (current.type === "MemberExpression") {
		const name = memberName(current);
		if (name === undefined || name.startsWith("$") || name.startsWith("~")) return false;
		steps += 1;
		const object: ESTree.Node = current.object;
		if (object.type === "MemberExpression" && memberName(object) === "api") return true;
		current = object;
	}
	if (steps === 0) return false;
	if (current.type === "Identifier") return current.name === "api";
	return (
		current.type === "CallExpression" &&
		current.callee.type === "Identifier" &&
		current.callee.name === "useApi"
	);
}

/** `b` in `a.b` and in `a["b"]`; `undefined` for a computed key that is not a string. */
export function memberName(node: ESTree.MemberExpression): string | undefined {
	const { property } = node;
	if (!node.computed && property.type === "Identifier") return property.name;
	if (node.computed && property.type === "Literal" && typeof property.value === "string")
		return property.value;
	return undefined;
}

/** The expression under the wrappers that pass a value along unchanged. `await` is not one. */
export function unwrapped(node: ESTree.Node): ESTree.Node {
	let current = node;
	while (
		current.type === "ParenthesizedExpression" ||
		current.type === "TSAsExpression" ||
		current.type === "TSSatisfiesExpression" ||
		current.type === "TSNonNullExpression" ||
		current.type === "ChainExpression"
	)
		current = current.expression;
	return current;
}
