import { organizationClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

import { followSession } from "./mesh.js";

/** Sign-in and organizations, from the server this page came from. */
export const authClient = createAuthClient({ plugins: [organizationClient()] });

// tells the client when the session changes
followSession(authClient.$store.atoms);
