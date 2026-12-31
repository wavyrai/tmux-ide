import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  DaemonIdentitySchema,
  DaemonInstanceIdentitySchemaZ,
  PaneStreamIssueMutationRequestSchemaZ,
  PaneStreamIssueResultSchemaZ,
  SavedMachineRegistryReadSchema,
  SavedMachineRegistrySchema,
  TERMINAL_ISSUE_ERROR_CODES,
  TmuxServerSessionsResourceSchemaZ,
  TmuxServerSessionsResourceV2SchemaZ,
  TmuxServerSessionsResourceV3SchemaZ,
  UploadResponseSchemaZ,
  WorkspaceMultiplexerMutationRequestSchemaZ,
  WorkspacePaneCreateMutationRequestSchemaZ,
  WorkspacePaneCreateMutationResultSchemaZ,
  WorkspaceRenameResultSchemaZ,
  WorkspaceSessionCreateResultSchemaZ,
  WorkspaceSessionKillResultSchemaZ,
  isDaemonWireProtocolCompatible,
  type DaemonInstanceIdentity,
  type SavedMachineRegistry,
  type TmuxServerScope,
  type WorkspaceMultiplexerIntent,
  type WorkspacePaneCreateArguments,
  type WorkspaceSessionCreateArguments,
} from "@tmux-ide/contracts";
import {
  createTmuxServerClient,
  dispatchOwnerAction,
  listTmuxServers,
} from "@tmux-ide/daemon-client";
import {
  changeExample,
  readingProblems,
  sharedExamples,
  sharedMessage,
  sharedMessages,
  type SharedMessage,
} from "../../test-support/shared-messages.ts";
import { FleetLifecycleAuthorityError } from "../lib/fleet-lifecycle-authority.ts";
import { subscribeLogs, type LogEntry } from "../lib/log.ts";
import { probeSshDaemonIdentity } from "../lib/ssh-daemon-transport.ts";
import { createNativeTmuxSessionCreator } from "../lib/tmux-server-session-create.ts";
import { ActionError } from "./actions/errors.ts";
import { mountSavedMachineRoute } from "./resources/saved-machine-route.ts";
import { createApp } from "./server.ts";
import { mountTmuxServerRoutes } from "./tmux-servers.ts";
import { mountUploadRoute } from "./upload-route.ts";

/**
 * The daemon sends the messages of today in the shared examples, and the
 * TypeScript readers do with a later version's what the examples say (#1197).
 * `herdr-client` has the Rust side. When one of these fails because a message
 * changed, change the example: then the Rust tests show what the app does.
 *
 * Where an example says "#1245", the test records what happens today, not
 * what we want.
 */
const OWNER = "example-token";
const FILES = ["identity", "capabilities", "sessions", "saved-machines", "actions"];
const daemon = sharedMessage("identity", "identity in an answer").now as DaemonInstanceIdentity;
const scope = sharedMessage("sessions", "version 1").now.server as TmuxServerScope;
const owner = { Authorization: `Bearer ${OWNER}`, "Content-Type": "application/json" };
const action = (name: string) => sharedMessage("actions", name).now;

/** `value` is what the example says; if not, the failure says what to do. */
const same = (file: string, value: unknown, example: unknown) =>
  expect(value, changeExample(file)).toEqual(example);

/** Asks the routes of a server whose owner is `parts` for `path`, as the app does. */
async function askServer(parts: Record<string, unknown>, path: string, body: unknown) {
  const routes = new Hono();
  mountTmuxServerRoutes(routes, {
    ownerToken: OWNER,
    owners: { withOwner: (_scope: unknown, act: (value: unknown) => unknown) => act(parts) },
  } as unknown as Parameters<typeof mountTmuxServerRoutes>[1]);
  const { issue } = body as { issue?: { requestId: string } };
  return routes.request(`/api/v1/tmux-servers/${scope.serverId}/${scope.generation}/${path}`, {
    method: "POST",
    headers: {
      ...owner,
      Origin: "tmux-ide://app",
      "X-Tmux-Ide-Expected-Daemon-Instance-Id": scope.generation,
      "X-Tmux-Ide-Host-Client-Id": "test",
      ...(issue ? { "X-Tmux-Ide-Request-Id": issue.requestId } : {}),
    },
    body: JSON.stringify(body),
  });
}
const panes = `panes/create?liveSessionId=live-session.${"a".repeat(20)}`;
/** What really makes a session, on a tmux that says yes to everything. */
const sessionCreator = () =>
  createNativeTmuxSessionCreator({
    generation: scope.generation,
    registry: { list: () => [], add: () => {} } as unknown as Parameters<
      typeof createNativeTmuxSessionCreator
    >[0]["registry"],
    run: async ([command]) => (command === "new-session" ? "42\t$1\t1700000000" : ""),
    assertOpen: () => {},
  });
