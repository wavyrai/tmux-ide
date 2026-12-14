import { browserIcon, processAlive } from "./browser-icon.ts";
import type { ChatPaneBadge } from "@tmux-ide/contracts";
import { parseChatOption } from "./chat-option.ts";
import { readerOption, type ReaderOption } from "./reader-option.ts";

export interface SessionPaneDescriptor {
  browserIcon?: string | null;
  /** #718: a terminal browser with native controls, a plain one, or null. */
  browserKind?: "native" | "plain" | null;
  /** A live `tmux-ide open file.md` reader; the path stays daemon-side. */
  reader?: ReaderOption | null;
  /** #892: a live chat pane's badge, from `@tmux_ide_chat` tied to the pane's pid. */
  chat?: ChatPaneBadge | null;
  nativePaneBirthId?: string | null;
  sessionName: string;
  runtimePaneId: string;
  runtimeSessionId: string;
  semanticPaneId: string | null;
  role: string | null;
  type: string | null;
  currentCommand: string | null;
  cwd: string | null;
  title: string | null;
  windowIndex: number | null;
  windowName: string | null;
  windowId: string | null;
  semanticWindowId: string | null;
  paneIndex: number;
  name: string | null;
  nameSource: string | null;
  missionStamp: string | null;
  paneActive: boolean;
  windowActive: boolean;
  windowPaneCount: number;
  sessionWindowCount: number;
  /**
   * #882: a floating pane (tmux 3.7 and later). It has no cell in the tiled
   * layout; tmux older than 3.7 prints nothing and the pane reads as tiled.
   */
  floating?: boolean;
}

/**
 * `qa` asks tmux to escape each value as a command argument. In particular,
 * embedded tabs/newlines/backslashes become escapes, leaving our record tabs
 * unambiguous. This modifier is supported by the tmux version we already use
 * for control-mode mirroring.
 */
export const SESSION_PANE_DESCRIPTOR_FORMAT = [
  "#{pane_id}",
  "#{qa:@tmux_ide_pane_id}",
  "#{qa:@ide_role}",
  "#{qa:@ide_type}",
  "#{qa:pane_current_command}",
  "#{qa:pane_current_path}",
  "#{window_index}",
  "#{qa:window_name}",
  "#{window_id}",
  "#{qa:pane_title}",
  "#{session_id}",
  "#{pane_index}",
  "#{qa:@ide_name}",
  "#{qa:@tmux_ide_mission}",
  "#{pane_active}",
  "#{?window_active,1,0}",
  "#{qa:@tmux_ide_window_id}",
  "#{qa:session_name}",
  "#{window_panes}",
  "#{session_windows}",
  "#{pane_birth_id}",
  "#{qa:@tmux_ide_name_source}",
  "#{qa:@tmux_ide_browser_icon}",
  "#{qa:@tmux_ide_reader}",
  // The reader option belongs to the pane only when its own process set it.
  "#{pane_pid}",
  // Set only by a terminal browser that has tmux-ide's native controls (#718).
  "#{qa:@tmux_ide_browser_control}",
  // #882: tmux 3.7+ floating panes have no cell in the tiled layout.
  "#{pane_floating_flag}",
  // #892: a chat pane's badge, tied to #{pane_pid} like the reader option.
  "#{qa:@tmux_ide_chat}",
].join("\t");

/**
 * Descriptor fields the program in a pane changes whenever it likes: its
 * command name, the window name tmux derives from it, and its title.
 */
const VOLATILE_DESCRIPTOR_FIELDS: ReadonlySet<number> = new Set([
  4, // pane_current_command
  7, // window_name
  9, // pane_title
]);

/**
 * Whether two `list-panes` replies in SESSION_PANE_DESCRIPTOR_FORMAT describe
 * the same panes. A busy pane changes its command and title between any two
 * reads, which is not a pane set that is still changing: those fields are
 * display text, read again on the next refresh (#730).
 */
export function sameSessionPaneInventory(
  before: readonly string[],
  after: readonly string[],
): boolean {
  const stable = (line: string) =>
    line
      .split("\t")
      .map((field, index) => (VOLATILE_DESCRIPTOR_FIELDS.has(index) ? "" : field))
      .join("\t");
  return (
    before.length === after.length &&
    before.every((line, index) => line === after[index] || stable(line) === stable(after[index]!))
  );
}

/**
 * Decode the escapes emitted by tmux's `qa` format modifier. Its encoder is
 * `utf8_stravis` with VIS_CSTYLE, so it writes `\a \b \f \n \r \t \v`,
 * `\ooo` octal, `\u…` and an escaped `\\ \" \'`.
 */
