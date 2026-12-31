import { NativeSurfaceLocationSchema } from "../lib/native-surface-context.ts";
import { mountTmuxServerHistoryAnchorRoute } from "./tmux-server-history-anchor.ts";
import { mountTmuxServerDiagnosticsRoute } from "./tmux-server-diagnostics.ts";
import { WindowSplitLayoutUnavailable } from "../terminal/mirror/window-split-authority.ts";
import { streamTmuxInteractions } from "./tmux-server-interaction-events.ts";
import { mountTmuxServerNativeBackingRoute } from "./tmux-server-native-backing.ts";
import { mountTmuxServerEditorContextRoute } from "./tmux-server-editor-context.ts";
import { mountTmuxServerReaderRoutes } from "./tmux-server-reader.ts";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { projectApplicationShellResource } from "./resources/application-shell.ts";
import { fleetSessionIdForName } from "./resources/fleet-catalog.ts";
import { z } from "zod";
import {
  TmuxAgentOpenRequestSchemaZ,
  TmuxAgentOpenResponseSchemaZ,
  WorkspaceCatalogLiveSessionIdSchemaZ,
  WindowLinkTargetSchemaZ,
  WindowSplitLayoutResourceSchemaZ,
  TMUX_SERVERS_API_PATH,
  PANE_STREAM_ISSUE_PATH,
  TmuxServerIdSchemaZ,
  type TmuxServerOfflineReason,
  TmuxServerScopeSchemaZ,
  TmuxServersResourceSchemaZ,
  TmuxServerSessionsResourceSchemaZ,
  TmuxServerSessionsResourceV2SchemaZ,
  TmuxServerSessionsResourceV3SchemaZ,
  WorkspaceMultiplexerMutationRequestSchemaZ,
  WorkspacePaneCreateMutationRequestSchemaZ,
  WorkspacePaneCreateMutationResultSchemaZ,
  WorkspaceSessionCreateArgumentsSchemaZ,
  WorkspaceSessionCreateResultSchemaZ,
  readIgnoringLaterFields,
} from "@tmux-ide/contracts";
import {
  TmuxServerOwners,
  TmuxServerRegistrationSchemaZ,
  TmuxServerScopeError,
} from "../lib/tmux-server-owners.ts";
import type { NativeTmuxServerOwner } from "../lib/tmux-server-owner.ts";
import { createSessionFaviconResolver, type SessionFavicon } from "../lib/session-favicon.ts";
import { WorkspaceMultiplexerError } from "../lib/workspace-multiplexer-verbs.ts";
import { FleetLifecycleAuthorityError } from "../lib/fleet-lifecycle-authority.ts";
import { WorkspacePaneCreationError } from "../lib/workspace-pane-creation.ts";
import { WorkspacePromotionError } from "../lib/workspace-promotion-inventory.ts";
import { handRequestOver, requestHasAuthority } from "./owner-authority.ts";
import { logger } from "../lib/log.ts";
import { requestFleetFactsRead } from "./fleet-facts-trigger.ts";
import { mountPaneStreamIssueRoute } from "./pane-stream-issue.ts";
import { requestAtUrl } from "./request-at-url.ts";
import {
  attachVisiblePanes,
  chooseAttachSelection,
  TmuxServerAttachRequestSchemaZ,
  withAttachVisiblePanes,
} from "./tmux-server-attach.ts";
import {
  assertOpenable,
  PanesUnavailableError,
  refusalHeaders,
  projectTerminalRuntimeInventory,
  projectTerminalRuntimeInventoryV2,
  TooManyPanesError,
} from "./resources/terminal-runtime-inventory.ts";

export interface TmuxServerRoutesOptions {
  readonly ownerToken: string | null;
  readonly owners: TmuxServerOwners<NativeTmuxServerOwner>;
  /** Why each offline server is offline, by its id: for `reasons=1` only (#1257). */
  readonly offlineReasons?: () => Promise<ReadonlyMap<string, TmuxServerOfflineReason>>;
  /** Project favicon lookup for the version 2 sessions resource. */
  readonly resolveSessionFavicon?: (sessionPath: string) => Promise<SessionFavicon | null>;
}
/** Total raw favicon bytes one version 2 sessions response may carry. */
export const SESSIONS_RESOURCE_FAVICON_BUDGET_BYTES = 512 * 1024;
const registrationSchema = TmuxServerRegistrationSchemaZ.omit({ serverId: true }).strict();
const workspaceSchema = z
  .string()
  .min(1)
  .max(160)
  .refine((value) => !/[\0\r\n]/u.test(value));
