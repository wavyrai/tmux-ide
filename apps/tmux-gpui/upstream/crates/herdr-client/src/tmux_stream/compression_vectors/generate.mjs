// node --import tsx apps/tmux-gpui/upstream/crates/herdr-client/src/tmux_stream/compression_vectors/generate.mjs
// #991: frames the daemon's encoder writes, for the app's inflater to read back.
import { Buffer } from "node:buffer";
import { writeFileSync } from "node:fs";
import { URL } from "node:url";
import { PaneStreamDeflater } from "../../../../../../../../packages/daemon/src/terminal/pane-stream/pane-stream-compression.ts";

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
writeFileSync(new URL("./vectors.json", import.meta.url), `${JSON.stringify(vectors, null, 1)}\n`);
