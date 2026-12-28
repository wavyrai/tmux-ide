import type { IncomingMessage } from "node:http";
import type { Context, MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import { ACTION_ACCESS, ROUTE_ACCESS, decisionAllows } from "./access-decisions.ts";
import { deviceMayUseClientId, type DeviceAccess, type DeviceGrant } from "./device-access.ts";
import { deviceOf, identifyOwner, rememberDevice } from "./owner-authority.ts";

/**
 * What a device hears about anything it may not do: the same answer for a
 * route or action it may not use, one nobody listed and one that isn't there.
 */
export function refuseDevice(): Response {
  return new Response(
    JSON.stringify({ error: "This device may not do that", code: "device-not-allowed" }),
    {
      status: 403,
      headers: { "Cache-Control": "no-store", "Content-Type": "application/json; charset=UTF-8" },
    },
  );
}

function routeAllows(c: Context, grant: DeviceGrant): boolean {
  // Middleware is registered for every method; a route names its own.
  const routes = matchedRoutes(c).filter((route) => route.method !== "ALL");
  return (
    routes.length > 0 &&
    routes.every((route) => {
      const key = `${route.method} ${route.path}`;
      const decision = Object.hasOwn(ROUTE_ACCESS, key) ? ROUTE_ACCESS[key] : undefined;
      return decision === "by-action" || decisionAllows(decision, grant.rights);
    })
  );
}

/**
 * Says who sent each request, before any route runs. The owner passes on
 * after one compare. A device passes only on a route its rights name. Anyone
 * else passes on unnamed, to the gates that refuse them as before.
 */
export function admitDeviceRequests(
  ownerToken: string | null,
  devices: DeviceAccess | null,
): MiddlewareHandler {
  return async (c, next) => {
    if (!identifyOwner(c, ownerToken) && devices) {
      const socket =
        (c.env as { incoming?: IncomingMessage } | undefined)?.incoming?.socket ?? null;
      const grant = devices.identify({ authorization: c.req.header("Authorization"), socket });
      if (grant) {
        if (socket) grant.holdSocket(socket);
        if (
          !routeAllows(c, grant) ||
          !deviceMayUseClientId(grant, c.req.header("X-Tmux-Ide-Host-Client-Id"))
        )
          return refuseDevice();
        rememberDevice(c, grant);
      }
    }
    return next();
  };
}

/** The `by-action` half of the decision, on the name the dispatcher will run. */
export function actionRefusedForDevice(c: Context, actionName: string | undefined): boolean {
  const grant = deviceOf(c);
  if (!grant) return false;
  const decision =
    actionName !== undefined && Object.hasOwn(ACTION_ACCESS, actionName)
      ? ACTION_ACCESS[actionName as keyof typeof ACTION_ACCESS]
      : undefined;
  return !decisionAllows(decision, grant.rights);
}
