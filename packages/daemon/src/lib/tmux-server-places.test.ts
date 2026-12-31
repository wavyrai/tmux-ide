import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { TmuxServerRegistration } from "./tmux-server-owners.ts";
import { createTmuxServerPlaces } from "./tmux-server-places.ts";

let root: string;
const pathOf = (selector: TmuxServerRegistration["selector"]) =>
  selector.kind === "path" ? selector.path : join(root, "a", selector.name);
const open = () => createTmuxServerPlaces(join(root, "state/places.json"), pathOf);
const entry = (digit: string, path: string): TmuxServerRegistration => ({
  serverId: `tmux-server.${digit.repeat(32)}`,
  label: "Work",
  selector: { kind: "path", path },
});
const lead = (to: string) => {
  if (lstatSync(join(root, "link"), { throwIfNoEntry: false })) unlinkSync(join(root, "link"));
  symlinkSync(join(root, to), join(root, "link"));
};
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "server-places-")));
  for (const name of ["a", "b"]) mkdirSync(join(root, name));
  lead("a");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("gives a server at another place a new id, and keeps the rest of its entry", () => {
  const [linked, direct] = [entry("a", join(root, "link/s")), entry("b", join(root, "a/s"))];
  open().remember([linked, direct]);
  expect(open().settle([linked, direct])).toEqual([linked, direct]);
  expect(open().isAt(linked, join(root, "a/s"))).toBe(true);
  lead("b");
  const [moved, same] = open().settle([linked, direct]);
  expect(moved).toMatchObject({ label: "Work", selector: linked.selector });
  expect(moved!.serverId).not.toBe(linked.serverId);
  expect(same).toEqual(direct);
  expect(open().isAt(linked, join(root, "b/s"))).toBe(false);
});

it("keeps the first place of an id, also when the list is saved after the link changed", () => {
  const linked = entry("a", join(root, "link/s"));
  const places = open();
  places.remember([linked]);
  lead("b");
  places.remember([linked, entry("b", join(root, "b/s"))]);
  expect(open().settle([linked])[0]!.serverId).not.toBe(linked.serverId);
});

it("changes no id when a place isn't known, before or now", () => {
  const linked = entry("a", join(root, "link/s"));
  expect(open().settle([linked])).toEqual([linked]);
  expect(open().isAt(linked, join(root, "a/s"))).toBe(false);
  unlinkSync(join(root, "link"));
  open().remember([linked]);
  lead("a");
  expect(open().settle([linked])).toEqual([linked]);
  open().remember([linked]);
  unlinkSync(join(root, "link"));
  expect(open().settle([linked])).toEqual([linked]);
});

it("forgets servers that left the list, and goes on after a damaged file", () => {
  const linked = entry("a", join(root, "link/s"));
  const places = open();
  places.remember([linked]);
  places.remember([]);
  expect(JSON.parse(readFileSync(join(root, "state/places.json"), "utf8")).places).toEqual({});
  writeFileSync(join(root, "state/places.json"), "{");
  expect(open().settle([linked])).toEqual([linked]);
});
