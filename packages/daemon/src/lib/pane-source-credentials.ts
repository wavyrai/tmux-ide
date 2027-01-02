import { exactTargetAsync } from "@tmux-ide/tmux-bridge/session-target";
import { randomBytes, randomUUID } from "node:crypto";

import { tmuxSettingBatches } from "./tmux-setting-batches.ts";
import { sessionTmuxError, TmuxNotAnsweringError, tmuxUnanswered } from "./tmux-unanswered.ts";

export const PANE_SOURCE_CREDENTIAL_OPTION = "@tmux_ide_source_credential_v1";
export const PANE_SOURCE_CREDENTIAL_HEADER = "X-Tmux-Ide-Pane-Source-Credential";
export const STARTUP_PANE_CREDENTIAL_TIMEOUT_MS = 2_000;

export interface PaneSourceCredentialTmux {
  readonly run: (
    args: readonly string[],
    signal?: AbortSignal,
    options?: { readonly inventory?: boolean },
  ) => Promise<string>;
}

export interface PaneSourceBinding {
  readonly bindingId: string;
  readonly session: string;
  readonly runtimePaneId: string;
  readonly semanticPaneId: string;
}
type CredentialGrant = PaneSourceBinding;

/**
 * Daemon-generation-only source attribution capabilities for local tmux panes.
 *
 * Threat boundary: tmux is controlled by the local OS user. Another process
 * running as that same user can inspect or replace pane options, so this is not
 * cryptographic isolation from hostile same-user code. The capability proves
 * product transport provenance against untrusted renderer/request-body claims
 * and is continuously reconciled with daemon-owned state.
 */
export class PaneSourceCredentialAuthority {
  readonly #tmux: PaneSourceCredentialTmux;
  readonly #lifetime = new AbortController();
  readonly #grants = new Map<string, CredentialGrant>();
  readonly #tokensByPane = new Map<string, string>();
  /** The end of the last pass of each session, and the pass that did not begin yet. */
  readonly #lastPasses = new Map<string, Promise<void>>();
  readonly #nextPasses = new Map<string, Promise<void>>();

  constructor(tmux: PaneSourceCredentialTmux) {
    this.#tmux = tmux;
  }

