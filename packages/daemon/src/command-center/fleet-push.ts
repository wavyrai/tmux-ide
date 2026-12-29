/**
 * #979: push frames on `/ws/events` for clients that negotiated them. The
 * catalog and agent rows are built in-process from the same projections the
 * tmux-servers routes answer with, so a pushed frame equals what a refetch
 * would return. Wire contract: `packages/contracts/src/daemon-events.ts`.
 */
import { createHash } from "node:crypto";
import {
  DaemonEventAgentsChangedFrameSchemaZ,
  DaemonEventFleetCatalogFrameSchemaZ,
  DaemonEventPushGrantSchemaZ,
  FLEET_CATALOG_PUSH_MAX_BYTES,
  FLEET_CATALOG_PUSH_MAX_SERVERS,
  FleetCatalogPushSchemaZ,
  type DaemonEventAgentsChangedFrame,
  type DaemonEventFleetCatalogFrame,
  type DaemonEventPushGrant,
  type FleetCatalogPush,
  type PushedAgent,
  type TmuxServerDescriptor,
  type TmuxServerScope,
} from "@tmux-ide/contracts";
import type { NativeTmuxServerOwner } from "../lib/tmux-server-owner.ts";
import type { SessionFavicon } from "../lib/session-favicon.ts";
import {
  DaemonFleetFactsObserver,
  createSharedFleetFactsReaders,
  type DaemonFleetFactsObserverOptions,
} from "./daemon-fleet-facts-observer.ts";
import { EVENT_FRAME_ACCESS, decisionAllows } from "./access-decisions.ts";
import type { DeviceGrant } from "./device-access.ts";
import { createTmuxServerPresence } from "../lib/tmux-server-presence.ts";
import {
  projectTmuxServerSessionRows,
  readTmuxServerApplicationShell,
  readTmuxServerSessionRows,
} from "./tmux-servers.ts";

/** Global catalog changes within this window share one catalog read. */
export const FLEET_CATALOG_PUSH_COALESCE_MS = 50;
/** The app's `/ws/events` socket refuses larger messages. */
export const PUSH_FRAME_MAX_BYTES = FLEET_CATALOG_PUSH_MAX_BYTES;
/** One fleet-facts observer per registered server, as many as the daemon owns. */
export const MAX_SERVER_FLEET_OBSERVERS = 16;

/**
 * The grants for one `/ws/events` upgrade: the known tokens of `push=`, in
 * canonical order. Only a semantic, owner-authorized socket is granted
 * anything: the catalog and agent rows are owner-only over HTTP too.
 */
export function negotiatePush(
  requested: string | null,
  socket: {
    readonly mode: "legacy" | "semantic";
    /** The owner, or a device that may read events. */
    readonly ownerAuthorized: boolean;
    readonly device?: DeviceGrant | null;
  },
): DaemonEventPushGrant[] {
  if (requested === null || socket.mode !== "semantic" || !socket.ownerAuthorized) return [];
  const asked = new Set(requested.split(",").map((token) => token.trim()));
  const { device } = socket;
  return DaemonEventPushGrantSchemaZ.options.filter(
    (grant) =>
      asked.has(grant) &&
      (!device ||
        grant !== "machines" ||
        decisionAllows(EVENT_FRAME_ACCESS["machines.registry"], device.rights)),
  );
}

/** 16 lowercase hex of sha256 over `mime + "\0" + data`. */
export function faviconDigest(favicon: { readonly mime: string; readonly data: string }): string {
  return createHash("sha256").update(`${favicon.mime}\0${favicon.data}`).digest("hex").slice(0, 16);
}

export type FleetPushOwner = Pick<
  NativeTmuxServerOwner,
  | "catalog"
  | "workspaceRegistry"
  | "terminalInventoryRuntime"
  | "readFleetFacts"
  | "nativeServerIdentity"
>;

export interface FleetPushOwners {
  observe(): Promise<readonly TmuxServerDescriptor[]>;
  list(): readonly TmuxServerDescriptor[];
  current(scope: TmuxServerScope): FleetPushOwner;
  withOwner<R>(scope: TmuxServerScope, work: (owner: FleetPushOwner) => Promise<R>): Promise<R>;
}

export interface FleetPushSource {
  readonly owners: FleetPushOwners;
  readonly resolveSessionFavicon: (sessionPath: string) => Promise<SessionFavicon | null>;
  /** The server the daemon's own fleet observer reads, while it is adopted and current. */
  readonly defaultScope: () => TmuxServerScope | null;
}

