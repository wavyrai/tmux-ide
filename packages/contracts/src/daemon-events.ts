import { z } from "zod";
import {
  DaemonProjectResponseSchemaZ,
  DaemonSessionOverviewSchemaZ,
  DaemonWorkspaceSchemaZ,
} from "./daemon-resources.ts";
import { DaemonInstanceIdentitySchemaZ } from "./daemon-wire.ts";
import { DesktopWorkspaceNameSchemaZ } from "./desktop-workspace-name.ts";
import { InteractionReceiptSchemaZ } from "./interaction-receipts.ts";
import { CohesionFixtureV1SchemaZ } from "./cohesion-fixture.ts";
import { TerminalWindowResourceIdSchemaZ } from "./application-shell.ts";
import {
  InteractionPaneEndpointSchemaZ,
  NativePaneIdentitySchemaZ,
} from "./interaction-evidence.ts";
import { SavedMachineRegistrySchema } from "./saved-machines.ts";
import {
  TmuxServerDescriptorSchemaZ,
  TmuxServerScopeSchemaZ,
  TmuxServerSessionsResourceV3SchemaZ,
} from "./tmux-server-scope.ts";
import { WorkspaceCatalogLiveSessionIdSchemaZ } from "./workspace-catalog-resource.ts";

/** Shared, browser-safe protocol for the daemon's unified /ws/events socket. */

const SessionNamesSchemaZ = z.array(z.string());

/**
 * A semantic resource projection a client wants to keep live. Interests are
 * deliberately expressed in public workspace identities, never tmux runtime
 * ids or filesystem paths. Global catalog projections use `workspaceName:
 * null`; workspace projections require the durable catalog name.
 */
export const DaemonEventResourceInterestSchemaZ = z.discriminatedUnion("resource", [
  z
    .object({
      resource: z.enum(["workspace-catalog", "fleet-catalog", "command-catalog"]),
      workspaceName: z.null(),
    })
    .strict(),
  z
    .object({
      resource: z.enum([
        "application-shell",
        "terminal-runtime-inventory",
        "workspace-files",
        "workspace-changes",
        "workspace-missions",
      ]),
      workspaceName: DesktopWorkspaceNameSchemaZ,
    })
    .strict(),
]);
export type DaemonEventResourceInterest = z.infer<typeof DaemonEventResourceInterestSchemaZ>;

const DaemonEventResourceInterestsSchemaZ = z.array(DaemonEventResourceInterestSchemaZ).max(128);

export const DaemonEventSubscribeFrameSchemaZ = z
  .object({
    type: z.literal("subscribe"),
    sessions: SessionNamesSchemaZ,
    /**
     * Explicit push/observation demand. Omitted by legacy clients, which keep
     * the historical broad event stream. An explicit (including empty) list
     * enables interest-filtered delivery and daemon-owned observer lifetimes.
     */
    interests: DaemonEventResourceInterestsSchemaZ.optional(),
    /** Independently selects broad legacy frame delivery. Omission preserves legacy behaviour. */
    legacyEvents: z.boolean().optional(),
    /** Client-owned ordering token for an observer-installation barrier. */
    interestRevision: z.number().int().positive().optional(),
    /**
     * Last resource-event sequence the client applied for this daemon
     * generation. Omitted by legacy clients. The daemon either replays every
     * later retained event or answers `snapshot-required` when the bounded
     * journal no longer covers the requested cursor.
     */
    afterSequence: z.number().int().nonnegative().optional(),
  })
  .strict();

export const DaemonEventUnsubscribeFrameSchemaZ = z
  .object({
    type: z.literal("unsubscribe"),
    sessions: SessionNamesSchemaZ,
    interests: DaemonEventResourceInterestsSchemaZ.optional(),
    legacyEvents: z.boolean().optional(),
    interestRevision: z.number().int().positive().optional(),
  })
  .strict();

export const DaemonEventPingFrameSchemaZ = z.object({ type: z.literal("ping") }).strict();

export const DaemonEventClientFrameSchemaZ = z.discriminatedUnion("type", [
  DaemonEventSubscribeFrameSchemaZ,
  DaemonEventUnsubscribeFrameSchemaZ,
  DaemonEventPingFrameSchemaZ,
]);
export type DaemonEventClientFrame = z.infer<typeof DaemonEventClientFrameSchemaZ>;

