import { z } from "zod";
import {
  TerminalAttachmentSemanticPaneIdSchemaZ,
  TerminalAttachmentSemanticWindowIdSchemaZ,
} from "./semantic-identity.ts";
import { WorkspaceCatalogLiveSessionIdSchemaZ } from "./workspace-catalog-resource.ts";

import {
  TmuxServerIdSchemaZ,
  TmuxServerGenerationSchemaZ,
  TmuxServerScopeSchemaZ,
} from "./owner-scope-identity.ts";
export {
  TmuxServerIdSchemaZ,
  TmuxServerGenerationSchemaZ,
  TmuxServerScopeSchemaZ,
} from "./owner-scope-identity.ts";

const descriptorShape = {
  serverId: TmuxServerIdSchemaZ,
  label: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .refine(
      (value) =>
        [...value].every(
          (character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
        ),
      "server label contains control characters",
    ),
};
/**
 * Why a server is offline (#1257). `not-answering`: a tmux runs there, or can
 * still run, but doesn't answer, so its sessions can be there. Sent only to a
 * client that asks with `reasons=1`: an older one refuses a field that it
 * doesn't know.
 */
export const TmuxServerOfflineReasonSchemaZ = z.enum(["no-server", "not-answering"]);
const online = z
  .object({
    ...descriptorShape,
    state: z.literal("online"),
    generation: TmuxServerGenerationSchemaZ,
  })
  .strict();
const offline = z
  .object({
    ...descriptorShape,
    state: z.literal("offline"),
    generation: z.null(),
    reason: TmuxServerOfflineReasonSchemaZ.optional(),
  })
  .strict();
export const TmuxServerDescriptorSchemaZ = z.discriminatedUnion("state", [online, offline]);

/** Explicitly versioned endpoint; this is not an additive field on legacy wire resources. */
export const TMUX_SERVERS_API_PATH = "/api/v1/tmux-servers" as const;
function uniqueServers(
  resource: { readonly servers: readonly { readonly serverId: string }[] },
  context: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  for (const [index, server] of resource.servers.entries()) {
    if (seen.has(server.serverId))
      context.addIssue({
        code: "custom",
        path: ["servers", index, "serverId"],
        message: "Server registrations must be unique",
      });
    seen.add(server.serverId);
  }
}
/** What a daemon sends: exactly the states of today. */
export const TmuxServersResourceSchemaZ = z
  .object({
    version: z.literal(1),
    servers: z.array(TmuxServerDescriptorSchemaZ),
  })
  .strict()
  .superRefine(uniqueServers);

const SERVER_STATES: ReadonlySet<string> = new Set(
  TmuxServerDescriptorSchemaZ.options.map((option) => option.shape.state.value),
);
/**
 * A server in a state this version does not know (#1245). It may be running or
 * not, so it has no generation, and with that no address for any action.
 */
const UnknownTmuxServerSchemaZ = z
  .object({
    ...descriptorShape,
    state: z.string().refine((state) => !SERVER_STATES.has(state), { abort: true }),
  })
  .transform(({ serverId, label }) => ({
    serverId,
    label,
    state: "unknown" as const,
    generation: null,
  }));
/** What a client reads, with `parseIgnoringLaterFields`: one unknown state costs no other server. */
export const TmuxServersReadSchemaZ = z
  .object({
    version: z.literal(1),
    servers: z.array(
      z.union([
        z.discriminatedUnion("state", [
          online,
          // A reason this version doesn't know leaves the server offline.
          offline.extend({ reason: TmuxServerOfflineReasonSchemaZ.optional().catch(undefined) }),
        ]),
        UnknownTmuxServerSchemaZ,
      ]),
    ),
  })
  .strict()
  .superRefine(uniqueServers);
export const TmuxServerSessionTargetSchemaZ = z
  .object({
    server: TmuxServerScopeSchemaZ,
    liveSessionId: WorkspaceCatalogLiveSessionIdSchemaZ,
  })
  .strict();
export const TmuxServerWindowTargetSchemaZ = TmuxServerSessionTargetSchemaZ.extend({
  semanticWindowId: TerminalAttachmentSemanticWindowIdSchemaZ,
});
export const TmuxServerPaneTargetSchemaZ = TmuxServerSessionTargetSchemaZ.extend({
  semanticPaneId: TerminalAttachmentSemanticPaneIdSchemaZ,
});

export type TmuxServerId = z.infer<typeof TmuxServerIdSchemaZ>;
export type TmuxServerGeneration = z.infer<typeof TmuxServerGenerationSchemaZ>;
export type TmuxServerScope = z.infer<typeof TmuxServerScopeSchemaZ>;
export type TmuxServerDescriptor = z.infer<typeof TmuxServerDescriptorSchemaZ>;
export type TmuxServerOfflineReason = z.infer<typeof TmuxServerOfflineReasonSchemaZ>;
export type TmuxServersResource = z.infer<typeof TmuxServersResourceSchemaZ>;
export type ReadTmuxServer = z.infer<typeof TmuxServersReadSchemaZ>["servers"][number];
export type TmuxServerSessionTarget = z.infer<typeof TmuxServerSessionTargetSchemaZ>;
export type TmuxServerWindowTarget = z.infer<typeof TmuxServerWindowTargetSchemaZ>;
export type TmuxServerPaneTarget = z.infer<typeof TmuxServerPaneTargetSchemaZ>;

export type TmuxServerScopeResolution =
  | { status: "matched"; scope: TmuxServerScope }
  | { status: "not-found" | "offline" | "stale-generation" | "ambiguous" };

/**
 * Legacy adaptation considers every registration, including offline ones. Losing
 * one connection must not redirect an old unscoped request to a different server.
 * Explicit callers never fall back when their registration or incarnation is gone.
 */
export function resolveTmuxServerScope(
  registrations: readonly TmuxServerDescriptor[],
  requested?: TmuxServerScope,
): TmuxServerScopeResolution {
  const candidates = requested
    ? registrations.filter((entry) => entry.serverId === requested.serverId)
    : registrations;
  if (candidates.length === 0) return { status: "not-found" };
  if (candidates.length !== 1) return { status: "ambiguous" };
  const candidate = candidates[0]!;
  if (candidate.state === "offline") return { status: "offline" };
  if (requested && requested.generation !== candidate.generation) {
    return { status: "stale-generation" };
  }
  return {
    status: "matched",
    scope: { serverId: candidate.serverId, generation: candidate.generation },
  };
}

/** Namespaces copied stamps/native IDs and retires keys on authority replacement. */
export function tmuxServerScopedResourceKey(
  scope: TmuxServerScope,
  kind: string,
  resourceId: string,
): string {
  return JSON.stringify([scope.serverId, scope.generation, kind, resourceId]);
}

/** Server and generation are part of the upgrade address, never query authority. */
export function tmuxServerPaneStreamPath(scope: TmuxServerScope): string {
  const parsed = TmuxServerScopeSchemaZ.parse(scope);
  return `/v2/tmux-servers/${parsed.serverId}/${parsed.generation}/pane-streams/redeem`;
}

export function isTmuxServerPaneStreamPath(path: string): boolean {
  const match = /^\/v2\/tmux-servers\/([^/]+)\/([^/]+)\/pane-streams\/redeem$/u.exec(path);
  if (!match) return false;
  return TmuxServerScopeSchemaZ.safeParse({ serverId: match[1], generation: match[2] }).success;
}

export const TmuxServerSessionsResourceSchemaZ = z
  .object({
    version: z.literal(1),
    server: TmuxServerScopeSchemaZ,
    sessions: z.array(
      z
        .object({
          liveSessionId: WorkspaceCatalogLiveSessionIdSchemaZ,
          sessionName: z.string().min(1).max(160),
          workspaceName: z.string().min(1).max(160).nullable(),
          paneCount: z.number().int().nonnegative(),
        })
        .strict(),
    ),
  })
  .strict();

/** Raw (decoded) byte limit for one session favicon on the sessions resource. */
export const TMUX_SERVER_SESSION_FAVICON_MAX_BYTES = 32_768;
export const TmuxServerSessionFaviconMimeSchemaZ = z.enum([
  "image/png",
  "image/svg+xml",
  "image/x-icon",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
export type TmuxServerSessionFaviconMime = z.infer<typeof TmuxServerSessionFaviconMimeSchemaZ>;
function base64DecodedLength(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}
export const TmuxServerSessionFaviconSchemaZ = z
  .object({
    mime: TmuxServerSessionFaviconMimeSchemaZ,
    data: z
      .string()
      .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u)
      .refine(
        (data) => base64DecodedLength(data) <= TMUX_SERVER_SESSION_FAVICON_MAX_BYTES,
        "favicon exceeds 32 KiB",
      ),
  })
  .strict();
export type TmuxServerSessionFavicon = z.infer<typeof TmuxServerSessionFaviconSchemaZ>;

/**
 * Version 2 of the sessions resource, served only for `?version=2`. Version 1
 * stays byte-for-byte for clients that parse it with unknown fields denied.
 */
export const TmuxServerSessionsResourceV2SchemaZ = z
  .object({
    version: z.literal(2),
    server: TmuxServerScopeSchemaZ,
    sessions: z.array(
      z
        .object({
          liveSessionId: WorkspaceCatalogLiveSessionIdSchemaZ,
          sessionName: z.string().min(1).max(160),
          workspaceName: z.string().min(1).max(160).nullable(),
          paneCount: z.number().int().nonnegative(),
          windowCount: z.number().int().min(1),
          lastActivity: z.number().int().nonnegative().nullable(),
          favicon: TmuxServerSessionFaviconSchemaZ.nullable(),
        })
        .strict(),
    ),
  })
  .strict();
export type TmuxServerSessionsResourceV2 = z.infer<typeof TmuxServerSessionsResourceV2SchemaZ>;

/**
 * #806: version 3 adds the pane count of the session's largest window, so Home
 * can tell whether a session opens window by window (at most 24 panes per
 * window) before opening it. Versions 1 and 2 stay as they were.
 */
export const TmuxServerSessionsResourceV3SchemaZ = z
  .object({
    version: z.literal(3),
    server: TmuxServerScopeSchemaZ,
    sessions: z.array(
      TmuxServerSessionsResourceV2SchemaZ.shape.sessions.element
        .extend({ largestWindowPaneCount: z.number().int().min(1) })
        .strict(),
    ),
  })
  .strict();
export type TmuxServerSessionsResourceV3 = z.infer<typeof TmuxServerSessionsResourceV3SchemaZ>;

/** Selector intent is interpreted only by the daemon on its own host. */
export const TmuxServerRegistrationRequestSchemaZ = z
  .object({
    label: descriptorShape.label.max(128),
    selector: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("path"),
          path: z
            .string()
            .min(1)
            .max(4096)
            .refine((path) => path.startsWith("/") && !/[\0\r\n]/u.test(path)),
        })
        .strict(),
      z
        .object({ kind: z.literal("name"), name: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/u) })
        .strict(),
    ]),
  })
  .strict();
export type TmuxServerRegistrationRequest = z.infer<typeof TmuxServerRegistrationRequestSchemaZ>;
