import { z } from "zod";

/**
 * Our chat contract (#892, design §1.2): what a viewer of a daemon chat sees
 * and what it may ask. The daemon owns each chat; viewers subscribe on the
 * chat lane, get a snapshot or the events after their last `seq`, then live
 * events. ACP never crosses this contract.
 *
 * Client frames are hostile input: each is strict and bounded. Daemon frames
 * are strict at the frame level; inside items, a viewer ignores fields it
 * does not know.
 */

export const CHAT_CONTRACT_VERSION = 1;
export const CHAT_LANE_PATH = "/api/v2/chat";
export const CHAT_LANE_SUBPROTOCOL = "tmux-ide-chat-v1";
export const CHAT_LANE_FEATURES = ["subscribe", "commands"] as const;
/** The largest client frame; ws closes the lane with 1009 above it. */
export const CHAT_LANE_MAX_CLIENT_FRAME_BYTES = 256 * 1024;
/** The longest prompt text, in UTF-16 code units. */
export const CHAT_PROMPT_MAX_CHARS = 100_000;
/** Chats one lane may follow at once. */
export const CHAT_LANE_MAX_SUBSCRIPTIONS = 64;
/** Events a resubscribing viewer can catch up from before it gets a snapshot (S1's ring). */
export const CHAT_EVENT_RING = 4096;
/** The most events the lane replays on a resubscribe; a longer gap gets the snapshot. */
export const CHAT_LANE_MAX_REPLAY_EVENTS = 1000;
/** The most bytes of events the lane replays on a resubscribe; a larger gap gets the snapshot. */
export const CHAT_LANE_MAX_REPLAY_BYTES = 2 * 1024 * 1024;
/**
 * In a lane snapshot, each long text field of an item keeps this many
 * characters: its start, except a tool's output, which keeps its end, cut just
 * after a newline (errors and results are at the end). A tool input whose JSON
 * is longer becomes null. The item is then marked `truncated` with its
 * `originalLength`. The chat's own log keeps every body.
 */
export const CHAT_SNAPSHOT_ITEM_TEXT_MAX_CHARS = 32 * 1024;

const ID_TEXT = /^[A-Za-z0-9_-]+$/u;
const boundedId = (max: number) => z.string().min(1).max(max).regex(ID_TEXT);
const seqSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const countSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const ChatIdSchemaZ = z
  .string()
  .regex(/^chat_[A-Za-z0-9_-]{1,64}$/u)
  .brand<"ChatId">();
export type ChatId = z.infer<typeof ChatIdSchemaZ>;
export const ChatItemIdSchemaZ = z
  .string()
  .regex(/^i[1-9][0-9]{0,15}$/u)
  .brand<"ChatItemId">();
export type ChatItemId = z.infer<typeof ChatItemIdSchemaZ>;
export const PermissionKeySchemaZ = z
  .string()
  .regex(/^p[1-9][0-9]{0,15}$/u)
  .brand<"PermissionKey">();
export type PermissionKey = z.infer<typeof PermissionKeySchemaZ>;
/** Who did something: a lane connection, a placeholder pane, the TUI. Free text, bounded. */
export const ViewerIdSchemaZ = z.string().min(1).max(128);
export type ViewerId = z.infer<typeof ViewerIdSchemaZ>;
export const ClientMsgIdSchemaZ = boundedId(128);

/** v1 has Claude Code; any other ACP agent reads as `custom` (design §2.2). */
export const ChatHarnessSchemaZ = z.enum(["claude-code", "custom"]);
export type ChatHarness = z.infer<typeof ChatHarnessSchemaZ>;

export const ChatToolKindSchemaZ = z.enum([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
]);
export type ChatToolKind = z.infer<typeof ChatToolKindSchemaZ>;
export const ChatToolStatusSchemaZ = z.enum(["pending", "in_progress", "completed", "failed"]);
export type ChatToolStatus = z.infer<typeof ChatToolStatusSchemaZ>;
export const ChatStopReasonSchemaZ = z.enum([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
]);
export type ChatStopReason = z.infer<typeof ChatStopReasonSchemaZ>;
export const PermissionOptionKindSchemaZ = z.enum([
  "allow_once",
  "allow_always",
  "reject_once",
  "reject_always",
]);
export type PermissionOptionKind = z.infer<typeof PermissionOptionKindSchemaZ>;

