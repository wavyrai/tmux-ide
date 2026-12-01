import { describe, expect, it } from "vitest";

import { createApp } from "./server.ts";

/**
 * Every `/api/resources/*` route must declare an owner policy, and the policy
 * it declares must be the one it actually enforces.
 *
 * The guard itself is one helper now (`owner-authority.ts`), so the risk this
 * test covers is not a mis-implemented check — it is a NEW resource route
 * mounted with no policy at all, which is exactly how the workspace catalog
 * came to be ungated without anyone deciding it should be. Adding a route under
 * `/api/resources/` without adding it here fails collection-side, and the
 * behavior below is asserted against a real app, not a comment.
 */
const OWNER = "resource-policy-owner";
const INSTANCE = "11111111-1111-4111-8111-111111111111";

type DeclaredPolicy =
  /** Owner-only: 401 without the bearer, 503 when the daemon holds no token. */
  | "owner-only"
  /** Owner-only when a token is held; ownerless serves the resource. */
  | "owner-only-when-held"
  /** Deliberately not owner-gated — see the comment at the route. */
  | "open"
  /**
   * Owner-only, and refused (403) to any browser request, bearer or not:
   * plugin commands (`ownerOnlyNonBrowserGuard` in plugin-routes.ts).
   */
  | "owner-only-no-browser";

const DECLARED: Readonly<Record<string, DeclaredPolicy>> = {
  "/api/resources/fleet-catalog": "owner-only",
  "/api/resources/fleet-preview": "owner-only",
  "/api/resources/fleet-client-state": "owner-only",
  "/api/resources/saved-machines": "owner-only",
  "/api/resources/saved-machines/watch": "owner-only",
  "/api/resources/workspace-admission": "owner-only",
  "/api/resources/startup-readiness": "owner-only-when-held",
  "/api/resources/workspace-catalog": "open",
  "/api/resources/command-catalog": "owner-only-no-browser",
};

function resourcePaths(): readonly string[] {
  const app = createApp({ remoteAccess: { ownerToken: OWNER } });
  const paths = app.routes
    .filter((route) => route.path.startsWith("/api/resources/"))
    .map((route) => route.path);
  return [...new Set(paths)].sort();
}

async function get(
  path: string,
  options: {
    readonly ownerToken: string | null;
    readonly bearer?: string;
    readonly origin?: string;
    readonly base?: string;
  },
): Promise<Response> {
  const app = createApp({
    // This suite checks authorization against healthy resources. Host tmux
    // availability is a separate route contract, including its 503 response.
    catalogFleet: () => [],
    daemonIdentity: {
      instanceId: INSTANCE,
      productVersion: "test",
      startedAt: "2026-10-26T00:00:00Z",
    },
    ...(options.ownerToken === null ? {} : { remoteAccess: { ownerToken: options.ownerToken } }),
  });
  const query =
    path === "/api/resources/saved-machines/watch" ? `?expectedInstanceId=${INSTANCE}` : "";
  return app.request(`${options.base ?? "http://localhost"}${path}${query}`, {
    headers: {
      ...(options.bearer === undefined ? {} : { Authorization: `Bearer ${options.bearer}` }),
      ...(options.origin === undefined ? {} : { Origin: options.origin }),
    },
  });
}

describe("/api/resources/* owner policy", () => {
  it("declares a policy for every registered resource route", () => {
    expect(resourcePaths()).toEqual(Object.keys(DECLARED).sort());
  });

  it("enforces the policy each route declares", async () => {
    for (const [path, policy] of Object.entries(DECLARED)) {
      const withOwner = await get(path, { ownerToken: OWNER, bearer: OWNER });
      expect([path, withOwner.status]).toEqual([path, 200]);

      const wrongBearer = await get(path, { ownerToken: OWNER, bearer: "wrong" });
      const noBearer = await get(path, { ownerToken: OWNER });
      const ownerless = await get(path, { ownerToken: null });
      // A page on another origin holding the bearer: refused on every route.
      const fromForeignPage = await get(path, {
        ownerToken: OWNER,
        bearer: OWNER,
        origin: "http://localhost:3000",
      });
      expect([path, fromForeignPage.status]).toEqual([path, 403]);
      // The daemon's own origin holding the bearer: refused only where declared.
      const fromOwnOrigin = await get(path, {
        ownerToken: OWNER,
        bearer: OWNER,
        base: "http://localhost:4000",
        origin: "http://localhost:4000",
      });
      expect([path, fromOwnOrigin.status]).toEqual([
        path,
        policy === "owner-only-no-browser" ? 403 : 200,
      ]);

      if (policy === "open") {
        expect([path, wrongBearer.status]).toEqual([path, 200]);
        expect([path, noBearer.status]).toEqual([path, 200]);
        expect([path, ownerless.status]).toEqual([path, 200]);
        continue;
      }

      expect([path, wrongBearer.status]).toEqual([path, 401]);
      expect([path, noBearer.status]).toEqual([path, 401]);
      expect([path, ownerless.status]).toEqual([
        path,
        policy === "owner-only-when-held" ? 200 : 503,
      ]);
    }
  });
});
