import { runtimeOwnedPath } from "./runtime-namespace.ts";
/**
 * Workspace registry — runtime list of projects the daemon is serving.
 *
 * Replaces the legacy single-session TMUX_IDE_SESSION env coupling so a
 * single daemon can host N concurrent projects (goal 12, T065).
 *
 * Persisted at ~/.tmux-ide/workspaces.json via atomic temp+rename. On
 * `load()` the registry reconciles itself against `tmux list-sessions`
 * output and drops entries whose session no longer exists.
 *
 * Distinct from project-registry.ts — that one is a long-lived
 * "bookmark list" of projects the user knows about (probed metadata).
 * This one tracks live workspaces and is reconciled with tmux on boot.
 */

import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { WorkspaceSchemaZ, type Workspace } from "@tmux-ide/contracts";
import {
  resolveRuntimeNamespace,
  runtimeTmuxArgs,
  runtimeTmuxEnvironment,
} from "./runtime-namespace.ts";
import {
  leftBehind,
  movesWhileAway,
  parseSessionInventory,
  SESSION_INVENTORY_FORMAT,
  standAsideName,
  type ListedSession,
} from "./workspace-session-names.ts";

const RegistryFileSchemaZ = z.object({
  version: z.literal(1),
  workspaces: z.array(WorkspaceSchemaZ),
  /**
   * The live id of each workspace's session, by workspace name. It finds a
   * session that got another name while no daemon was running. Older versions
   * ignore it.
   */
  liveSessions: z.record(z.string(), z.string()).optional().catch(undefined),
});

type RegistryFile = z.infer<typeof RegistryFileSchemaZ>;

export type WorkspaceRegistrySessionInventory =
  | {
      readonly status: "authoritative";
      readonly sessions: readonly string[];
      /** The same sessions with their ids, when the source has them. */
      readonly listed?: readonly ListedSession[];
    }
  | { readonly status: "unavailable"; readonly detail: string }
  | { readonly status: "ambiguous"; readonly detail: string };

export type ListSessionsFn = () => readonly string[] | WorkspaceRegistrySessionInventory;

export type WorkspaceRegistryLoadResult =
  | {
      readonly status: "authoritative";
      readonly sessions: readonly string[];
      readonly removed: readonly string[];
    }
  | { readonly status: "preserved"; readonly reason: "unavailable" | "ambiguous" };

export const WORKSPACE_REGISTRY_TMUX_TIMEOUT_MS = 2_000;

type WorkspaceRegistryExecFileSync = (
  file: string,
  args: readonly string[],
  options: {
    readonly encoding: "utf-8";
    readonly stdio: readonly ["ignore", "pipe", "pipe"];
    readonly timeout: number;
    readonly env: NodeJS.ProcessEnv;
  },
) => string;

export interface WorkspaceRegistryOptions {
  /** Override registry dir for tests. Defaults to ~/.tmux-ide. */
  dir?: string;
  /** Inject a tmux list-sessions implementation (defaults to bridge). */
  listSessions?: ListSessionsFn;
}

function sessionInventory(raw: string): WorkspaceRegistrySessionInventory {
  const listed = parseSessionInventory(raw);
  return {
    status: "authoritative",
    sessions: listed.map(({ sessionName }) => sessionName),
    ...(listed.length > 0 && { listed }),
  };
}

function isSessionInventory(
  value: readonly string[] | WorkspaceRegistrySessionInventory,
): value is WorkspaceRegistrySessionInventory {
  return !Array.isArray(value);
}

export interface AddWorkspaceInput {
  name: string;
  sessionName?: string;
  projectDir: string;
  ideConfigPath?: string | null;
  configKind?: "workspace" | "legacy" | "none";
  configPath?: string | null;
  hasWorkspaceConfig?: boolean;
  /** Override Date.now() for deterministic tests. */
  now?: () => Date;
  /** Live-only workspace; never serialized to workspaces.json. */
  persistence?: "durable" | "volatile";
}

export class WorkspaceAlreadyExistsError extends Error {
  readonly code = "ALREADY_EXISTS";
  constructor(name: string) {
    super(`Workspace "${name}" already exists`);
    this.name = "WorkspaceAlreadyExistsError";
  }
}

export class WorkspaceNotFoundError extends Error {
  readonly code = "NOT_FOUND";
  constructor(name: string) {
    super(`Workspace "${name}" not found`);
    this.name = "WorkspaceNotFoundError";
  }
}

