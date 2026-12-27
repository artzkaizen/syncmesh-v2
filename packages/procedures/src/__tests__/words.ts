import { partition } from "@syncmesh/schema";

import { procedureHeads } from "../heads.js";

/**
 * `query` and `mutation` over tables declared as the engine declares them, for a test that sits
 * below the schema an app writes. An app takes the two words off its own schema.
 *
 * Nobody is signed in on the bare meshes those tests open, so the partitions their procedures
 * name ({@link inOrg}, {@link inShop}, {@link inWorkspace}) have no roles: one with roles asks for a user.
 */
export const words = procedureHeads<Record<never, never>>(undefined);

export const inOrg = partition("org");
export const inShop = partition("shop");
export const inWorkspace = partition("workspace");
