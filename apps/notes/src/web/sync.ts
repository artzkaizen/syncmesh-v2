// src/web/sync.ts
import { createClient } from "syncmesh";

import { procedures, schema } from "../sync.js";

export const client = createClient({ schema, procedures, url: "/sync" });
export const { api } = client;