/**
 * Thin wrapper around the shared module emitter so consumers can subscribe
 * with typed events without depending on EventEmitter directly.
 */
export type WorkspaceEvent =
  | { type: "workspace.added"; workspace: Workspace }
  /** Its tmux session has another name (see `renameSession`). */
  | { type: "workspace.renamed"; workspace: Workspace }
  | { type: "workspace.removed"; name: string };

export class WorkspaceRegistry {
  private readonly dir: string;
  private readonly listSessions: ListSessionsFn;
  private readonly emitter = new EventEmitter();
  private workspaces: Workspace[] = [];
  private readonly volatileNames = new Set<string>();
  /** The last live session of a workspace by its name, also after it ended. */
  private readonly liveSessions = new Map<string, string>();
  /**
   * The own session name of a workspace that stands aside: its session ended,
   * and another one has the name now. It gets the name back once that is free.
   */
  private readonly aside = new Map<string, string>();
  private loaded = false;

  constructor(options: WorkspaceRegistryOptions = {}) {
    this.dir = options.dir ?? resolveRuntimeNamespace().registryDir;
    this.listSessions = options.listSessions ?? defaultListSessions;
    this.emitter.setMaxListeners(0);
  }

  /**
   * Load workspaces from disk and reconcile against live tmux sessions.
   * Drops entries whose tmux session is gone (silently — they were
   * persisted by a prior daemon invocation that may have crashed).
   * A session that only has another name by now is not gone.
   *
   * Safe to call repeatedly; subsequent calls re-reconcile.
   */
  async load(
    listSessions: ListSessionsFn = this.listSessions,
  ): Promise<WorkspaceRegistryLoadResult> {
    const { workspaces: fromDisk, liveSessions: savedIds = {} } = this.readDisk();
    this.liveSessions.clear();
    this.aside.clear();
    for (const [name, id] of Object.entries(savedIds)) this.liveSessions.set(name, id);
    let inventory: WorkspaceRegistrySessionInventory;
    try {
      const observed = listSessions();
      inventory = isSessionInventory(observed)
        ? observed
        : { status: "authoritative", sessions: observed };
    } catch (error) {
      inventory = workspaceRegistryInventoryFailure(error);
    }
    if (inventory.status !== "authoritative") {
      // Absence of an authoritative inventory is not proof that a session
      // died. Preserve the durable rows byte-for-byte until the same tmux
      // authority can answer successfully.
      this.workspaces = fromDisk;
      this.loaded = true;
      return { status: "preserved", reason: inventory.status };
    }
    const { listed = [] } = inventory;
    const live = new Set(inventory.sessions);
    this.workspaces = fromDisk;
    const { next } = this.plan(
      movesWhileAway(fromDisk, this.liveSessions, listed),
      live,
      leftBehind(fromDisk, this.liveSessions, listed),
    );
    const reconciled = next.filter((w) => live.has(w.sessionName) || this.aside.has(w.name));
    const kept = new Set(reconciled.map(({ name }) => name));
    const removed = fromDisk.map(({ name }) => name).filter((name) => !kept.has(name));
    for (const name of removed) this.liveSessions.delete(name);
    this.workspaces = reconciled;
    this.loaded = true;
    // Commands load too, beside the daemon, so only write what has to change. The
    // daemon saves the ids with its first list.
    if (removed.length > 0 || reconciled.some((w) => !fromDisk.includes(w))) {
      this.writeDisk();
    }
    return { status: "authoritative", sessions: [...inventory.sessions], removed };
  }

  list(): Workspace[] {
    return [...this.workspaces];
  }

  get(name: string): Workspace | null {
    return this.workspaces.find((w) => w.name === name) ?? null;
  }

  has(name: string): boolean {
    return this.workspaces.some((w) => w.name === name);
  }

  /** Whether this entry is discovered live state, never durable user intent. */
  isVolatile(name: string): boolean {
    return this.volatileNames.has(name);
  }

  /** Commit explicit user intent without replacing a discovered identity. */
  persist(name: string): Workspace {
    const workspace = this.get(name);
    if (!workspace) throw new WorkspaceNotFoundError(name);
    if (!this.volatileNames.delete(name)) return workspace;
    try {
      this.writeDisk();
    } catch (error) {
      this.volatileNames.add(name);
      throw error;
    }
    return workspace;
  }

