import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { TmuxReadStopped } from "./bounded-tmux-read.ts";
import { TmuxSessionUnknownError } from "./session-creation-server.ts";
import { createNativeTmuxSessionCreator } from "./tmux-server-session-create.ts";

type Options = Parameters<typeof createNativeTmuxSessionCreator>[0];

it("waits for no answer of tmux once its server is let go (#1238)", async () => {
  const commands: string[] = [];
  const creator = createNativeTmuxSessionCreator({
    generation: randomUUID(),
    registry: { list: () => [], add: () => {} } as unknown as Options["registry"],
    run: async ([command], signal) => {
      commands.push(command!);
      if (command !== "new-session") return "";
      return new Promise((_, reject) =>
        signal!.addEventListener("abort", () => reject(new TmuxReadStopped())),
      );
    },
    assertOpen: () => {},
  });
  const input = { displayName: "New", cwd: tmpdir() };
  const made = creator.createSession(randomUUID(), input).catch((error: unknown) => error);
  await expect.poll(() => commands.at(-1)).toBe("new-session");
  await creator.dispose();
  expect(await made).toBeInstanceOf(TmuxSessionUnknownError);
  expect(commands.at(-1)).toBe("new-session");
  expect(() => creator.createSession(randomUUID(), input)).toThrow("retired");
});
