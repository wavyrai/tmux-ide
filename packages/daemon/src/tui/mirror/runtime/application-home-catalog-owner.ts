import { createSignal, onCleanup, type Accessor } from "solid-js";

import type { TuiApplicationLifecycle } from "./application-lifecycle.ts";
import {
  createApplicationHomeCatalog,
  hasUnknownServer,
  UNKNOWN_SERVER_NOTE,
  moveHomeCatalogSelection,
  selectedHomeCatalogIndex,
  type ApplicationCatalogPhase,
  type ApplicationHomeCatalog,
  type ApplicationHomeCatalogSession,
  type ApplicationHomeCatalogSnapshot,
} from "./application-home-catalog.ts";
import { createFleetSession } from "./fleet-lifecycle-client.ts";
import { applicationDaemonEndpoint } from "./application-daemon-authority.ts";

export interface ApplicationHomeCatalogOwner {
  readonly snapshot: Accessor<ApplicationHomeCatalogSnapshot>;
  readonly phase: Accessor<ApplicationCatalogPhase>;
  readonly sessionNames: Accessor<readonly string[]>;
  readonly selectedSessionIndex: Accessor<number>;
  readonly note: Accessor<string | null>;
  readonly start: () => void;
  readonly createLocalSession: () => Promise<void>;
  /** N starts the first session, when there is none and a server can take it. */
  readonly handleCreateKey: (name: string) => boolean;
  readonly handleKey: (name: string) => boolean;
}

export interface ApplicationHomeCatalogOwnerOptions {
  readonly lifecycle: Pick<TuiApplicationLifecycle, "registerCloser">;
  readonly automaticOpen: boolean;
  readonly automaticOpenAllowed?: () => boolean;
  readonly openCatalogSession?: (session: ApplicationHomeCatalogSession) => Promise<unknown> | void;
  readonly startGeneration: (sessionName: string) => Promise<unknown> | void;
  readonly setNote?: (note: string | null) => void;
  readonly catalog?: ApplicationHomeCatalog;
}

/** Owns the post-mount Home catalog, its selection, and sole-session auto-open. */
export function createApplicationHomeCatalogOwner(
  options: ApplicationHomeCatalogOwnerOptions,
): ApplicationHomeCatalogOwner {
  const catalog = options.catalog ?? createApplicationHomeCatalog();
  const [snapshot, setSnapshot] = createSignal(catalog.getSnapshot());
  const sessions = () => snapshot().sessions;
  const sessionNames = () => sessions().map(({ name }) => name);
  const [selectedSessionId, setSelectedSessionId] = createSignal<string | null>(null);
  const selectedSessionIndex = () => selectedHomeCatalogIndex(sessions(), selectedSessionId());
  const phase = (): ApplicationCatalogPhase =>
    snapshot().phase === "live" && sessions().length === 0 && hasUnknownServer(snapshot().servers)
      ? "unknown"
      : snapshot().phase;
  let creatingLocalSession = false;
  const createLocalSession = async (): Promise<void> => {
    if (applicationDaemonEndpoint().kind === "ssh") {
      options.setNote?.("Create a tmux session on the remote machine, then select it here.");
      return;
    }
    if (phase() === "unknown") {
      options.setNote?.(UNKNOWN_SERVER_NOTE);
      return;
    }
    if (creatingLocalSession) return;
    const machineEpoch = applicationDaemonEndpoint().epoch;
    const currentMachine = () => applicationDaemonEndpoint().epoch === machineEpoch;
    creatingLocalSession = true;
    options.setNote?.("Creating tmux-ide-local…");
    try {
      const created = await createFleetSession({
        displayName: "tmux-ide-local",
        cwd: process.cwd(),
      });
      if (!currentMachine()) return;
      if (!created) throw new Error("The tmux-ide daemon is unavailable.");
      options.setNote?.(`Opening ${created.displayName}…`);
      await options.startGeneration(created.workspaceName);
    } catch (error) {
      if (!currentMachine()) return;
      options.setNote?.(
        error instanceof Error
          ? `Could not create a local session: ${error.message}`
          : "Could not create a local session.",
      );
    } finally {
      creatingLocalSession = false;
    }
  };
  let automaticOpen = options.automaticOpen;
  const automaticOpenEpoch = applicationDaemonEndpoint().epoch;
  const stop = catalog.subscribe((next) => {
    if (
      applicationDaemonEndpoint().epoch !== automaticOpenEpoch ||
      options.automaticOpenAllowed?.() === false
    )
      automaticOpen = false;
    setSnapshot(next);
    const current = selectedSessionId();
    const currentSessions = next.sessions;
    if (automaticOpen && next.phase === "live") {
      automaticOpen = false;
      if (currentSessions.length === 1) {
        const session = currentSessions[0]!;
        void (options.openCatalogSession
          ? options.openCatalogSession(session)
          : options.startGeneration(session.name));
      }
    }
    if (currentSessions.length === 0) {
      if (current !== null) setSelectedSessionId(null);
    } else if (!currentSessions.some(({ id }) => id === current)) {
      setSelectedSessionId(currentSessions[0]!.id);
    }
  });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    stop();
    catalog.dispose();
  };
  options.lifecycle.registerCloser("home-catalog", close);
  onCleanup(close);

  return Object.freeze({
    snapshot,
    phase,
    sessionNames,
    selectedSessionIndex,
    note: () => snapshot().note,
    start: () => catalog.start(),
    createLocalSession,
    handleCreateKey(name: string) {
      if (name !== "n" || sessions().length > 0) return false;
      if (phase() !== "live" && phase() !== "unknown") return false;
      void createLocalSession();
      return true;
    },
    handleKey(name: string) {
      if (sessions().length === 0) return false;
      if (name === "up" || name === "down") {
        setSelectedSessionId((selected) =>
          moveHomeCatalogSelection(sessions(), selected, name === "up" ? -1 : 1),
        );
        return true;
      }
      if (name === "return" || name === "enter") {
        const session = sessions()[selectedSessionIndex()];
        if (session)
          void (options.openCatalogSession
            ? options.openCatalogSession(session)
            : options.startGeneration(session.name));
        return true;
      }
      return false;
    },
  });
}
