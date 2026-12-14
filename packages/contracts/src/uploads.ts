import { z } from "zod";

/**
 * File upload to the machine (#900): the Mac app posts a pasted screenshot or
 * a dropped file as raw bytes to `UPLOADS_PATH` with the owner bearer, and the
 * daemon stores it under `<stateHome>/uploads/<sha256>.<ext>`. The daemon names
 * the file from the bytes' sha256 and a type sniffed from the bytes; the client
 * never names it. The answer carries the absolute path, which the app types
 * into the agent's pane.
 *
 * The route is shaped so chat panes can later post images here too and send
 * only the upload's id on the chat lane, never the bytes.
 */
export const UPLOADS_PATH = "/api/v2/uploads";
export const UPLOADS_VERSION = 1;
/** Largest upload the daemon stores, in bytes. */
export const UPLOAD_MAX_BYTES = 32 * 1024 * 1024;
/**
 * Optional request header: the extension for bytes that are not a sniffed
 * image. One header at most, matching `UPLOAD_EXTENSION_PATTERN` exactly.
 */
export const UPLOAD_EXTENSION_HEADER = "X-Tmux-Ide-Upload-Extension";
export const UPLOAD_EXTENSION_PATTERN = /^[a-z0-9]{1,16}$/;

export const UPLOAD_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "application/octet-stream",
] as const;

/** Advertised in `POST /api/v2/capabilities?uploads=1`; absent on older daemons. */
export const UploadsCapabilitySchemaZ = z
  .object({
    version: z.literal(UPLOADS_VERSION),
    path: z.literal(UPLOADS_PATH),
    maxBytes: z.literal(UPLOAD_MAX_BYTES),
  })
  .strict();
export type UploadsCapability = z.infer<typeof UploadsCapabilitySchemaZ>;

export const UploadSchemaZ = z
  .object({
    /** Lowercase hex sha256 of the bytes. */
    id: z.string().regex(/^[0-9a-f]{64}$/),
    /** Absolute path of the stored file on the daemon's machine. */
    path: z.string().startsWith("/"),
    bytes: z.number().int().min(1).max(UPLOAD_MAX_BYTES),
    type: z.enum(UPLOAD_TYPES),
  })
  .strict();
export type Upload = z.infer<typeof UploadSchemaZ>;

/** The 200 answer of `POST /api/v2/uploads`. */
export const UploadResponseSchemaZ = z
  .object({ status: z.literal("ok"), upload: UploadSchemaZ })
  .strict();
export type UploadResponse = z.infer<typeof UploadResponseSchemaZ>;
