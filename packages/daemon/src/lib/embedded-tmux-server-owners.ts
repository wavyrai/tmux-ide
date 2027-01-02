import type { LocalImageOwner } from "../terminal/graphics/local-image-owner.ts";
import type { Server } from "node:http";
import { join } from "node:path";
import {
  tmuxServerPaneStreamPath,
  type TmuxServerOfflineReason,
  type TmuxServerScope,
} from "@tmux-ide/contracts";
import { askTmuxAsync } from "@tmux-ide/tmux-bridge";
import { createSharedRead } from "./shared-read.ts";
import { tmuxClientEnvironment } from "./tmux-client-execution.ts";
import {
  TmuxServerOwners,
  MAX_TMUX_SERVER_OWNERS,
  isTmuxServerObservation,
  retirementKeepsGeneration,
  type TmuxServerOwnerRetirement,
  type TmuxServerOwnersEvent,
  type TmuxServerProbeResult,
  type TmuxServerRegistration,
} from "./tmux-server-owners.ts";
import { paneStreamCloseForRetirement } from "../terminal/pane-stream/pane-stream-websocket.ts";
import { onUnservedUpgrade } from "../server/upgrade-routes.ts";
import { logger } from "./log.ts";
import type { TrackTeardownStep } from "./daemon-stop-progress.ts";
import {
  createDiagnosedTmuxServerProbe,
  tmuxSelectorSocketPath,
  tmuxServerProcessReplaced,
  tmuxServerSocketPresent,
  unixSocketRefusesConnections,
  readTmuxServerRegistrations,
  writeTmuxServerRegistrations,
} from "./tmux-server-registration.ts";
import { createTmuxSocketKeeper } from "./tmux-socket-keeper.ts";
import { createTmuxSocketWatch, socketFileMark } from "./tmux-socket-watch.ts";
import {
  createNativeTmuxServerOwner,
  type BuiltTmuxServerOwner,
  type NativeTmuxServerOwner,
} from "./tmux-server-owner.ts";
import { createTmuxServerPlaces, newTmuxServerId } from "./tmux-server-places.ts";
import { unixSocketPlace } from "./unix-socket-authority.ts";
import type { WorkspacePaneTmuxAuthority } from "./workspace-pane-creation.ts";
import {
  attachPaneStreamWebSocket,
  type PaneStreamWebSocketBoundary,
} from "../server/pane-stream-upgrade.ts";

/** Startup decides once whether the default owner is adopted, so a slow first answer is asked again. */
export const DEFAULT_SERVER_STARTUP_PROBE_ATTEMPTS = 3;

/** How long a client that asks why a server is offline waits for tmux itself. */
const OFFLINE_REASON_LIMIT_MS = 1_000;

/** How often the background liveness check looks at sockets and server pids (no subprocess). */
export const OWNER_SWEEP_INTERVAL_MS = 2_000;

/** Every owner decision as one structured line: what was retired, kept or built, and why (#840). */
export function logTmuxServerOwnersEvent(event: TmuxServerOwnersEvent): void {
  const { type, ...fields } = event;
  if (type === "owner-kept")
    logger.warn("tmux-server-owners", "probe failed; healthy owner kept", fields);
  else if (type === "owner-retired" && event.trigger === "owners-disposed")
    logger.debug("tmux-server-owners", "owner disposed with its daemon generation", fields);
  else if (type === "owner-retired")
    logger.warn("tmux-server-owners", "owner retired; its streams were closed", fields);
  else if (type === "retirement-unconfirmed")
    logger.warn("tmux-server-owners", "retirement evidence not confirmed; owner kept", fields);
  else if (type === "owner-create-failed")
    logger.warn("tmux-server-owners", "owner could not be built; server stays offline", fields);
  else logger.info("tmux-server-owners", "owner built", fields);
}

