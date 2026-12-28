import { expect, it } from "vitest";
import { shellWork } from "./shell-work.ts";

const table = (...commands: string[]) =>
  commands.map((command, at) => ({ pid: 10 + at, ppid: 9 + at, command }));

it.each([
  ["sh -c sleep 600", "sh -c"],
  ["/bin/bash -lc npm run dev", "bash -c"],
  ["/bin/sh /srv/app/deploy.sh --token abc", "sh deploy.sh"],
  ["zsh -o extendedglob ./watch", "zsh watch"],
  ["bash -- work.sh", "bash work.sh"],
])("names what `%s` runs, without its arguments", (command, work) => {
  expect(shellWork(10, table(command))).toBe(work);
  // Typed at a prompt, and one shell further down.
  expect(shellWork(10, table("-zsh", command, "sleep 1"))).toBe(work);
  expect(shellWork(10, table("-zsh", "bash", command))).toBe(work);
});

it.each([
  "-zsh",
  "/bin/bash --norc -i",
  "bash --rcfile /tmp/rc",
  "bash -O extglob",
  "zsh -o vi",
  "fish -C clear",
  "vim notes.sh",
])("finds nothing in `%s`", (command) => {
  expect(shellWork(10, table(command))).toBeNull();
});

it("doesn't count a prompt theme's helper, another pane's shell or a missing process", () => {
  expect(shellWork(10, table("-zsh", "/opt/theme/gitstatusd-darwin -G v1"))).toBeNull();
  expect(shellWork(10, [...table("-zsh"), { pid: 20, ppid: 1, command: "sh x.sh" }])).toBeNull();
  expect(shellWork(10, [])).toBeNull();
});
