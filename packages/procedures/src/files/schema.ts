import type { FileRef } from "@syncmesh/schema";

import { z } from "zod";

/**
 * A `FileRef` as a procedure's input: what `client.files.put` answered, on its way into a row.
 *
 * @example
 * .input(z.object({ id: z.string(), photo: fileRef().optional() }))
 */
export const fileRef = () =>
  z.object({
    hash: z.string().regex(/^[\da-f]{64}$/),
    size: z.number().int().nonnegative(),
    type: z.string(),
    name: z.string().optional(),
  }) satisfies z.ZodType<Omit<FileRef, "name"> & { name?: string | undefined }>;
