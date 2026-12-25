import { createClient } from "syncmesh";

import { procedures } from "../procedures.js";
import { schema } from "../schema.js";

/** This browser's client: its own copy of the workspace, and the app's procedures over it. */
export const client = createClient({ schema, procedures, url: "/sync" });
export const { api } = client;