/** Exactly `GET api/v1/tmux-servers` and each online server's version 3 sessions. */
export async function readFleetCatalogPush(source: FleetPushSource): Promise<FleetCatalogPush> {
  const servers = await source.owners.observe();
  if (servers.length > FLEET_CATALOG_PUSH_MAX_SERVERS) throw new RangeError("Too many servers");
  const sessions = [];
  for (const descriptor of servers) {
    if (descriptor.state !== "online") continue;
    const server = { serverId: descriptor.serverId, generation: descriptor.generation };
    const { rows, favicons } = await source.owners.withOwner(server, (owner) =>
      readTmuxServerSessionRows(owner, source.resolveSessionFavicon),
    );
    sessions.push({
      server,
      sessions: projectTmuxServerSessionRows(rows, favicons, true).map(({ favicon, ...row }) => ({
        ...row,
        faviconDigest: favicon ? faviconDigest(favicon) : null,
      })),
    });
  }
  return FleetCatalogPushSchemaZ.parse({ servers, sessions });
}

function fits(frame: unknown): boolean {
  return Buffer.byteLength(JSON.stringify(frame), "utf8") <= PUSH_FRAME_MAX_BYTES;
}

/** A frame the app can take: over 64 KiB, or not valid, it carries `catalog: null`. */
export function fleetCatalogFrame(
  readStart: number,
  catalog: FleetCatalogPush | null,
): DaemonEventFleetCatalogFrame {
  const empty: DaemonEventFleetCatalogFrame = { type: "fleet.catalog", readStart, catalog: null };
  if (catalog === null) return empty;
  const parsed = DaemonEventFleetCatalogFrameSchemaZ.safeParse({ ...empty, catalog });
  return parsed.success && fits(parsed.data) ? parsed.data : empty;
}

type ApplicationShellProjection = NonNullable<
  Awaited<ReturnType<typeof readTmuxServerApplicationShell>>
>;

/** The sidebar agents joined with their available pane, as the app's agent read builds them. */
export function pushedAgents(projection: ApplicationShellProjection): PushedAgent[] {
  return projection.workspace.sidebar.agents.map((agent) => {
    const pane =
      agent.paneId === null
        ? undefined
        : projection.terminalInventory.resources.find(
            (resource) =>
              resource.id === agent.paneId &&
              resource.attachability.status === "available" &&
              resource.attachability.semanticPaneId === agent.paneId,
          );
    return {
      ...agent,
      windowResourceId: pane?.windowResourceId ?? null,
      nativeIdentity: pane?.nativeIdentity ?? null,
      interactionEndpoint: pane?.interactionEndpoint ?? null,
    };
  });
}

/**
 * What an agent flip can push for one session:
 * - `frame`: an `agents.changed` frame; a failed or oversized shell read
 *   gives `observation: null`, so the app re-reads that session;
 * - `gone`: the session or its unique workspace is gone, nothing to re-read;
 * - `unreadable`: the session could not be read (a tmux error or timeout, or
 *   a replaced server), so the app must be told to re-read the fleet.
 */
export type AgentsChangedRead =
  | { readonly status: "frame"; readonly frame: DaemonEventAgentsChangedFrame }
  | { readonly status: "gone" }
  | { readonly status: "unreadable" };

/** One session's agents for an `agents.changed` frame. */
export async function readAgentsChangedFrame(
  source: FleetPushSource,
  server: TmuxServerScope,
  sessionName: string,
  readStart: number,
): Promise<AgentsChangedRead> {
  let target: { liveSessionId: string; workspaceName: string } | null;
  try {
    target = await source.owners.withOwner(server, async (owner) => {
      const row = (await owner.catalog()).find((session) => session.sessionName === sessionName);
      const aliases = owner.workspaceRegistry
        .list()
        .filter((workspace) => workspace.sessionName === sessionName);
      return row && aliases.length === 1
        ? { liveSessionId: row.liveSessionId, workspaceName: aliases[0]!.name }
        : null;
    });
  } catch {
    return { status: "unreadable" };
  }
  if (!target) return { status: "gone" };
  const frame = { type: "agents.changed" as const, readStart, server, ...target };
  const unavailable = DaemonEventAgentsChangedFrameSchemaZ.safeParse({
    ...frame,
    observation: null,
  });
  if (!unavailable.success) return { status: "unreadable" };
  const framed = (value: DaemonEventAgentsChangedFrame): AgentsChangedRead => ({
    status: "frame",
    frame: value,
  });
  try {
    const projection = await source.owners.withOwner(server, (owner) =>
      readTmuxServerApplicationShell(owner, target.workspaceName, target.liveSessionId, {
        chats: true,
      }),
    );
    if (!projection) return framed(unavailable.data);
    const parsed = DaemonEventAgentsChangedFrameSchemaZ.safeParse({
      ...frame,
      observation: { projectName: projection.project.name, agents: pushedAgents(projection) },
    });
    return framed(parsed.success && fits(parsed.data) ? parsed.data : unavailable.data);
  } catch {
    return framed(unavailable.data);
  }
}

