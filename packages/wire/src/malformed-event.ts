import { Result, TaggedError } from "@syncmesh/result";

export class MalformedEvent extends TaggedError("MalformedEvent")<{ message: string }> {}

export const malformed = (message: string) => Result.err(new MalformedEvent({ message }));
