import ts from "typescript";

/**
 * One place that starts another program: `file: function, starter program`. It
 * names no line number, so an edit elsewhere in the file leaves it alone. Two
 * starts in one function can give the same line, which then counts twice.
 */
export interface ProcessStart {
  readonly line: string;
  /** Whether the text says that it is tmux, or leaves the program open. */
  readonly program: "tmux" | "open";
}

const CHILD_PROCESS = /^(?:node:)?child_process$/u;
const OTHER_MODULE = /^(?:node-pty|@lydell\/node-pty|bun-pty|bun)$/u;
const SHELL = /^(?:.*\/)?(?:env|sh|bash|zsh|fish|dash)$/u;
const TMUX = /(?:^|[\s/;&|("'`])tmux(?=$|[\s;&|)"'`])/u;

const short = (node: ts.Node, tree: ts.SourceFile): string => {
  const text = node.getText(tree).replace(/\s+/gu, " ");
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
};

/** The name of the function, method or variable around a node, or the `case` of a command. */
function around(node: ts.Node, tree: ts.SourceFile): string {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (ts.isCaseClause(at) && ts.isStringLiteral(at.expression))
      return `case ${at.expression.text}`;
    if (
      (ts.isFunctionDeclaration(at) ||
        ts.isMethodDeclaration(at) ||
        ts.isClassDeclaration(at) ||
        ts.isPropertyAssignment(at)) &&
      at.name
    )
      return at.name.getText(tree);
    if (ts.isConstructorDeclaration(at)) return "constructor";
    // A value inside a function says less than the function itself.
    if (ts.isVariableDeclaration(at) && at.initializer)
      if (ts.isSourceFile(at.parent.parent.parent) || ts.isArrowFunction(at.initializer))
        return at.name.getText(tree);
  }
  return "(top)";
}

/** A list of arguments with tmux itself among them. */
const namesTmux = (node: ts.Expression): boolean =>
  ts.isArrayLiteralExpression(node) &&
  node.elements.some((item) => ts.isStringLiteralLike(item) && /^(?:.*\/)?tmux$/u.test(item.text));

/** What the program argument says: another program by name, tmux, or neither. */
function programOf(node: ts.Expression | undefined): ProcessStart["program"] | "other" {
  if (!node) return "open";
  if (ts.isStringLiteralLike(node)) {
    if (TMUX.test(node.text)) return "tmux";
    return SHELL.test(node.text) ? "open" : "other";
  }
  if (ts.isTemplateExpression(node) && TMUX.test(node.head.text)) return "tmux";
  return "open";
}

/**
 * Every place in a file that starts tmux, or a program that the text doesn't
 * name. It follows the functions of `node:child_process`, `node-pty` and
 * `Bun.spawn`, also under another name or through `promisify`, and it counts a
 * function that is handed on as a value, because someone else then calls it.
 *
 * Not seen: a start inside generated text, such as a hook or a `run-shell` line,
 * `Bun.$`, `import().then(…)`, `process.getBuiltinModule`, and a call of a
 * function that starts any program it is given.
 */
export function processStarts(file: string, source: string): ProcessStart[] {
  if (!/child_process|node-pty|bun-pty|\bBun\b|["']bun["']/u.test(source)) return []; // Skip the parse.
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const starters = new Set<string>();
  const modules = new Set<string>();
  const moduleOf = (node: ts.Expression | undefined): boolean => {
    if (!node) return false;
    if (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node))
      return moduleOf(node.expression);
    if (ts.isAsExpression(node)) return moduleOf(node.expression);
    if (ts.isIdentifier(node)) return modules.has(node.text) || node.text === "Bun";
    if (!ts.isCallExpression(node)) return false;
    const loads =
      node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      /require$/iu.test(node.expression.getText(tree));
    const name = node.arguments[0];
    return Boolean(
      loads &&
      name &&
      ts.isStringLiteralLike(name) &&
      (CHILD_PROCESS.test(name.text) || OTHER_MODULE.test(name.text)),
    );
  };
  const STARTS = /^(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)$/u;
  const isStarter = (node: ts.Node): boolean =>
    ts.isIdentifier(node)
      ? starters.has(node.text)
      : ts.isPropertyAccessExpression(node)
        ? STARTS.test(node.name.text) && moduleOf(node.expression)
        : // Which function `module[name]` is, only the text in the brackets can say.
          ts.isElementAccessExpression(node) &&
          moduleOf(node.expression) &&
          (!ts.isStringLiteralLike(node.argumentExpression) ||
            STARTS.test(node.argumentExpression.text));
  const promisified = (node: ts.Expression | undefined): boolean =>
    Boolean(
      node &&
      ts.isCallExpression(node) &&
      /promisify$/u.test(node.expression.getText(tree)) &&
      node.arguments[0] &&
      isStarter(node.arguments[0]),
    );

  // First the names, so that a use before its declaration is seen as well.
  const names = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const from = node.moduleSpecifier.text;
      const clause = node.importClause;
      if (clause && !clause.isTypeOnly && (CHILD_PROCESS.test(from) || OTHER_MODULE.test(from))) {
        if (clause.name) modules.add(clause.name.text);
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) modules.add(bindings.name.text);
        else if (bindings)
          for (const { isTypeOnly, propertyName, name } of bindings.elements)
            if (!isTypeOnly && STARTS.test((propertyName ?? name).text)) starters.add(name.text);
      }
    }
    if (ts.isVariableDeclaration(node)) {
      if (ts.isIdentifier(node.name)) {
        if (moduleOf(node.initializer)) modules.add(node.name.text);
        if (promisified(node.initializer)) starters.add(node.name.text);
      } else if (ts.isObjectBindingPattern(node.name) && moduleOf(node.initializer))
        for (const { propertyName, name } of node.name.elements)
          if (STARTS.test((propertyName ?? name).getText(tree))) starters.add(name.getText(tree));
    }
    ts.forEachChild(node, names);
  };
  names(tree);

  const found: ProcessStart[] = [];
  const report = (node: ts.Node, program: ProcessStart["program"], what: string): void => {
    found.push({ line: `${file}: ${around(node, tree)}, ${what}`, program });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) return;
    if (ts.isExportDeclaration(node)) {
      const from = node.moduleSpecifier;
      if (!node.isTypeOnly && from && ts.isStringLiteral(from))
        if (CHILD_PROCESS.test(from.text) || OTHER_MODULE.test(from.text))
          report(node, "open", `hands on ${from.text}`);
      return;
    }
    if (ts.isVariableDeclaration(node) && promisified(node.initializer)) return;
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name)) {
      if (node.initializer) visit(node.initializer);
      for (const { initializer } of node.name.elements) if (initializer) visit(initializer);
      return;
    }
    if (ts.isCallExpression(node) && isStarter(node.expression)) {
      const named = programOf(node.arguments[0]);
      // Such as `nice` or `script` with tmux as an argument.
      const program = named === "other" && node.arguments.some(namesTmux) ? "tmux" : named;
      const called = node.expression.getText(tree);
      if (program !== "other")
        report(
          node,
          program,
          `${called} ${node.arguments[0] ? short(node.arguments[0], tree) : ""}`,
        );
      node.arguments.forEach(visit);
      return;
    }
    if (isStarter(node) && !isName(node)) {
      report(node, "open", `hands on ${node.getText(tree)}`);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

/** Whether an identifier only names a property, parameter or field. */
function isName(node: ts.Node): boolean {
  const { parent } = node;
  return (
    (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
    ((ts.isPropertyAssignment(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent) ||
      ts.isFunctionDeclaration(parent)) &&
      parent.name === node)
  );
}

/** What is wrong with a list, in words that say what to do. Empty when it is right. */
export function startListProblems(
  listed: readonly string[],
  actual: readonly string[],
  whatToDo: string,
): string[] {
  const left = [...listed];
  const added = actual.filter((line) => {
    const at = left.indexOf(line);
    if (at !== -1) left.splice(at, 1);
    return at === -1;
  });
  return [
    ...added.map((line) => `New: ${line}\n  ${whatToDo}`),
    ...left.map((line) => `Gone, so delete this line from the list, once: ${line}`),
    ...listed
      .filter((line, index) => index > 0 && line < listed[index - 1]!)
      .map((line) => `Not in order: ${line}`),
  ];
}

/**
 * The tmux calls in a file with a time limit that ends them with another signal
 * than SIGKILL: the default is SIGTERM. `starts` says that the file starts tmux
 * itself. Then every time limit in it counts, unless it stands in a call that
 * names another program or only asks for the version. In other files the limits
 * of `runTmux…` calls count.
 *
 * Not seen: options that another file puts together, and a limit that ends the
 * call through an abort signal.
 */
export function softTmuxLimits(file: string, source: string, starts: boolean): string[] {
  if (!/\btimeout\b/u.test(source)) return [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const counts = (options: ts.ObjectLiteralExpression): boolean => {
    const call = options.parent;
    if (!ts.isCallExpression(call)) return starts;
    if (/(?:^|\.)runTmux\w*$/u.test(call.expression.getText(tree))) return true;
    return starts && programOf(call.arguments[0]) !== "other";
  };
  const visit = (node: ts.Node): void => {
    if (ts.isObjectLiteralExpression(node)) {
      const value = (name: string) => {
        const property = node.properties.find((item) => item.name?.getText(tree) === name);
        return property && ts.isPropertyAssignment(property)
          ? property.initializer.getText(tree)
          : property?.getText(tree);
      };
      if (
        value("timeout") !== undefined &&
        !/^"SIGKILL"(?: as const)?$/u.test(value("killSignal") ?? "") &&
        counts(node)
      )
        found.push(`${file}: ${around(node, tree)}, timeout ${value("timeout")}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

/**
 * The calls in a file that don't wait and have Node's own `timeout`: `execFile`
 * and `exec`, also through `promisify`. Not seen: options or a function from
 * another place.
 */
export function nodeTimeLimits(file: string, source: string): string[] {
  if (!/child_process/u.test(source) || !/\btimeout\b/u.test(source)) return [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const WAITS_NOT = /(?:^|\.)(?:exec|execFile)$/u;
  const promisified = (node: ts.Node | undefined): boolean =>
    Boolean(
      node &&
      ts.isCallExpression(node) &&
      /promisify$/u.test(node.expression.getText(tree)) &&
      WAITS_NOT.test(node.arguments[0]?.getText(tree) ?? ""),
    );
  const names = new Set<string>();
  const found: string[] = [];
  const visit = (node: ts.Node, each: (node: ts.Node) => void): void => {
    each(node);
    ts.forEachChild(node, (child) => visit(child, each));
  };
  visit(tree, (node) => {
    if (ts.isVariableDeclaration(node) && promisified(node.initializer))
      names.add(node.name.getText(tree));
    if (ts.isImportSpecifier(node) && WAITS_NOT.test((node.propertyName ?? node.name).text))
      names.add(node.name.text);
  });
  visit(tree, (node) => {
    if (!ts.isCallExpression(node)) return;
    const called = node.expression.getText(tree);
    if (!names.has(called) && !WAITS_NOT.test(called) && !promisified(node.expression)) return;
    const limited = node.arguments.some(
      (given) =>
        ts.isObjectLiteralExpression(given) &&
        given.properties.some((property) => property.name?.getText(tree) === "timeout"),
    );
    if (limited) found.push(`${file}: ${around(node, tree)}, ${short(node.arguments[0]!, tree)}`);
  });
  return found;
}
