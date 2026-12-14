import { z } from "zod";

/**
 * The part of the Agent Client Protocol (v1) the chat service speaks. Agent
 * data is parsed here once; anything we do not use is left loose so a newer
 * agent's extra fields never fail a parse.
 */

export const ACP_PROTOCOL_VERSION = 1;

export const initializeResultSchema = z.looseObject({
  protocolVersion: z.number(),
  agentCapabilities: z.looseObject({ loadSession: z.boolean().optional() }).optional(),
  authMethods: z.array(z.looseObject({ id: z.string(), name: z.string().optional() })).optional(),
});

export const newSessionResultSchema = z.looseObject({
  sessionId: z.string(),
  modes: z
    .looseObject({
      currentModeId: z.string(),
      availableModes: z.array(z.looseObject({ id: z.string(), name: z.string() })),
    })
    .nullish(),
});

/** `session/load` answers once the agent has replayed the session; only its mode matters here. */
export const loadSessionResultSchema = z
  .looseObject({
    modes: z.looseObject({ currentModeId: z.string() }).nullish(),
  })
  .nullish();

export const stopReasonSchema = z.enum([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
]);
export type StopReason = z.infer<typeof stopReasonSchema>;

export const promptResultSchema = z.looseObject({ stopReason: stopReasonSchema });

const textContentSchema = z.looseObject({ type: z.literal("text"), text: z.string() });
const otherContentSchema = z.looseObject({ type: z.string() });
export const contentBlockSchema = z.union([textContentSchema, otherContentSchema]);
export type ContentBlock = z.infer<typeof contentBlockSchema>;

export const toolKindSchema = z.enum([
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
export type ToolKind = z.infer<typeof toolKindSchema>;

export const toolStatusSchema = z.enum(["pending", "in_progress", "completed", "failed"]);
export type ToolStatus = z.infer<typeof toolStatusSchema>;

export const toolCallContentSchema = z.union([
  z.looseObject({ type: z.literal("content"), content: contentBlockSchema }),
  z.looseObject({
    type: z.literal("diff"),
    path: z.string(),
    oldText: z.string().nullish(),
    newText: z.string(),
  }),
  z.looseObject({ type: z.literal("terminal"), terminalId: z.string() }),
]);
export type ToolCallContent = z.infer<typeof toolCallContentSchema>;

const toolCallFields = {
  toolCallId: z.string(),
  title: z.string().optional(),
  kind: toolKindSchema.optional(),
  status: toolStatusSchema.optional(),
  content: z.array(toolCallContentSchema).optional(),
  rawInput: z.unknown().optional(),
  rawOutput: z.unknown().optional(),
};

const planEntrySchema = z.looseObject({
  content: z.string(),
  priority: z.string().optional(),
  status: z.string().optional(),
});
export type PlanEntry = z.infer<typeof planEntrySchema>;

export const sessionUpdateSchema = z.discriminatedUnion("sessionUpdate", [
  z.looseObject({ sessionUpdate: z.literal("user_message_chunk"), content: contentBlockSchema }),
  z.looseObject({ sessionUpdate: z.literal("agent_message_chunk"), content: contentBlockSchema }),
  z.looseObject({ sessionUpdate: z.literal("agent_thought_chunk"), content: contentBlockSchema }),
  z.looseObject({ sessionUpdate: z.literal("tool_call"), ...toolCallFields }),
  z.looseObject({ sessionUpdate: z.literal("tool_call_update"), ...toolCallFields }),
  z.looseObject({ sessionUpdate: z.literal("plan"), entries: z.array(planEntrySchema) }),
  z.looseObject({ sessionUpdate: z.literal("current_mode_update"), currentModeId: z.string() }),
  z.looseObject({
    sessionUpdate: z.literal("session_info_update"),
    title: z.string().nullish(),
  }),
  z.looseObject({
    sessionUpdate: z.literal("usage_update"),
    used: z.number().optional(),
    size: z.number().optional(),
  }),
]);
export type SessionUpdate = z.infer<typeof sessionUpdateSchema>;

export const sessionUpdateParamsSchema = z.looseObject({
  sessionId: z.string(),
  update: z.looseObject({ sessionUpdate: z.string() }),
});

export const permissionOptionKindSchema = z.enum([
  "allow_once",
  "allow_always",
  "reject_once",
  "reject_always",
]);
export type PermissionOptionKind = z.infer<typeof permissionOptionKindSchema>;

export const permissionOptionSchema = z.looseObject({
  optionId: z.string(),
  name: z.string(),
  kind: permissionOptionKindSchema,
});

export const requestPermissionParamsSchema = z.looseObject({
  sessionId: z.string(),
  toolCall: z.looseObject({
    toolCallId: z.string(),
    title: z.string().nullish(),
    kind: toolKindSchema.nullish(),
    rawInput: z.unknown().optional(),
  }),
  options: z.array(permissionOptionSchema),
});

export type PermissionOutcome =
  | { readonly outcome: "cancelled" }
  | { readonly outcome: "selected"; readonly optionId: string };