export const DaemonSessionSnapshotSchemaZ = z
  .object({
    project: DaemonProjectResponseSchemaZ,
  })
  .strict();
export type DaemonSessionSnapshot = z.infer<typeof DaemonSessionSnapshotSchemaZ>;

export const DaemonEventHelloFrameSchemaZ = z
  .object({
    type: z.literal("hello"),
    daemon: DaemonInstanceIdentitySchemaZ,
    /** Empty also when tmux hasn't answered yet; `sessions.changed` follows when it has. */
    sessions: z.array(DaemonSessionOverviewSchemaZ),
    /** Current head of the generation-scoped resource-event journal. */
    eventSequence: z.number().int().nonnegative().optional(),
  })
  .strict();

export const DaemonEventSnapshotFrameSchemaZ = z
  .object({
    type: z.literal("snapshot"),
    sessionName: z.string(),
    data: DaemonSessionSnapshotSchemaZ,
  })
  .strict();

export const DaemonEventSessionsChangedFrameSchemaZ = z
  .object({ type: z.literal("sessions.changed") })
  .strict();

export const DaemonEventProjectsChangedFrameSchemaZ = z
  .object({ type: z.literal("projects.changed") })
  .strict();

export const DaemonEventInitOutputFrameSchemaZ = z
  .object({
    type: z.literal("init.output"),
    jobId: z.string(),
    chunk: z.string(),
    done: z.boolean().optional(),
  })
  .strict();

export const DaemonEventInitErrorFrameSchemaZ = z
  .object({
    type: z.literal("init.error"),
    jobId: z.string(),
    message: z.string(),
  })
  .strict();

export const DaemonEventPongFrameSchemaZ = z.object({ type: z.literal("pong") }).strict();

export const DaemonEventActionCompleteFrameSchemaZ = z
  .object({
    type: z.literal("action.complete"),
    name: z.string(),
    result: z.unknown(),
  })
  .strict();

export const DaemonEventConfigChangedFrameSchemaZ = z
  .object({
    type: z.literal("config.changed"),
    sessionName: z.string(),
  })
  .strict();

export const DaemonEventTerminalsChangedFrameSchemaZ = z
  .object({
    type: z.literal("terminals.changed"),
    sessionName: z.string(),
  })
  .strict();

/** Resources that can be invalidated without making every client refetch. */
export const DaemonEventResourceKindSchemaZ = z.enum([
  "workspace-catalog",
  "fleet-catalog",
  "application-shell",
  "terminal-runtime-inventory",
  "workspace-files",
  "workspace-changes",
  "workspace-missions",
  "command-catalog",
]);
export type DaemonEventResourceKind = z.infer<typeof DaemonEventResourceKindSchemaZ>;

/**
 * Generation-scoped, replayable invalidation. `sequence` orders the journal;
 * `revision` strictly orders changes to one workspace/resource projection. No
 * path, tmux runtime id, or credential crosses it.
 */
export const DaemonEventResourceChangedFrameSchemaZ = z
  .object({
    type: z.literal("resource.changed"),
    sequence: z.number().int().positive(),
    workspaceName: DesktopWorkspaceNameSchemaZ.nullable(),
    resource: DaemonEventResourceKindSchemaZ,
    revision: z.number().int().nonnegative(),
    causeOperationId: z.uuid().nullable(),
  })
  .strict();
export type DaemonEventResourceChangedFrame = z.infer<
  typeof DaemonEventResourceChangedFrameSchemaZ
>;

/**
 * Advances the generation journal cursor when an explicitly interested client
 * intentionally did not receive another resource's invalidation. This keeps
 * replay/gap detection contiguous without exposing the unrelated resource or
 * workspace identity.
 */
export const DaemonEventResourceObservedFrameSchemaZ = z
  .object({
    type: z.literal("resource.observed"),
    sequence: z.number().int().positive(),
  })
  .strict();
export type DaemonEventResourceObservedFrame = z.infer<
  typeof DaemonEventResourceObservedFrameSchemaZ
>;

/**
 * Confirms that a serialized interest mutation has settled. Any interest in
 * `unavailableInterests` did not install a physical observer; clients must
 * remain degraded and may retry instead of trusting a stale snapshot.
 */
