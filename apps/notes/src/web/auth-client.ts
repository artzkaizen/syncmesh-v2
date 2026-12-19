import { organizationClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

/** Sign-in and organizations, from the server this page came from. */
export const authClient = createAuthClient({ plugins: [organizationClient()] });

const sessionChanges = new BroadcastChannel("notes-session");

/**
 * Tells the worker that holds this origin's copy that who is signed in, or which organization
 * they are working in, has changed, so it enrols the device for it.
 */
export const announceSession = (): void => sessionChanges.postMessage("changed");
