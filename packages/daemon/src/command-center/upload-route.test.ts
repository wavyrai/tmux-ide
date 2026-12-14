import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UPLOAD_MAX_BYTES, UploadResponseSchemaZ } from "@tmux-ide/contracts";
import { mountUploadRoute } from "./upload-route.ts";
import { createApp } from "./server.ts";

const OWNER = "upload-owner-token";
const REMOTE = "upload-remote-token";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9]);
const GIF = Buffer.from("GIF89a-rest", "latin1");
const WEBP = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([1, 2, 3, 4]),
  Buffer.from("WEBPVP8 "),
]);
const TEXT = Buffer.from("hello from the mac\n");

let home: string;
let dir: string;
let server: Server | null = null;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tmux-ide-upload-"));
  dir = join(home, "uploads");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  rmSync(home, { recursive: true, force: true });
});

function sha(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function routeApp(options: { ownerToken?: string | null; maxBytes?: number; dir?: string } = {}) {
  const app = new Hono();
  mountUploadRoute(app, {
    ownerToken: options.ownerToken === undefined ? OWNER : options.ownerToken,
    dir: options.dir ?? dir,
    ...(options.maxBytes !== undefined && { maxBytes: options.maxBytes }),
  });
  return app;
}

async function listen(app: {
  fetch: (request: Request, ...rest: never[]) => Response | Promise<Response>;
}): Promise<number> {
  server = createServer(getRequestListener(app.fetch as never));
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  return (server!.address() as AddressInfo).port;
}

interface Reply {
  status: number;
  text: string;
}

/** One request through a real socket; header values given as arrays are sent as repeated lines. */
function send(
  port: number,
  options: {
    headers?: Record<string, string | string[]>;
    body?: Buffer | Buffer[];
    chunked?: boolean;
    path?: string;
    /** Waits this long between writes, so each piece reaches the route as its own read. */
    pauseMs?: number;
  },
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      method: "POST",
      path: options.path ?? "/api/v2/uploads",
      headers: { Connection: "close", "Content-Type": "application/octet-stream" },
    });
    for (const [name, value] of Object.entries(options.headers ?? {})) req.setHeader(name, value);
    const chunks =
      options.body === undefined ? [] : Array.isArray(options.body) ? options.body : [options.body];
    if (!options.chunked) {
      req.setHeader("Content-Length", String(chunks.reduce((n, chunk) => n + chunk.length, 0)));
    }
    req.on("response", (response) => {
      const parts: Buffer[] = [];
      response.on("data", (chunk: Buffer) => parts.push(chunk));
      response.on("end", () =>
        resolve({ status: response.statusCode ?? 0, text: Buffer.concat(parts).toString("utf8") }),
      );
      response.on("error", reject);
    });
    // The server may answer and close before the whole body is written.
    req.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE" && error.code !== "ECONNRESET") reject(error);
    });
    void (async () => {
      for (const chunk of chunks) {
        req.write(chunk);
        if (options.pauseMs) await new Promise((wait) => setTimeout(wait, options.pauseMs));
      }
      req.end();
    })();
  });
}

/** Writes raw request bytes and reads the answer head that comes within the time limit. */
function sendRaw(port: number, head: string, timeoutMs = 3000): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    const parts: Buffer[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(Buffer.concat(parts).toString("latin1") || "NO ANSWER");
    }, timeoutMs);
    socket.on("data", (chunk) => {
      parts.push(chunk);
      if (Buffer.concat(parts).includes("\r\n\r\n")) {
        clearTimeout(timer);
        socket.destroy();
        resolve(Buffer.concat(parts).toString("latin1"));
      }
    });
    socket.on("error", reject);
    socket.write(head);
  });
}

const owner = { Authorization: `Bearer ${OWNER}` };
const entries = (path: string) => (existsSync(path) ? readdirSync(path) : []);
const mode = (path: string) => statSync(path).mode & 0o777;

