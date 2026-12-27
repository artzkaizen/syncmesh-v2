import { describe, expect, test } from "bun:test";

import { parseHost } from "../host.js";

describe("the host the platform meant", () => {
  test("a whole URL from React Native gives up its hostname", () => {
    expect(parseHost("http://10.1.72.5:8081/")).toBe("10.1.72.5");
  });

  test("`host:port` from Expo gives up the half before the colon", () => {
    expect(parseHost("10.1.72.5:8081")).toBe("10.1.72.5");
  });

  test("a bare host is already the answer", () => {
    expect(parseHost("desktop.local")).toBe("desktop.local");
  });

  // every one of these is a source that was absent in a dev client on the New Architecture, and
  // the reason `localhost` — which means *this phone* — used to be what a device dialled
  test("nothing in is nothing out, rather than a dialable nonsense string", () => {
    expect(parseHost(undefined)).toBeUndefined();
    expect(parseHost("")).toBeUndefined();
    expect(parseHost(":8081")).toBeUndefined();
  });

  test("a URL this runtime cannot parse is one more source with no answer, not a throw", () => {
    expect(parseHost("http://")).toBeUndefined();
  });
});
