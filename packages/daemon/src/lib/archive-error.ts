import { IdeError } from "./errors.ts";

export type ArchiveErrorCode =
  /** Not the JSON of an archive. */
  | "ARCHIVE_DAMAGED"
  /** Saved by a version that older ones must leave alone. */
  | "ARCHIVE_NEWER"
  /** It is there, or a link to it is, and it can't be read. */
  | "ARCHIVE_UNREADABLE"
  | "ARCHIVE_TOO_LARGE"
  /** Another process kept the lock for the whole wait. */
  | "ARCHIVE_BUSY"
  /** The folder can't be written, or the disk is full. */
  | "ARCHIVE_NOT_SAVED"
  /** The one exception: it is changed, but a power failure can still undo that. */
  | "ARCHIVE_NOT_CERTAIN"
  /** An entry with this id, or of this terminal, is there already. */
  | "ARCHIVE_ENTRY_EXISTS"
  | "ARCHIVE_ENTRY_GONE"
  | "ARCHIVE_ENTRY_NOT_KNOWN"
  /** What was asked to be saved isn't an entry. */
  | "ARCHIVE_ENTRY_INVALID";

/** Nothing was changed: the file is as it was. Only ARCHIVE_NOT_CERTAIN differs. */
export class ArchiveError extends IdeError {
  declare code: ArchiveErrorCode;
  constructor(code: ArchiveErrorCode, message: string, cause?: unknown) {
    super(message, { code, ...(cause instanceof Error && { cause }) });
    this.name = "ArchiveError";
  }
}
