import { eslintCompatPlugin } from "@oxlint/plugins";

import { noApiCallInEffectRule } from "./rules/no-api-call-in-effect.ts";
import { noFloatingResultRule } from "./rules/no-floating-result.ts";
import { noLengthAgainstLimitRule } from "./rules/no-length-against-limit.ts";
import { noMemberOnMutationCallRule } from "./rules/no-member-on-mutation-call.ts";
import { noOfForSuffixRule } from "./rules/no-of-for-suffix.ts";
import { noRenderedLengthRule } from "./rules/no-rendered-length.ts";
import { noServerImportInAppRule } from "./rules/no-server-import-in-app.ts";
import { noVoidApiCallRule } from "./rules/no-void-api-call.ts";

/** Oxlint rules for the conventions this repository decided on, alongside the generic anti-slop set. */
const syncmeshPlugin = eslintCompatPlugin({
	meta: { name: "syncmesh" },
	rules: {
		"no-api-call-in-effect": noApiCallInEffectRule,
		"no-floating-result": noFloatingResultRule,
		"no-length-against-limit": noLengthAgainstLimitRule,
		"no-member-on-mutation-call": noMemberOnMutationCallRule,
		"no-of-for-suffix": noOfForSuffixRule,
		"no-rendered-length": noRenderedLengthRule,
		"no-server-import-in-app": noServerImportInAppRule,
		"no-void-api-call": noVoidApiCallRule,
	},
});

export default syncmeshPlugin;