/** The example, with the names that come from the folder and from tmux. */
const createdHere = () => ({
  ...action("session created"),
  liveSessionId: expect.stringMatching(/^live-session\.[0-9a-f]{20}$/),
  fleetSessionId: expect.stringMatching(/^session\.[0-9a-f]{20}$/),
  workspaceName: expect.stringMatching(/^one-[0-9a-f]{20}$/),
});

/**
 * What the schema allows beside the message: the paths of fields that the
 * message lacks, and by path every fixed value and whether it may be absent or
 * null. It throws on a kind of schema it can't look into.
 */
function beside(schema: z.core.$ZodType, message: unknown) {
  const missing: string[] = [];
  const values: Record<string, unknown[]> = {};
  const mayBe: Record<string, string[]> = {};
  const accepts = (at: z.core.$ZodType, value: unknown) => z.safeParse(at, value).success;
  const visit = (at: z.core.$ZodType, value: unknown, path: string): void => {
    const { def } = (at as z.core.$ZodTypes)._zod;
    const also = [accepts(at, undefined) && "absent", accepts(at, null) && "null"];
    // The outermost schema of a field decides.
    if (also.some(Boolean)) mayBe[path] ??= also.filter((form) => form !== false);
    if (def.type === "enum") (values[path] ??= []).push(...Object.values(def.entries));
    else if (def.type === "literal") (values[path] ??= []).push(...def.values);
    else if (def.type === "null") (values[path] ??= []).push(null);
    else if ("innerType" in def) visit(def.innerType, value, path);
    else if (def.type === "pipe")
      visit(
        (def.in as z.core.$ZodTypes)._zod.def.type === "transform" ? def.out : def.in,
        value,
        path,
      );
    else if (def.type === "union") {
      const plain = value === null || typeof value !== "object";
      for (const option of plain ? def.options : def.options.filter((one) => accepts(one, value)))
        visit(option, value, path);
    } else if (def.type === "array")
      (value as unknown[] | null)?.forEach((item, at) => visit(def.element, item, `${path}/${at}`));
    else if (def.type === "object") {
      for (const [key, field] of Object.entries(value === null ? {} : def.shape))
        if (key in (value as object))
          visit(field, (value as Record<string, unknown>)[key], `${path}/${key}`);
        else missing.push(`${path}/${key}`);
    } else if (!["string", "number", "boolean"].includes(def.type))
      throw new Error(`${path}: can't look into a schema of the kind ${def.type}`);
  };
  visit(schema, message, "");
  return { missing, values, mayBe };
}

describe("the shared examples", () => {
  it.each(FILES)("%s.json names its readers and says why one refuses", (file) => {
    for (const { name, readers, later } of sharedMessages(file).messages) {
      expect(later.length, name).toBeGreaterThan(0);
      for (const { adds, refusedBy, because } of later) {
        expect(readers, `${name}: ${adds}`).toEqual(expect.arrayContaining([...refusedBy]));
        expect(Boolean(because), `${name}: ${adds}`).toBe(refusedBy.length > 0);
      }
    }
  });
});

