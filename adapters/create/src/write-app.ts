import { randomBytes } from "node:crypto";
import { cp, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

/** Why no app was written. */
export class NotWritten extends Error {}

/** What npm takes for a package's name, which is what the directory's becomes. */
const packageName = (directory: string): string =>
  basename(directory)
    .toLowerCase()
    .replace(/[^a-z\d-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "app";

const rewrite = async (path: string, change: (text: string) => string): Promise<void> =>
  writeFile(path, change(await readFile(path, "utf8")));

/**
 * Writes the app into a new or an empty directory: named after it, with a secret of its own for
 * better-auth in `.env`.
 *
 * @returns The app's name.
 * @throws {NotWritten} Where there is something in the directory already.
 */
export async function writeApp(template: string, into: string): Promise<string> {
  const directory = resolve(into);
  await mkdir(directory, { recursive: true });
  const there = (await readdir(directory)).filter((each) => each !== ".git");
  if (there.length > 0)
    throw new NotWritten(`${directory} is not empty, so nothing was written there`);
  await cp(template, directory, { recursive: true });
  await rename(join(directory, "_gitignore"), join(directory, ".gitignore"));
  const name = packageName(directory);
  await rewrite(join(directory, "package.json"), (text) =>
    text.replace('"name": "app"', `"name": "${name}"`),
  );
  await rewrite(join(directory, "README.md"), (text) => text.replace("{{name}}", name));
  const example = await readFile(join(directory, ".env.example"), "utf8");
  const secret = randomBytes(32).toString("hex");
  await writeFile(
    join(directory, ".env"),
    example.replace(/^BETTER_AUTH_SECRET=$/m, `BETTER_AUTH_SECRET=${secret}`),
  );
  return name;
}