export const DaemonEventResourceInterestsAckFrameSchemaZ = z
  .object({
    type: z.literal("resource.interests-ack"),
    interestRevision: z.number().int().positive(),
    sequence: z.number().int().nonnegative(),
    unavailableInterests: DaemonEventResourceInterestsSchemaZ,
  })
  .strict();
export type DaemonEventResourceInterestsAckFrame = z.infer<
  typeof DaemonEventResourceInterestsAckFrameSchemaZ
>;

/** The requested replay cursor fell outside the bounded generation journal. */
export const DaemonEventSnapshotRequiredFrameSchemaZ = z
  .object({
    type: z.literal("snapshot-required"),
    afterSequence: z.number().int().nonnegative(),
    oldestAvailableSequence: z.number().int().positive().nullable(),
    currentSequence: z.number().int().nonnegative(),
    reason: z.enum(["cursor-ahead", "journal-gap"]),
  })
  .strict();
export type DaemonEventSnapshotRequiredFrame = z.infer<
  typeof DaemonEventSnapshotRequiredFrameSchemaZ
>;

/**
 * A pane's ground-truth agent status (`@agent_state`) transitioned inside a
 * session the daemon serves. Session-scoped like `config.changed` /
 * `terminals.changed`: clients that subscribed to `sessionName` re-fetch the
 * application-shell resource so the agent graph reflects the new status without
 * a manual refresh. tmux has no push for option changes, so the daemon polls
 * and coalesces bursts into a single frame per session.
 */
export const DaemonEventAgentStatusChangedFrameSchemaZ = z
  .object({
    type: z.literal("agent-status.changed"),
    sessionName: z.string(),
  })
  .strict();

/**
 * The adopted-session fleet composition changed — a session was adopted or a
 * tmux session disappeared. Fleet-wide (no `sessionName`) like `sessions.changed`:
 * clients re-fetch the whole fleet-catalog resource to pick up the new set of
 * sessions. This is the ONLY frame that covers an adopted-only session (one the
 * app never created, absent from the workspace registry) appearing or vanishing:
 * `workspace.added` / `workspace.removed` are registry-scoped, and
 * `sessions.changed` is derived from registry-gated discovery, so neither fires
 * for the adopted-only fleet. tmux has no push for the session list, so the
 * daemon polls the adopted-session set and coalesces bursts into one frame.
 */
export const DaemonEventFleetChangedFrameSchemaZ = z
  .object({ type: z.literal("fleet.changed") })
  .strict();

/**
 * RECEIPT — a sampled pane-state transition: the daemon's agent-status watcher
 * observed `@agent_state` change from `working` to `done` or `idle` while the
 * runtime pane and durable pane stamp remained equal. This does not establish
 * agent process continuity or success of a submitted task. Session-status
 * waits use it as a hint to re-read aggregate status, since another agent in
 * the session may still be working or blocked.
 *
 * `agentId` is the wire-safe durable pane-derived agent identity — the same
 * `agent.<digest>` id the application-shell sidebar mints from the pane's
 * durable `@tmux_ide_pane_id` stamp — or `null` when the pane carries no valid
 * stamp. Anonymous receipts provide no per-agent correlation. No raw tmux
 * runtime id or path ever crosses this frame. `at` is the daemon's observation
 * time, not the hook or task completion time. Transitions entirely between
 * successful polling samples may be missed; this is not a durable turn log.
 * At most one receipt is emitted per completing pane per poll tick.
 */
export const DaemonEventAgentTurnCompletedFrameSchemaZ = z
  .object({
    type: z.literal("agent.turn-completed"),
    sessionName: z.string(),
    agentId: z
      .string()
      .regex(/^agent\.[0-9a-f]{20}$/u)
      .nullable(),
    fromStatus: z.literal("working"),
    toStatus: z.enum(["done", "idle"]),
    at: z.iso.datetime({ offset: true }),
  })
  .strict();
export type DaemonEventAgentTurnCompletedFrame = z.infer<
  typeof DaemonEventAgentTurnCompletedFrameSchemaZ
>;

/**
 * RECEIPT — a workspace promotion action finished successfully. Emitted by the
 * action dispatcher after `workspace.promote` succeeds, alongside the generic
 * `action.complete` frame: `action.complete` carries an untyped result for
 * cache invalidation, while this frame is the bounded, typed completion event
 * (`promoted` = first promotion, `replayed` = idempotent re-dispatch). Carries
 * only the catalog-visible workspace name — no path, tmux session name, or
 * runtime id.
 */
