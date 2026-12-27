import { createAuthClient } from "better-auth/react";
import { organizationClient, twoFactorClient } from "better-auth/client/plugins";
import { ac, roles } from "../permissions";

/** Sign-in, two-factor, and choosing the active practice all go through Better Auth's client. */
export const authClient = createAuthClient({
  plugins: [organizationClient({ ac, roles }), twoFactorClient()],
});
