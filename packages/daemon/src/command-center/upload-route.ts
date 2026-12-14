import { createHash, randomBytes } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import type { IncomingMessage } from "node:http";
import { dirname, join } from "node:path";
import type { Context, Hono } from "hono";
import {
  UPLOAD_EXTENSION_HEADER,
  UPLOAD_EXTENSION_PATTERN,
  UPLOAD_MAX_BYTES,
  UPLOADS_PATH,
  type UploadResponse,
} from "@tmux-ide/contracts";
import { stateHome } from "../lib/state-home.ts";
import { ownerBearerMatches } from "./owner-authority.ts";

export interface UploadRouteOptions {
  readonly ownerToken: string | null;
  /** Where uploads land; `<stateHome>/uploads` when absent, resolved per request. */
  readonly dir?: string;
  /** Tests shrink the cap; the daemon uses `UPLOAD_MAX_BYTES`. */
  readonly maxBytes?: number;
}

type Sniffed = { readonly ext: string; readonly type: UploadResponse["upload"]["type"] };

const OCTET_STREAM = "application/octet-stream" as const;
/** Extension names the header may not claim: only the bytes make an image. */
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "tif", "tiff"]);
const SNIFF_BYTES = 12;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The image type the leading bytes prove, or null. */
export function sniffImage(head: Buffer): Sniffed | null {
  if (head.length >= 8 && head.subarray(0, 8).equals(PNG_SIGNATURE))
    return { ext: "png", type: "image/png" };
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff)
    return { ext: "jpg", type: "image/jpeg" };
  const ascii = head.toString("latin1");
  if (ascii.startsWith("GIF87a") || ascii.startsWith("GIF89a"))
    return { ext: "gif", type: "image/gif" };
  if (head.length >= 12 && ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP")
    return { ext: "webp", type: "image/webp" };
  return null;
}

function sniff(head: Buffer, requestedExt: string | null): Sniffed {
  const image = sniffImage(head);
  if (image) return image;
  const ext = requestedExt && !IMAGE_EXTENSIONS.has(requestedExt) ? requestedExt : "bin";
  return { ext, type: OCTET_STREAM };
}

/**
 * Every value of a request header. Through the Node server each repeated line
 * counts; a Fetch request (tests, embedders) has already joined repeats into
 * one value, which then fails the exact checks below.
 */
function headerValues(c: Context, name: string): readonly string[] {
  const incoming = (c.env as { incoming?: IncomingMessage } | undefined)?.incoming;
  if (incoming && Array.isArray(incoming.rawHeaders)) {
    const values: string[] = [];
    for (let index = 0; index < incoming.rawHeaders.length; index += 2)
      if (incoming.rawHeaders[index]?.toLowerCase() === name)
        values.push(incoming.rawHeaders[index + 1] ?? "");
    return values;
  }
  const value = c.req.header(name);
  return value === undefined ? [] : [value];
}

class UploadDirRefused extends Error {}

/**
 * Makes `dir` a 0700 directory this user owns. Refuses a symlink, a
 * non-directory or another owner's directory, and tightens a looser mode.
 */
async function prepareUploadDir(dir: string): Promise<void> {
  await fs.mkdir(dirname(dir), { recursive: true });
  try {
    await fs.mkdir(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stats = await fs.lstat(dir);
  if (stats.isSymbolicLink() || !stats.isDirectory()) throw new UploadDirRefused();
  if (stats.uid !== process.getuid?.()) throw new UploadDirRefused();
  if ((stats.mode & 0o777) !== 0o700) await fs.chmod(dir, 0o700);
}

async function writeAll(handle: fs.FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
    offset += bytesWritten;
  }
}

/**
 * `POST /api/v2/uploads`: raw bytes from the owner, stored as
 * `<dir>/<sha256>.<ext>` (0600, in a 0700 dir). The body streams into a temp
 * file while it is hashed and counted, and is never held whole in memory.
 * Returns whether the route can serve, for the capability answer.
 */
export function mountUploadRoute(app: Hono, options: UploadRouteOptions): { available(): boolean } {
  const maxBytes = options.maxBytes ?? UPLOAD_MAX_BYTES;
  const extensionHeader = UPLOAD_EXTENSION_HEADER.toLowerCase();
  app.post(UPLOADS_PATH, async (c) => {
    c.header("Cache-Control", "no-store");
    if (!options.ownerToken) return c.text("Uploads are unavailable", 503);
    const authorizations = headerValues(c, "authorization");
    if (authorizations.length !== 1 || !ownerBearerMatches(authorizations[0], options.ownerToken))
      return c.text("Uploads require owner authority", 401);

    const extensions = headerValues(c, extensionHeader);
    if (extensions.length > 1) return c.text("Invalid upload extension", 400);
    const requestedExt = extensions[0] ?? null;
    if (requestedExt !== null && !UPLOAD_EXTENSION_PATTERN.test(requestedExt))
      return c.text("Invalid upload extension", 400);

    const declared = c.req.header("content-length");
    if (declared !== undefined && /^\d+$/.test(declared)) {
      if (Number(declared) > maxBytes) return c.text("Upload is too large", 413);
      if (Number(declared) === 0) return c.text("Upload is empty", 400);
    }
    const body = c.req.raw.body;
    if (!body) return c.text("Upload is empty", 400);

    const dir = options.dir ?? join(stateHome(), "uploads");
    try {
      await prepareUploadDir(dir);
    } catch {
      return c.text("Uploads directory is unavailable", 500);
    }

    const tempPath = join(dir, `.upload-${randomBytes(12).toString("hex")}.tmp`);
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(
        tempPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
    } catch {
      return c.text("Uploads directory is unavailable", 500);
    }
    let kept = false;
    const reader = body.getReader();
    try {
      await handle.chmod(0o600);
      const hash = createHash("sha256");
      let total = 0;
      let head = Buffer.alloc(0);
      for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch {
          return c.text("Upload was interrupted", 400);
        }
        if (chunk.done) break;
        const bytes = chunk.value;
        total += bytes.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return c.text("Upload is too large", 413);
        }
        if (head.length < SNIFF_BYTES)
          head = Buffer.concat([head, bytes.subarray(0, SNIFF_BYTES - head.length)]);
        hash.update(bytes);
        await writeAll(handle, bytes);
      }
      if (total === 0) return c.text("Upload is empty", 400);
      await handle.close();
      const id = hash.digest("hex");
      const { ext, type } = sniff(head, requestedExt);
      const path = join(dir, `${id}.${ext}`);
      await fs.rename(tempPath, path);
      kept = true;
      const answer: UploadResponse = {
        status: "ok",
        upload: { id, path, bytes: total, type },
      };
      return c.json(answer);
    } catch {
      return c.text("Upload could not be stored", 500);
    } finally {
      await handle.close().catch(() => {});
      if (!kept) await fs.rm(tempPath, { force: true }).catch(() => {});
    }
  });
  return { available: () => !!options.ownerToken };
}
