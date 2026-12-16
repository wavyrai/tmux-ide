/**
 * Command-line options of the many-pane benchmark (cards #974, #984).
 * harness.ts calls parseOptions; options.test.mjs pins it.
 */
import { isAbsolute, resolve } from "node:path";

export const ROUTES = Object.freeze(["local", "ssh"]);

/**
 * @typedef {{
 *   output: string,
 *   panes: number[],
 *   probe: string | null,
 *   quick: boolean,
 *   client: string,
 *   rate: number,
 *   floodRate: number | null,
 *   manyPane: boolean,
 *   lateChatty: boolean,
 *   trace: boolean,
 *   route: "local" | "ssh",
 * }} Options
 */

/**
 * @param {readonly string[]} argv
 * @param {{ client: string, rate: number }} defaults
 * @returns {Options}
 */
export function parseOptions(argv, defaults) {
  let output = "";
  /** @type {number[] | null} */
  let panes = null;
  /** @type {string | null} */
  let probe = null;
  let quick = false;
  let client = defaults.client;
  let rate = defaults.rate;
  /** @type {number | null} */
  let floodRate = null;
  let manyPane = false;
  let lateChatty = false;
  let trace = true;
  /** @type {string} */
  let route = "local";
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    const value = () => {
      const next = argv[++index];
      if (next === undefined) throw new Error(`${key} needs a value`);
      return next;
    };
    if (key === "--output") output = resolve(value());
    else if (key === "--panes") panes = value().split(",").map(Number);
    else if (key === "--probe") probe = value();
    else if (key === "--quick") quick = true;
    else if (key === "--client") client = resolve(value());
    else if (key === "--rate") rate = Number(value());
    else if (key === "--flood-rate") floodRate = Number(value());
    else if (key === "--many-pane") manyPane = true;
    else if (key === "--late-chatty") lateChatty = true;
    else if (key === "--no-trace") trace = false;
    else if (key === "--route") route = value();
    else throw new Error(`unknown argument ${key}`);
  }
  if (!output) throw new Error("--output <new dir> is required");
  if (probe !== null && !isAbsolute(probe)) throw new Error("--probe must be an absolute path");
  panes ??= quick ? [4] : [4, 12, 24];
  if (!panes.every((count) => [4, 12, 24].includes(count)))
    throw new Error("--panes takes 4, 12 and/or 24");
  if (!(rate > 0)) throw new Error("--rate must be positive");
  if (floodRate !== null && !(floodRate > rate))
    throw new Error("--flood-rate must be above --rate");
  if (route !== "local" && route !== "ssh") throw new Error("--route takes local or ssh");
  return {
    output,
    panes,
    probe,
    quick,
    client,
    rate,
    floodRate,
    manyPane,
    lateChatty,
    trace,
    route,
  };
}
