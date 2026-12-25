import { TaggedError } from "@syncmesh/result";

/** The file is larger than this device, its column or its organization takes. */
export class FileTooLarge extends TaggedError("FileTooLarge")<{ message: string }> {}

/** The column does not take a file of this type. */
export class FileNotAccepted extends TaggedError("FileNotAccepted")<{ message: string }> {}

/** The bytes are not on this device, and nobody in reach has handed them over. */
export class FileUnavailable extends TaggedError("FileUnavailable")<{ message: string }> {}

/** The bytes could not be read, kept or sent. */
export class FileFailed extends TaggedError("FileFailed")<{ message: string; cause?: unknown }> {}

/** Why a file was not taken or not handed over. */
export type FileError = FileTooLarge | FileNotAccepted | FileUnavailable | FileFailed;
