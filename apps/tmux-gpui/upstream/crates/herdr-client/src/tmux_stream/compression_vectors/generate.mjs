// node --import tsx apps/tmux-gpui/upstream/crates/herdr-client/src/tmux_stream/compression_vectors/generate.mjs
// #991: frames the daemon's encoder writes, for the app's inflater to read back.
import { Buffer } from "node:buffer";
import { writeExample } from "../../../../../../../../scripts/lib/example-file.mjs";
import { URL } from "node:url";
import { constants, inflateRawSync } from "node:zlib";
import {
  PANE_STREAM_STORED_BINARY,
  PaneStreamDeflater,
} from "../../../../../../../../packages/daemon/src/terminal/pane-stream/pane-stream-compression.ts";

const SYNC_TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);
const deflater = new PaneStreamDeflater();
const vectors = [];
for (let seq = 0; seq < 24; seq += 1) {
  const envelope = JSON.stringify({ type: "terminal-delivery-envelope", serverSeq: seq });
  const line = `${seq} `.repeat(40).slice(0, 80);
  const chunk = Buffer.from(`TDC1${JSON.stringify([...line].map((c) => [c, seq % 8, 0, 0]))}`);
  for (const [binary, payload] of [
    [false, Buffer.from(envelope)],
    [true, chunk],
  ]) {
    const frame = deflater.encode(binary ? payload : payload.toString("utf8"), binary);
    vectors.push({
      binary,
      payload: payload.toString("base64"),
      frame: frame.toString("base64"),
    });
  }
  if (seq === 12) {
    const blob = Buffer.concat([Buffer.from("TGB1"), Buffer.alloc(32, 5)]);
    vectors.push({
      binary: true,
      payload: blob.toString("base64"),
      frame: deflater.encode(blob, true).toString("base64"),
    });
  }
}

/**
 * What the frames say, for `--check`: another zlib may pack the same contents
 * into other bytes, and the app reads those as well.
 */
function unpacked(text) {
  let before = Buffer.alloc(0);
  return JSON.stringify(
    JSON.parse(text).map(({ binary, payload, frame }) => {
      const bytes = Buffer.from(frame, "base64");
      const [kind, body] = [bytes[0], bytes.subarray(1)];
      if (kind === PANE_STREAM_STORED_BINARY)
        return { binary, payload, kind, contents: body.toString("base64") };
      const contents = inflateRawSync(Buffer.concat([body, SYNC_TAIL]), {
        finishFlush: constants.Z_SYNC_FLUSH,
        ...(before.length > 0 ? { dictionary: before } : {}),
      });
      before = Buffer.concat([before, contents]).subarray(-32 * 1024);
      const tail = body.subarray(-4).equals(SYNC_TAIL);
      return { binary, payload, kind, tail, contents: contents.toString("base64") };
    }),
  );
}
writeExample(
  new URL("./vectors.json", import.meta.url),
  `${JSON.stringify(vectors, null, 1)}\n`,
  unpacked,
);