export const ChatToolDiffSchemaZ = z.object({
  path: z.string(),
  oldText: z.string().nullable(),
  newText: z.string(),
});
export type ChatToolDiff = z.infer<typeof ChatToolDiffSchemaZ>;

export const PermissionOptionSchemaZ = z.object({
  optionId: z.string().min(1).max(256),
  name: z.string(),
  kind: PermissionOptionKindSchemaZ,
});
export type PermissionOption = z.infer<typeof PermissionOptionSchemaZ>;

/**
 * A permission's state. `agent_gone`: the agent exited while it waited. A
 * viewer whose link to the machine is down shows a pending permission without
 * its answers (owner, #895 decision 8); that is the viewer's state, not this.
 */
export const PermissionStateSchemaZ = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("answered"), optionId: z.string(), by: ViewerIdSchemaZ }),
  z.object({ status: z.literal("cancelled") }),
  z.object({ status: z.literal("agent_gone") }),
]);
export type PermissionState = z.infer<typeof PermissionStateSchemaZ>;

export const ChatPlanEntrySchemaZ = z.object({
  content: z.string(),
  priority: z.string().optional(),
  status: z.string().optional(),
});
export type ChatPlanEntry = z.infer<typeof ChatPlanEntrySchemaZ>;

const itemBase = {
  id: ChatItemIdSchemaZ,
  /** Bumped on every change to the item. */
  revision: z.number().int().min(1),
  /** The event `seq` of the item's last change. */
  seq: seqSchema,
  turn: countSchema,
  /**
   * Only in a lane snapshot: some of the item's text was cut to
   * CHAT_SNAPSHOT_ITEM_TEXT_MAX_CHARS. Appends that follow extend the cut
   * text; the whole body needs a history read (S4/S5 follow-up).
   */
  truncated: z.literal(true).optional(),
  /**
   * With `truncated`: how many characters the cut fields held before they
   * were cut (a dropped tool input counts as its JSON), so a view can say
   * "output trimmed" with the size.
   */
  originalLength: countSchema.optional(),
};

export const ChatItemSchemaZ = z.discriminatedUnion("type", [
  z.object({
    ...itemBase,
    type: z.literal("user"),
    text: z.string(),
    clientMsgId: z.string().nullable(),
    by: ViewerIdSchemaZ,
  }),
  z.object({ ...itemBase, type: z.literal("agent_text"), text: z.string() }),
  z.object({ ...itemBase, type: z.literal("thought"), text: z.string() }),
  z.object({
    ...itemBase,
    type: z.literal("tool"),
    toolCallId: z.string(),
    kind: ChatToolKindSchemaZ,
    title: z.string(),
    status: ChatToolStatusSchemaZ,
    input: z.unknown(),
    output: z.string(),
    diff: z.array(ChatToolDiffSchemaZ),
  }),
  z.object({
    ...itemBase,
    type: z.literal("permission"),
    key: PermissionKeySchemaZ,
    toolCallId: z.string().nullable(),
    title: z.string(),
    detail: z.string(),
    options: z.array(PermissionOptionSchemaZ),
    state: PermissionStateSchemaZ,
  }),
  z.object({ ...itemBase, type: z.literal("plan"), entries: z.array(ChatPlanEntrySchemaZ) }),
  z.object({ ...itemBase, type: z.literal("notice"), text: z.string() }),
  z.object({ ...itemBase, type: z.literal("error"), text: z.string() }),
]);
export type ChatItem = z.infer<typeof ChatItemSchemaZ>;
export type ChatItemType = ChatItem["type"];

export const ChatPhaseSchemaZ = z.enum([
  "starting",
  "idle",
  "running",
  "waiting",
  "stopping",
  "stopped",
  "failed",
]);
export type ChatPhase = z.infer<typeof ChatPhaseSchemaZ>;

/** "New chat" until the first message; that message until the agent names it (#895 decision 11). */
export const ChatTitleSchemaZ = z.object({
  text: z.string(),
  source: z.enum(["default", "first_message", "agent"]),
});
export type ChatTitle = z.infer<typeof ChatTitleSchemaZ>;

/**
 * Which login the agent runs under, with the label the app shows as is:
 * "Claude Max subscription", "Claude API key" (#895 decision 5). Never an
 * email or an organisation.
 */