async function boundedJson(request: Request, limit = 64 * 1024): Promise<unknown> {
  if (!request.body) throw new TypeError("Missing body");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => undefined);
        throw new TypeError("Body too large");
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}
/**
 * The answer for a session or pane that exists by now, so it is never an error: that
 * would say that nothing was made. A field that the contract does not have is
 * left out. When something in it is missing or wrong, the outcome is one that no
 * client knows, and each takes that as uncertain (ARCHITECTURE.md, #1245).
 */
function createdAnswer(
  contract:
    | typeof WorkspaceSessionCreateResultSchemaZ
    | typeof WorkspacePaneCreateMutationResultSchemaZ,
  operationId: string,
  daemonInstanceId: string,
  created: unknown,
) {
  const exact = contract.safeParse(created);
  if (exact.success) return exact.data;
  const read = readIgnoringLaterFields<object>(contract, created);
  logger.warn("tmux-server-routes", "what was created does not fit its contract", {
    created: contract === WorkspaceSessionCreateResultSchemaZ ? "session" : "pane",
    answered: read.success ? "without the unknown fields" : "uncertain",
    // Where and what kind, never a value.
    issues: exact.error.issues
      .slice(0, 8)
      .map(({ path, code }) => `${path.join(".") || "answer"}: ${code}`),
  });
  return read.success ? read.data : { operationId, daemonInstanceId, outcome: "uncertain" };
}
function failure(c: Context, error: unknown): Response {
  if (error instanceof WindowSplitLayoutUnavailable)
    return c.json({ error: { code: "split-layout-stale" } }, 409);
  if (error instanceof TmuxServerScopeError)
    return c.json(
      { error: { code: error.code } },
      error.code === "not-found" ? 404 : error.code === "capacity" ? 429 : 409,
    );
  if (error instanceof WorkspacePaneCreationError && error.code === "harness_unavailable")
    return c.json({ error: { code: "harness_unavailable" } }, 409);
  if (error instanceof WorkspaceMultiplexerError)
    return c.json({ error: { code: error.code } }, 409);
  if (error instanceof z.ZodError || error instanceof SyntaxError || error instanceof TypeError)
    return c.json({ error: { code: "invalid-request" } }, 400);
  // The one refusal of a new session that says that none was made (#1256).
  if (error instanceof FleetLifecycleAuthorityError && error.code === "folder_unavailable")
    return c.json({ error: { code: "folder-unavailable" } }, 422);
  if (error instanceof TooManyPanesError)
    return c.json(
      { error: { code: "too-many-panes", count: error.count, limit: error.limit } },
      413,
    );
  // Everything above tells the client its cause. This answer does not, and a
  // client can only retry it: the cause goes to the daemon's own log.
  const code = (error as { code?: unknown } | null)?.code;
  logger.warn("tmux-server-routes", "request failed as server-unavailable", {
    method: c.req.method,
    route: c.req.routePath,
    errorName: error instanceof Error ? error.name : typeof error,
    ...(typeof code === "string" ? { errorCode: code.slice(0, 80) } : {}),
    // One of this daemon's own fixed words, never a name or a path.
    ...(error instanceof WorkspacePromotionError && error.context.reason
      ? { reason: error.context.reason }
      : {}),
    error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
  });
  if (error instanceof PanesUnavailableError)
    return c.json({ error: { code: "panes-unavailable", reason: error.reason } }, 503);
  return c.json({ error: { code: "server-unavailable" } }, 503);
}
type SessionRowsOwner = Pick<NativeTmuxServerOwner, "catalog" | "workspaceRegistry">;
type SessionRow = {
  readonly session: Awaited<ReturnType<NativeTmuxServerOwner["catalog"]>>[number];
  readonly workspaceName: string | null;
};

/**
 * One server's live sessions with their unique workspace alias, and each
 * session's favicon when `resolveSessionFavicon` is given. Shared by the
 * sessions route and the #979 catalog push, so both answer the same rows.
 */
