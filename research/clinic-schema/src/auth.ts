import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "@better-auth/drizzle-adapter/relations-v2";
import { emailOTP, jwt, organization, twoFactor } from "better-auth/plugins";
import { drizzle } from "drizzle-orm/node-postgres";

/**
 * The Better Auth configuration whose tables `src/schema/auth.generated.ts` holds.
 * Regenerate that file with `bun run auth:generate` after changing a plugin.
 */
export const auth = betterAuth({
  appName: "Clinic",
  database: drizzleAdapter(drizzle(process.env.AUTH_DATABASE_URL ?? "postgres://localhost/clinic"), {
    provider: "pg",
  }),
  advanced: { database: { generateId: "uuid" } },
  emailAndPassword: { enabled: true, minPasswordLength: 12 },
  user: {
    additionalFields: {
      kind: { type: ["staff", "patient"], required: true, input: false },
    },
  },
  plugins: [
    organization({ allowUserToCreateOrganization: false }),
    twoFactor({ issuer: "Clinic" }),
    jwt({ jwt: { audience: "clinic-actors", expirationTime: "5m" } }),
    passkey(),
    emailOTP({ sendVerificationOTP: async () => {} }),
  ],
});