export const ChatLoginReportSchemaZ = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("subscription"), plan: z.string().nullable(), label: z.string() }),
  z.object({ kind: z.literal("api_key"), label: z.string() }),
  z.object({ kind: z.literal("cloud_provider"), provider: z.string(), label: z.string() }),
  z.object({ kind: z.literal("signed_out"), label: z.string() }),
  z.object({ kind: z.literal("unknown"), reason: z.string(), label: z.string() }),
]);
export type ChatLoginReport = z.infer<typeof ChatLoginReportSchemaZ>;

export const ChatStatusSchemaZ = z.object({
  phase: ChatPhaseSchemaZ,
  harness: ChatHarnessSchemaZ,
  title: ChatTitleSchemaZ,
  login: ChatLoginReportSchemaZ.nullable(),
  lastStopReason: ChatStopReasonSchemaZ.nullable(),
  mode: z.string().nullable(),
  usage: z.object({ used: z.number(), size: z.number() }).nullable(),
});
export type ChatStatus = z.infer<typeof ChatStatusSchemaZ>;

/** Events with a `seq` are logged; `seq` rises by exactly one per event in a chat. */
export const ChatLoggedEventSchemaZ = z.discriminatedUnion("type", [
  z.object({ seq: seqSchema, type: z.literal("item.upsert"), item: ChatItemSchemaZ }),
  z.object({
    seq: seqSchema,
    type: z.literal("item.append"),
    id: ChatItemIdSchemaZ,
    revision: z.number().int().min(1),
    text: z.string(),
  }),
  z.object({ seq: seqSchema, type: z.literal("chat.state"), status: ChatStatusSchemaZ }),
]);
export type ChatLoggedEvent = z.infer<typeof ChatLoggedEventSchemaZ>;

/** Live-only events are not logged and carry no seq. */
export const ChatViewerCountEventSchemaZ = z.object({
  type: z.literal("viewer.count"),
  count: countSchema,
});
export const ChatLiveEventSchemaZ = z.union([ChatLoggedEventSchemaZ, ChatViewerCountEventSchemaZ]);
export type ChatLiveEvent = z.infer<typeof ChatLiveEventSchemaZ>;

/**
 * Why a chat's history can't be saved now. Only the reason: a viewer may be a
 * device that must not learn where on this machine something is.
 */
export const ChatSavingProblemSchemaZ = z.enum([
  "disk_full",
  "not_allowed",
  "folder_gone",
  "other",
]);
export type ChatSavingProblem = z.infer<typeof ChatSavingProblemSchemaZ>;

export const ChatSnapshotSchemaZ = z.object({
  version: z.literal(CHAT_CONTRACT_VERSION),
  chatId: ChatIdSchemaZ,
  seq: seqSchema,
  status: ChatStatusSchemaZ,
  items: z.array(ChatItemSchemaZ),
  /** Older items left out to keep the snapshot under its byte cap. */
  omittedItems: countSchema,
});
export type ChatSnapshot = z.infer<typeof ChatSnapshotSchemaZ>;

/**
 * What a viewer may ask of a chat. `prompt` during a turn steers it: the
 * daemon denies a waiting permission, cancels the turn, waits for its end,
 * then sends the prompt (#895 decisions 1 and 7). `resume` restarts a stopped
 * chat's agent with its session (decision 9). The first `answer` to a
 * permission wins; later ones get `already_answered`.
 */
export const ChatCommandSchemaZ = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("prompt"),
      clientMsgId: ClientMsgIdSchemaZ,
      text: z.string().min(1).max(CHAT_PROMPT_MAX_CHARS),
    })
    .strict(),
  z.object({ type: z.literal("cancel") }).strict(),
  z
    .object({
      type: z.literal("answer"),
      key: PermissionKeySchemaZ,
      optionId: z.string().min(1).max(256),
    })
    .strict(),
  z.object({ type: z.literal("setMode"), modeId: z.string().min(1).max(256) }).strict(),
  z.object({ type: z.literal("forceStop") }).strict(),
  z.object({ type: z.literal("close") }).strict(),
  z.object({ type: z.literal("resume") }).strict(),
]);
export type ChatCommand = z.infer<typeof ChatCommandSchemaZ>;
export type ChatCommandType = ChatCommand["type"];