  add(input: AddWorkspaceInput): Workspace {
    if (this.has(input.name)) {
      throw new WorkspaceAlreadyExistsError(input.name);
    }
    const now = (input.now ?? (() => new Date()))();
    const workspace: Workspace = {
      name: input.name,
      sessionName: input.sessionName ?? input.name,
      projectDir: input.projectDir,
      ideConfigPath: input.ideConfigPath ?? null,
      configKind: input.configKind,
      configPath: input.configPath,
      hasWorkspaceConfig: input.hasWorkspaceConfig,
      addedAt: now.toISOString(),
    };
    const previous = this.workspaces;
    this.workspaces = [...previous, workspace];
    if (input.persistence === "volatile") this.volatileNames.add(workspace.name);
    try {
      this.writeDisk();
    } catch (error) {
      this.workspaces = previous;
      this.volatileNames.delete(workspace.name);
      throw error;
    }
    this.emitter.emit("workspace.added", workspace);
    return workspace;
  }

  /**
   * Follow a tmux session rename.
   *
   * The workspace NAME is the desktop catalog's identity and never moves —
   * every renderer reference, route parameter and persisted layout document is
   * keyed on it. Only the tmux session name changes. Without this, a rename
   * would orphan the entry: `load()` reconciles against `tmux list-sessions`
   * and drops any workspace whose session name is not live, so the workspace
   * would silently vanish on the next daemon start.
   */
  renameSession(name: string, sessionName: string): Workspace {
    const existing = this.get(name);
    if (!existing) throw new WorkspaceNotFoundError(name);
    if (existing.sessionName === sessionName) return existing;
    this.move(new Map([[name, sessionName]]));
    return this.get(name)!;
  }

  /**
   * What the workspaces look like after `moves` (session names by workspace).
   *
   * A session has one workspace, or it can't be opened. So a saved workspace
   * that still has the name of a moved session stands aside: its own session
   * ended, or has another name and is found by its id. It is never removed.
   * Two workspaces that were made for the same session stay together.
   */
  private plan(
    moves: ReadonlyMap<string, string>,
    listed: ReadonlySet<string>,
    behind: ReadonlySet<string> = new Set(),
  ): { next: Workspace[]; discovered: Workspace[] } {
    const movedTo = new Map<string, string[]>();
    const discovered: Workspace[] = [];
    for (const w of this.workspaces) {
      const now = moves.get(w.name);
      if (now === undefined || now === w.sessionName) continue;
      movedTo.set(now, [...(movedTo.get(now) ?? []), w.name]);
    }
    const taken = new Set([...listed, ...this.workspaces.map((w) => w.sessionName)]);
    const next: Workspace[] = [];
    for (const w of this.workspaces) {
      const sessionName = moves.get(w.name);
      if (sessionName !== undefined) {
        this.aside.delete(w.name);
        next.push(sessionName === w.sessionName ? w : { ...w, sessionName });
        continue;
      }
      const newcomers = movedTo.get(w.sessionName) ?? [];
      if (newcomers.length > 0 && this.isVolatile(w.name)) {
        // tmux has the new name first. A listing in between discovers it as a
        // session of its own.
        discovered.push(w);
        continue;
      }
      const own = this.liveSessions.get(w.name);
      const loses = newcomers.some((n) => !own || this.liveSessions.get(n) !== own);
      if (!loses && !behind.has(w.name)) {
        next.push(w);
        continue;
      }
      const name = standAsideName(w.sessionName, taken);
      taken.add(name);
      this.aside.set(w.name, w.sessionName);
      next.push({ ...w, sessionName: name });
    }
    const used = new Set(next.map((w) => w.sessionName));
    return {
      discovered,
      next: next.map((w) => {
        const sessionName = this.aside.get(w.name);
        if (sessionName === undefined || used.has(sessionName)) return w;
        this.aside.delete(w.name);
        used.add(sessionName);
        return { ...w, sessionName };
      }),
    };
  }