export function decodeTmuxArgument(value: string): string {
  const encoded =
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
      ? value.slice(1, -1)
      : value;
  let decoded = "";
  for (let index = 0; index < encoded.length; index += 1) {
    const current = encoded[index]!;
    if (current !== "\\" || index + 1 >= encoded.length) {
      decoded += current;
      continue;
    }
    const escaped = encoded[++index]!;
    if (escaped === "a") decoded += "\x07";
    else if (escaped === "b") decoded += "\b";
    else if (escaped === "e") decoded += "\x1b";
    else if (escaped === "f") decoded += "\f";
    else if (escaped === "n") decoded += "\n";
    else if (escaped === "r") decoded += "\r";
    else if (escaped === "t") decoded += "\t";
    else if (escaped === "v") decoded += "\v";
    else if (/[0-7]/u.test(escaped)) {
      let octal = escaped;
      while (octal.length < 3 && /[0-7]/u.test(encoded[index + 1] ?? "")) {
        octal += encoded[++index]!;
      }
      decoded += String.fromCodePoint(Number.parseInt(octal, 8));
    } else if (escaped === "u") {
      const remaining = encoded.slice(index + 1);
      const unicode = remaining.match(/^(?:[0-9A-Fa-f]{8}|[0-9A-Fa-f]{4})/u)?.[0];
      if (unicode) {
        decoded += String.fromCodePoint(Number.parseInt(unicode, 16));
        index += unicode.length;
      } else {
        decoded += "u";
      }
    } else {
      decoded += escaped;
    }
  }
  return decoded;
}

export interface ParsedSessionPaneDescriptorReply {
  descriptors: SessionPaneDescriptor[];
  malformedUtf8Records: number;
}

/**
 * PURE — parse one qa-escaped, tab-delimited descriptor record per pane.
 * The tmux control feed deliberately exposes stdout as latin1 so each JS code
 * unit preserves one wire byte. Recover UTF-8 before interpreting tmux's
 * ASCII qa escapes; doing it afterwards would leave non-ASCII metadata as
 * mojibake while decoding the whole string with the default replacement mode
 * would silently persist corrupt metadata.
 */
export function parseSessionPaneDescriptors(lines: readonly string[]): SessionPaneDescriptor[] {
  return parseSessionPaneDescriptorReply(lines).descriptors;
}

