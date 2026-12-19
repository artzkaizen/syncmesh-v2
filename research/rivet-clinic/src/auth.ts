import { betterAuth } from "better-auth";
import { jwt, organization, twoFactor } from "better-auth/plugins";
import { authPool } from "./db";
import { ac, roles } from "./permissions";

export const auth = betterAuth({
  appName: "Clinic",
  database: authPool,
  secret: process.env.BETTER_AUTH_SECRET,
  baseURL: process.env.BETTER_AUTH_URL,
  emailAndPassword: { enabled: true, minPasswordLength: 12 },
  session: {
    expiresIn: 60 * 60 * 12,
    updateAge: 60 * 15,
  },
  plugins: [
    organization({ ac, roles, allowUserToCreateOrganization: false }),
    twoFactor({ issuer: "Clinic" }),
    jwt({
      jwt: {
        audience: "clinic-actors",
        expirationTime: "5m",
        definePayload: ({ session }) => ({ org: session.activeOrganizationId }),
      },
    }),
  ],
});
