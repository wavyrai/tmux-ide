import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveTmuxExecutable } from "../../lib/tmux-client-execution.ts";
import { ImpatientChannel } from "./__tests__/impatient-channel.ts";
import type { MirrorPaneEvent } from "./events.ts";
import { MirrorService } from "./mirror-service.ts";

/**
 * Against a real tmux on a private socket: a running program prints what tmux
 * would end the capture of its pane with, for every block number it may have
 * and for the next seconds, and then `%exit`. The capture holds all of it and
 * the session's control channel stays open, also when the capture is dropped
 * half way. Runs against TMUX_IDE_BOUNDARY_TEST_BINARY when set, else the
 * tmux on PATH. The text capture is asked for with a viewer that takes
 * nothing else, as tmux-ide's own tmux otherwise sends encoded cells.
 */
const binary = process.env.TMUX_IDE_BOUNDARY_TEST_BINARY ?? resolveTmuxExecutable();
const NUMBERS = 1_500;
const SECONDS = 4;

describe("a program that prints the end of its own capture", () => {
  let root: string;
  let service: MirrorService;
  let retention: { close(): Promise<void> | void };
  let exits: (string | null)[];
  const tmux = (...args: string[]) => {
    const result = spawnSync(binary, ["-S", join(root, "t.sock"), "-f", "/dev/null", ...args], {
      env: { ...process.env, HOME: root, TMUX: "", LC_ALL: "en_US.UTF-8" },
      encoding: "utf8",
      timeout: 10_000,
    });
    if (result.status !== 0) throw new Error(`tmux ${args[0]}: ${result.stderr}`);
    return result.stdout.trim();
  };

  beforeEach(async () => {
    root = mkdtempSync("/tmp/fbe-");
    exits = [];
    ImpatientChannel.late = 0;
    // Each line of input prints the rows anew, for the time it is then.
    const program = join(root, "forge.cjs");
    writeFileSync(
      program,
      `process.stdin.on("data", (data) => {
        const now = Math.floor(Date.now() / 1000);
        let rows = "";
        for (let time = now; time < now + ${SECONDS}; time++)
          for (let number = 1; number <= ${NUMBERS}; number++)
            rows += "%end " + time + " " + number + " 0\\r\\n";
        process.stdout.write(rows + "%exit\\r\\n%output %8 no\\r\\nLAST" + String(data).trim());
      });`,
    );
    tmux("new-session", "-d", "-s", "holder", "-x", "80", "-y", "24", "cat");
    tmux("set-option", "-g", "history-limit", "40000");
    tmux(
      ...["new-session", "-d", "-s", "work", "-x", "80", "-y", "20"],
      `stty -echo; exec '${process.execPath}' '${program}'`,
    );
    const socketPath = join(root, "t.sock");
    service = new MirrorService({
      executable: binary,
      socketPath,
      configFile: "/dev/null",
      createIo: (session, handlers) =>
        new ImpatientChannel({
          executable: binary,
          socketPath,
          configFile: "/dev/null",
          session,
          handlers: {
            ...handlers,
            onExit: (reason) => {
              exits.push(reason);
              handlers.onExit(reason);
            },
          },
        }),
    });
    retention = await service.retainSession("work");
  });
  afterEach(async () => {
    ImpatientChannel.late = 0;
    ImpatientChannel.lateMs = 60;
    await retention?.close();
    await service?.dispose().catch(() => undefined);
    spawnSync(binary, ["-S", join(root, "t.sock"), "kill-server"]);
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ["in full", null, false],
    ["in full, beside a viewer of encoded cells", null, true],
    ["dropped before it starts", 1, false],
    ["dropped on the way", 8, false],
  ] as const)(
    "is captured as text, %s",
    async (_name, lateMs, encoded) => {
      const pane = (await service.describeSession("work")).panes[0]!.semanticPaneId;
      for (let round = 1; round <= 4; round++) {
        tmux("send-keys", "-t", "work", String(round), "Enter");
        await vi.waitFor(
          () => expect(tmux("capture-pane", "-p", "-t", "work")).toContain(`LAST${round}`),
          { timeout: 10_000, interval: 10 },
        );
        if (lateMs !== null) {
          ImpatientChannel.late = 1;
          ImpatientChannel.lateMs = lateMs;
        }
        const events: MirrorPaneEvent[] = [];
        const beside = encoded
          ? await service.subscribe({
              session: "work",
              semanticPaneId: pane,
              nativeBootstrap: true,
              onEvent: () => {},
            })
          : null;
        const subscription = await service.subscribe({
          session: "work",
          semanticPaneId: pane,
          nativeBootstrap: false,
          onEvent: (event) => events.push(event),
        });
        await vi.waitFor(
          () =>
            expect(
              exits.length > 0 || events.some(({ type }) => type === "seed" || type === "fault"),
            ).toBe(true),
          { timeout: 10_000, interval: 10 },
        );
        expect(exits).toEqual([]);
        const seed = events.find((event) => event.type === "seed");
        const text = seed?.type === "seed" ? Buffer.from(seed.data).toString() : "";
        expect(text).toMatch(new RegExp(`%exit\\s+%output %8 no\\s+LAST${round}`, "u"));
        expect(text.match(/%end \d+ \d+ 0/gu)!.length).toBe(NUMBERS * SECONDS * round);
        await subscription.close();
        await beside?.close();
      }
      expect(tmux("list-clients", "-t", "work", "-F", "#{client_control_mode}")).toBe("1");
    },
    60_000,
  );
});
