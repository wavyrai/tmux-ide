import {
  REMOTE_ACCESS_REMOVED_MESSAGE,
  retireRemoteAccessSetting,
} from "../../../lib/remote-access-removal.ts";
import type { ActionInput, ActionResult } from "../contract.ts";
import { ActionError } from "../errors.ts";

/**
 * The switch is removed. The action stays for one release so older clients get
 * a valid answer: "on" is refused, "off" succeeds, because it already is off.
 */
export async function appSetRemoteAccessHandler(
  input: ActionInput<"app.setRemoteAccess">,
): Promise<ActionResult<"app.setRemoteAccess">> {
  if (input.enabled) {
    throw new ActionError({
      code: "remote_access_removed",
      message: REMOTE_ACCESS_REMOVED_MESSAGE,
    });
  }
  retireRemoteAccessSetting();
  return { enabled: false, url: null, token: null, qrPayload: null };
}