export async function readTmuxServerSessionRows(
  owner: SessionRowsOwner,
  resolveSessionFavicon: ((sessionPath: string) => Promise<SessionFavicon | null>) | null,
): Promise<{ rows: SessionRow[]; favicons: (SessionFavicon | null)[] }> {
  const sessions = await owner.catalog();
  const workspaces = owner.workspaceRegistry.list();
  const rows = sessions.map((session) => {
    const aliases = workspaces.filter((workspace) => workspace.sessionName === session.sessionName);
    return { session, workspaceName: aliases.length === 1 ? aliases[0]!.name : null };
  });
  const favicons = resolveSessionFavicon
    ? await Promise.all(
        sessions.map((session) => resolveSessionFavicon(session.sessionPath).catch(() => null)),
      )
    : [];
  return { rows, favicons };
}

/** Version 2 (or, with `v3`, version 3) session rows within the response favicon budget. */
export function projectTmuxServerSessionRows(
  rows: readonly SessionRow[],
  favicons: readonly (SessionFavicon | null)[],
  v3: boolean,
) {
  let budget = SESSIONS_RESOURCE_FAVICON_BUDGET_BYTES;
  return rows.map(({ session, workspaceName }, index) => {
    const found = favicons[index] ?? null;
    const favicon = found && found.size <= budget ? found : null;
    if (favicon) budget -= favicon.size;
    return {
      liveSessionId: session.liveSessionId,
      sessionName: session.sessionName,
      workspaceName,
      paneCount: session.paneCount,
      windowCount: session.windowCount,
      ...(v3 ? { largestWindowPaneCount: session.largestWindowPaneCount } : {}),
      lastActivity: session.lastActivity,
      favicon: favicon ? { mime: favicon.mime, data: favicon.data } : null,
    };
  });
}

/**
 * The application-shell projection of one registered workspace's live
 * session, or null when the workspace is not registered or has no snapshot.
 * Throws stale-generation when `liveSessionId` is not the live incarnation,
 * before or after the read. Shared by the route and the #979 agents push.
 */
export async function readTmuxServerApplicationShell(
  owner: Pick<NativeTmuxServerOwner, "catalog" | "workspaceRegistry" | "terminalInventoryRuntime">,
  workspaceName: string,
  liveSessionId: string | undefined,
  options: { readonly chats: boolean },
): Promise<ReturnType<typeof projectApplicationShellResource> | null> {
  const sessions = await owner.catalog();
  const workspace = owner.workspaceRegistry.get(workspaceName);
  if (!workspace) return null;
  if (
    !sessions.some(
      (row) => row.sessionName === workspace.sessionName && row.liveSessionId === liveSessionId,
    )
  )
    throw new TmuxServerScopeError("stale-generation");
  // Agent lists need the same status enrichment as pane headers. Raw
  // terminal inventory omits these facts and falls back to process activity.
  const snapshot = await owner.terminalInventoryRuntime.discoverApplicationShellSession(
    workspace.sessionName,
  );
  // Discovery can yield while a same-name session is replaced. Revalidate
  // the captured incarnation before publishing agent metadata as current.
  const currentSessions = await owner.catalog();
  if (
    !currentSessions.some(
      (row) => row.sessionName === workspace.sessionName && row.liveSessionId === liveSessionId,
    )
  )
    throw new TmuxServerScopeError("stale-generation");
  return snapshot ? projectApplicationShellResource(snapshot, options) : null;
}