export const ChatCommandRefusalSchemaZ = z.enum([
  "unknown_chat",
  "unsupported",
  "empty",
  "not_started",
  "agent_gone",
  "closed",
  "idle",
  "unknown_permission",
  "already_answered",
  "not_pending",
  "unknown_option",
  /** Only to a paired device whose rights are read-only. */
  "not_allowed",
]);
export type ChatCommandRefusal = z.infer<typeof ChatCommandRefusalSchemaZ>;

const RequestIdSchemaZ = boundedId(64);

export const ChatLaneClientFrameSchemaZ = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), version: z.literal(CHAT_CONTRACT_VERSION) }).strict(),
  z
    .object({
      type: z.literal("subscribe"),
      chatId: ChatIdSchemaZ,
      /** The last seq this viewer has applied, or null for a first open. */
      afterSeq: seqSchema.nullable(),
    })
    .strict(),
  z.object({ type: z.literal("unsubscribe"), chatId: ChatIdSchemaZ }).strict(),
  z
    .object({
      type: z.literal("command"),
      requestId: RequestIdSchemaZ,
      chatId: ChatIdSchemaZ,
      command: ChatCommandSchemaZ,
    })
    .strict(),
]);
export type ChatLaneClientFrame = z.infer<typeof ChatLaneClientFrameSchemaZ>;

export const ChatLaneServerFrameSchemaZ = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("ready"),
      version: z.literal(CHAT_CONTRACT_VERSION),
      features: z.array(z.enum(CHAT_LANE_FEATURES)),
    })
    .strict(),
  /** The whole chat, for a first open or a gap the daemon no longer holds. */
  z
    .object({ type: z.literal("snapshot"), chatId: ChatIdSchemaZ, snapshot: ChatSnapshotSchemaZ })
    .strict(),
  /** Exactly the events after the subscriber's `afterSeq`; may be empty. */
  z
    .object({
      type: z.literal("catchup"),
      chatId: ChatIdSchemaZ,
      afterSeq: seqSchema,
      events: z.array(ChatLoggedEventSchemaZ),
    })
    .strict(),
  z
    .object({ type: z.literal("event"), chatId: ChatIdSchemaZ, event: ChatLiveEventSchemaZ })
    .strict(),
  /**
   * Why the chat's history isn't being saved, or null once it is again: sent
   * on each change, and after a snapshot or catch-up while there is a problem.
   * Never logged, so it does not depend on being saved itself. An app that
   * does not know this frame ignores it. The daemon sends exactly these
   * fields; a reader ignores others and says only that nothing is saved for a
   * reason it does not know.
   */
  z
    .object({
      type: z.literal("history.saving"),
      chatId: ChatIdSchemaZ,
      problem: ChatSavingProblemSchemaZ.nullable(),
    })
    .strict(),
  z
    .object({
      type: z.literal("subscribe.refused"),
      chatId: ChatIdSchemaZ,
      reason: z.enum(["unknown_chat", "too_many_subscriptions"]),
    })
    .strict(),
  /** A command was done. */
  z
    .object({
      type: z.literal("result"),
      requestId: RequestIdSchemaZ,
      /** The turn a prompt started. */
      turn: countSchema.optional(),
    })
    .strict(),
  /** A command was refused, and nothing changed. */
  z
    .object({
      type: z.literal("refused"),
      requestId: RequestIdSchemaZ,
      reason: ChatCommandRefusalSchemaZ,
    })
    .strict(),
]);
export type ChatLaneServerFrame = z.infer<typeof ChatLaneServerFrameSchemaZ>;

/** Advertised in `POST /api/v2/capabilities?chatLane=1` while the lane is attached. */
export const ChatLaneCapabilitySchemaZ = z
  .object({
    version: z.literal(CHAT_CONTRACT_VERSION),
    path: z.literal(CHAT_LANE_PATH),
    features: z.array(z.enum(CHAT_LANE_FEATURES)),
  })
  .strict();
export type ChatLaneCapability = z.infer<typeof ChatLaneCapabilitySchemaZ>;

/**
 * The catalog badge on a chat pane's layout entry (pane-stream capability
 * 125): which chat the pane shows and its agent. Home and the sidebar tell a
 * chat pane from a terminal pane by it (S6).
 */
export const ChatPaneBadgeSchemaZ = z
  .object({ chatId: ChatIdSchemaZ, harness: ChatHarnessSchemaZ })
  .strict();
export type ChatPaneBadge = z.infer<typeof ChatPaneBadgeSchemaZ>;
