import { parseArgs } from "node:util";
import {
  DeprecatedServerRefusedError,
  deprecatedServerOptions,
  startDeprecatedServer,
} from "./index.ts";

const { values } = parseArgs({
  options: {
    port: { type: "string" },
    "allow-deprecated": { type: "boolean" },
  },
});

let running: Awaited<ReturnType<typeof startDeprecatedServer>>;
try {
  running = await startDeprecatedServer(deprecatedServerOptions(values));
} catch (error) {
  if (error instanceof DeprecatedServerRefusedError) {
    console.error(error.message);
    process.exit(2);
  }
  throw error;
}

const shutdown = async () => {
  await running.close();
  process.exit(0);
};

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