  private move(moves: ReadonlyMap<string, string>, listed: ReadonlySet<string> = new Set()): void {
    const previous = this.workspaces;
    const aside = new Map(this.aside);
    const { next, discovered } = this.plan(moves, listed);
    const changed = next.filter((w) => !previous.includes(w));
    if (changed.length === 0 && discovered.length === 0) return;
    this.workspaces = next;
    try {
      this.writeDisk();
    } catch (error) {
      this.workspaces = previous;
      this.aside.clear();
      for (const [name, sessionName] of aside) this.aside.set(name, sessionName);
      throw error;
    }
    for (const w of discovered) {
      this.volatileNames.delete(w.name);
      this.liveSessions.delete(w.name);
    }
    // Moved first: a session keeps a workspace all the time.
    changed.sort((a, b) => Number(moves.has(b.name)) - Number(moves.has(a.name)));
    for (const w of changed) this.emitter.emit("workspace.renamed", w);
    for (const w of discovered) this.emitter.emit("workspace.removed", w.name);
  }

  /** True when a saved workspace has another session than before. */
  private rememberSessions(
    workspaces: readonly Workspace[],
    listed: readonly ListedSession[],
  ): boolean {
    const ids = new Map(listed.map((session) => [session.sessionName, session.liveSessionId]));
    let learned = false;
    for (const { name, sessionName } of workspaces) {
      const id = ids.get(sessionName);
      // Without one its session ended. The id stays: another session is not that one.
      if (id === undefined || this.liveSessions.get(name) === id) continue;
      this.liveSessions.set(name, id);
      learned ||= !this.volatileNames.has(name);
    }
    return learned;
  }

  /**
   * Follow the sessions that got another name without this registry: in tmux
   * itself, or by a rename that tmux finished after we stopped waiting. An id
   * stays with its session, so another session with the old name isn't taken.
   *
   * `before` is `sessionNames()` from before tmux was asked: a workspace that
   * was renamed since then is newer than the list.
   */
  followSessions(listed: readonly ListedSession[], before: ReadonlyMap<string, string>): void {
    const names = new Map(listed.map((session) => [session.liveSessionId, session.sessionName]));
    const isSettled = (w: Workspace) => before.get(w.name) === w.sessionName;
    const newer = new Set(
      this.workspaces
        .filter((w) => !isSettled(w) && !this.isVolatile(w.name))
        .map((w) => w.sessionName),
    );
    const moves = new Map<string, string>();
    for (const w of this.workspaces.filter(isSettled)) {
      // A discovered workspace isn't kept: the list makes one for the new name.
      if (this.isVolatile(w.name)) continue;
      const now = names.get(this.liveSessions.get(w.name) ?? "");
      if (now !== undefined && !newer.has(now)) moves.set(w.name, now);
    }
    const settled = new Set(this.workspaces.filter(isSettled).map((w) => w.name));
    this.move(moves, new Set(names.values()));
    const learned = this.rememberSessions(
      this.workspaces.filter((w) => settled.has(w.name)),
      listed,
    );
    if (!learned) return;
    try {
      this.writeDisk();
    } catch {
      // The list itself is good. The ids go to disk with the next change.
    }
  }

  /** The session name of every workspace now, for `followSessions`. */
  sessionNames(): ReadonlyMap<string, string> {
    return new Map(this.workspaces.map(({ name, sessionName }) => [name, sessionName]));
  }

  remove(name: string): void {
    if (!this.has(name)) {
      throw new WorkspaceNotFoundError(name);
    }
    this.workspaces = this.workspaces.filter((w) => w.name !== name);
    this.volatileNames.delete(name);
    this.liveSessions.delete(name);
    this.aside.delete(name);
    this.writeDisk();
    this.emitter.emit("workspace.removed", name);
  }

  /** Subscribe to workspace.added | workspace.renamed | workspace.removed events. */
  on<E extends WorkspaceEvent["type"]>(
    event: E,
    handler: (
      payload: Extract<WorkspaceEvent, { type: E }> extends { workspace: Workspace }
        ? Workspace
        : string,
    ) => void,
  ): () => void {
    this.emitter.on(event, handler as (...args: unknown[]) => void);
    return () => this.emitter.off(event, handler as (...args: unknown[]) => void);
  }

  // ----------------- io -----------------

  private filePath(): string {
    return runtimeOwnedPath(join(this.dir, "workspaces.json"));
  }