export function parseSessionPaneDescriptorReply(
  lines: readonly string[],
): ParsedSessionPaneDescriptorReply {
  const descriptors: SessionPaneDescriptor[] = [];
  let malformedUtf8Records = 0;
  if (
    lines.length > 4_096 ||
    lines.reduce((bytes, line) => bytes + Buffer.byteLength(line, "latin1") + 1, 0) > 128 * 1_024
  ) {
    return { descriptors, malformedUtf8Records };
  }
  for (const line of lines) {
    const utf8Line = decodeControlReplyUtf8(line);
    if (utf8Line === null) {
      malformedUtf8Records += 1;
      continue;
    }
    const encoded = utf8Line.split("\t");
    if (encoded.length < 21 || encoded.length > 28) continue;
    const [
      runtimePaneId = "",
      semanticPaneId = "",
      role = "",
      type = "",
      currentCommand = "",
      cwd = "",
      windowIndexRaw = "",
      windowName = "",
      windowId = "",
      title = "",
      runtimeSessionId = "",
      paneIndexRaw = "",
      name = "",
      missionStamp = "",
      paneActiveRaw = "",
      windowActiveRaw = "",
      semanticWindowId = "",
      sessionName = "",
      windowPaneCountRaw = "",
      sessionWindowCountRaw = "",
      nativePaneBirthId = "",
      nameSource = "",
      browserIconRaw = "",
      readerRaw = "",
      panePidRaw = "",
      browserControl = "",
      floatingRaw = "",
      chatRaw = "",
    ] = encoded.map(decodeTmuxArgument);
    if (!/^%(?:0|[1-9][0-9]*)$/u.test(runtimePaneId) || runtimePaneId.length > 32) continue;
    if (!/^\$(?:0|[1-9][0-9]*)$/u.test(runtimeSessionId) || runtimeSessionId.length > 32) continue;
    const parsedWindowIndex = Number(windowIndexRaw);
    const windowIndex =
      Number.isSafeInteger(parsedWindowIndex) && parsedWindowIndex >= 0 ? parsedWindowIndex : null;
    const paneIndex = Number(paneIndexRaw);
    const windowPaneCount = Number(windowPaneCountRaw);
    const sessionWindowCount = Number(sessionWindowCountRaw);
    if (!/^(?:0|[1-9][0-9]*)$/u.test(paneIndexRaw) || !Number.isSafeInteger(paneIndex)) continue;
    if (
      !/^[1-9][0-9]*$/u.test(windowPaneCountRaw) ||
      !Number.isSafeInteger(windowPaneCount) ||
      !/^[1-9][0-9]*$/u.test(sessionWindowCountRaw) ||
      !Number.isSafeInteger(sessionWindowCount) ||
      windowPaneCount < 1 ||
      sessionWindowCount < 1
    )
      continue;
    if (!["0", "1"].includes(paneActiveRaw) || !["0", "1"].includes(windowActiveRaw)) continue;
    const bounded = (value: string, maximum: number): boolean =>
      value.length <= maximum && !/[\0\r\n\t]/u.test(value);
    if (
      !bounded(semanticPaneId, 256) ||
      !bounded(role, 256) ||
      !bounded(type, 256) ||
      !bounded(currentCommand, 512) ||
      !bounded(cwd, 4_096) ||
      !bounded(windowName, 1_024) ||
      !bounded(name, 256) ||
      !bounded(missionStamp, 256) ||
      !bounded(semanticWindowId, 256) ||
      !bounded(sessionName, 160) ||
      sessionName.length === 0 ||
      windowId.length > 32
    ) {
      continue;
    }
    descriptors.push({
      browserIcon: browserIcon(browserIconRaw),
      browserKind: terminalBrowserKind(browserControl, currentCommand),
      reader: readerOption(readerRaw, panePidRaw),
      chat: parseChatOption(chatRaw, panePidRaw),
      sessionName,
      runtimePaneId,
      runtimeSessionId,
      semanticPaneId: nonempty(semanticPaneId),
      role: nonempty(role),
      type: nonempty(type),
      currentCommand: nonempty(currentCommand),
      cwd: nonempty(cwd),
      // Stock tmux turns any APC, including kitty graphics payloads, into the
      // pane title; an overlong title names nothing and must not drop the pane.
      title: bounded(title, 1_024) ? nonempty(title) : null,
      windowIndex,
      windowName: nonempty(windowName),
      windowId: /^@(?:0|[1-9][0-9]*)$/u.test(windowId) ? windowId : null,
      semanticWindowId: nonempty(semanticWindowId),
      paneIndex,
      name: nonempty(name),
      nameSource: ["manual", "agent", "generated"].includes(nameSource) ? nameSource : null,
      missionStamp: nonempty(missionStamp),
      nativePaneBirthId: nonempty(nativePaneBirthId),
      paneActive: paneActiveRaw === "1",
      windowActive: windowActiveRaw === "1",
      windowPaneCount,
      sessionWindowCount,
      floating: floatingRaw === "1",
    });
  }
  return { descriptors, malformedUtf8Records };
}

export interface SessionDescriptorDiscoveryDiagnostic {
  status: "partial" | "retrying" | "failed";
  /** Any non-null discovery diagnostic means descriptor truth is degraded. */
  degraded: true;
  attempt: number;
  maxAttempts: number;
  retryInMs: number | null;
  message: string;
}

export interface SessionDescriptorDiscoveryOptions {
  query: () => Promise<string[]>;
  onDescriptors: (
    descriptors: readonly SessionPaneDescriptor[],
    listedRuntimePaneIds: ReadonlySet<string>,
  ) => void;
  onStatus?: (status: SessionDescriptorDiscoveryDiagnostic | null) => void;
  maxAttempts?: number;
  baseDelayMs?: number;
  schedule?: (callback: () => void, delayMs: number) => () => void;
}

/** Bounded, epoch-safe descriptor query/retry coordinator. */
export class SessionDescriptorDiscovery {
  private readonly options: Required<
    Pick<SessionDescriptorDiscoveryOptions, "maxAttempts" | "baseDelayMs" | "schedule">
  > &
    Omit<SessionDescriptorDiscoveryOptions, "maxAttempts" | "baseDelayMs" | "schedule">;
  private epoch = 0;
  private cancelScheduled: (() => void) | null = null;
  private disposed = false;

  constructor(options: SessionDescriptorDiscoveryOptions) {
    this.options = {
      ...options,
      maxAttempts: positiveInteger(options.maxAttempts, 3),
      baseDelayMs: positiveInteger(options.baseDelayMs, 50),
      schedule:
        options.schedule ??
        ((callback, delayMs) => {
          const timer = setTimeout(callback, delayMs);
          return () => clearTimeout(timer);
        }),
    };
  }

