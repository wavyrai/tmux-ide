import {
  ChatCommandRefusalSchemaZ,
  ChatHarnessSchemaZ,
  ChatItemSchemaZ,
  ChatLaneServerFrameSchemaZ,
  ChatLoggedEventSchemaZ,
  ChatLoginReportSchemaZ,
  ChatPhaseSchemaZ,
  ChatSavingProblemSchemaZ,
  ChatStopReasonSchemaZ,
  ChatTitleSchemaZ,
  ChatToolKindSchemaZ,
  ChatToolStatusSchemaZ,
  ChatViewerCountEventSchemaZ,
  PermissionOptionKindSchemaZ,
  PermissionStateSchemaZ,
} from "../chat.ts";

export const literal = (option: { shape: { type: { value: string } } }) => option.shape.type.value;

/** Every set of values in what the daemon sends on the chat lane, read from the zod schemas. */
export const chatServerSets = {
  "server frame type": ChatLaneServerFrameSchemaZ.options.map(literal),
  "event type": [
    ...ChatLoggedEventSchemaZ.options.map(literal),
    ChatViewerCountEventSchemaZ.shape.type.value,
  ],
  "item type": ChatItemSchemaZ.options.map(literal),
  "tool kind": ChatToolKindSchemaZ.options,
  "tool status": ChatToolStatusSchemaZ.options,
  "permission state": PermissionStateSchemaZ.options.map((option) => option.shape.status.value),
  "permission option kind": PermissionOptionKindSchemaZ.options,
  phase: ChatPhaseSchemaZ.options,
  harness: ChatHarnessSchemaZ.options,
  "title source": ChatTitleSchemaZ.shape.source.options,
  "login kind": ChatLoginReportSchemaZ.options.map((option) => option.shape.kind.value),
  "stop reason": ChatStopReasonSchemaZ.options,
  "refusal reason": ChatCommandRefusalSchemaZ.options,
  "saving reason": ChatSavingProblemSchemaZ.options,
  "subscribe.refused reason": ChatLaneServerFrameSchemaZ.options.flatMap((option) =>
    option.shape.type.value === "subscribe.refused" && "reason" in option.shape
      ? option.shape.reason.options
      : [],
  ),
} satisfies Record<string, readonly string[]>;
