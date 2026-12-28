import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));

/** A flag that takes a target: `-t`, also at the end of bundled ones (`-qvt`), and `-s` where it names a source. */
const TARGET_FLAG = /^-[a-zA-Z]*t$/u;
const SOURCE_COMMANDS =
  /^(?:detach-client|link-window|move-window|move-pane|join-pane|swap-pane|swap-window|break-pane)$/u;
/** Names that hold what tmux gave out or the helper made. A name for a plain session name is not among them. */
const ID_NAME = /(?:(?:pane|window|session|runtime)Id|pane)$/iu;
/** The fixed names of our own sessions. */
const CONSTANT = /^[A-Z][A-Z_]+$/u;
const EXACT_CALL = /^(?:exactName|exactTarget|exactTargetAsync|sessionTarget|#target|exact)$/u;

/**
 * Targets the rule below cannot see are exact. The first group is by hand:
 * each value is an id or made by the helper, a few lines up. The second is not
 * exact yet and waits for its own change. A new entry belongs in neither:
 * pass `exactTarget(run, name)`, or an id.
 */
const CHECKED_BY_HAND: Readonly<Record<string, readonly string[]>> = {
  "packages/daemon/src/chat/chat-panes.ts": [
    "`${target.session}:${target.window}.${target.sourcePane}`",
    "`${target.session}:`",
  ],
  "packages/daemon/src/command-center/discovery.ts": ["target"],
  "packages/daemon/src/lib/chrome-front-door.ts": ["target"],
  "packages/daemon/src/lib/chrome-updater-owner.ts": ["target"],
  "packages/daemon/src/lib/daemon-embed.ts": ["await monitorTarget(candidate, signal)"],
  "packages/daemon/src/lib/development-container.ts": ['"ed25519"'],
  "packages/daemon/src/lib/session-options.ts": ["target"],
  "packages/daemon/src/lib/tmux-server-agent-admission.ts": ["session.id"],
  "packages/daemon/src/lib/tmux-setting-batches.ts": ["tmuxWord(target)"],
  "packages/daemon/src/lib/tmux-terminal-color.ts": ["target"],
  "packages/daemon/src/lib/workspace-pane-creation.ts": [
    "this.#resolveSemanticPane(workspace.sessionName, placement.targetSemanticPaneId)",
  ],
  "packages/daemon/src/open-browser.ts": [
    "`${target.session}:${target.window}.${target.sourcePane}`",
    "`${target.session}:`",
    "target",
  ],
  "packages/daemon/src/terminal/attachments/native-runtime.ts": ["id"],
  "packages/daemon/src/terminal/mirror/session-channel.ts": ["quoted", "runtime", "target"],
  "packages/daemon/src/tui/chrome/menu.ts": ["menuQuoteName(`=${session.name}:`)"],
  "packages/daemon/src/tui/chrome/notify.ts": [
    "host",
    "shellSingleQuote(APP_HOST_SESSION)",
    "shellSingleQuote(`=${session}:`)",
  ],
  "packages/daemon/src/tui/chrome/saved-options.ts": ["session"],
  "packages/daemon/src/tui/chrome/sidebar.ts": ["target"],
  "packages/daemon/src/tui/chrome/statusline.ts": ["target"],
  "packages/daemon/src/tui/chrome/updater.ts": ["target"],
  "packages/daemon/src/tui/detect/snapshot.ts": ["target"],
  "packages/daemon/src/tui/mirror/agent-lifecycle.ts": [
    "target.paneId ?? target.session",
    "target.session",
  ],
  "packages/daemon/src/tui/mirror/multiplexer-action-executor.ts": ["session"],
  "packages/daemon/src/widgets/lib/pane-comms.ts": ["target"],
};
/**
 * `agent-explain` passes on any target a person types, and only reads. The
 * attachment views have generated names (a UUID and a count) and most calls
 * check an id first. A session channel attaches exactly, then asks by name.
 */
const NOT_EXACT_YET: Readonly<Record<string, readonly string[]>> = {
  "packages/daemon/src/agent-explain.ts": ["target"],
  "packages/daemon/src/terminal/attachments/grouped-tmux.ts": [
    "`${viewSessionName}:`",
    "args.viewSessionName",
    "exactViewTarget",
    "target",
    "viewSessionName",
    "windowTarget",
  ],
  "packages/daemon/src/terminal/attachments/native-runtime.ts": ["`=${viewName}`"],
  "packages/daemon/src/terminal/attachments/pty-tmux-attachment-launcher.ts": [
    "exactTarget",
    "proofTarget",
  ],
  "packages/daemon/src/terminal/attachments/tmux-view-executor.ts": [
    "`${identity.viewSessionName}:${identity.expectedWindowId}`",
    "exactTarget",
    "identity.exactTarget",
    "identity.viewSessionName",
    "sourcePaneTarget(operation)",
    "viewGuard!.target",
    "viewGuard.target",
  ],
  "packages/daemon/src/terminal/mirror/session-channel.ts": ["this.opts.session"],
};

function isExact(node: ts.Expression): boolean {
  if (ts.isIdentifier(node) && isExactConstant(node)) return true;
  if (ts.isElementAccessExpression(node))
    return /^(?:pane|window)Ids$/u.test(node.expression.getText());
  if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) {
    return isExact(node.expression);
  }
  if (ts.isAwaitExpression(node)) return isExact(node.expression);
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText();
    return EXACT_CALL.test(name);
  }
  if (ts.isStringLiteralLike(node)) return /^(?:=[^:]+:|[%@$]\d|=$|\{)/u.test(node.text);
  if (ts.isTemplateExpression(node)) {
    // `=${name}` without a colon still matches the start of a name.
    if (node.head.text === "=" && node.templateSpans[0]!.literal.text.startsWith(":")) return true;
    if (node.head.text === "=") return CONSTANT.test(node.templateSpans[0]!.expression.getText());
    return node.head.text === "" && isExact(node.templateSpans[0]!.expression);
  }
  if (ts.isPropertyAccessExpression(node)) return ID_NAME.test(node.name.text);
  return ts.isIdentifier(node) && ID_NAME.test(node.text);
}