  discover(listedRuntimePaneIds: ReadonlySet<string>): void {
    if (this.disposed) return;
    this.invalidatePending();
    const epoch = this.epoch;
    this.attempt(epoch, new Set(listedRuntimePaneIds), 1);
  }

  invalidate(): void {
    if (this.disposed) return;
    this.invalidatePending();
    this.options.onStatus?.(null);
  }

  dispose(): void {
    if (this.disposed) return;
    this.invalidatePending();
    this.disposed = true;
  }

  private invalidatePending(): void {
    this.epoch += 1;
    this.cancelScheduled?.();
    this.cancelScheduled = null;
  }

  private attempt(epoch: number, listed: ReadonlySet<string>, attempt: number): void {
    void this.options
      .query()
      .then((lines) => {
        if (!this.isCurrent(epoch)) return;
        const parsed = parseSessionPaneDescriptorReply(lines);
        const descriptorByRuntimePane = new Map(
          parsed.descriptors
            .filter((descriptor) => listed.has(descriptor.runtimePaneId))
            .map((descriptor) => [descriptor.runtimePaneId, descriptor]),
        );
        const descriptors = [...descriptorByRuntimePane.values()];
        if (listed.size > 0 && descriptors.length === 0) {
          const malformedDetail =
            parsed.malformedUtf8Records > 0
              ? `; ${parsed.malformedUtf8Records} malformed UTF-8 record${parsed.malformedUtf8Records === 1 ? " was" : "s were"} omitted`
              : "";
          throw new Error(
            `descriptor reply covered 0 of ${listed.size} live panes${malformedDetail}`,
          );
        }
        if (descriptors.length !== listed.size || parsed.malformedUtf8Records > 0) {
          const malformedDetail =
            parsed.malformedUtf8Records > 0
              ? `; omitted ${parsed.malformedUtf8Records} malformed UTF-8 record${parsed.malformedUtf8Records === 1 ? "" : "s"}`
              : "";
          this.options.onStatus?.({
            status: "partial",
            degraded: true,
            attempt,
            maxAttempts: this.options.maxAttempts,
            retryInMs: null,
            message: `Pane descriptor discovery published ${descriptors.length} of ${listed.size} live panes${malformedDetail}.`,
          });
        } else {
          this.options.onStatus?.(null);
        }
        this.options.onDescriptors(descriptors, listed);
      })
      .catch((cause: unknown) => {
        if (!this.isCurrent(epoch)) return;
        const detail = cause instanceof Error ? cause.message : String(cause);
        if (attempt >= this.options.maxAttempts) {
          this.options.onStatus?.({
            status: "failed",
            degraded: true,
            attempt,
            maxAttempts: this.options.maxAttempts,
            retryInMs: null,
            message: `Pane descriptor discovery failed after ${attempt} attempts: ${detail}`,
          });
          return;
        }
        const retryInMs = this.options.baseDelayMs * 2 ** (attempt - 1);
        this.options.onStatus?.({
          status: "retrying",
          degraded: true,
          attempt,
          maxAttempts: this.options.maxAttempts,
          retryInMs,
          message: `Pane descriptor discovery attempt ${attempt} failed: ${detail}`,
        });
        this.cancelScheduled = this.options.schedule(() => {
          this.cancelScheduled = null;
          if (this.isCurrent(epoch)) this.attempt(epoch, listed, attempt + 1);
        }, retryInMs);
      });
  }

  private isCurrent(epoch: number): boolean {
    return !this.disposed && epoch === this.epoch;
  }
}

function nonempty(value: string): string | null {
  return value.length > 0 ? value : null;
}

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export function decodeControlReplyUtf8(value: string): string | null {
  try {
    return STRICT_UTF8_DECODER.decode(Buffer.from(value, "latin1"));
  } catch {
    return null;
  }
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && value! > 0 ? value! : fallback;
}

/**
 * #718: a pane runs a terminal browser with tmux-ide's native controls while
 * the browser that published @tmux_ide_browser_control is alive: the browser
 * never clears the option, so a pane that outlives it (remain-on-exit,
 * respawn-pane) is judged by what runs there now. A plain terminal browser
 * is known by its process name (tmux cuts it to 15 characters on macOS).
 */
export function terminalBrowserKind(
  control: string,
  currentCommand: string,
  alive: (pid: number) => boolean = processAlive,
): "native" | "plain" | null {
  if (control.length > 0 && control.length <= 4096) {
    try {
      const pid = (JSON.parse(control) as { pid?: unknown } | null)?.pid;
      if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && alive(pid))
        return "native";
    } catch {
      // Not an endpoint: judged by the process name below.
    }
  }
  return /^terminal-browser?$/u.test(currentCommand) ? "plain" : null;
}