  private readDisk(): RegistryFile {
    const empty: RegistryFile = { version: 1, workspaces: [] };
    const path = this.filePath();
    if (!existsSync(path)) return empty;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf-8"));
    } catch {
      return empty;
    }
    const result = RegistryFileSchemaZ.safeParse(parsed);
    return result.success ? result.data : empty;
  }

  private writeDisk(): void {
    const path = this.filePath();
    mkdirSync(dirname(path), { recursive: true });
    const workspaces = this.workspaces.filter(({ name }) => !this.volatileNames.has(name));
    const ids = workspaces.flatMap(({ name }) => {
      const id = this.liveSessions.get(name);
      return id === undefined ? [] : [[name, id] as const];
    });
    const file: RegistryFile = {
      version: 1,
      workspaces,
      ...(ids.length > 0 && { liveSessions: Object.fromEntries(ids) }),
    };
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(file, null, 2) + "\n");
    renameSync(tmp, path);
  }

  /** @internal Test-only: assert the registry is loaded. */
  _isLoaded(): boolean {
    return this.loaded;
  }
}

// ---------------------------------------------------------------------------
// Default singleton — the daemon process holds one registry; HTTP handlers
// import it via getDefaultWorkspaceRegistry().
// ---------------------------------------------------------------------------

let _default: WorkspaceRegistry | null = null;
let _defaultNamespaceKey: string | null = null;

export function getDefaultWorkspaceRegistry(): WorkspaceRegistry {
  const namespaceKey = resolveRuntimeNamespace().registryDir;
  if (!_default || _defaultNamespaceKey !== namespaceKey) {
    _default = new WorkspaceRegistry({ dir: namespaceKey });
    _defaultNamespaceKey = namespaceKey;
  }
  return _default;
}

/** @internal Test hook: replace the singleton. */
export function _setDefaultWorkspaceRegistryForTests(registry: WorkspaceRegistry | null): void {
  _default = registry;
  _defaultNamespaceKey = registry ? resolveRuntimeNamespace().registryDir : null;
}

function errorDetail(error: unknown): string {
  if (typeof error !== "object" || error === null) return String(error);
  const stderr = "stderr" in error ? error.stderr : null;
  if (typeof stderr === "string" && stderr.length > 0) return stderr;
  if (Buffer.isBuffer(stderr) && stderr.length > 0) return stderr.toString("utf8");
  return error instanceof Error ? error.message : String(error);
}

function workspaceRegistryInventoryFailure(error: unknown): WorkspaceRegistrySessionInventory {
  const chain: unknown[] = [];
  let cursor: unknown = error;
  while (chain.length < 5 && cursor !== null && cursor !== undefined) {
    chain.push(cursor);
    cursor =
      typeof cursor === "object" && cursor !== null && "cause" in cursor ? cursor.cause : undefined;
  }
  const codes = new Set(
    chain.flatMap((candidate) =>
      typeof candidate === "object" && candidate !== null && "code" in candidate
        ? [String(candidate.code)]
        : [],
    ),
  );
  const detail = errorDetail(error);
  const normalized = chain.map(errorDetail).join("\n").toLowerCase();
  if (
    codes.has("ETIMEDOUT") ||
    codes.has("ENOENT") ||
    codes.has("TMUX_UNAVAILABLE") ||
    normalized.includes("failed to connect to server") ||
    normalized.includes("no server running") ||
    normalized.includes("error connecting to") ||
    normalized.includes("connection refused")
  ) {
    return { status: "unavailable", detail };
  }
  return { status: "ambiguous", detail };
}

/** Read an inventory through a daemon-generation-pinned tmux runner. */
export function readWorkspaceRegistrySessionInventory(
  runTmux: (args: readonly string[]) => string,
): WorkspaceRegistrySessionInventory {
  try {
    return sessionInventory(runTmux(["list-sessions", "-F", SESSION_INVENTORY_FORMAT]));
  } catch (error) {
    return workspaceRegistryInventoryFailure(error);
  }
}

export function listTmuxSessionsForWorkspaceRegistry(
  run: WorkspaceRegistryExecFileSync,
): WorkspaceRegistrySessionInventory {
  try {
    const raw = run("tmux", runtimeTmuxArgs(["list-sessions", "-F", SESSION_INVENTORY_FORMAT]), {
      env: runtimeTmuxEnvironment(),
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: WORKSPACE_REGISTRY_TMUX_TIMEOUT_MS,
    });
    return sessionInventory(raw);
  } catch (error) {
    return workspaceRegistryInventoryFailure(error);
  }
}

function defaultListSessions(): WorkspaceRegistrySessionInventory {
  // Lazy import keeps tmux-bridge optional for test environments that
  // don't have tmux available; tests inject a stub instead.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
  return listTmuxSessionsForWorkspaceRegistry(execFileSync as WorkspaceRegistryExecFileSync);
}