/** A name that every declaration in its file gives an exact value; a parameter never counts. */
function isExactConstant(node: ts.Identifier): boolean {
  if (CONSTANT.test(node.text)) return true;
  const declared: (ts.Expression | null)[] = [];
  const visit = (child: ts.Node): void => {
    if (
      (ts.isVariableDeclaration(child) || ts.isParameter(child)) &&
      ts.isIdentifier(child.name) &&
      child.name.text === node.text
    )
      declared.push(child.initializer ?? null);
    ts.forEachChild(child, visit);
  };
  visit(node.getSourceFile());
  return declared.length > 0 && declared.every((value) => value !== null && isExact(value));
}

/** Every target argument in `source` that is not visibly exact, as written there. */
export function inexactTargets(fileName: string, source: string): string[] {
  if (!/["'`\s]-[a-zA-Z]*[ts]["'`\s]/u.test(source)) return []; // no target flag: skip the parse
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const checkArguments = (args: readonly ts.Expression[]) => {
    const command = args.find((arg) => ts.isStringLiteralLike(arg) && /^[a-z]/u.test(arg.text));
    const takesSource =
      command && ts.isStringLiteralLike(command) && SOURCE_COMMANDS.test(command.text);
    args.forEach((arg, index) => {
      const target = args[index + 1];
      if (!target || !ts.isStringLiteralLike(arg)) return;
      if (!TARGET_FLAG.test(arg.text) && !(takesSource && arg.text === "-s")) return;
      if (!isExact(target)) found.push(target.getText().replace(/\s+/gu, " "));
    });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isArrayLiteralExpression(node)) checkArguments(node.elements);
    if (ts.isCallExpression(node)) checkArguments(node.arguments);
    // A command line in one string, as control mode takes it: `list-panes -t "${name}"`.
    if (ts.isTemplateExpression(node)) {
      let before = node.head.text;
      for (const span of node.templateSpans) {
        const opening = /\s-[a-zA-Z]*t\s+(["']?)(=?)$/u.exec(before);
        if (opening && !isExact(span.expression)) {
          if (!(opening[2] && span.literal.text.startsWith(":")))
            found.push(`${opening[2]}${span.expression.getText()}`);
        }
        before = span.literal.text;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

async function sourceFiles(path: string): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) {
      if (!/^(?:node_modules|dist|__tests__|test-support|__fixtures__)$/u.test(entry.name))
        result.push(...(await sourceFiles(child)));
    } else if (/\.tsx?$/u.test(entry.name) && !entry.name.includes(".test.")) result.push(child);
  }
  return result;
}

describe("tmux targets name one session exactly", () => {
  it("sees a bare name, and `=name` without its colon", () => {
    const seen = (source: string) => inexactTargets("x.ts", source);
    expect(seen('run(["kill-session", "-t", name])')).toEqual(["name"]);
    expect(seen('run(["list-panes", "-s", "-t", `=${name}`])')).toEqual(["`=${name}`"]);
    expect(seen('run(["new-window", "-t", `${name}:`])')).toEqual(["`${name}:`"]);
    expect(seen('run(["show-option", "-qvt", session, "@x"])')).toEqual(["session"]);
    expect(seen('tmux("send-keys", "-t", target.session)')).toEqual(["target.session"]);
    expect(seen('args.push("-t", name)')).toEqual(["name"]);
    expect(seen('run(["detach-client", "-s", name])')).toEqual(["name"]);
    expect(seen('write(`list-panes -t "${this.opts.session}"`)')).toEqual(["this.opts.session"]);
    for (const exact of [
      'run(["kill-session", "-t", exactTarget(run, name)])',
      'run(["kill-session", "-t", `=${name}:`])',
      'run(["select-window", "-t", `${exactTarget(run, name)}${index}`])',
      'run(["kill-pane", "-t", pane.runtimePaneId])',
      'run(["new-session", "-d", "-s", name])',
      'write(`list-panes -t "=${name}:"`)',
    ])
      expect(seen(exact), exact).toEqual([]);
  });

  it("holds for every call in the product", async () => {
    const roots = ["packages", "bin", "src"].map((root) => join(REPO, root));
    const found: Record<string, string[]> = {};
    for (const path of (await Promise.all(roots.map(sourceFiles))).flat()) {
      const targets = inexactTargets(path, await readFile(path, "utf8"));
      if (targets.length) found[relative(REPO, path)] = [...new Set(targets)].sort();
    }
    const known: Record<string, string[]> = {};
    for (const list of [CHECKED_BY_HAND, NOT_EXACT_YET])
      for (const [path, targets] of Object.entries(list))
        known[path] = [...(known[path] ?? []), ...targets].sort();
    expect(found).toEqual(known);
  }, 60_000);
});
