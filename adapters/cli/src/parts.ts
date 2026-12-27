import type {
  FilesMoved,
  OperatedSchema,
  ServerOperations,
  ServerStatus,
} from "@syncmesh/procedures/internal";
import type { Result } from "@syncmesh/result";
import type { SqlDriver } from "@syncmesh/storage";

/** The tokens of a server's scripts, as the `syncmesh` package keeps them. */
export interface Tokens {
  readonly make: (
    name: string,
    allows: readonly string[],
    now: string,
  ) => Promise<{ readonly id: string; readonly token: string }>;
  readonly list: () => Promise<
    readonly {
      readonly id: string;
      readonly name: string;
      readonly allows: readonly string[];
      readonly createdAt: string;
    }[]
  >;
  readonly revoke: (id: string) => Promise<boolean>;
}

/** What the commands are built over: the `syncmesh` package hands its own in. */
export interface CliParts {
  /** Asks for a line that is not to be in the shell's history. Absent, it is read from the terminal. */
  readonly ask?: Ask;
  /** What a token may be made for. */
  readonly purposes: readonly string[];
  readonly openTokens: (driver: SqlDriver) => Tokens;
  readonly connectServer: (options: {
    readonly url: string;
    readonly token?: string | undefined;
    readonly schema: OperatedSchema & { readonly tables: object };
  }) => {
    readonly status: () => Promise<Result<ServerStatus, Error>>;
    readonly recovery: ServerOperations<never, unknown>["recovery"];
    readonly files: {
      readonly move: (to: "database" | "store") => Promise<Result<FilesMoved, Error>>;
    };
  };
}

/** What a command asks of whoever typed it: the answer, never an argument that a shell keeps. */
export type Ask = (question: string) => Promise<string>;

/** One command: the words after its name and its flags, to what it prints. */
export type Command<F> = (words: readonly string[], flags: F, parts: CliParts) => Promise<string>;