export const DaemonEventWorkspacePromotionCompletedFrameSchemaZ = z
  .object({
    type: z.literal("workspace.promotion-completed"),
    workspaceName: DesktopWorkspaceNameSchemaZ,
    outcome: z.enum(["promoted", "replayed"]),
    at: z.iso.datetime({ offset: true }),
  })
  .strict();
export type DaemonEventWorkspacePromotionCompletedFrame = z.infer<
  typeof DaemonEventWorkspacePromotionCompletedFrameSchemaZ
>;

export const DaemonEventWorkspaceAddedFrameSchemaZ = z
  .object({
    type: z.literal("workspace.added"),
    workspace: DaemonWorkspaceSchemaZ,
  })
  .strict();

export const DaemonEventWorkspaceRemovedFrameSchemaZ = z
  .object({
    type: z.literal("workspace.removed"),
    name: z.string(),
  })
  .strict();

/**
 * #979: the 101 response header that grants push frames on `/ws/events`. A
 * client asks with `push=<comma list>` on the upgrade URL; the daemon answers
 * with the granted subset (`catalog`, `agents`, `machines`). No header means
 * no grant: the client keeps the invalidate-and-refetch path.
 */
export const DAEMON_EVENTS_PUSH_HEADER = "x-tmux-ide-push" as const;
export const DaemonEventPushGrantSchemaZ = z.enum(["catalog", "agents", "machines"]);
export type DaemonEventPushGrant = z.infer<typeof DaemonEventPushGrantSchemaZ>;

/** Journal sequence taken before the daemon's read; the frame reflects every change up to it. */
const PushReadStartSchemaZ = z.number().int().nonnegative();

/** 16 lowercase hex of sha256 over `mime + "\0" + data` of the session favicon. */
export const FleetCatalogFaviconDigestSchemaZ = z.string().regex(/^[0-9a-f]{16}$/u);

/** A version 3 sessions row with the favicon replaced by its digest. */
export const FleetCatalogSessionRowSchemaZ =
  TmuxServerSessionsResourceV3SchemaZ.shape.sessions.element
    .omit({ favicon: true })
    .extend({ faviconDigest: FleetCatalogFaviconDigestSchemaZ.nullable() })
    .strict();
export type FleetCatalogSessionRow = z.infer<typeof FleetCatalogSessionRowSchemaZ>;

export const FLEET_CATALOG_PUSH_MAX_SERVERS = 32;
export const FLEET_CATALOG_PUSH_MAX_SESSIONS = 4096;
/** A serialized frame over this size goes out as `catalog: null`. */
export const FLEET_CATALOG_PUSH_MAX_BYTES = 64 * 1024;

export const FleetCatalogPushSchemaZ = z
  .object({
    /** Exactly the items of `GET /api/v1/tmux-servers`. */
    servers: z.array(TmuxServerDescriptorSchemaZ).max(FLEET_CATALOG_PUSH_MAX_SERVERS),
    sessions: z
      .array(
        z
          .object({
            server: TmuxServerScopeSchemaZ,
            sessions: z.array(FleetCatalogSessionRowSchemaZ).max(FLEET_CATALOG_PUSH_MAX_SESSIONS),
          })
          .strict(),
      )
      .max(FLEET_CATALOG_PUSH_MAX_SERVERS),
  })
  .strict();
export type FleetCatalogPush = z.infer<typeof FleetCatalogPushSchemaZ>;

/**
 * The whole fleet catalog projection, sent to sockets granted `catalog` after
 * a global catalog change. `catalog: null` (too large, or a failed read) means
 * refetch over HTTP as before. Not journaled.
 */
export const DaemonEventFleetCatalogFrameSchemaZ = z
  .object({
    type: z.literal("fleet.catalog"),
    readStart: PushReadStartSchemaZ,
    catalog: FleetCatalogPushSchemaZ.nullable(),
  })
  .strict();
export type DaemonEventFleetCatalogFrame = z.infer<typeof DaemonEventFleetCatalogFrameSchemaZ>;

/**
 * The application-shell sidebar agent joined with its available terminal
 * resource's window, native identity and interaction endpoint (each null when
 * the agent has no available pane).
 */
