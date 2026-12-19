import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

/**
 * A camelCase value name with an Of/For suffix: `hintOf`, `storeNameFor`. Lowercase English
 * (`before`) never matches, and neither does a type (`TablesOf<C>`), which starts uppercase.
 */
const SUFFIX = /^[a-z][A-Za-z0-9]*(Of|For)$/;

/** The parent link oxlint sets on every node; absent from the public node types. */
interface Linked {
  readonly type: string;
  readonly parent?: Linked | null;
  readonly [key: string]: unknown;
}

/**
 * Whether `node`, an identifier, *names* something here rather than refers to it: a binding
 * (const, let, function, parameter, destructured local, import alias), an interface or type
 * member, a class member, or an object literal's key — an option key, a returned member.
 *
 * A reference (`a.indexOf(b)`, `expect(x).toBeInstanceOf(Y)`) is never a declaration, so a
 * library's own names pass untouched; only a name this file chose is held to the rule.
 */
function declares(node: Linked): boolean {
  const parent = node.parent;
  if (parent === undefined || parent === null) return false;
  switch (parent.type) {
    case "VariableDeclarator":
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ClassDeclaration":
    case "TSEnumMember":
      return parent["id"] === node || isParameter(parent, node);
    case "ArrowFunctionExpression":
      return isParameter(parent, node);
    case "AssignmentPattern":
      return parent["left"] === node;
    case "ArrayPattern":
    case "RestElement":
    case "TSParameterProperty":
      return true;
    case "ImportSpecifier":
    case "ImportDefaultSpecifier":
    case "ImportNamespaceSpecifier":
      return parent["local"] === node;
    case "Property":
      // a destructured binding names its value; an object literal names its key
      return parent.parent?.type === "ObjectPattern"
        ? parent["value"] === node
        : parent["key"] === node && parent["computed"] !== true;
    case "TSPropertySignature":
    case "TSMethodSignature":
    case "PropertyDefinition":
    case "MethodDefinition":
    case "TSAbstractPropertyDefinition":
    case "TSAbstractMethodDefinition":
      return parent["key"] === node && parent["computed"] !== true;
    default:
      return false;
  }
}

/** Whether `node` is one of `fn`'s parameters, as written. */
function isParameter(fn: Linked, node: Linked): boolean {
  const params = fn["params"];
  return Array.isArray(params) && params.includes(node);
}

export const noOfForSuffixRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow *Of/*For names on anything this code declares; name by product (.agents/skills/naming/SKILL.md).",
    },
    messages: {
      suffixed:
        "`{{name}}` uses an Of/For suffix. Name by product, not by source — see .agents/skills/naming/SKILL.md (methods for views, verbs for logic, noun-first for pure projections).",
    },
    schema: [],
  },
  createOnce(context) {
    return {
      Identifier(node: ESTree.Node) {
        if (node.type !== "Identifier" || !SUFFIX.test(node.name)) return;
        // SAFETY: oxlint links every node to its parent at run time; the public types omit it
        if (declares(node as unknown as Linked))
          context.report({ node, messageId: "suffixed", data: { name: node.name } });
      },
    };
  },
});
