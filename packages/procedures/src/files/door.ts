import type { Principal } from "@syncmesh/engine";
import type { FileRef } from "@syncmesh/schema";

import { belongsTo } from "@syncmesh/engine";
import { parsePartitionKey, partitionKind } from "@syncmesh/kernel";
import { readFileRef } from "@syncmesh/schema";

import type { Caller } from "../caller.js";
import type { FileError } from "./errors.js";
import type { OpenServerFiles } from "./server-files.js";
import type { StoredFile } from "./source.js";

import { callerPrincipal } from "../caller.js";
import { partitionFields } from "../partition-path.js";
import { ADDRESS, ARRIVED, DIRECT, HELD, filesPath } from "./address.js";

export interface FilesDoorDeps {
  readonly path: string;
  readonly files: OpenServerFiles;
  /** Who a request is from, with the partitions they belong to. */
  readonly caller:
    | ((
        request: Request,
        input?: Readonly<Record<string, string>>,
      ) => Promise<Caller | Response | undefined>)
    | undefined;
  /** A kind of partition and the kinds around it, outermost first. */
  readonly kindPath: (kind: string) => readonly string[];
}

const refused = (status: number, code: string, message: string): Response =>
  Response.json({ code, message }, { status });

const nowhere = (): Response =>
  refused(404, "FileUnavailable", "the server does not have this file here");

const STATUS = {
  FileTooLarge: 413,
  FileNotAccepted: 415,
  FileUnavailable: 404,
  FileFailed: 422,
} satisfies Record<FileError["_tag"], number>;

const failed = (error: FileError): Response =>
  refused(STATUS[error._tag], error._tag, error.message);

/** `bytes=100-` and `bytes=100-199`, as where to begin and the place after the last. */
const asked = (range: string | null, size: number) => {
  const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(range ?? "") ?? [];
  if (from === undefined) return undefined;
  const end = to === undefined || to === "" ? size : Math.min(size, Number(to) + 1);
  return Number(from) < end ? { from: Number(from), end } : { from: size, end: size };
};

/** A file as an answer: whole or the part asked for, and never something a browser would run. */
const sent = async (file: StoredFile, range: string | null): Promise<Response> => {
  const part = asked(range, file.size);
  const { from, end } = part ?? { from: 0, end: file.size };
  if (part !== undefined && from >= file.size && file.size > 0)
    return new Response(null, {
      status: 416,
      headers: { "content-range": `bytes */${file.size}` },
    });
  const name = file.name === undefined ? "" : `; filename*=UTF-8''${encodeURIComponent(file.name)}`;
  const headers = new Headers({
    "content-type": file.type,
    "content-length": String(end - from),
    // what a member uploaded is a claim: a browser saves it and guesses nothing about it
    "content-disposition": `attachment${name}`,
    "x-content-type-options": "nosniff",
    "accept-ranges": "bytes",
    "cache-control": "private, max-age=31536000, immutable",
  });
  if (part !== undefined) headers.set("content-range", `bytes ${from}-${end - 1}/${file.size}`);
  const body = end === from ? null : await file["~part"](from, end);
  return new Response(body, { status: part === undefined ? 200 : 206, headers });
};

/**
 * The server's files over HTTP: `GET <path>/files/{partition}/{hash}` answers one, a part of one
 * where the request says which, or how much of it is here. `PUT` to the same address adds the next
 * part, and `POST <path>/files/{partition}` takes a whole file and answers its `FileRef`.
 *
 * Whoever belongs to the partition may ask, as with every call.
 *
 * @returns Nothing for a request that is not about a file.
 */
export function createFilesDoor(deps: FilesDoorDeps) {
  const base = `${filesPath(deps.path)}/`;
  const { files } = deps;

  const belongs = async (request: Request, partition: string): Promise<Response | Principal> => {
    const key = parsePartitionKey(partition);
    if (key.isErr()) return refused(400, "InputInvalid", "that is not a partition");
    const fields = partitionFields(deps.kindPath(partitionKind(key.value)), key.value);
    const who = await deps.caller?.(request, fields);
    if (who instanceof Response) return who;
    if (who === undefined || who.account === "")
      return refused(401, "SignedOut", "nobody is signed in, and a file is a member's to ask for");
    // the same answer as for a file that is not there: whether the partition exists is not said
    const member = callerPrincipal(who, partition);
    return belongsTo(member, partition) ? member : nowhere();
  };

  const put = async (request: Request, url: URL, partition: string, hash: string) => {
    const said = (name: string): string | undefined => url.searchParams.get(name) ?? undefined;
    const ref = readFileRef({
      hash,
      size: Number(said("size")),
      type: said("type") ?? "application/octet-stream",
      ...(url.searchParams.has("name") && { name: said("name") ?? "" }),
    });
    if (ref === undefined) return refused(400, "InputInvalid", "that does not name a file");
    const [challenge, proof] = [said("challenge"), said("proof")];
    if (challenge !== undefined && proof !== undefined) {
      const claimed = await files.claim(partition, ref, challenge, proof);
      return claimed.isErr() ? failed(claimed.error) : Response.json(claimed.value);
    }
    if (url.searchParams.has(DIRECT) || url.searchParams.has(ARRIVED)) {
      const direct = await files[url.searchParams.has(DIRECT) ? "door" : "arrived"](partition, ref);
      return direct.isErr() ? failed(direct.error) : Response.json(direct.value);
    }
    const part = new Uint8Array(await request.arrayBuffer());
    const taken = await files.take(partition, ref, Number(said("at") ?? 0), part);
    return taken.isErr() ? failed(taken.error) : Response.json(taken.value);
  };

  const post = async (request: Request, url: URL, partition: string): Promise<Response> => {
    const type = request.headers.get("content-type") ?? "application/octet-stream";
    const name = url.searchParams.get("name") ?? undefined;
    const body = await request.arrayBuffer();
    const source =
      name === undefined ? new Blob([body], { type }) : new File([body], name, { type });
    const taken = await files.put(source, { partition });
    return taken.isErr()
      ? failed(taken.error)
      : Response.json(taken.value satisfies FileRef, { status: 201 });
  };

  return async (request: Request): Promise<Response | undefined> => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(base)) return undefined;
    const [partition = "", hash, ...more] = url.pathname
      .slice(base.length)
      .split("/")
      .map(decodeURIComponent);
    if (more.length > 0) return refused(404, "FileUnavailable", "that is not a file's address");
    const member = await belongs(request, partition);
    if (member instanceof Response) return member;
    if (hash === undefined)
      return request.method === "POST"
        ? post(request, url, partition)
        : refused(405, "InputInvalid", "a file is sent here with POST");
    if (request.method === "PUT") return put(request, url, partition, hash);
    if (request.method !== "GET") return refused(405, "InputInvalid", "a file is read with GET");
    if (!(await files.allows(member, partition, hash))) return nowhere();
    if (url.searchParams.has(HELD)) return Response.json(await files.progress(partition, hash));
    if (url.searchParams.has(ADDRESS)) return Response.json(await files.address(partition, hash));
    const file = await files.read(partition, hash);
    return file.isErr() ? failed(file.error) : sent(file.value, request.headers.get("range"));
  };
}
