import type { SqlDriver, SqlValue } from "@syncmesh/storage";

import { createPlaintextVault } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { deviceIdentity, deviceIncarnation } from "../identity.js";

/** A Postgres-dialect driver over a map, that refuses SQLite's `?` the way Postgres does. */
const postgresLike = (): SqlDriver & { readonly seen: string[] } => {
  const rows = new Map<string, string>();
  const seen: string[] = [];
  const check = (sql: string) => {
    seen.push(sql);
    if (sql.includes("?")) throw new Error(`syntax error at end of input: ${sql}`);
  };
  return {
    dialect: "postgres",
    seen,
    run: async (sql: string, params: readonly SqlValue[] = []) => {
      check(sql);
      if (sql.startsWith("INSERT")) rows.set(String(params[0]), String(params[1]));
    },
    all: async (sql: string, params: readonly SqlValue[] = []) => {
      check(sql);
      const value = rows.get(String(params[0]));
      return value === undefined ? [] : [[value]];
    },
    transaction: async <T>(fn: () => Promise<T>) => fn(),
  } satisfies SqlDriver & { readonly seen: string[] };
};

describe("device key and lineage on a Postgres store", () => {
  test("are minted, then read back the same, with $n placeholders", async () => {
    const driver = postgresLike();
    const options = { vault: createPlaintextVault(), onNotice: () => undefined };
    const key = (await deviceIdentity(driver, options)).unwrap();
    const lineage = (await deviceIncarnation(driver)).unwrap();
    expect((await deviceIdentity(driver, options)).unwrap().peerId).toBe(key.peerId);
    expect((await deviceIncarnation(driver)).unwrap()).toBe(lineage);
    expect(driver.seen.some((sql) => sql.includes("$1"))).toBe(true);
  });
});
