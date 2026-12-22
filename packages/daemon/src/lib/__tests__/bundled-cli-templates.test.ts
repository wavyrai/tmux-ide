import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The published CLI is one bundle, bin/cli.js, with templates/ next to bin/.
// Tests that import the source cannot see a path that is wrong only there
// (card #1019), so these run a fresh bundle in the package's own layout.

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../");
const templateFiles = readdirSync(join(repoRoot, "templates"));
const skillFiles = readdirSync(join(repoRoot, "templates", "skills")).sort();
const templateIds = templateFiles
  .filter((file) => file.endsWith(".yml"))
  .map((file) => file.slice(0, -".yml".length))
  .sort();
const TOKEN = "bundled-cli-templates-test";

let scratch: string;
let cli: string;
let env: NodeJS.ProcessEnv;
let server: ChildProcess | undefined;

beforeAll(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "tmux-ide-bundled-cli-")));
  const pkg = join(scratch, "node_modules", "tmux-ide");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  mkdirSync(join(scratch, "home"));
  cpSync(join(repoRoot, "package.json"), join(pkg, "package.json"));
  cpSync(join(repoRoot, "templates"), join(pkg, "templates"), { recursive: true });
  symlinkSync(join(repoRoot, "node_modules"), join(pkg, "node_modules"));
  cli = join(pkg, "bin", "cli.js");
  const build = spawnSync(
    process.execPath,
    [join(repoRoot, "scripts", "build-cli.mjs"), "--outfile", cli],
    { cwd: repoRoot, encoding: "utf8" },
  );
  if (build.status !== 0) throw new Error(build.stderr);
  env = { ...process.env, HOME: join(scratch, "home"), NO_COLOR: "1" };
  delete env.TMUX_IDE_TEMPLATES_DIR;
}, 60_000);

afterAll(() => {
  server?.kill("SIGKILL");
  rmSync(scratch, { recursive: true, force: true });
});

/** Runs `tmux-ide init` in a new folder called `name`. */
function init(name: string, args: string[] = [], files: Record<string, string> = {}) {
  const dir = join(mkdtempSync(join(scratch, "project-")), name);
  mkdirSync(dir);
  for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
  const run = spawnSync(process.execPath, [cli, "init", ...args], {
    cwd: dir,
    env,
    encoding: "utf8",
  });
  const config = join(dir, ".tmux-ide", "workspace.yml");
  const skills = join(dir, ".tmux-ide", "skills");
  return {
    dir,
    status: run.status,
    output: run.stdout + run.stderr,
    workspace: existsSync(config)
      ? (yaml.load(readFileSync(config, "utf8")) as { name: unknown })
      : null,
    skills: existsSync(skills) ? readdirSync(skills).sort() : [],
  };
}

describe("the bundled CLI finds the package's templates", () => {
  it("init in an empty folder writes the default workspace and the skills", () => {
    const result = init("empty");
    expect(result.output).toContain('Created .tmux-ide/workspace.yml for "empty"');
    expect(result.status).toBe(0);
    expect(result.workspace?.name).toBe("empty");
    expect(result.skills).toEqual(skillFiles);
  });

  it("init copies the skills when it detects a stack", () => {
    const result = init("web", [], {
      "package.json": JSON.stringify({ name: "web", devDependencies: { vite: "7.0.0" } }),
    });
    expect(result.output).toContain("Detected");
    expect(result.status).toBe(0);
    expect(result.workspace?.name).toBe("web");
    expect(result.skills).toEqual(skillFiles);
  });

  it("init --template finds an ordinary template", () => {
    const result = init("site", ["--template", "vite"]);
    expect(result.output).toContain('from "vite" template');
    expect(result.status).toBe(0);
    expect(result.workspace?.name).toBe("site");
    expect(result.skills).toEqual(skillFiles);
  });

  it("init --template finds a team template and writes its AGENTS.md", () => {
    const result = init("crew", ["--template", "agent-team"]);
    expect(result.output).toContain('from "agent-team" template');
    expect(result.status).toBe(0);
    expect(result.workspace?.name).toBe("crew");
    expect(result.skills).toEqual(skillFiles);
    const agents = readFileSync(join(result.dir, "AGENTS.md"), "utf8");
    expect(agents).toContain("crew");
    expect(agents).not.toContain("{{name}}");
  });

  it.each(["2048", "true", "app #2", "wip: new"])(
    "init keeps the folder name %s as text (#415)",
    (name) => {
      const result = init(name);
      expect(result.output).toContain(`for "${name}"`);
      expect(result.status).toBe(0);
      expect(result.workspace?.name).toBe(name);
    },
  );

  it("GET /api/projects/templates lists every template", async () => {
    const child = spawn(process.execPath, [cli, "command-center", "--port", "0"], {
      cwd: scratch,
      env: { ...env, TMUX_IDE_COMMAND_CENTER_TOKEN: TOKEN },
      stdio: ["ignore", "pipe", "pipe"],
    });
    server = child;
    const url = await new Promise<string>((found, reject) => {
      let output = "";
      const read = (chunk: Buffer) => {
        output += chunk.toString();
        const match = /Command Center API on (http:\S+)/u.exec(output);
        if (match) found(match[1]!);
      };
      child.stdout.on("data", read);
      child.stderr.on("data", read);
      child.once("exit", () => reject(new Error(`command-center exited: ${output}`)));
    });
    const response = await fetch(`${url}/api/projects/templates`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { templates: { id: string }[] };
    expect(body.templates.map((template) => template.id).sort()).toEqual(templateIds);
  }, 20_000);
});