describe("POST /api/v2/uploads", () => {
  it("stores the bytes as a 0600 file named by their sha256 in a 0700 dir", async () => {
    const port = await listen(routeApp());
    const reply = await send(port, { headers: owner, body: PNG });
    expect(reply.status).toBe(200);
    const answer = UploadResponseSchemaZ.parse(JSON.parse(reply.text));
    const path = join(dir, `${sha(PNG)}.png`);
    expect(answer).toEqual({
      status: "ok",
      upload: { id: sha(PNG), path, bytes: PNG.length, type: "image/png" },
    });
    expect(readFileSync(path).equals(PNG)).toBe(true);
    expect(mode(path)).toBe(0o600);
    expect(mode(dir)).toBe(0o700);
    expect(entries(dir)).toEqual([`${sha(PNG)}.png`]);
  });

  it("keeps the same bytes at the same path, still 0600", async () => {
    const port = await listen(routeApp());
    const first = JSON.parse((await send(port, { headers: owner, body: TEXT })).text);
    chmodSync(first.upload.path, 0o644);
    const second = JSON.parse((await send(port, { headers: owner, body: TEXT })).text);
    expect(second).toEqual(first);
    expect(mode(second.upload.path)).toBe(0o600);
    expect(entries(dir)).toEqual([`${sha(TEXT)}.bin`]);
  });

  it("takes the type from the bytes, and the extension header only for non-images", async () => {
    const port = await listen(routeApp());
    const upload = async (body: Buffer, extension?: string) => {
      const reply = await send(port, {
        headers: { ...owner, ...(extension && { "X-Tmux-Ide-Upload-Extension": extension }) },
        body,
      });
      expect(reply.status, reply.text).toBe(200);
      return JSON.parse(reply.text).upload as { path: string; type: string };
    };
    const name = (path: string) => path.slice(dir.length + 1);

    let result = await upload(PNG, "txt");
    expect([name(result.path), result.type]).toEqual([`${sha(PNG)}.png`, "image/png"]);
    result = await upload(JPEG);
    expect([name(result.path), result.type]).toEqual([`${sha(JPEG)}.jpg`, "image/jpeg"]);
    result = await upload(GIF, "md");
    expect([name(result.path), result.type]).toEqual([`${sha(GIF)}.gif`, "image/gif"]);
    result = await upload(WEBP);
    expect([name(result.path), result.type]).toEqual([`${sha(WEBP)}.webp`, "image/webp"]);
    for (const imageName of ["png", "jpg", "jpeg", "gif", "webp", "tif", "tiff"]) {
      result = await upload(TEXT, imageName);
      expect([name(result.path), result.type]).toEqual([
        `${sha(TEXT)}.bin`,
        "application/octet-stream",
      ]);
    }
    result = await upload(TEXT, "md");
    expect([name(result.path), result.type]).toEqual([
      `${sha(TEXT)}.md`,
      "application/octet-stream",
    ]);
    result = await upload(TEXT);
    expect([name(result.path), result.type]).toEqual([
      `${sha(TEXT)}.bin`,
      "application/octet-stream",
    ]);
    // A truncated signature is not an image.
    const almostPng = PNG.subarray(0, 7);
    result = await upload(almostPng, "txt");
    expect([name(result.path), result.type]).toEqual([
      `${sha(almostPng)}.txt`,
      "application/octet-stream",
    ]);
  });

  it("refuses a missing, wrong or duplicated owner bearer and writes nothing", async () => {
    const port = await listen(routeApp());
    for (const headers of [
      {},
      { Authorization: "Bearer wrong" },
      { Authorization: `bearer ${OWNER}` },
      { Authorization: OWNER },
      { Authorization: [`Bearer ${OWNER}`, `Bearer ${OWNER}`] },
      { Authorization: [`Bearer ${OWNER}`, ""] },
    ]) {
      const reply = await send(port, { headers, body: PNG });
      expect(reply.status, JSON.stringify(headers)).toBe(401);
      expect(reply.text).not.toContain(OWNER);
    }
    expect(existsSync(dir)).toBe(false);
  });

  it("answers 503 when the daemon holds no owner token, even with a bearer", async () => {
    const app = routeApp({ ownerToken: null });
    for (const headers of [{}, { Authorization: "Bearer " }, owner]) {
      const response = await app.request("http://localhost/api/v2/uploads", {
        method: "POST",
        headers,
        body: PNG,
      });
      expect(response.status).toBe(503);
    }
    expect(existsSync(dir)).toBe(false);
  });

  it("refuses the remote-access and local credentials of the shared gate", async () => {
    const app = createApp({
      remoteAccess: {
        bindHostname: "0.0.0.0",
        token: REMOTE,
        localBypassToken: "local-bypass",
        ownerToken: OWNER,
      },
      uploads: { dir },
    });
    const port = await listen(app);
    for (const token of [REMOTE, "local-bypass"]) {
      const reply = await send(port, { headers: { Authorization: `Bearer ${token}` }, body: PNG });
      expect(reply.status, token).toBe(401);
    }
    expect(existsSync(dir)).toBe(false);
    const ok = await send(port, { headers: owner, body: PNG });
    expect(ok.status).toBe(200);
    expect(entries(dir)).toEqual([`${sha(PNG)}.png`]);
  });

  it("answers 413 to a Content-Length over the cap before any body arrives", async () => {
    const port = await listen(routeApp());
    const answer = await sendRaw(
      port,
      `POST /api/v2/uploads HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${OWNER}\r\n` +
        `Content-Length: ${UPLOAD_MAX_BYTES + 1}\r\nConnection: close\r\n\r\n`,
    );
    expect(answer).toMatch(/^HTTP\/1\.1 413 /);
    expect(entries(dir)).toEqual([]);
  });

  it("answers 413 to a Content-Length over an injected cap", async () => {
    const port = await listen(routeApp({ maxBytes: 8 }));
    const answer = await sendRaw(
      port,
      `POST /api/v2/uploads HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${OWNER}\r\n` +
        `Content-Length: 9\r\nConnection: close\r\n\r\n`,
    );
    expect(answer).toMatch(/^HTTP\/1\.1 413 /);
    expect(entries(dir)).toEqual([]);
  });

  it("stops a chunked body at the cap: 413, and no file or temp file is left", async () => {
    const port = await listen(routeApp({ maxBytes: 64 * 1024 }));
    const chunk = Buffer.alloc(16 * 1024, 7);
    const reply = await send(port, {
      headers: owner,
      chunked: true,
      body: Array.from({ length: 8 }, () => chunk),
    });
    expect(reply.status).toBe(413);
    expect(entries(dir)).toEqual([]);
    // Exactly the cap still fits.
    const fits = await send(port, {
      headers: owner,
      chunked: true,
      body: [chunk, chunk, chunk, chunk],
    });
    expect(fits.status).toBe(200);
    expect(JSON.parse(fits.text).upload.bytes).toBe(64 * 1024);
  });

  it("refuses a chunked body that never ends as soon as it passes the cap", async () => {
    const port = await listen(routeApp({ maxBytes: 64 * 1024 }));
    const socket = connect(port, "127.0.0.1");
    const answer = await new Promise<string>((resolve, reject) => {
      const parts: Buffer[] = [];
      const timer = setTimeout(() => {
        socket.destroy();
        resolve(Buffer.concat(parts).toString("latin1") || "NO ANSWER");
      }, 3000);
      socket.on("data", (chunk) => {
        parts.push(chunk);
        if (Buffer.concat(parts).includes("\r\n\r\n")) {
          clearTimeout(timer);
          resolve(Buffer.concat(parts).toString("latin1"));
        }
      });
      socket.on("error", reject);
      socket.write(
        `POST /api/v2/uploads HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${OWNER}\r\n` +
          `Transfer-Encoding: chunked\r\n\r\n`,
      );
      // 5 × 16 KiB, past the 64 KiB cap, and never the closing chunk.
      const piece = Buffer.alloc(16 * 1024, 7);
      for (let index = 0; index < 5; index += 1)
        socket.write(Buffer.concat([Buffer.from("4000\r\n"), piece, Buffer.from("\r\n")]));
    });
    socket.destroy();
    expect(answer).toMatch(/^HTTP\/1\.1 413 /);
    expect(entries(dir)).toEqual([]);
  });

  it("takes a Content-Length exactly at the cap", async () => {
    const port = await listen(routeApp({ maxBytes: 1024 }));
    const body = Buffer.alloc(1024, 3);
    const reply = await send(port, { headers: owner, body });
    expect(reply.status, reply.text).toBe(200);
    expect(JSON.parse(reply.text).upload.bytes).toBe(1024);
  });

  it("names and types a body that arrives in pieces by all of its bytes", async () => {
    const port = await listen(routeApp());
    const png = Buffer.concat([PNG, Buffer.alloc(20_000, 5), Buffer.from("tail")]);
    const reply = await send(port, {
      headers: owner,
      chunked: true,
      body: [png.subarray(0, 3), png.subarray(3, 20_003), png.subarray(20_003)],
      pauseMs: 30,
    });
    expect(reply.status, reply.text).toBe(200);
    const answer = UploadResponseSchemaZ.parse(JSON.parse(reply.text));
    expect(answer.upload).toEqual({
      id: sha(png),
      path: join(dir, `${sha(png)}.png`),
      bytes: png.length,
      type: "image/png",
    });
    expect(readFileSync(answer.upload.path).equals(png)).toBe(true);
  });

  it("types near-miss signatures as plain bytes", async () => {
    const port = await listen(routeApp());
    const junk = Buffer.from("0123456789abcdef");
    const nearMisses = [
      Buffer.concat([Buffer.from("RIFF1234WAVEfmt "), junk]),
      Buffer.concat([Buffer.from([0xff, 0xd8, 0x00]), junk]),
      Buffer.concat([Buffer.from("GIF88a", "latin1"), junk]),
      Buffer.concat([PNG.subarray(0, 4), junk]),
    ];
    for (const body of nearMisses) {
      const reply = await send(port, { headers: owner, body });
      expect(reply.status, reply.text).toBe(200);
      const { upload } = JSON.parse(reply.text) as { upload: { path: string; type: string } };
      expect([upload.type, upload.path], body.subarray(0, 8).toString("hex")).toEqual([
        "application/octet-stream",
        join(dir, `${sha(body)}.bin`),
      ]);
    }
  });

  it("stops a chunked body over the default 32 MiB cap", async () => {
    const port = await listen(routeApp());
    const chunk = Buffer.alloc(1024 * 1024, 1);
    const reply = await send(port, {
      headers: owner,
      chunked: true,
      body: Array.from({ length: 33 }, () => chunk),
    });
    expect(reply.status).toBe(413);
    expect(entries(dir)).toEqual([]);
  }, 30_000);

  it("refuses an empty body with 400", async () => {
    const port = await listen(routeApp());
    expect((await send(port, { headers: owner })).status).toBe(400);
    // A chunked body that ends at once carries no Content-Length to check first.
    const chunkedEmpty = await sendRaw(
      port,
      `POST /api/v2/uploads HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${OWNER}\r\n` +
        `Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n`,
    );
    expect(chunkedEmpty).toMatch(/^HTTP\/1\.1 400 /);
    const streamed = await routeApp().request("http://localhost/api/v2/uploads", {
      method: "POST",
      headers: owner,
      body: new ReadableStream({ start: (controller) => controller.close() }),
      duplex: "half",
    } as RequestInit);
    expect(streamed.status).toBe(400);
    expect(entries(dir)).toEqual([]);
  });

  it("refuses a malformed or repeated extension header with 400", async () => {
    const port = await listen(routeApp());
    for (const extension of ["PNG", "Md", "a.b", "../x", "", "a".repeat(17), "ä", ["md", "md"]]) {
      const reply = await send(port, {
        headers: { ...owner, "X-Tmux-Ide-Upload-Extension": extension },
        body: TEXT,
      });
      expect(reply.status, JSON.stringify(extension)).toBe(400);
    }
    expect(entries(dir)).toEqual([]);
    const ok = await send(port, {
      headers: { ...owner, "X-Tmux-Ide-Upload-Extension": "a".repeat(16) },
      body: TEXT,
    });
    expect(ok.status).toBe(200);
  });

  it("refuses an uploads dir that is a symlink and writes nothing through it", async () => {
    const target = join(home, "elsewhere");
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, dir);
    const port = await listen(routeApp());
    const reply = await send(port, { headers: owner, body: PNG });
    expect(reply.status).toBe(500);
    expect(reply.text).not.toContain(OWNER);
    expect(readdirSync(target)).toEqual([]);
    expect(lstatSync(dir).isSymbolicLink()).toBe(true);
  });

  it("refuses an uploads path that is a plain file", async () => {
    mkdirSync(home, { recursive: true });
    const port = await listen(routeApp());
    const { writeFileSync } = await import("node:fs");
    writeFileSync(dir, "not a dir");
    chmodSync(dir, 0o644);
    const reply = await send(port, { headers: owner, body: PNG });
    expect(reply.status).toBe(500);
    expect(readFileSync(dir, "utf8")).toBe("not a dir");
    expect(mode(dir), "the file is left as it was").toBe(0o644);
  });

  it("tightens a pre-existing 0755 uploads dir to 0700", async () => {
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    const port = await listen(routeApp());
    const reply = await send(port, { headers: owner, body: PNG });
    expect(reply.status).toBe(200);
    expect(mode(dir)).toBe(0o700);
  });

  it("defaults to <stateHome>/uploads", async () => {
    vi.stubEnv("TMUX_IDE_HOME", home);
    const app = new Hono();
    mountUploadRoute(app, { ownerToken: OWNER });
    const response = await app.request("http://localhost/api/v2/uploads", {
      method: "POST",
      headers: owner,
      body: PNG,
    });
    expect(response.status).toBe(200);
    const answer = UploadResponseSchemaZ.parse(await response.json());
    expect(answer.upload.path).toBe(join(home, "uploads", `${sha(PNG)}.png`));
    expect(readFileSync(answer.upload.path).equals(PNG)).toBe(true);
  });
});
