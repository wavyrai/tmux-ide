import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

/**
 * The example messages in `packages/contracts/fixtures/from-the-future` that
 * list what a later version may change in them (#1197). The Mac app's tests
 * read the same ones, in `herdr-client/src/from_the_future.rs`.
 */
export interface SharedMessage {
  readonly name: string;
  readonly now: Record<string, unknown>;
  readonly readers: readonly string[];
  /** By JSON pointer, every fixed value that its schema allows there today. */
  readonly values?: Record<string, readonly unknown[]>;
  /** By JSON pointer, "absent" and "null" where its schema allows that today. */
  readonly mayBe?: Record<string, readonly ("absent" | "null")[]>;
  /** Where an answer repeats the request, so the Rust tests try no other value. */
  readonly echoes?: readonly string[];
  readonly later: readonly {
    readonly adds: string;
    /** JSON pointers and the values a later version puts there. */
    readonly set: Record<string, unknown>;
    readonly refusedBy: readonly string[];
    readonly because?: string;
  }[];
}
interface SharedMessages {
  readonly examples?: readonly { readonly frame: unknown }[];
  readonly messages: readonly SharedMessage[];
  readonly streamRefusalCodes?: readonly string[];
}

/** What to do when a message is no longer as its example, for the failure itself. */
export function changeExample(file: string): string {
  return (
    `the example no longer fits: change packages/contracts/fixtures/from-the-future/${file}.json, ` +
    "then run the Rust tests (cargo test -p herdr-client in apps/tmux-gpui/upstream)"
  );
}

export function sharedMessages(file: string): SharedMessages {
  const url = new URL(`../../contracts/fixtures/from-the-future/${file}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as SharedMessages;
}

/** The examples of `file` that hold one value of a later version (#1190). */
export function sharedExamples(file: string): readonly { readonly frame: unknown }[] {
  return sharedMessages(file).examples ?? [];
}

export function sharedMessage(file: string, name: string): SharedMessage {
  const message = sharedMessages(file).messages.find((candidate) => candidate.name === name);
  if (!message) throw new Error(`${file}.json has no message "${name}"`);
  return message;
}

/** `now` as a later version sends it. */
export function laterMessage(
  { now }: SharedMessage,
  { set }: SharedMessage["later"][number],
): Record<string, unknown> {
  const frame = structuredClone(now);
  for (const [pointer, value] of Object.entries(set)) {
    const path = pointer.slice(1).split("/");
    const key = path.pop()!;
    const holder = path.reduce<unknown>(
      (at, step) => (at as Record<string, unknown>)[step],
      frame,
    ) as Record<string, unknown>;
    holder[key] = value;
  }
  return frame;
}

/**
 * What is wrong when `reader` reads the message as `read` does; `read` gives
 * null for what it refuses. Empty when every form is read as the file says.
 */
export async function readingProblems(
  message: SharedMessage,
  reader: string,
  read: (frame: Record<string, unknown>) => unknown,
): Promise<string[]> {
  if (!message.readers.includes(reader)) return [`"${reader}" is not a reader of it`];
  const today = await read(message.now);
  if (today === null) return ["refuses the message of today"];
  const problems: string[] = [];
  for (const change of message.later) {
    const got = await read(laterMessage(message, change));
    const refused = change.refusedBy.includes(reader);
    if (refused && got !== null) problems.push(`reads a later ${change.adds}`);
    if (!refused && got === null) problems.push(`refuses a later ${change.adds}`);
    else if (!refused && !isDeepStrictEqual(got, today))
      problems.push(`reads something else with a later ${change.adds}`);
  }
  return problems;
}
