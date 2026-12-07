import { describe, expect, it } from "vitest";
import {
  UPLOAD_EXTENSION_HEADER,
  UPLOAD_MAX_BYTES,
  UPLOADS_PATH,
  UploadResponseSchemaZ,
  UploadsCapabilitySchemaZ,
} from "../uploads.ts";
import * as contracts from "../index.ts";

const id = "a".repeat(64);
const answer = {
  status: "ok",
  upload: { id, path: `/home/u/.tmux-ide/uploads/${id}.png`, bytes: 3, type: "image/png" },
};

describe("uploads contract", () => {
  it("caps an upload at 32 MiB and names the route and header", () => {
    expect(UPLOAD_MAX_BYTES).toBe(32 * 1024 * 1024);
    expect(UPLOADS_PATH).toBe("/api/v2/uploads");
    expect(UPLOAD_EXTENSION_HEADER).toBe("X-Tmux-Ide-Upload-Extension");
    expect(contracts.UPLOAD_MAX_BYTES).toBe(UPLOAD_MAX_BYTES);
    expect(contracts.UploadResponseSchemaZ).toBe(UploadResponseSchemaZ);
  });

  it("accepts the capability only in its exact shape", () => {
    const capability = { version: 1, path: UPLOADS_PATH, maxBytes: UPLOAD_MAX_BYTES };
    expect(UploadsCapabilitySchemaZ.parse(capability)).toEqual(capability);
    for (const bad of [
      { ...capability, version: 2 },
      { ...capability, path: "/api/v2/upload" },
      { ...capability, maxBytes: UPLOAD_MAX_BYTES + 1 },
      { ...capability, extra: true },
    ])
      expect(UploadsCapabilitySchemaZ.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it("accepts an answer whose id is a lowercase sha256 and whose path is absolute", () => {
    expect(UploadResponseSchemaZ.parse(answer)).toEqual(answer);
    const upload = answer.upload;
    for (const bad of [
      { ...upload, id: "A".repeat(64) },
      { ...upload, id: "a".repeat(63) },
      { ...upload, path: `uploads/${id}.png` },
      { ...upload, bytes: 0 },
      { ...upload, bytes: UPLOAD_MAX_BYTES + 1 },
      { ...upload, type: "text/html" },
      { ...upload, name: "shot.png" },
    ])
      expect(
        UploadResponseSchemaZ.safeParse({ status: "ok", upload: bad }).success,
        JSON.stringify(bad),
      ).toBe(false);
    expect(UploadResponseSchemaZ.safeParse({ ...answer, extra: 1 }).success).toBe(false);
  });
});
