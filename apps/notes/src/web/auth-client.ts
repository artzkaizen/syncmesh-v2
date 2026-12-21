// src/web/auth-client.ts
import { organizationClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import { syncmeshClient } from "syncmesh/better-auth";

import { client } from "./sync.js";

/** Sign-in and organizations, from the server this page came from. */
export const authClient = createAuthClient({
  plugins: [organizationClient(), syncmeshClient(client)], // tells the client when the session changes
});