export interface ServerFleetObserverCallbacks {
  /** A session, pane or adoption changed on a non-default server. */
  readonly onCatalogChanged: (server: TmuxServerScope) => void;
  readonly onAgentSessionsChanged: (server: TmuxServerScope, sessions: readonly string[]) => void;
}

/**
 * One fleet-facts observer per registered online server other than the
 * daemon's own (which ws-events observes already), held while any client
 * keeps the fleet catalog live. Each reads its server's `list-panes -a`
 * through that server's generation-fenced owner.
 */
export class ServerFleetObserverPool {
  readonly #source: () => FleetPushSource | null;
  readonly #callbacks: ServerFleetObserverCallbacks;
  readonly #observerOptions: Partial<DaemonFleetFactsObserverOptions>;
  readonly #observers = new Map<
    string,
    { readonly scope: TmuxServerScope; readonly observer: DaemonFleetFactsObserver }
  >();
  #demand = 0;

  constructor(options: {
    readonly source: () => FleetPushSource | null;
    readonly callbacks: ServerFleetObserverCallbacks;
    readonly observerOptions?: Partial<DaemonFleetFactsObserverOptions>;
  }) {
    this.#source = options.source;
    this.#callbacks = options.callbacks;
    this.#observerOptions = options.observerOptions ?? {};
  }

  acquire(): () => void {
    this.#demand += 1;
    this.reconcile();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#demand = Math.max(0, this.#demand - 1);
      this.reconcile();
    };
  }

  /** Match the observers to the registered online servers. */
  reconcile(): void {
    const source = this.#source();
    const wanted = new Map<string, TmuxServerScope>();
    if (source && this.#demand > 0) {
      const own = source.defaultScope();
      for (const server of source.owners.list()) {
        if (server.state !== "online") continue;
        if (own && own.serverId === server.serverId && own.generation === server.generation)
          continue;
        if (wanted.size >= MAX_SERVER_FLEET_OBSERVERS) break;
        wanted.set(server.serverId, { serverId: server.serverId, generation: server.generation });
      }
    }
    for (const [serverId, entry] of this.#observers) {
      if (wanted.get(serverId)?.generation === entry.scope.generation) continue;
      entry.observer.stop();
      this.#observers.delete(serverId);
    }
    for (const [serverId, scope] of wanted) {
      if (this.#observers.has(serverId) || !source) continue;
      const observer = this.#create(source, scope);
      this.#observers.set(serverId, { scope, observer });
      observer.acquire(["sessions", "adopted", "agents"]);
    }
  }

  #create(source: FleetPushSource, scope: TmuxServerScope): DaemonFleetFactsObserver {
    let server: FleetPushOwner["nativeServerIdentity"];
    try {
      server = source.owners.current(scope).nativeServerIdentity;
    } catch {
      // It ended meanwhile; its observer stops at the next reconcile.
    }
    const presence = createTmuxServerPresence({ server: () => server });
    const readers = createSharedFleetFactsReaders(
      presence.observe((_args, signal) => source.owners.current(scope).readFleetFacts(signal)),
      presence.absent,
    );
    // Sessions, topology and adoption can all change in one read: one change.
    let queued = false;
    const changed = () => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        this.#callbacks.onCatalogChanged(scope);
      });
    };
    return new DaemonFleetFactsObserver({
      ...readers,
      ...this.#observerOptions,
      onSessionsChanged: changed,
      onTerminalTopologyChanged: changed,
      onAdoptedChanged: changed,
      onAgentSessionsChanged: (sessions) => this.#callbacks.onAgentSessionsChanged(scope, sessions),
      // Turn receipts name only a session; they stay with the daemon's own server.
      onAgentTurnCompleted: () => undefined,
    });
  }

  stop(): void {
    this.#demand = 0;
    this.reconcile();
  }

  /** Observed servers, for tests and diagnostics. */
  servers(): readonly TmuxServerScope[] {
    return [...this.#observers.values()].map(({ scope }) => scope);
  }

  /** Test-only: one read on every observer. */
  async runOnce(): Promise<void> {
    await Promise.all([...this.#observers.values()].map(({ observer }) => observer.runOnce()));
  }
}
