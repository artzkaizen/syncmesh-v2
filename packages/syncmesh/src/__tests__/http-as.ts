import type { TestMember } from "../test-device.js";

/** What a test server is asked through, and where it keeps who each token is. */
interface Asked {
  readonly handler: (request: Request) => Promise<Response>;
  readonly "~testing": {
    readonly members: Map<string, TestMember<{ readonly name: string }>>;
  };
}

/** Sends requests under a test server's sync path as one signed-in member. */
export const carrier = (
  server: Asked,
  id: string,
  membership: NonNullable<TestMember["membership"]>,
) => {
  const token = crypto.randomUUID();
  server["~testing"].members.set(token, { user: { id, name: id }, membership });
  return (under: string, init?: RequestInit): Promise<Response> => {
    const request = new Request(`http://localhost/sync${under}`, init);
    request.headers.set("authorization", `Bearer ${token}`);
    return server.handler(request);
  };
};