describe("the daemon sends the example of today", () => {
  const app = createApp({
    remoteAccess: { ownerToken: OWNER },
    daemonIdentity: daemon,
    paneStreamIssueBackend: { issue: () => Promise.reject(new Error("not called")) },
    nativeSurfaceProviderAvailable: () => true,
    nativeSurfaceProviderSupported: () => true,
    chatLaneAvailable: () => true,
    remoteBridgeAvailable: () => true,
    portForwardAvailable: () => true,
    uploads: { dir: "/nonexistent/tmux-ide-uploads" },
  });
  const capabilities = async (query: string) =>
    (
      await app.request(`/api/v2/capabilities${query}`, {
        method: "POST",
        headers: owner,
        body: "{}",
      })
    ).json();

  it("for who it is", async () => {
    const probe = sharedMessage("identity", "identity probe").now;
    const sent = await (await app.request("/identity")).json();
    same("identity", sent, { ...probe, pid: process.pid });
  });

  it("for what it offers", async () => {
    const none = sharedMessage("capabilities", "no offer asked for").now;
    const all = sharedMessage("capabilities", "every offer");
    const daemonNow = { ...daemon, protocolVersion: 4 };
    same("capabilities", await capabilities(""), { ...none, daemon: daemonNow });
    const query = all.readers.map((offer) => `${offer}=1`).join("&");
    same("capabilities", await capabilities(`?${query}`), { ...all.now, daemon: daemonNow });
  });

  it("for the saved machines", async () => {
    const { now } = sharedMessage("saved-machines", "the daemon's answer");
    const routes = new Hono();
    mountSavedMachineRoute(routes, {
      daemon,
      ownerToken: OWNER,
      read: () => now.registry as SavedMachineRegistry,
    });
    const response = await routes.request("/api/resources/saved-machines", { headers: owner });
    same("saved-machines", await response.json(), now);
    const { data } = SavedMachineRegistrySchema.safeParse(now.registry);
    same("saved-machines", data, now.registry);
  });

  it("for a new session", async () => {
    const response = await askServer(
      sessionCreator(),
      "sessions/create",
      action("session asked for"),
    );
    same("actions", await response.json(), createdHere());
  });

  it("for a new session in a folder that can't be used", async () => {
    const asked = action("session asked for");
    const intent = { ...(asked.intent as object), cwd: "/nonexistent/tmux-ide" };
    const response = await askServer(sessionCreator(), "sessions/create", { ...asked, intent });
    expect(response.status).toBe(422);
    same("actions", await response.json(), action("folder refused"));
  });

  it("for no other refusal the one that says that no session was made", async () => {
    for (const code of ["workspace_conflict", "operation_conflict", "invalid_path"]) {
      const refused = () => Promise.reject(new FleetLifecycleAuthorityError(code, "Refused."));
      const asked = action("session asked for");
      const response = await askServer({ createSession: refused }, "sessions/create", asked);
      expect(response.status, code).toBe(503);
      expect(await response.json()).toEqual({ error: { code: "server-unavailable" } });
    }
  });

  it.each([
    ["session", "session created", "sessions/create", "session asked for", "workspaceName"],
    ["pane", "terminal created", panes, "terminal asked for", "resource"],
  ])("for a new %s that does not fit its contract, which is no error", async (...row) => {
    const [what, example, path, asked, required] = row;
    const created = action(example);
    const answer = async (made: unknown) => {
      const parts = { createSession: async () => made, createSessionPane: async () => made };
      const response = await askServer(parts, path, action(asked));
      expect(response.status).toBe(200);
      return response.json();
    };
    const warned: LogEntry[] = [];
    const stop = subscribeLogs((entry) => {
      if (entry.level === "warn") warned.push(entry);
    });
    try {
      same("actions", await answer(created), created);
      expect(warned).toEqual([]);
      same("actions", await answer({ ...created, from_the_future: "a value" }), created);
      const { set } = sharedMessage("actions", example).later.find(
        ({ adds }) => adds === `outcome of a ${what} that the daemon can't describe`,
      )!;
      const { operationId, daemonInstanceId } = created;
      const uncertain = { operationId, daemonInstanceId, outcome: set["/outcome"] };
      for (const made of [
        { ...created, [required]: undefined },
        { ...created, outcome: "a value" },
        null,
      ])
        same("actions", await answer(made), uncertain);
      expect(warned).toHaveLength(4);
      expect(JSON.stringify(warned)).not.toContain("a value");
    } finally {
      stop();
    }
  });

  it("for a new session of a daemon without a server, and for a refusal", async () => {
    const { operationId, intent } = action("session asked for");
    const create = async (createSession: () => Promise<unknown>) => {
      const daemonWithout = createApp({
        remoteAccess: { ownerToken: OWNER },
        daemonIdentity: daemon,
        fleetLifecycleBackend: { createSession } as unknown as NonNullable<
          Parameters<typeof createApp>[0]
        >["fleetLifecycleBackend"],
      });
      const response = await daemonWithout.request("/api/v2/action/workspace.session.create", {
        method: "POST",
        headers: {
          ...owner,
          "X-Tmux-Ide-Operation-Id": operationId as string,
          "X-Tmux-Ide-Host-Client-Id": "test",
        },
        body: JSON.stringify(intent),
      });
      return response.json();
    };
    const made = await create(() =>
      sessionCreator().createSession(
        operationId as string,
        intent as WorkspaceSessionCreateArguments,
      ),
    );
    const first = action("session created by a daemon without a server");
    same("actions", made, { ...first, result: createdHere() });
    same("actions", first.result, action("session created"));

    const refused = action("action refused");
    const error = refused.error as ConstructorParameters<typeof ActionError>[0];
    same("actions", await create(() => Promise.reject(new ActionError(error))), refused);
  });

  it("for an opened session, alone and with its stream", async () => {
    const opened = action("session opened");
    const attached = action("session attached");
    const issue = action("stream asked for");
    const { descriptor } = action("stream opened");
    const live = opened.liveSessionId as string;
    const pane = (semanticPaneId: string, active: boolean) => ({
      windowId: "@1",
      runtimePaneId: `%${semanticPaneId}`,
      windowPaneCount: 2,
      semanticPaneId,
      windowStamp: "window.a",
      index: 0,
      title: "Shell",
      currentCommand: "zsh",
      active,
      role: null,
      name: null,
      type: null,
      missionStamp: null,
    });
    const workspace = { name: "one", sessionName: "one", projectDir: "/usr" };
    const parts = {
      openSession: async (liveSessionId: string) => ({ workspaceName: "one", liveSessionId }),
      workspaceRegistry: { get: () => workspace },
      terminalInventoryRuntime: {
        discoverTerminalRuntimeSession: async () => ({
          workspaceName: "one",
          name: "one",
          runtimeSessionId: "$1",
          catalogIssue: null,
          dir: "/usr",
          panes: [pane("pane.a", true), pane("pane.b", false)],
        }),
      },
      paneStreamRuntime: { coordinator: { issue: async () => descriptor } },
    };
    same("actions", await (await askServer(parts, `sessions/${live}/open`, {})).json(), opened);
    const asked = { version: 1, preferredPane: null, maxPanes: 24, issue };
    const answer = await (await askServer(parts, `sessions/${live}/attach`, asked)).json();
    same("actions", answer, attached);
    same("actions", attached.issue, action("stream opened"));
  });

  it.each([
    ["rename asked for", "session renamed"],
    ["close asked for", "session closed"],
  ])("for %s", async (asked, done) => {
    const parts = { multiplexerBackend: { mutate: async () => action(done) } };
    const response = await askServer(parts, "mutations", action(asked));
    same("actions", await response.json(), action(done));
  });

  it.each(["terminal", "agent"])("for a new %s", async (kind) => {
    const parts = { createSessionPane: async () => action(`${kind} created`) };
    const path = `panes/create?liveSessionId=${action("session opened").liveSessionId as string}`;
    const response = await askServer(parts, path, action(`${kind} asked for`));
    same("actions", await response.json(), action(`${kind} created`));
  });

  it("for an uploaded file", async () => {
    const now = action("file uploaded") as { upload: { path: string } };
    const dir = mkdtempSync(join(tmpdir(), "tmux-ide-example-upload-"));
    try {
      const routes = new Hono();
      mountUploadRoute(routes, { ownerToken: OWNER, dir });
      const response = await routes.request("/api/v2/uploads", {
        method: "POST",
        headers: { ...owner, "X-Tmux-Ide-Upload-Extension": "txt" },
        // The Rust test holds the example to the same bytes.
        body: "hello from the mac\n",
      });
      const path = join(dir, now.upload.path.split("/").pop()!);
      same("actions", await response.json(), { ...now, upload: { ...now.upload, path } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * The tests above compare what the routes really send. They can't show a
   * field or a value that is optional and wasn't sent, so the schema is held to
   * the example here: every field it has, every fixed value, and where it takes
   * null or nothing.
   */
  it.each([
    // The proof is sent only to a client that asks for it.
    ["identity", "identity probe", DaemonIdentitySchema, ["/tmuxServerProof"]],
    ["identity", "identity in an answer", DaemonInstanceIdentitySchemaZ, []],
    ["sessions", "version 1", TmuxServerSessionsResourceSchemaZ, []],
    ["sessions", "version 2", TmuxServerSessionsResourceV2SchemaZ, []],
    ["sessions", "version 3", TmuxServerSessionsResourceV3SchemaZ, []],
    [
      "saved-machines",
      "the daemon's answer",
      z.object({ daemon: DaemonInstanceIdentitySchemaZ, registry: SavedMachineRegistrySchema }),
      [],
    ],
    ["actions", "session created", WorkspaceSessionCreateResultSchemaZ, []],
    ["actions", "terminal created", WorkspacePaneCreateMutationResultSchemaZ, []],
    ["actions", "agent created", WorkspacePaneCreateMutationResultSchemaZ, []],
    ["actions", "session renamed", WorkspaceRenameResultSchemaZ, []],
    ["actions", "session closed", WorkspaceSessionKillResultSchemaZ, []],
    ["actions", "stream opened", PaneStreamIssueResultSchemaZ, []],
    ["actions", "stream refused", PaneStreamIssueResultSchemaZ, []],
    ["actions", "file uploaded", UploadResponseSchemaZ, []],
  ] as const)("%s: %s has exactly the fields and values of today", (file, name, schema, unsent) => {
    const { now, values, mayBe } = sharedMessage(file, name);
    same(file, schema.safeParse(now).data, now);
    same(file, beside(schema, now), {
      missing: unsent,
      values: values ?? {},
      mayBe: mayBe ?? {},
    });
  });

  it("for every reason to refuse a stream", () => {
    same("actions", [...TERMINAL_ISSUE_ERROR_CODES], sharedMessages("actions").streamRefusalCodes);
  });
});

describe("TypeScript reads a later version's message as the example says", () => {
  /** A schema that leaves out fields it does not know, compared by what it read. */
  const parsed = (schema: { safeParse(value: unknown): { data?: unknown } }) => (value: unknown) =>
    schema.safeParse(value).data ?? null;
  const problems = (
    [file, name]: readonly [string, string],
    reader: string,
    read: (frame: Record<string, unknown>) => unknown,
  ) => readingProblems(sharedMessage(file, name), reader, read);
  /** The real client, answered with `frame`; null when it does not take the answer. */
  const clientOptions = (frame: unknown) => ({
    baseUrl: "http://127.0.0.1:1",
    ownerToken: OWNER,
    hostClientId: "test",
    origin: "tmux-ide://app",
    fetch: (async () => Response.json(frame)) as typeof fetch,
  });
  const client = (frame: unknown) => createTmuxServerClient(clientOptions(frame), scope);
  const taken = (answer: Promise<unknown>) => answer.catch(() => null);

  it("who the daemon is", async () => {
    const read = (frame: unknown) => {
      const identity = DaemonIdentitySchema.safeParse(frame).data;
      return identity && isDaemonWireProtocolCompatible(identity.protocolVersion) ? identity : null;
    };
    same("identity", await problems(["identity", "identity probe"], "typescript", read), []);
    const answer = parsed(DaemonInstanceIdentitySchemaZ);
    same(
      "identity",
      await problems(["identity", "identity in an answer"], "typescript", answer),
      [],
    );
  });

  it("the capabilities answer of a machine over SSH", async () => {
    const identity = sharedMessage("identity", "identity probe").now;
    const probe = async (capabilities: unknown) => {
      const answers = (async (url: string) =>
        Response.json(url.endsWith("/identity") ? identity : capabilities)) as typeof fetch;
      const expected = { ...identity, authToken: OWNER } as unknown as Parameters<
        typeof probeSshDaemonIdentity
      >[1];
      const signal = new AbortController().signal;
      return (
        (await probeSshDaemonIdentity("http://127.0.0.1:1", expected, signal, answers)) || null
      );
    };
    same(
      "capabilities",
      await problems(["capabilities", "no offer asked for"], "typescript", probe),
      [],
    );
  });

  it("the sessions", async () => {
    const read = (frame: unknown) => taken(client(frame).sessions());
    same("sessions", await problems(["sessions", "version 1"], "typescript", read), []);
  });

  it("the servers, where one unknown state costs no other server and has no address", async () => {
    const [{ frame }, reason] = sharedExamples("servers") as [
      { frame: { servers: object[] } },
      { frame: { servers: object[] } },
    ];
    const [known, later] = frame.servers as [object, { serverId: string; label: string }];
    const { serverId, label } = later;
    expect((await listTmuxServers(clientOptions(frame))).servers).toEqual([
      known,
      { serverId, label, state: "unknown", generation: null },
    ]);
    // A later reason for "offline" is left out, and the server stays offline (#1257).
    const [first, offline] = reason.frame.servers as [object, object];
    expect((await listTmuxServers(clientOptions(reason.frame))).servers).toEqual([
      first,
      { ...offline, reason: undefined },
    ]);
  });

  it("the saved machines", async () => {
    const read = ({ registry }: Record<string, unknown>) =>
      parsed(SavedMachineRegistryReadSchema)(registry);
    const message = ["saved-machines", "the daemon's answer"] as const;
    same("saved-machines", await problems(message, "typescript", read), []);
  });

  it("the answers to actions", async () => {
    const created = action("session created");
    const operationId = created.operationId as string;
    const live = created.liveSessionId as string;
    const pane = (name: string) => (frame: unknown) =>
      taken(
        client(frame).createPane(
          operationId,
          action(name).intent as WorkspacePaneCreateArguments,
          live,
        ),
      );
    const change = (name: string) => (frame: unknown) =>
      taken(client(frame).mutate(operationId, action(name).intent as WorkspaceMultiplexerIntent));
    const stream = (frame: unknown) => {
      const asked = PaneStreamIssueMutationRequestSchemaZ.parse(action("stream asked for"));
      return taken(client(frame).issuePaneStream(asked.requestId, asked.stream));
    };
    const readers: Record<string, (frame: unknown) => Promise<unknown>> = {
      "session created": (frame) =>
        taken(client(frame).createSession(operationId, { displayName: "One" })),
      "session created by a daemon without a server": (frame) =>
        dispatchOwnerAction({
          baseUrl: "http://127.0.0.1:1",
          ownerToken: OWNER,
          name: "workspace.session.create",
          input: { displayName: "One" },
          operationId,
          fetch: (async () => Response.json(frame)) as typeof fetch,
        }),
      "session opened": (frame) => taken(client(frame).openSession(live)),
      "terminal created": pane("terminal asked for"),
      "agent created": pane("agent asked for"),
      "session renamed": change("rename asked for"),
      "session closed": change("close asked for"),
      "stream opened": stream,
      // What to do next is read as today; the code has become a general one.
      "stream refused": async (frame) => {
        const result = (await stream(frame)) as { error: { retryable: boolean } } | null;
        return result && { retryable: result.error.retryable };
      },
    };
    const read = sharedMessages("actions").messages.filter(({ readers: all }: SharedMessage) =>
      all.includes("typescript"),
    );
    expect(read.map(({ name }) => name).sort()).toEqual(Object.keys(readers).sort());
    for (const { name } of read) {
      const found = await problems(["actions", name], "typescript", readers[name]!);
      expect(found, `${name}: ${changeExample("actions")}`).toEqual([]);
    }
  });
});

describe("the daemon takes what the app asks", () => {
  it.each([
    ["terminal asked for", WorkspacePaneCreateMutationRequestSchemaZ],
    ["agent asked for", WorkspacePaneCreateMutationRequestSchemaZ],
    ["rename asked for", WorkspaceMultiplexerMutationRequestSchemaZ],
    ["close asked for", WorkspaceMultiplexerMutationRequestSchemaZ],
    ["stream asked for", PaneStreamIssueMutationRequestSchemaZ],
  ] as const)("%s, and refuses a field it does not know", async (name, schema) => {
    const message = sharedMessage("actions", name);
    const read = (frame: unknown) => schema.safeParse(frame).data ?? null;
    same("actions", read(message.now), message.now);
    same("actions", await readingProblems(message, "daemon", read), []);
  });

  it("session asked for, and refuses a field it does not know", async () => {
    const message = sharedMessage("actions", "session asked for");
    const read = async (frame: unknown) => {
      let asked: unknown = null;
      const createSession = async (operationId: string, intent: unknown) => {
        asked = { operationId, intent };
        return action("session created");
      };
      const response = await askServer({ createSession }, "sessions/create", frame);
      expect(response.status).toBe(asked ? 200 : 400);
      return asked;
    };
    const { operationId, intent } = message.now;
    same("actions", await read(message.now), { operationId, intent });
    same("actions", await readingProblems(message, "daemon", read), []);
  });
});