/** Adapts the established default owner without duplicating its control clients. */
export async function createEmbeddedTmuxServerOwners(options: {
  readonly localImages?: LocalImageOwner;
  readonly environmentId: string;
  readonly onDefaultScope?: (scope: TmuxServerScope) => Promise<void>;
  readonly defaultAuthority: WorkspacePaneTmuxAuthority;
  readonly defaultGeneration: string;
  readonly expectedDefaultProofDigest: string | null;
  readonly defaultOwner: Omit<NativeTmuxServerOwner, "serverId" | "generation">;
  readonly stateDirectory: string;
  readonly webSocketBaseUrl: string;
  readonly trackTeardown?: TrackTeardownStep;
  /**
   * The set of online servers changed while the daemon runs: one came online,
   * or one was retired. Clients that list servers only when told (the Home
   * view) would otherwise keep showing the old answer.
   */
  readonly onServersChanged?: () => void;
  /**
   * The daemon's own socket has a server that the default owner is not for:
   * the first one after a start without tmux, or one that replaced the last.
   */
  readonly onDefaultServerOwner?: (
    owner: Pick<BuiltTmuxServerOwner, "tmux" | "workspaceRegistry">,
  ) => void;
  /** Runs with every sweep, whatever the owners do. */
  readonly onSweep?: () => void;
  /** Whether the embedder watches for a new default server, to restart the generation. */
  readonly replacementWatched?: () => boolean;
}) {
  const path = join(options.stateDirectory, "tmux-servers.json");
  const places = createTmuxServerPlaces(
    join(options.stateDirectory, "tmux-server-places.json"),
    tmuxSelectorSocketPath,
  );
  const persisted = places.settle(readTmuxServerRegistrations(path));
  const save = (registrations: readonly TmuxServerRegistration[]): void => {
    writeTmuxServerRegistrations(path, registrations);
    places.remember(registrations);
  };
  const executable = options.defaultAuthority.executablePath;
  const probe = createDiagnosedTmuxServerProbe(executable);
  // A missed answer here would leave the default owner unadopted, and the
  // next server list would then replace it and drop its streams.
  let defaultProbe: TmuxServerProbeResult = null;
  // Without a server that answered at the start, nothing is asked here (#1257).
  const attempts =
    options.expectedDefaultProofDigest === null ? 0 : DEFAULT_SERVER_STARTUP_PROBE_ATTEMPTS;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    defaultProbe = await probe(options.defaultAuthority.socketSelector);
    if (isTmuxServerObservation(defaultProbe) || defaultProbe?.failure === "no-server") break;
    logger.warn("tmux-server-owners", "default server probe failed at startup", {
      attempt,
      attempts,
      ...(defaultProbe ?? { failure: "unknown" }),
    });
  }
  const defaultObservation = isTmuxServerObservation(defaultProbe) ? defaultProbe : null;
  let established = persisted.find(
    (entry) =>
      JSON.stringify(entry.selector) === JSON.stringify(options.defaultAuthority.socketSelector),
  );
  if (!established) {
    // The same socket by another path. This doesn't ask tmux, so the id stays
    // when tmux is slow (#1269). The daemon goes on with its own path: a link
    // can lead to another server later.
    const place = unixSocketPlace(tmuxSelectorSocketPath(options.defaultAuthority.socketSelector));
    const saved = persisted.find((entry) => places.isAt(entry, place));
    if (saved) established = { ...saved, selector: options.defaultAuthority.socketSelector };
  }
  if (!established && defaultObservation) {
    // At once, so that several servers that don't answer cost one time limit.
    const observations = await Promise.all(persisted.map(({ selector }) => probe(selector)));
    established = persisted.find((_, index) => {
      const observation = observations[index] ?? null;
      return (
        isTmuxServerObservation(observation) &&
        observation.fingerprint === defaultObservation.fingerprint
      );
    });
  }
  const defaultRegistration: TmuxServerRegistration = established ?? {
    serverId: newTmuxServerId(),
    label: "Default",
    selector: options.defaultAuthority.socketSelector,
  };
  let httpServer: Server | null = null;
  const boundaries = new Map<string, PaneStreamWebSocketBoundary>();
  const pending = new Map<string, NativeTmuxServerOwner>();
  const isCurrent = (owner: NativeTmuxServerOwner): boolean => {
    try {
      return (
        owners.current({ serverId: owner.serverId, generation: owner.generation })
          .paneStreamRuntime === owner.paneStreamRuntime
      );
    } catch {
      return false;
    }
  };
  const attachOwner = (route: string, owner: NativeTmuxServerOwner) => {
    pending.set(route, owner);
    if (httpServer)
      boundaries.set(
        route,
        attachPaneStreamWebSocket(httpServer, owner.paneStreamRuntime.coordinator, route, () =>
          isCurrent(owner),
        ),
      );
  };
  let builtForDefault: BuiltTmuxServerOwner | null = null;
  let defaultRetired = false;
  let defaultAdopted = false;
  /** The adopted default server is the only one, so the next one restarts the generation. */
  const newServerRestarts = (): boolean =>
    defaultAdopted &&
    builtForDefault === null &&
    owners.list().length <= 1 &&
    options.replacementWatched?.() === true;
  const retireDefault = async (retirement?: TmuxServerOwnerRetirement) => {
    if (defaultRetired) return;
    defaultRetired = true;
    if (retirementKeepsGeneration(retirement))
      logger.warn(
        "tmux-server-owners",
        "default owner retired; legacy default routes now answer 410",
        {
          serverId: defaultRegistration.serverId,
          generation: options.defaultGeneration,
          retirement,
        },
      );
    await options.defaultOwner.dispose(retirement);
  };
  /** An owner that is being made doesn't wait for a tmux that doesn't answer. */
  const stopping = new AbortController();
  const owners = new TmuxServerOwners<NativeTmuxServerOwner>({
    probe,
    serverSocketPresent: tmuxServerSocketPresent,
    serverSocketMark: (selector) => socketFileMark(tmuxSelectorSocketPath(selector)),
    selectorSocketRefuses: (selector) =>
      unixSocketRefusesConnections(tmuxSelectorSocketPath(selector)),
    serverProcessReplaced: tmuxServerProcessReplaced,
    newServerRestarts,
    onEvent: (event) => {
      logTmuxServerOwnersEvent(event);
      if (
        event.type === "owner-created" &&
        builtForDefault !== null &&
        builtForDefault.generation === event.generation
      ) {
        try {
          options.onDefaultServerOwner?.(builtForDefault);
        } catch (error) {
          logger.warn("tmux-server-owners", "the daemon's chats could not follow its server", {
            serverId: event.serverId,
            generation: event.generation,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (
        event.type === "owner-created" ||
        (event.type === "owner-retired" && event.trigger !== "owners-disposed")
      ) {
        try {
          options.onServersChanged?.();
        } catch {
          /* An announcement never decides ownership. */
        }
      }
    },
    persist: save,
    create: async (registration, scope, observation) => {
      // The default owner was never adopted (or already retired): the native
      // owner about to be built replaces it while the daemon stays up.
      if (registration.serverId === defaultRegistration.serverId)
        await retireDefault("server-replaced");
      const route = tmuxServerPaneStreamPath(scope);
      const owner = await createNativeTmuxServerOwner({
        localImages: options.localImages,
        environmentId: options.environmentId,
        ...scope,
        tmuxAuthority: observation.authority,
        nativeServerIdentity: observation.nativeServerIdentity,
        signal: stopping.signal,
        ...(options.trackTeardown ? { trackTeardown: options.trackTeardown } : {}),
        stateDirectory: join(options.stateDirectory, "server-owners", registration.serverId),
        webSocketUrl: new URL(route, options.webSocketBaseUrl).href,
      });
      attachOwner(route, owner);
      if (registration.serverId === defaultRegistration.serverId) builtForDefault = owner;
      return {
        ...owner,
        dispose: async (retirement?: TmuxServerOwnerRetirement) => {
          const boundary = boundaries.get(route);
          boundaries.delete(route);
          pending.delete(route);
          // The first shutdown call names the close reason; the boundary and
          // the owner then only join it.
          const streamsClosed = owner.paneStreamRuntime.coordinator.shutdown(
            paneStreamCloseForRetirement(retirement),
          );
          streamsClosed.catch(() => undefined);
          try {
            await boundary?.close();
          } finally {
            await owner.dispose(retirement);
          }
        },
      };
    },
  });
  try {
    if (
      defaultObservation &&
      defaultObservation.fingerprint === options.expectedDefaultProofDigest
    ) {
      const scope = {
        serverId: defaultRegistration.serverId,
        generation: options.defaultGeneration,
      };
      try {
        await options.onDefaultScope?.(scope);
        defaultAdopted = true;
      } catch (error) {
        // tmux can stop answering halfway. What was built is given up, and the
        // sweep builds an owner of its own once the server answers.
        logger.warn("tmux-server-owners", "the daemon starts without its tmux server", {
          step: "default-owner",
          error: error instanceof Error ? error.message : String(error),
        });
        void retireDefault("server-gone").catch(() => undefined);
      }
      if (defaultAdopted)
        owners.adopt(defaultRegistration, scope, defaultObservation, {
          ...options.defaultOwner,
          ...scope,
          dispose: retireDefault,
        });
    }
    owners.restore(defaultRegistration, persisted);
    save(owners.registrations());
  } catch (error) {
    await Promise.allSettled([owners.dispose(), retireDefault()]);
    throw error;
  }
  let stopRefusing: (() => void) | null = null;
  // Read routes no longer check liveness, so this does. While the adopted
  // default is the only server, its replacement belongs to the embedder's
  // restart adapter (tmuxAuthorityReplaced), which rebuilds the generation.
  // With that adapter, the sweep only says when the server is gone (#1089).
  const sweep = (): void => {
    if (defaultAdopted && !defaultRetired && owners.list().length <= 1 && !newServerRestarts())
      return;
    void owners.sweep().catch(() => undefined);
  };
  const socketWatch = createTmuxSocketWatch({
    paths: () => owners.registrations().map(({ selector }) => tmuxSelectorSocketPath(selector)),
    look: sweep,
  });
  socketWatch.update();
  const socketKeeper = createTmuxSocketKeeper();
  const sweepTimer = setInterval(() => {
    try {
      options.onSweep?.();
    } catch (error) {
      logger.warn("tmux-server-owners", "the embedder's part of a sweep failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    socketWatch.update();
    socketKeeper.keep(owners.liveSockets());
    sweep();
  }, OWNER_SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
  return {
    owners,
    isDefaultCurrent() {
      if (defaultRetired) return false;
      if (
        !defaultObservation ||
        defaultObservation.fingerprint !== options.expectedDefaultProofDigest
      )
        return true;
      try {
        owners.current({
          serverId: defaultRegistration.serverId,
          generation: options.defaultGeneration,
        });
        return true;
      } catch {
        return false;
      }
    },
    attach(server: Server) {
      if (httpServer) throw new Error("Server owner transport already attached");
      httpServer = server;
      stopRefusing = onUnservedUpgrade(
        server,
        (pathname) => pathname.startsWith("/v2/tmux-servers/") && !pending.has(pathname),
        410,
      );
      server.setMaxListeners(
        Math.max(
          server.getMaxListeners(),
          MAX_TMUX_SERVER_OWNERS + server.listenerCount("upgrade") + 4,
        ),
      );
      for (const [route, owner] of pending)
        boundaries.set(
          route,
          attachPaneStreamWebSocket(server, owner.paneStreamRuntime.coordinator, route, () =>
            isCurrent(owner),
          ),
        );
      // The start asked none of the servers that it didn't adopt.
      void owners.sweep().catch(() => undefined);
    },
    /**
     * Why each offline server is offline, by its id, for a client that asks.
     * Only a certain answer says that none runs: a full queue refuses like a
     * dead server (#1241).
     */
    offlineReasons: createSharedRead(async () => {
      const offline = new Set(
        owners.list().flatMap(({ state, serverId }) => (state === "offline" ? [serverId] : [])),
      );
      const asked = owners.registrations().filter(({ serverId }) => offline.has(serverId));
      const reasons = await Promise.all(
        asked.map(async ({ serverId, selector }) => {
          const { answer } = await askTmuxAsync(
            {
              executable,
              environment: tmuxClientEnvironment(process.env, executable),
              select: selector.kind === "path" ? ["-S", selector.path] : ["-L", selector.name],
            },
            ["display-message", "-p", ""],
            undefined,
            { limitMs: OFFLINE_REASON_LIMIT_MS },
          );
          return [serverId, answer === "no-server" ? "no-server" : "not-answering"] as const;
        }),
      );
      return new Map<string, TmuxServerOfflineReason>(reasons);
    }),
    async dispose(retirement: "shutdown" | "generation-restart" = "shutdown") {
      stopping.abort();
      clearInterval(sweepTimer);
      socketWatch.close();
      stopRefusing?.();
      await owners.dispose(retirement);
    },
    /** Legacy default routes remain bound to their original authority; never retarget. */
    get defaultRetired() {
      return defaultRetired;
    },
    /** Someone took the daemon's own server, which it once had, off the server list. */
    get defaultRemoved() {
      const own = tmuxSelectorSocketPath(options.defaultAuthority.socketSelector);
      return (
        defaultRetired &&
        !owners
          .registrations()
          .some(
            ({ serverId, selector }) =>
              serverId === defaultRegistration.serverId || tmuxSelectorSocketPath(selector) === own,
          )
      );
    },
    newServerRestarts,
  };
}
