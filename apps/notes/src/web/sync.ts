// src/web/sync.ts
import { procedures, schema } from "../sync.js";
import { openTabClient } from "./mesh.js";

/**
 * This tab's client. It is usable at once: a read or a write made before the device's copy is
 * open waits for it.
 */
export const client = openTabClient({ schema, procedures, url: "/sync" });
export const { api } = client;
