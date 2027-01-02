import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import ts from "typescript";

/**
 * Where a program can block on tmux: `file: function, runner -> who gets it`.
 *
 * It follows the names from one function to the next, over all imports, so a
 * function that the program never uses doesn't count. A variable, a parameter
 * or a field of a class that holds a runner is only followed in the function
 * that made it. That one function gives a line for each use of the variable.
 */
interface Source {
  readonly tree: ts.SourceFile;
  /** What stands at the top of the file, and the rest of it under "". */
  readonly tops: Map<string, ts.Node[]>;
  /** A name in this file, and the file and name that it comes from. */
  readonly imports: Map<string, readonly [file: string, name: string]>;
  readonly exportsAll: string[];
}

const BRIDGE = "@tmux-ide/tmux-bridge";
const SYNC_START = /^(?:execFileSync|execSync|spawnSync)$/u;
const at = (file: string, name: string) => `${file}#${name}`;

export function blockingTmuxUses(options: {
  /** The program: the file and the function that starts it. */
  readonly start: readonly [file: string, name: string];
  readonly bridge: string;
  /** Functions that hand a blocking call to their caller. Their users are listed too. */
  readonly handOn: ReadonlySet<string>;
  /** Functions of the bridge, or around it, that don't block on a server. */
  readonly harmless: ReadonlySet<string>;
  readonly read?: (file: string) => string | undefined;
}): string[] {
  const read =
    options.read ?? ((file) => (existsSync(file) ? readFileSync(file, "utf8") : undefined));
  const sources = new Map<string, Source | null>();

  const fileOf = (from: string, specifier: string): string | null => {
    if (specifier === BRIDGE) return join(options.bridge, "index.ts");
    if (specifier.startsWith(`${BRIDGE}/`))
      return join(options.bridge, `${specifier.slice(BRIDGE.length + 1)}.ts`);
    if (!specifier.startsWith(".")) return null;
    const path = join(dirname(from), specifier);
    return /\.tsx?$/u.test(path) ? path : null;
  };

  const source = (file: string): Source | null => {
    const known = sources.get(file);
    if (known !== undefined) return known;
    const text = read(file);
    if (text === undefined) throw new Error(`Can't follow an import of ${file}`);
    const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const found: Source = { tree, tops: new Map(), imports: new Map(), exportsAll: [] };
    sources.set(file, found);
    const top = (name: string, node: ts.Node) =>
      found.tops.set(name, [...(found.tops.get(name) ?? []), node]);
    for (const node of tree.statements) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const names = ts.isImportDeclaration(node)
          ? node.importClause?.namedBindings
          : node.exportClause;
        const specifier = node.moduleSpecifier as ts.StringLiteral | undefined;
        // `export { k as h }` without a file gives a name of this one.
        const target = specifier ? fileOf(file, specifier.text) : file;
        if (!target) continue;
        const own = ts.isImportDeclaration(node) ? node.importClause?.name : undefined;
        if (own) found.imports.set(own.text, [target, "default"]);
        if (!names) {
          if (ts.isExportDeclaration(node)) found.exportsAll.push(target);
        } else if (ts.isNamedImports(names) || ts.isNamedExports(names))
          for (const { name, propertyName, isTypeOnly } of names.elements) {
            const from = (propertyName ?? name).text;
            if (!isTypeOnly && (target !== file || from !== name.text))
              found.imports.set(name.text, [target, from]);
          }
        else found.imports.set(names.name.getText(tree), [target, "*"]);
      } else if (ts.isVariableStatement(node))
        for (const each of node.declarationList.declarations)
          for (const name of boundNames(each.name)) top(name, each);
      else if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) {
        if (node.name) top(node.name.text, node);
        if (node.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.DefaultKeyword))
          top("default", node);
      } else if (ts.isExportAssignment(node)) top("default", node);
      else if (!ts.isInterfaceDeclaration(node) && !ts.isTypeAliasDeclaration(node)) top("", node);
    }
    return found;
  };

  /** Where a name is made, or nothing for a type and for what comes from a package. */
  const made = (file: string, name: string): string[] => {
    const here = source(file)!;
    if (name === "*")
      return [...here.tops.keys(), ...here.imports.keys()].flatMap((each) => made(file, each));
    if (here.tops.has(name)) return [at(file, name)];
    const from = here.imports.get(name);
    if (from) return made(...from);
    return here.exportsAll.flatMap((each) => made(each, name));
  };

  /** Every name that is used in a node, without the names that it gives itself. */
  const names = (node: ts.Node, each: (name: ts.Identifier) => void): void => {
    // The class after `extends` runs too, though TypeScript calls it a type.
    if (isBaseClass(node)) return names(node.expression, each);
    if (ts.isTypeNode(node)) return;
    if (ts.isIdentifier(node)) {
      const parent = node.parent as ts.Node & { name?: ts.Node; propertyName?: ts.Node };
      const given = parent.name === node || parent.propertyName === node;
      if (!given || ts.isShorthandPropertyAssignment(parent)) each(node);
    }
    ts.forEachChild(node, (child) => names(child, each));
  };

  /** What a node gets with `import()`: the name that it has there, and where it is made. */
  const dynamic = (file: string, node: ts.Node): [name: string, symbol: string][] => {
    const found: [string, string][] = [];
    const visit = (child: ts.Node): void => {
      const [given] = ts.isCallExpression(child) ? child.arguments : [];
      if (
        ts.isCallExpression(child) &&
        child.expression.kind === ts.SyntaxKind.ImportKeyword &&
        given &&
        ts.isStringLiteralLike(given)
      ) {
        const target = fileOf(file, given.text);
        const into = ts.isAwaitExpression(child.parent) ? child.parent.parent : child.parent;
        const kept = ts.isVariableDeclaration(into) ? into.name : null;
        const taken = kept && ts.isObjectBindingPattern(kept) ? kept.elements : [null];
        for (const each of target ? taken : []) {
          const name = each ? (each.propertyName ?? each.name).getText() : "*";
          const local = each ? each.name.getText() : kept ? kept.getText() : "";
          found.push(...made(target!, name).map((symbol): [string, string] => [local, symbol]));
        }
      }
      ts.forEachChild(child, visit);
    };
    visit(node);
    return found;
  };

  const uses = new Map<string, readonly string[]>();
  const usesOf = (symbol: string): readonly string[] => {
    const known = uses.get(symbol);
    if (known) return known;
    const [file = "", name = ""] = symbol.split("#");
    const found = new Set<string>();
    for (const node of source(file)!.tops.get(name) ?? []) {
      names(node, (used) => {
        const { text } = used;
        if (isParameter(used)) return;
        if (SYNC_START.test(text)) found.add(text);
        if (source(file)!.tops.has(text) || source(file)!.imports.has(text))
          for (const target of made(file, text)) found.add(target);
      });
      for (const [, target] of dynamic(file, node)) found.add(target);
    }
    uses.set(symbol, [...found]);
    return uses.get(symbol)!;
  };

  const inBridge = (symbol: string) => symbol.startsWith(`${options.bridge}/`);
  const nameOf = (symbol: string) => symbol.slice(symbol.indexOf("#") + 1);
  const blocks = (symbol: string, seen = new Set<string>()): boolean => {
    if (SYNC_START.test(symbol)) return true;
    if (!inBridge(symbol) || seen.has(symbol) || options.harmless.has(nameOf(symbol))) return false;
    seen.add(symbol);
    return usesOf(symbol).some((each) => blocks(each, seen));
  };
  const runs = (symbol: string) =>
    (inBridge(symbol) && blocks(symbol)) ||
    (!inBridge(symbol) && options.handOn.has(nameOf(symbol)));

  const reached = new Set<string>();
  const todo = made(...options.start);
  for (let symbol = todo.pop(); symbol; symbol = todo.pop()) {
    if (reached.has(symbol) || inBridge(symbol) || SYNC_START.test(symbol)) continue;
    reached.add(symbol);
    const [file = ""] = symbol.split("#");
    todo.push(...usesOf(symbol), ...(source(file)!.tops.has("") ? [at(file, "")] : []));
  }

  const lines: string[] = [];
  for (const symbol of reached) {
    const [file = "", name = ""] = symbol.split("#");
    if (!usesOf(symbol).some(runs)) continue;
    const { imports, tops } = source(file)!;
    /** Names in this function that hold a runner. */
    const held = new Set(
      [...imports.keys(), ...tops.keys()].filter((each) => made(file, each).some(runs)),
    );
    for (const node of tops.get(name) ?? []) {
      const loaded = dynamic(file, node).filter(([, target]) => runs(target));
      for (const [local] of loaded) held.add(local);
      // `(await import(...)).call()`: no name to follow, so the import itself counts.
      if (loaded.some(([local]) => !local)) lines.push(`${file}: ${name || "(top)"}, import()`);
      names(node, (used) => {
        if (!held.has(used.text) || isParameter(used)) return;
        const [kept, into] = receiver(used, node);
        if (kept) held.add(kept);
        else lines.push(`${file}: ${name || "(top)"}, ${used.text}${into && ` -> ${into}`}`);
      });
    }
  }
  return lines.sort();
}