/** Owner capability is mandatory even when the ordinary local HTTP surface is open. */
export function mountTmuxServerRoutes(app: Hono, options: TmuxServerRoutesOptions): void {
  const base = TMUX_SERVERS_API_PATH;
  const resolveSessionFavicon = options.resolveSessionFavicon ?? createSessionFaviconResolver();
  const authorize = async (c: Context, next: () => Promise<void>) => {
    c.header("Cache-Control", "no-store");
    if (!requestHasAuthority(c, options.ownerToken))
      return c.json({ error: { code: "owner-required" } }, 401);
    await next();
  };
  app.use(base, authorize);
  app.use(`${base}/*`, authorize);
  const route = (work: (c: Context) => Promise<Response>) => async (c: Context) => {
    try {
      return await work(c);
    } catch (error) {
      return failure(c, error);
    }
  };
  const scope = (c: Context) =>
    TmuxServerScopeSchemaZ.parse({
      serverId: c.req.param("serverId"),
      generation: c.req.param("generation"),
    });
  app.get(
    base,
    route(async (c) => {
      const servers = await options.owners.observe();
      const why =
        c.req.query("reasons") === "1" && servers.some(({ state }) => state === "offline")
          ? await options.offlineReasons?.()
          : undefined;
      return c.json(
        TmuxServersResourceSchemaZ.parse({
          version: 1,
          servers: servers.map((server) => {
            const reason = server.state === "offline" && why?.get(server.serverId);
            return reason ? { ...server, reason } : server;
          }),
        }),
      );
    }),
  );
  app.post(
    base,
    route(async (c) =>
      c.json(
        await options.owners.register(registrationSchema.parse(await boundedJson(c.req.raw))),
        201,
      ),
    ),
  );
  app.delete(
    `${base}/:serverId`,
    route(async (c) => {
      await options.owners.remove(TmuxServerIdSchemaZ.parse(c.req.param("serverId")));
      return c.json({ removed: true });
    }),
  );
  const scoped = `${base}/:serverId/:generation`;
  mountTmuxServerHistoryAnchorRoute(app, {
    scopedPath: scoped,
    owners: options.owners,
    readBody: (request) => boundedJson(request, 4096),
  });
  mountTmuxServerDiagnosticsRoute(app, { scopedPath: scoped, owners: options.owners });
  mountTmuxServerEditorContextRoute(app, {
    scopedPath: scoped,
    owners: options.owners,
    readBody: (request) => boundedJson(request, 8 * 1024),
  });
  mountTmuxServerReaderRoutes(app, {
    scopedPath: scoped,
    owners: options.owners,
    readBody: (request) => boundedJson(request, 8 * 1024),
  });
  app.post(
    `${scoped}/native-browser`,
    route(async (c) => {
      const server = scope(c);
      const input = await boundedJson(c.req.raw, 24 * 1024);
      const state = await options.owners.withOwner(server, (owner) =>
        owner.nativeBrowser(input, c.req.raw.signal),
      );
      return c.json({ version: 1, state });
    }),
  );
  // Structured read only: this never acquires a channel or changes tmux geometry.
  app.post(
    `${scoped}/split-layout/:workspaceName`,
    route(async (c) => {
      const server = scope(c);
      const workspaceName = workspaceSchema.parse(c.req.param("workspaceName"));
      const target = WindowLinkTargetSchemaZ.parse(await boundedJson(c.req.raw));
      c.req.raw.signal.throwIfAborted();
      const resource = await options.owners.withOwner(server, (owner) =>
        owner.readWindowSplitLayout(workspaceName, target),
      );
      c.req.raw.signal.throwIfAborted();
      return c.json({
        version: 1,
        server,
        resource: WindowSplitLayoutResourceSchemaZ.parse(resource),
      });
    }),
  );
  app.get(
    `${scoped}/interaction-events`,
    route(async (c) => {
      const server = scope(c);
      const raw = c.req.query("after") ?? "0";
      if (!/^(0|[1-9][0-9]*)$/u.test(raw) || !Number.isSafeInteger(Number(raw)))
        throw new TypeError("Invalid receipt cursor");
      const owner = await options.owners.withOwner(server, async (candidate) => {
        await candidate.catalog();
        return candidate;
      });
      const observation = owner.interactionObservation;
      if (!observation) throw new Error("Interaction observation scope is unavailable");
      return streamTmuxInteractions(
        c,
        server,
        owner.interactionReceipts,
        Number(raw),
        () => {
          options.owners.current(server);
        },
        observation,
      );
    }),
  );

  mountTmuxServerNativeBackingRoute(app, {
    scopedPath: scoped,
    ownerToken: options.ownerToken,
    owners: options.owners,
  });
  app.post(
    `${scoped}/sessions/create`,
    route(async (c) => {
      const server = scope(c);
      const request = z
        .object({
          operationId: z.uuid(),
          expectedDaemonInstanceId: z.uuid(),
          intent: WorkspaceSessionCreateArgumentsSchemaZ,
        })
        .strict()
        .parse(await boundedJson(c.req.raw));
      if (
        request.expectedDaemonInstanceId !== server.generation ||
        (request.intent.expectedDaemonInstanceId &&
          request.intent.expectedDaemonInstanceId !== server.generation)
      )
        return c.json({ error: { code: "stale-generation" } }, 409);
      const created = await options.owners.withOwner(server, (owner) =>
        owner.createSession(request.operationId, {
          ...request.intent,
          expectedDaemonInstanceId: server.generation,
        }),
      );
      requestFleetFactsRead();
      return c.json(
        createdAnswer(
          WorkspaceSessionCreateResultSchemaZ,
          request.operationId,
          server.generation,
          created,
        ),
      );
    }),
  );
  app.post(
    `${scoped}/sessions/:liveSessionId/open-agent`,
    route(async (c) => {
      const server = scope(c);
      const liveSessionId = WorkspaceCatalogLiveSessionIdSchemaZ.parse(
        c.req.param("liveSessionId"),
      );
      const target = TmuxAgentOpenRequestSchemaZ.parse(await boundedJson(c.req.raw, 8192));
      c.req.raw.signal.throwIfAborted();
      const result = await options.owners.withOwner(server, (owner) =>
        owner.openAgent(liveSessionId, target),
      );
      c.req.raw.signal.throwIfAborted();
      if (result.liveSessionId !== liveSessionId)
        return c.json({ error: { code: "stale-agent" } }, 409);
      return c.json(TmuxAgentOpenResponseSchemaZ.parse({ version: 1, server, ...result }));
    }),
  );
  app.post(
    `${scoped}/sessions/:liveSessionId/open`,
    route(async (c) => {
      const server = scope(c);
      const result = await options.owners.withOwner(server, (owner) =>
        owner.openSession(workspaceSchema.parse(c.req.param("liveSessionId"))),
      );
      return c.json({ version: 1, server, ...result });
    }),
  );
  // attach-rtt: open, inventory and issue in one round trip. The stream is
  // issued through the ordinary issue route with this request's headers, so
  // it is checked exactly as a separate issue request would be.
  app.post(
    `${scoped}/sessions/:liveSessionId/attach`,
    route(async (c) => {
      const server = scope(c);
      const liveSessionId = workspaceSchema.parse(c.req.param("liveSessionId"));
      const request = TmuxServerAttachRequestSchemaZ.parse(await boundedJson(c.req.raw));
      // The issue below checks the same, but only after the open: refuse a
      // request for another generation before it can promote anything.
      if (
        request.issue.expectedDaemonInstanceId !== server.generation ||
        c.req.header("X-Tmux-Ide-Expected-Daemon-Instance-Id") !== server.generation
      )
        throw new TmuxServerScopeError("stale-generation");
      const result = await options.owners.withOwner(server, async (owner) => {
        const opened = await owner.openSession(liveSessionId);
        const workspace = owner.workspaceRegistry.get(opened.workspaceName);
        if (!workspace || opened.liveSessionId !== liveSessionId)
          throw new TmuxServerScopeError("stale-generation");
        const snapshot = await owner.terminalInventoryRuntime.discoverTerminalRuntimeSession(
          workspace.sessionName,
          c.req.raw.signal,
        );
        if (!snapshot) return null;
        const refusal = assertOpenable(snapshot);
        const inventory = projectTerminalRuntimeInventoryV2(snapshot, 0);
        const selection = chooseAttachSelection(inventory, request.preferredPane, request.maxPanes);
        if (!selection)
          return { kind: "attached" as const, opened, inventory, selection, issue: null, refusal };
        // The window is the daemon's to choose, never the client's.
        const stream = { ...request.issue.stream };
        delete stream.semanticWindowId;
        const body = {
          ...request.issue,
          stream: {
            ...withAttachVisiblePanes(stream, attachVisiblePanes(inventory, selection)),
            workspaceName: opened.workspaceName,
            panes: selection.panes,
            ...(selection.semanticWindowId ? { semanticWindowId: selection.semanticWindowId } : {}),
          },
        };
        const issueApp = new Hono();
        mountPaneStreamIssueRoute(issueApp, {
          daemonInstanceId: server.generation,
          ownerToken: options.ownerToken,
          workspaceRegistry: owner.workspaceRegistry,
          backend: owner.paneStreamRuntime.coordinator,
        });
        const url = new URL(c.req.url);
        url.pathname = PANE_STREAM_ISSUE_PATH;
        url.search = "";
        const headers = new Headers(c.req.raw.headers);
        headers.delete("Content-Length");
        headers.set("Content-Type", "application/json");
        const issued = await handRequestOver(
          c,
          issueApp,
          new Request(url, { method: "POST", headers, body: JSON.stringify(body) }),
        );
        // The issue route answers a refused issue as 200 with an error
        // envelope, which goes back in `issue` with the open and inventory
        // (the app then issues again). A non-200 is an auth or body refusal.
        if (issued.status !== 200) return { kind: "refused" as const, refused: issued };
        return {
          kind: "attached" as const,
          opened,
          inventory,
          selection,
          issue: (await issued.json()) as unknown,
          refusal,
        };
      });
      if (!result) return c.json({ error: { code: "workspace-not-found" } }, 404);
      if (result.kind === "refused") return result.refused;
      return c.json(
        {
          version: 1,
          server,
          workspaceName: result.opened.workspaceName,
          liveSessionId,
          inventory: result.inventory,
          selection: result.selection,
          issue: result.issue,
        },
        200,
        refusalHeaders(result.refusal),
      );
    }),
  );
  app.get(
    `${scoped}/sessions`,
    route(async (c) => {
      const server = scope(c);
      // #806: version 3 is version 2 plus the largest window's pane count.
      const v3 = c.req.query("version") === "3";
      const v2 = v3 || c.req.query("version") === "2";
      const { rows, favicons } = await options.owners.withOwner(server, (owner) =>
        readTmuxServerSessionRows(owner, v2 ? resolveSessionFavicon : null),
      );
      if (!v2)
        return c.json(
          TmuxServerSessionsResourceSchemaZ.parse({
            version: 1,
            server,
            sessions: rows.map(({ session, workspaceName }) => ({
              liveSessionId: session.liveSessionId,
              sessionName: session.sessionName,
              paneCount: session.paneCount,
              workspaceName,
            })),
          }),
        );
      const schema = v3 ? TmuxServerSessionsResourceV3SchemaZ : TmuxServerSessionsResourceV2SchemaZ;
      return c.json(
        schema.parse({
          version: v3 ? 3 : 2,
          server,
          sessions: projectTmuxServerSessionRows(rows, favicons, v3),
        }),
      );
    }),
  );
  app.post(
    `${scoped}/native-surface-context`,
    route(async (c) => {
      const server = scope(c);
      const target = NativeSurfaceLocationSchema.parse(await boundedJson(c.req.raw, 8192));
      c.req.raw.signal.throwIfAborted();
      const context = await options.owners.withOwner(server, (owner) =>
        owner.resolveNativeSurfaceContext(target, c.req.raw.signal),
      );
      c.req.raw.signal.throwIfAborted();
      return c.json({ version: 1, server, context });
    }),
  );
  app.get(
    `${scoped}/inventory/:workspaceName`,
    route(async (c) => {
      const server = scope(c);
      const workspaceName = workspaceSchema.parse(c.req.param("workspaceName"));
      // #806: version 2 also names each window and its panes.
      const v2 = c.req.query("version") === "2";
      const answer = await options.owners.withOwner(server, async (owner) => {
        const sessions = await owner.catalog();
        const workspace = owner.workspaceRegistry.get(workspaceName);
        if (!workspace) return null;
        const expected = c.req.query("liveSessionId");
        if (
          expected &&
          !sessions.some(
            (row) => row.sessionName === workspace.sessionName && row.liveSessionId === expected,
          )
        )
          throw new TmuxServerScopeError("stale-generation");
        const snapshot = await owner.terminalInventoryRuntime.discoverTerminalRuntimeSession(
          workspace.sessionName,
          c.req.raw.signal,
        );
        if (!snapshot) return null;
        const refusal = assertOpenable(snapshot);
        const project = v2 ? projectTerminalRuntimeInventoryV2 : projectTerminalRuntimeInventory;
        return { resource: project(snapshot, 0), refusal };
      });
      return answer
        ? c.json(
            { version: v2 ? 2 : 1, server, resource: answer.resource },
            200,
            refusalHeaders(answer.refusal),
          )
        : c.json({ error: { code: "workspace-not-found" } }, 404);
    }),
  );
  app.get(
    `${scoped}/catalog`,
    route(async (c) => {
      const server = scope(c);
      const resource = await options.owners.withOwner(server, async (owner) => {
        const sessions = await owner.catalog();
        return {
          intents: owner.workspaceRegistry.list().map((entry) => ({
            workspaceName: entry.name,
            sessionName: entry.sessionName,
            source: "workspace",
            availability: sessions.some((row) => row.sessionName === entry.sessionName)
              ? "live"
              : "stopped",
          })),
          liveSessions: sessions.map((row) => ({
            sessionName: row.sessionName,
            fleetSessionId: fleetSessionIdForName(row.sessionName),
            paneCount: row.paneCount,
          })),
        };
      });
      return c.json({ version: 1, server, resource });
    }),
  );
  app.get(
    `${scoped}/application-shell/:workspaceName`,
    route(async (c) => {
      const server = scope(c);
      const workspaceName = workspaceSchema.parse(c.req.param("workspaceName"));
      const resource = await options.owners.withOwner(server, (owner) =>
        readTmuxServerApplicationShell(owner, workspaceName, c.req.query("liveSessionId"), {
          chats: c.req.query("chats") === "1",
        }),
      );
      return resource
        ? c.json({ version: 1, server, resource })
        : c.json({ error: { code: "workspace-not-found" } }, 404);
    }),
  );
  // Subscribe before publishing ready: a topology change during the subsequent HTTP read
  // invalidates that read. This shares the owner's retained mirror, never a new tmux client.
  app.get(
    `${scoped}/session-events/:workspaceName`,
    route(async (c) => {
      const server = scope(c);
      const workspaceName = workspaceSchema.parse(c.req.param("workspaceName"));
      const owner = await options.owners.withOwner(server, async (candidate) => {
        const sessions = await candidate.catalog();
        const workspace = candidate.workspaceRegistry.get(workspaceName);
        if (
          !workspace ||
          !sessions.some(
            (row) =>
              row.sessionName === workspace.sessionName &&
              row.liveSessionId === c.req.query("liveSessionId"),
          )
        )
          throw new TmuxServerScopeError("stale-generation");
        return candidate;
      });
      const workspace = owner.workspaceRegistry.get(workspaceName)!;
      return streamSSE(c, async (stream) => {
        let stopped = false;
        let wake: (() => void) | null = null;
        let revision = 0;
        const dirty = () => {
          revision++;
          wake?.();
        };
        stream.onAbort(() => {
          stopped = true;
          wake?.();
        });
        const identity = await owner.sessionRuntimeRegistry.describeSessionAuthority(
          workspace.sessionName,
        );
        let topology: string | null = null;
        let sessionReplaced = false;
        const subscription = await owner.sessionRuntimeRegistry.subscribeLayout(
          workspace.sessionName,
          () => undefined,
          {
            expectedRuntimeSessionId: identity.runtimeSessionId,
            // #882: a floating pane has no tiled cell; the layout fence leaves it out.
            expectedSemanticPaneIds: identity.description.panes.flatMap((pane) =>
              pane.floating === true ? [] : [pane.semanticPaneId],
            ),
            onAuthority(snapshot) {
              if (snapshot.windowLinks.liveSessionId !== c.req.query("liveSessionId")) {
                sessionReplaced = true;
                dirty();
                return;
              }
              // Full replacement observes removed windows and retains no historical keys.
              // Geometry, focus and active-link changes stay entirely on the pane stream.
              const signature = JSON.stringify(
                snapshot.layouts
                  .map((layout) => [
                    layout.semanticWindowId,
                    layout.windowName,
                    layout.panes.map((pane) => pane.semanticPaneId).sort(),
                  ])
                  .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
              );
              if (topology === signature) return;
              topology = signature;
              dirty();
            },
          },
        );
        try {
          options.owners.current(server);
          if (sessionReplaced) throw new TmuxServerScopeError("stale-generation");
          await stream.writeSSE({
            data: JSON.stringify({ version: 1, server, type: "ready", revision }),
          });
          let sent = revision;
          let nextIdentityCheck = Date.now() + 5000;
          while (!stopped) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 1000);
              wake = () => {
                clearTimeout(timer);
                resolve();
              };
              if (stopped || revision !== sent) wake();
            });
            wake = null;
            if (stopped) break;
            if (sessionReplaced) throw new TmuxServerScopeError("stale-generation");
            options.owners.current(server);
            if (Date.now() >= nextIdentityCheck) {
              const sessions = await owner.catalog();
              options.owners.current(server);
              if (
                !sessions.some(
                  (row) =>
                    row.sessionName === workspace.sessionName &&
                    row.liveSessionId === c.req.query("liveSessionId"),
                )
              )
                throw new TmuxServerScopeError("stale-generation");
              nextIdentityCheck = Date.now() + 5000;
            }
            if (revision !== sent) {
              sent = revision;
              await stream.writeSSE({
                data: JSON.stringify({ version: 1, server, type: "invalidate", revision }),
              });
            } else
              await stream.writeSSE({
                data: JSON.stringify({ version: 1, server, type: "heartbeat", revision }),
              });
          }
        } catch {
          if (!stopped)
            await stream
              .writeSSE({ data: JSON.stringify({ version: 1, server, type: "retired", revision }) })
              .catch(() => undefined);
        } finally {
          await subscription.close();
        }
      });
    }),
  );
  app.post(
    `${scoped}/panes/create`,
    route(async (c) => {
      const server = scope(c);
      const liveSessionId = workspaceSchema.parse(c.req.query("liveSessionId"));
      const request = WorkspacePaneCreateMutationRequestSchemaZ.parse(await boundedJson(c.req.raw));
      if (request.expectedDaemonInstanceId !== server.generation)
        return c.json({ error: { code: "stale-generation" } }, 409);
      const created = await options.owners.withOwner(server, (owner) =>
        owner.createSessionPane(liveSessionId, request),
      );
      requestFleetFactsRead();
      return c.json(
        createdAnswer(
          WorkspacePaneCreateMutationResultSchemaZ,
          request.operationId,
          server.generation,
          created,
        ),
      );
    }),
  );
  app.post(
    `${scoped}/mutations`,
    route(async (c) => {
      const server = scope(c);
      const request = WorkspaceMultiplexerMutationRequestSchemaZ.parse(
        await boundedJson(c.req.raw),
      );
      if (request.expectedDaemonInstanceId !== server.generation)
        return c.json({ error: { code: "stale-generation" } }, 409);
      const liveSessionId = c.req.query("liveSessionId");
      const result = await options.owners.withOwner(server, (owner) =>
        liveSessionId
          ? owner.mutateSession(liveSessionId, request, c.req.header("X-Tmux-Ide-Host-Client-Id"))
          : owner.multiplexerBackend.mutate(
              request,
              c.req.header("X-Tmux-Ide-Host-Client-Id"),
              undefined,
              true,
            ),
      );
      requestFleetFactsRead();
      return c.json(result);
    }),
  );
  app.post(
    `${scoped}/pane-streams/issue`,
    route(async (c) => {
      const server = scope(c);
      return options.owners.withOwner(server, async (owner) => {
        const sessions = await owner.catalog();
        const liveSessionId = c.req.query("liveSessionId");
        if (liveSessionId) {
          const body = (await boundedJson(c.req.raw.clone())) as {
            stream?: { workspaceName?: string };
          };
          const workspace = owner.workspaceRegistry.get(body.stream?.workspaceName ?? "");
          if (
            !workspace ||
            !sessions.some(
              (row) =>
                row.sessionName === workspace.sessionName && row.liveSessionId === liveSessionId,
            )
          )
            throw new TmuxServerScopeError("stale-generation");
        }
        const issueApp = new Hono();
        mountPaneStreamIssueRoute(issueApp, {
          daemonInstanceId: server.generation,
          ownerToken: options.ownerToken,
          workspaceRegistry: owner.workspaceRegistry,
          backend: owner.paneStreamRuntime.coordinator,
        });
        const url = new URL(c.req.url);
        url.pathname = PANE_STREAM_ISSUE_PATH;
        url.search = "";
        return await handRequestOver(c, issueApp, requestAtUrl(c.req.raw, url));
      });
    }),
  );
}
