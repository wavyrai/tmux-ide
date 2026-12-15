/**
 * The route rules the many-pane harness holds the Rust probe to (#984).
 * route.test.mjs pins them.
 */

/**
 * The probe's start line. On the SSH route it carries `sshTarget` and no
 * `daemonRecordPath`, so the probe has no local record to fall back to.
 *
 * @param {{
 *   daemonRecordPath: string,
 *   serverId: string,
 *   generation: string,
 *   liveSessionId: string,
 *   workspaceName: string,
 *   targetPane: string,
 *   markerPrefix: string,
 *   sshTarget: string | null,
 * }} fields
 */
export function probeStart({ daemonRecordPath, sshTarget, ...rest }) {
  return sshTarget === null ? { daemonRecordPath, ...rest } : { ...rest, sshTarget };
}

/**
 * The run error for a probe whose ready line names another route than the
 * run asked for, or none; null when they agree.
 *
 * @param {"local" | "ssh"} asked
 * @param {unknown} ready the probe's ready line
 * @returns {string | null}
 */
export function probeRouteError(asked, ready) {
  const route = /** @type {{ route?: unknown } | null} */ (ready)?.route;
  if (route === asked) return null;
  return typeof route === "string"
    ? `probe took the ${route} route, the run asked for ${asked}`
    : `probe named no route in its ready line, the run asked for ${asked}`;
}
