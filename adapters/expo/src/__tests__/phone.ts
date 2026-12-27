import type { SqlRow } from "@syncmesh/storage";
import type { VirtualLan } from "@syncmesh/transports/testing";

import { Database } from "bun:sqlite";
import { mock } from "bun:test";
import * as nodeCrypto from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * What a phone's own modules answer, in place of a phone: SQLite over `bun:sqlite` files, a
 * keychain and small settings in memory, and a local network between the clients of one test.
 * Everything above them is what a phone runs.
 */
export const directory = mkdtempSync(join(tmpdir(), "syncmesh-expo-"));

const settings = new Map<string, string>();
const keychain = new Map<string, string>();

const openDatabaseSync = (name: string) => {
  const db = new Database(join(directory, name), { create: true, strict: true });
  return {
    closeSync: () => db.close(),
    execSync: (sql: string) => db.run(sql),
    prepareSync: (sql: string) => ({
      executeForRawResultSync: (params: never[]) => ({
        // SAFETY: `.values()` answers one array per row, in the order the statement names
        getAllSync: () => db.query(sql).values(...params) as readonly SqlRow[],
      }),
      finalizeSync: () => undefined,
    }),
    runSync: (sql: string, params: never[]) => db.run(sql, [...params]),
  };
};

const secureStore = {
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 7,
  getValueWithKeyAsync: (key: string) => Promise.resolve(keychain.get(key) ?? null),
  setValueWithKeyAsync: (value: string, key: string) => {
    keychain.set(key, value);
    return Promise.resolve();
  },
};

/** Expo's file and directory over this machine's disk, as far as the client uses them. */
class Directory {
  readonly path: string;
  constructor(...parts: readonly (string | Directory)[]) {
    this.path = join(...parts.map((part) => (part instanceof Directory ? part.path : part)));
  }
  create(): void {
    mkdirSync(this.path, { recursive: true });
  }
}
class PhoneFile {
  readonly path: string;
  constructor(at: Directory, name: string) {
    this.path = join(at.path, name);
  }
  get uri(): string {
    return `file://${this.path}`;
  }
  get exists(): boolean {
    return existsSync(this.path);
  }
  get size(): number {
    return statSync(this.path).size;
  }
  create(): void {
    writeFileSync(this.path, new Uint8Array());
  }
  delete(): void {
    rmSync(this.path);
  }
  open() {
    const fd = openSync(this.path, "r+");
    return {
      offset: 0,
      readBytes(length: number): Uint8Array {
        const bytes = new Uint8Array(length);
        return bytes.subarray(0, readSync(fd, bytes, 0, length, this.offset));
      },
      writeBytes(bytes: Uint8Array): void {
        writeSync(fd, bytes, 0, bytes.byteLength, this.offset);
      },
      close: () => closeSync(fd),
    };
  }
}

/** Installs the stand-ins. Call it before the client is imported. */
export function standInPhone(network: VirtualLan): void {
  let phones = 0;
  void mock.module("expo-sqlite", () => ({
    openDatabaseSync,
    defaultDatabaseDirectory: directory,
  }));
  void mock.module("expo-sqlite/kv-store", () => ({
    Storage: {
      getItemSync: (key: string) => settings.get(key) ?? null,
      setItemSync: (key: string, value: string) => void settings.set(key, value),
      removeItemSync: (key: string) => settings.delete(key),
    },
  }));
  void mock.module("expo-file-system", () => ({
    Directory,
    File: PhoneFile,
    FileMode: { ReadOnly: "r", ReadWrite: "rw" },
    Paths: { document: directory },
  }));
  void mock.module("expo-crypto", () => ({
    getRandomValues: crypto.getRandomValues.bind(crypto),
    randomUUID: crypto.randomUUID.bind(crypto),
  }));
  void mock.module("react-native-quick-crypto", () => nodeCrypto);
  void mock.module("expo", () => ({
    requireOptionalNativeModule: (name: string) =>
      name === "ExpoSecureStore" ? secureStore : null,
  }));
  void mock.module("react-native", () => ({
    AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
    PermissionsAndroid: { PERMISSIONS: {}, RESULTS: {} },
    Platform: { OS: "ios", Version: "18" },
  }));
  void mock.module("@syncmesh/react-native/lan", () => ({
    nativeLan: () => ({
      network: network.createNetwork(`phone-${String((phones += 1))}`),
      dispose: () => undefined,
    }),
  }));
}