  /**
   * Gives every pane of a session its credential, and takes back those of panes
   * that left. Passes of one session follow each other, so that two can't give
   * a pane different tokens; whoever still waits for the same look shares it.
   */
  reconcileSession(session: string, signal?: AbortSignal): Promise<void> {
    const shared = signal ? undefined : this.#nextPasses.get(session);
    if (shared) return shared;
    const before = this.#lastPasses.get(session) ?? Promise.resolve();
    const pass = before.then(() => {
      if (this.#nextPasses.get(session) === pass) this.#nextPasses.delete(session);
      const signals = [this.#lifetime.signal, ...(signal ? [signal] : [])];
      return this.#reconcile(session, AbortSignal.any(signals));
    });
    if (!signal) this.#nextPasses.set(session, pass);
    const ended = pass
      .catch(() => undefined)
      .then(() => {
        if (this.#lastPasses.get(session) === ended) this.#lastPasses.delete(session);
      });
    this.#lastPasses.set(session, ended);
    return pass;
  }

  async #reconcile(session: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const { run } = this.#tmux;
    const rows = await run(
      [
        "list-panes",
        "-s",
        "-t",
        await exactTargetAsync((args) => run(args, signal), session),
        "-F",
        `#{pane_id}\t#{@tmux_ide_pane_id}\t#{${PANE_SOURCE_CREDENTIAL_OPTION}}`,
      ],
      signal,
      { inventory: true },
    );
    signal.throwIfAborted();

    const live = new Set<string>();
    const minted: { paneKey: string; token: string; grant: CredentialGrant }[] = [];
    for (const row of rows.split("\n")) {
      const [runtimePaneId, semanticPaneId, installedToken = ""] = row.split("\t");
      if (!runtimePaneId || !semanticPaneId) continue;
      const paneKey = `${session}\0${runtimePaneId}`;
      live.add(paneKey);
      const existingToken = this.#tokensByPane.get(paneKey);
      const existing = existingToken ? this.#grants.get(existingToken) : undefined;
      if (existing?.semanticPaneId === semanticPaneId && installedToken === existingToken) continue;
      minted.push({
        paneKey,
        token: randomBytes(32).toString("base64url"),
        grant: { bindingId: randomUUID(), session, runtimePaneId, semanticPaneId },
      });
    }
    const commands = tmuxSettingBatches(
      minted.map(({ token, grant }) => [
        {
          scope: "pane",
          target: grant.runtimePaneId,
          option: PANE_SOURCE_CREDENTIAL_OPTION,
          value: token,
        },
      ]),
    );
    // What tmux just showed to be over ends now, whatever happens to the new tokens.
    for (const { paneKey } of minted) this.#revoke(paneKey);
    for (const paneKey of this.#tokensByPane.keys())
      if (paneKey.startsWith(`${session}\0`) && !live.has(paneKey)) this.#revoke(paneKey);
    for (const command of commands) {
      await run(command, signal);
      signal.throwIfAborted();
    }
    // Granted only once every pane carries its token: after a failure halfway,
    // tmux holds tokens nobody was granted, and the next pass replaces them.
    for (const { paneKey, token, grant } of minted) {
      this.#tokensByPane.set(paneKey, token);
      this.#grants.set(token, grant);
    }
  }

  #revoke(paneKey: string): void {
    const token = this.#tokensByPane.get(paneKey);
    if (token) this.#grants.delete(token);
    this.#tokensByPane.delete(paneKey);
  }

  /**
   * The pane a credential stands for, as tmux has it now. Null when it gives no
   * right; rejects with {@link TmuxNotAnsweringError} when nobody can tell.
   */
  async resolveBinding(
    credential: string | undefined,
    session: string,
    claimedSemanticPaneId: string | undefined,
  ): Promise<PaneSourceBinding | null> {
    if (!credential || credential.length > 128 || /[\0\r\n]/u.test(credential)) return null;
    // A pane has its token just before the pass that made it ends.
    if (!this.#grants.has(credential)) await this.#lastPasses.get(session);
    const known = this.#grants.get(credential);
    if (
      known?.session !== session ||
      (claimedSemanticPaneId !== undefined && known.semanticPaneId !== claimedSemanticPaneId)
    )
      return null;
    try {
      await this.reconcileSession(session);
    } catch (error) {
      if (!this.#lifetime.signal.aborted && tmuxUnanswered(sessionTmuxError(error)))
        throw new TmuxNotAnsweringError(error, "nothing was sent");
      // A missing/churning session is absence of authority, never a reason to
      // retain or fall back from a previously minted credential.
      return null;
    }
    const grant = this.#grants.get(credential);
    if (!grant || grant.session !== session) return null;
    if (claimedSemanticPaneId !== undefined && claimedSemanticPaneId !== grant.semanticPaneId) {
      return null;
    }
    return { ...grant };
  }

  dispose(): void {
    this.#lifetime.abort();
    this.#grants.clear();
    this.#tokensByPane.clear();
  }
}

export async function reconcilePaneSourceCredentialsAtStartup(
  authority: PaneSourceCredentialAuthority,
  sessions: readonly string[],
  timeoutMs = STARTUP_PANE_CREDENTIAL_TIMEOUT_MS,
): Promise<"complete" | "timed-out"> {
  const uniqueSessions = [...new Set(sessions)];
  if (uniqueSessions.length === 0) return "complete";
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const reconciliation = Promise.allSettled(
    uniqueSessions.map((session) => authority.reconcileSession(session, controller.signal)),
  );
  const deadline = new Promise<"timed-out">((resolve) => {
    timeout = setTimeout(() => {
      controller.abort();
      resolve("timed-out");
    }, timeoutMs);
  });
  const result = await Promise.race([reconciliation.then(() => "complete" as const), deadline]);
  if (timeout !== undefined) clearTimeout(timeout);
  return result;
}
