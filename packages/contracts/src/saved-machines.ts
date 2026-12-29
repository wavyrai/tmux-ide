import { z } from "zod";

export const LOCAL_MACHINE_ID = "local" as const;
export const MAX_SAVED_MACHINES = 64;
export const SavedMachineIdSchema = z.uuid().transform((id) => id.toLowerCase());

// A destination is an SSH config alias or [user@]host, never shell syntax or options.
// Ports, keys and jump hosts belong in the user's SSH config, not this registry.
const SshTargetSchema = z
  .string()
  .max(255)
  .regex(
    /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?(?:[A-Za-z0-9_][A-Za-z0-9_.-]*|\[[A-Fa-f0-9:]+\])$/u,
    "Expected an SSH alias or [user@]host",
  );
const savedMachineShape = {
  id: SavedMachineIdSchema,
  label: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u),
  sshTarget: SshTargetSchema,
  /** Optional imported identity hint; verified after SSH authentication, never a credential. */
  expectedEnvironmentId: z
    .uuid()
    .transform((id) => id.toLowerCase())
    .optional(),
  enabled: z.boolean().default(true),
};
/** What a client sends and the daemon answers: exactly these fields. */
export const SavedMachineSchema = z.strictObject(savedMachineShape);
export type SavedMachine = z.infer<typeof SavedMachineSchema>;

function uniqueMachines(registry: SavedMachineRegistry, context: z.RefinementCtx): void {
  const ids = new Set<string>();
  const labels = new Set<string>(["local"]);
  registry.machines.forEach((machine, index) => {
    const label = machine.label.normalize("NFKC").toLowerCase();
    if (ids.has(machine.id) || labels.has(label)) {
      context.addIssue({
        code: "custom",
        path: ["machines", index],
        message: "Machine IDs and labels must be unique; Local is reserved",
      });
    }
    ids.add(machine.id);
    labels.add(label);
  });
}
const registryShape = <Machine extends z.ZodType<SavedMachine>>(machine: Machine) => ({
  version: z.literal(1),
  machines: z.array(machine).max(MAX_SAVED_MACHINES),
});
export const SavedMachineRegistrySchema = z
  .strictObject(registryShape(SavedMachineSchema))
  .superRefine(uniqueMachines);
export interface SavedMachineRegistry {
  version: 1;
  machines: SavedMachine[];
}

/**
 * A list a later version may have added fields to (#1190), without them. A
 * field that decides which machine a route reaches raises `version` instead,
 * so that an older reader refuses the list rather than reach another machine.
 */
export const SavedMachineRegistryReadSchema = z
  .object(registryShape(z.object(savedMachineShape)))
  .superRefine(uniqueMachines);
/** The same list with the fields this version does not know, for who writes it again. */
export const SavedMachineRegistryKeepSchema = z
  .looseObject(registryShape(z.looseObject(savedMachineShape)))
  .superRefine(uniqueMachines);

/** Local owner actions; never a request to stop a remote daemon or tmux session. */
export const SavedMachineMutationSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    id: SavedMachineIdSchema,
    operation: z.enum(["enable", "disable", "remove"]),
  }),
  z.strictObject({
    id: SavedMachineIdSchema,
    operation: z.literal("edit"),
    patch: SavedMachineSchema.pick({ label: true, sshTarget: true })
      .partial()
      .refine(
        (patch) => patch.label !== undefined || patch.sshTarget !== undefined,
        "Provide a label or SSH target",
      ),
  }),
]);
export type SavedMachineMutation = z.infer<typeof SavedMachineMutationSchema>;
