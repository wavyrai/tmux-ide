import { describe, expect, it, vi } from "vitest";
const dispatch = vi.hoisted(() => vi.fn());
const scoped = vi.hoisted(() => ({
  create: vi.fn(),
  mutate: vi.fn(),
  dispose: vi.fn(),
  factory: vi.fn(),
  list: vi.fn(async (_options: unknown): Promise<unknown> => ({ version: 1, servers: [] })),
}));
const LaterError = vi.hoisted(
  () =>
    class extends Error {
      constructor(
        readonly code: string,
        readonly status?: number,
      ) {
        super(code);
      }
    },
);
const current = vi.hoisted(() => ({ handle: null as ReturnType<typeof handle> | null }));
vi.mock("./application-daemon-authority.ts", () => ({
  applicationDaemonEndpoint: () => current.handle!.endpoint(),
  readApplicationDaemonInfo: () => current.handle!.read(),
}));
vi.mock("@tmux-ide/daemon-client/tmux-server-client", () => ({
  listTmuxServers: scoped.list,
  TmuxServerClientError: LaterError,
  createTmuxServerClient: (...args: unknown[]) => {
    scoped.factory(...args);
    return { createSession: scoped.create, mutate: scoped.mutate, dispose: scoped.dispose };
  },
}));
vi.mock("@tmux-ide/daemon-client/owner-action-client", () => ({ dispatchOwnerAction: dispatch }));
import { createFleetSession, closeFleetSession } from "./fleet-lifecycle-client.ts";
import { UNKNOWN_SERVER_NOTE } from "./application-home-catalog.ts";
const daemonId = "11111111-1111-4111-8111-111111111111";
function handle() {
  let epoch = 1;
  const daemon = {
    instanceId: daemonId,
    startedAt: "now",
    authToken: "test-owner",
    bindHostname: "127.0.0.1",
    port: 4555,
  };
  return { read: () => daemon, endpoint: () => ({ epoch, state: "ready" }), change: () => epoch++ };
}
describe("explicit fleet lifecycle", () => {
  it("creates on the supplied handle and includes daemon fencing", async () => {
    const route = handle();
    dispatch.mockResolvedValueOnce({ daemonInstanceId: daemonId, outcome: "created" });
    expect(await createFleetSession(route as never, "hello")).toMatchObject({ outcome: "created" });
    expect(dispatch.mock.lastCall?.[0]).toMatchObject({
      baseUrl: "http://127.0.0.1:4555",
      input: { displayName: "hello", expectedDaemonInstanceId: daemonId },
    });
  });
  it("closes the exact incarnation through the owner lane without claiming a controller", async () => {
    dispatch.mockResolvedValueOnce({ daemonInstanceId: daemonId, outcome: "applied" });
    await closeFleetSession(handle() as never, {
      daemonInstanceId: daemonId,
      liveSessionId: `live-session.${"a".repeat(20)}`,
      sessionName: "work",
    });
    expect(dispatch.mock.lastCall?.[0]).toMatchObject({
      name: "workspace.session.kill",
      input: { fleetTarget: { daemonInstanceId: daemonId, sessionName: "work" } },
    });
    expect(dispatch.mock.lastCall?.[0]).not.toHaveProperty("hostClientId");
    expect(dispatch.mock.lastCall?.[0].operationId).toMatch(/^[a-f0-9-]{36}$/);
  });
  it("rejects stale confirmation and late responses after route replacement", async () => {
    const route = handle();
    const count = dispatch.mock.calls.length;
    expect(
      await closeFleetSession(route as never, {
        daemonInstanceId: "22222222-2222-4222-8222-222222222222",
        liveSessionId: `live-session.${"a".repeat(20)}`,
        sessionName: "work",
      }),
    ).toBeNull();
    expect(dispatch.mock.calls.length).toBe(count);
    dispatch.mockImplementationOnce(async () => {
      route.change();
      return { daemonInstanceId: daemonId, outcome: "created" };
    });
    expect(await createFleetSession(route as never, "hello")).toBeNull();
  });
});

it("creates through a pinned server client and discards settlement after machine replacement", async () => {
  const server = {
    serverId: `tmux-server.${"b".repeat(32)}`,
    generation: "22222222-2222-4222-8222-222222222222",
  };
  const route = handle();
  const receipt = { daemonInstanceId: server.generation, outcome: "created" };
  scoped.create.mockResolvedValueOnce(receipt);
  expect(await createFleetSession(route as never, "scratch", server)).toBe(receipt);
  expect(scoped.factory).toHaveBeenLastCalledWith(
    expect.objectContaining({ baseUrl: "http://127.0.0.1:4555", ownerToken: "test-owner" }),
    server,
  );
  expect(scoped.create).toHaveBeenLastCalledWith(expect.any(String), {
    displayName: "scratch",
    expectedDaemonInstanceId: server.generation,
  });
  scoped.create.mockImplementationOnce(async () => {
    route.change();
    return receipt;
  });
  expect(await createFleetSession(route as never, "late", server)).toBeNull();
  expect(scoped.dispose).toHaveBeenCalledTimes(2);
});

it("closes a nondefault session with server generation and exact live-session identity", async () => {
  const server = {
    serverId: `tmux-server.${"b".repeat(32)}`,
    generation: "22222222-2222-4222-8222-222222222222",
  };
  const route = handle();
  const receipt = {
    verb: "workspace.session.kill",
    daemonInstanceId: server.generation,
    outcome: "applied",
  };
  scoped.mutate.mockResolvedValueOnce(receipt);
  const target = {
    daemonInstanceId: daemonId,
    server,
    liveSessionId: "live-session.same",
    sessionName: "same",
  };
  expect(await closeFleetSession(route as never, target)).toBe(receipt);
  expect(scoped.mutate).toHaveBeenLastCalledWith(expect.any(String), {
    verb: "workspace.session.kill",
    workspaceName: "same",
    fleetTarget: {
      daemonInstanceId: server.generation,
      liveSessionId: "live-session.same",
      sessionName: "same",
    },
  });
});

describe("a new session without a server (#1245)", () => {
  const unknown = { version: 1, servers: [{ state: "online" }, { state: "unknown" }] };
  const ways = {
    "on a machine": (route: ReturnType<typeof handle>) =>
      createFleetSession(route as never, "hello"),
    "on the current machine": (route: ReturnType<typeof handle>) => {
      current.handle = route;
      return createFleetSession({ displayName: "hello" });
    },
  };
  it.each(Object.entries(ways))(
    "%s is not sent while a server is unknown",
    async (_way, create) => {
      dispatch.mockClear();
      scoped.list.mockResolvedValueOnce(unknown);
      await expect(create(handle())).rejects.toThrow(UNKNOWN_SERVER_NOTE);
      scoped.list.mockRejectedValueOnce(new Error("not readable"));
      await expect(create(handle())).rejects.toThrow("no session was started");
      const route = handle();
      scoped.list.mockImplementationOnce(async () => {
        route.change();
        return { version: 1, servers: [] };
      });
      expect(await create(route)).toBeNull();
      expect(dispatch).not.toHaveBeenCalled();
    },
  );
  it.each(Object.entries(ways))("%s is sent to a daemon without the list", async (_way, create) => {
    dispatch.mockClear();
    dispatch.mockResolvedValueOnce({ daemonInstanceId: daemonId, outcome: "created" });
    scoped.list.mockRejectedValueOnce(new LaterError("request-failed", 404));
    expect(await create(handle())).toMatchObject({ outcome: "created" });
    expect(dispatch).toHaveBeenCalledOnce();
  });
});
