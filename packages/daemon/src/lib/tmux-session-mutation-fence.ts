import { needsId } from "@tmux-ide/tmux-bridge/session-target";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { WorkspaceCatalogLiveSessionIdSchemaZ } from "@tmux-ide/contracts";
import { liveSessionIdForNativeIdentity } from "./live-session-identity.ts";
import { tmuxCommandLine } from "./tmux-command-line.ts";

/** Session identity travels with the mutation lane, never in global mutable selection. */
export function createTmuxSessionMutationFence() {
  const context = new AsyncLocalStorage<{ id: string; created: string; name: string }>();
  return {
    snapshot() {
      const selected = context.getStore();
      return selected ? Object.freeze({ ...selected }) : null;
    },
    get active() {
      return context.getStore() !== undefined;
    },
    wrap<Options>(run: (args: readonly string[], options?: Options) => string) {
      return (args: readonly string[], options?: Options) => {
        const selected = context.getStore();
        if (!selected) return run(args, options);
        if (args.every((arg) => arg === "-u" || arg === "-N"))
          throw new Error("Missing tmux command");
        const sentinel = `tmux-session-stale.${randomUUID()}`;
        // Options of tmux itself stay in front: in the quotes they are no command.
        const begin = args.findIndex((arg) => arg !== "-u" && arg !== "-N");
        const command = [
          ...args.slice(0, begin),
          "if-shell",
          "-t",
          // if-shell resolves a pane target: the colon selects this exact session.
          needsId(selected.name) ? `${selected.id}:` : `=${selected.name}:`,
          "-F",
          `#{&&:#{==:#{session_id},${selected.id}},#{==:#{session_created},${selected.created}}}`,
          tmuxCommandLine(args.slice(begin)),
          `display-message -p '${sentinel}'`,
        ];
        const output = run(command, options);
        if (output.trim() === sentinel)
          throw new Error("Selected live tmux session changed before mutation");
        return output;
      };
    },
    async execute<T>(options: {
      liveSessionId: string;
      sessionName: string;
      run(args: readonly string[]): Promise<string>;
      mutate(): Promise<T>;
    }): Promise<T> {
      WorkspaceCatalogLiveSessionIdSchemaZ.parse(options.liveSessionId);
      const raw = await options.run([
        "list-sessions",
        "-F",
        "#{pid}\t#{session_id}\t#{session_created}\t#{session_name}",
      ]);
      const rows = raw
        .trim()
        .split("\n")
        .map((line) => line.split("\t"))
        .filter(
          ([pid, id, created, name]) =>
            pid &&
            /^\d+$/.test(pid) &&
            id &&
            /^\$\d+$/.test(id) &&
            created &&
            /^\d+$/.test(created) &&
            name === options.sessionName &&
            liveSessionIdForNativeIdentity(pid, id, created) === options.liveSessionId,
        );
      if (rows.length !== 1) throw new Error("Selected live tmux session is no longer available");
      const [, id, created] = rows[0]!;
      return context.run({ id: id!, created: created!, name: options.sessionName }, options.mutate);
    },
  };
}
