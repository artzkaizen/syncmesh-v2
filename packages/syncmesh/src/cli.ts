#!/usr/bin/env bun
/**
 * `bunx syncmesh`: what an operator does from a shell (plan/api-redesign.md, 15.16).
 *
 * @module
 */
import { main } from "@syncmesh/cli";

import { connectServer } from "./remote/connect.js";
import { PURPOSES, openTokens } from "./remote/tokens.js";

if (import.meta.main) await main({ connectServer, openTokens, purposes: PURPOSES });