export const PushedAgentSchemaZ =
  CohesionFixtureV1SchemaZ.shape.workspace.shape.sidebar.shape.agents.element
    .extend({
      windowResourceId: TerminalWindowResourceIdSchemaZ.nullable(),
      nativeIdentity: NativePaneIdentitySchemaZ.nullable(),
      interactionEndpoint: InteractionPaneEndpointSchemaZ.options[0].nullable(),
    })
    .strict();
export type PushedAgent = z.infer<typeof PushedAgentSchemaZ>;

export const AGENTS_PUSH_MAX_AGENTS = 64;

/**
 * One session's agents after the daemon saw them change, sent to sockets
 * granted `agents`. `observation: null` means re-read that session over HTTP.
 * Not journaled.
 */
export const DaemonEventAgentsChangedFrameSchemaZ = z
  .object({
    type: z.literal("agents.changed"),
    readStart: PushReadStartSchemaZ,
    server: TmuxServerScopeSchemaZ,
    liveSessionId: WorkspaceCatalogLiveSessionIdSchemaZ,
    workspaceName: DesktopWorkspaceNameSchemaZ,
    observation: z
      .object({
        projectName: z.string().min(1).max(160),
        agents: z.array(PushedAgentSchemaZ).max(AGENTS_PUSH_MAX_AGENTS),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type DaemonEventAgentsChangedFrame = z.infer<typeof DaemonEventAgentsChangedFrameSchemaZ>;

/**
 * The saved-machine registry, sent after hello and on each change to sockets
 * granted `machines` (owner-authorized only). `revision` is the sha256 hex the
 * `/api/resources/saved-machines/watch` route answers with.
 */
export const DaemonEventMachinesRegistryFrameSchemaZ = z
  .object({
    type: z.literal("machines.registry"),
    revision: z.string().regex(/^[a-f0-9]{64}$/u),
    registry: SavedMachineRegistrySchema,
  })
  .strict();
export type DaemonEventMachinesRegistryFrame = z.infer<
  typeof DaemonEventMachinesRegistryFrameSchemaZ
>;

export const DaemonEventProtocolErrorCodeSchemaZ = z.enum(["invalid-json", "invalid-frame"]);
export type DaemonEventProtocolErrorCode = z.infer<typeof DaemonEventProtocolErrorCodeSchemaZ>;

export const DaemonEventProtocolErrorFrameSchemaZ = z
  .object({
    type: z.literal("protocol.error"),
    code: DaemonEventProtocolErrorCodeSchemaZ,
    message: z.string(),
  })
  .strict();

export const DaemonEventServerFrameSchemaZ = z.discriminatedUnion("type", [
  DaemonEventHelloFrameSchemaZ,
  DaemonEventSnapshotFrameSchemaZ,
  DaemonEventSessionsChangedFrameSchemaZ,
  DaemonEventProjectsChangedFrameSchemaZ,
  DaemonEventInitOutputFrameSchemaZ,
  DaemonEventInitErrorFrameSchemaZ,
  DaemonEventPongFrameSchemaZ,
  DaemonEventActionCompleteFrameSchemaZ,
  DaemonEventConfigChangedFrameSchemaZ,
  DaemonEventTerminalsChangedFrameSchemaZ,
  DaemonEventResourceChangedFrameSchemaZ,
  DaemonEventResourceObservedFrameSchemaZ,
  DaemonEventResourceInterestsAckFrameSchemaZ,
  InteractionReceiptSchemaZ,
  DaemonEventSnapshotRequiredFrameSchemaZ,
  DaemonEventAgentStatusChangedFrameSchemaZ,
  DaemonEventAgentTurnCompletedFrameSchemaZ,
  DaemonEventFleetChangedFrameSchemaZ,
  DaemonEventWorkspacePromotionCompletedFrameSchemaZ,
  DaemonEventWorkspaceAddedFrameSchemaZ,
  DaemonEventWorkspaceRemovedFrameSchemaZ,
  DaemonEventProtocolErrorFrameSchemaZ,
  DaemonEventFleetCatalogFrameSchemaZ,
  DaemonEventAgentsChangedFrameSchemaZ,
  DaemonEventMachinesRegistryFrameSchemaZ,
]);
export type DaemonEventServerFrame = z.infer<typeof DaemonEventServerFrameSchemaZ>;