/** The names that a declaration makes: one, or several with `{ a, b }`. */
function boundNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((each) =>
    ts.isOmittedExpression(each) ? [] : boundNames(each.name),
  );
}

function isBaseClass(node: ts.Node): node is ts.ExpressionWithTypeArguments {
  return (
    ts.isExpressionWithTypeArguments(node) &&
    ts.isHeritageClause(node.parent) &&
    node.parent.token === ts.SyntaxKind.ExtendsKeyword &&
    ts.isClassLike(node.parent.parent)
  );
}

/** Whether a function around it has a parameter of that name. */
function isParameter({ text, parent }: ts.Identifier): boolean {
  for (let node: ts.Node | undefined = parent; node; node = node.parent)
    if (ts.isFunctionLike(node))
      if (node.parameters.some(({ name }) => ts.isIdentifier(name) && name.text === text))
        return true;
  return false;
}

/** The variable that a runner goes into, or else who gets it or the command that it runs. */
function receiver(used: ts.Node, top: ts.Node): readonly [kept: string, into: string] {
  for (let node = used; node !== top; node = node.parent) {
    const { parent } = node;
    if (ts.isVariableDeclaration(parent) && parent !== top) return [parent.name.getText(), ""];
    if (!ts.isCallExpression(parent) && !ts.isNewExpression(parent)) continue;
    // `create(authority)` makes a runner here: what counts is where that goes.
    if (parent.expression === node) continue;
    if (/\.wrap$/u.test(parent.expression.getText())) continue;
    return ["", parent.expression.getText().replace(/\s+/gu, " ")];
  }
  return ["", ""];
}
