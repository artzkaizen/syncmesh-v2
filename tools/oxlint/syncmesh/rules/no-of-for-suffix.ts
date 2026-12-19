import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

/** Match camelCase suffixes without matching ordinary words such as "before". */
const SUFFIX = /(?:Of|For)$/;

export const noOfForSuffixRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Name exported helpers by product, including test fixtures and re-exports.",
    },
    messages: {
      suffixed:
        "Name the exported helper by its product. Use a collection method, a verb or a noun without an Of/For suffix. See .agents/skills/naming/SKILL.md.",
    },
    schema: [],
  },
  createOnce(context) {
    const check = (node: ESTree.Node) => {
      const name = "name" in node ? node.name : node.type === "Literal" ? node.value : undefined;
      if (typeof name === "string" && SUFFIX.test(name)) {
        context.report({ node, messageId: "suffixed" });
      }
    };
    const checkMembers = (members: readonly ESTree.TSSignature[]) => {
      for (const member of members) {
        if (member.type !== "TSMethodSignature" && member.type !== "TSPropertySignature") continue;
        if (member.computed && member.key.type !== "Literal") continue;
        // Durations and event references such as validFor and undoOf are data.
        if (member.type === "TSPropertySignature" && !callable(member.typeAnnotation?.typeAnnotation))
          continue;
        check(member.key);
      }
    };
    return {
      ExportNamedDeclaration(node: ESTree.Node) {
        if (node.type !== "ExportNamedDeclaration") return;
        const decl = node.declaration;
        if (decl?.type === "TSInterfaceDeclaration") checkMembers(decl.body.body);
        if (decl?.type === "TSTypeAliasDeclaration" && decl.typeAnnotation.type === "TSTypeLiteral")
          checkMembers(decl.typeAnnotation.members);
        if (node.exportKind === "type") return;
        if (decl?.type === "FunctionDeclaration" && decl.id) check(decl.id);
        if (decl?.type === "VariableDeclaration") {
          for (const { id } of decl.declarations) check(id);
        }
        for (const specifier of node.specifiers) {
          if (specifier.exportKind !== "type") check(specifier.exported);
        }
      },
      ExportDefaultDeclaration(node: ESTree.Node) {
        if (node.type !== "ExportDefaultDeclaration") return;
        const decl = node.declaration;
        if (decl.type === "FunctionDeclaration" && decl.id) check(decl.id);
        if (decl.type === "Identifier") check(decl);
      },
    };
  },
});

/** Include nullable callbacks such as the validator's optional grant lookup. */
function callable(type: ESTree.TSType | undefined): boolean {
  if (type?.type === "TSParenthesizedType") return callable(type.typeAnnotation);
  if (type?.type === "TSUnionType") return type.types.some(callable);
  return type?.type === "TSFunctionType";
}
