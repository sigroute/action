// The runner's side of a JavaScript action, written out instead of taken
// from a toolkit package: inputs arrive as INPUT_* environment variables, and
// outputs, masks and annotations leave as workflow commands. With that the
// action has no dependencies and no build step - what is in the repository is
// what runs.

import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

/** An input as the runner hands it over: `INPUT_<NAME>`, trimmed; `""` when not given. */
export function getInput(name, env = process.env) {
  return (env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`] ?? "").trim();
}

// A command's text ends at the line's end, so a line break in it would start
// a line of its own - and that line could be read as another command.
const escaped = (text) =>
  String(text).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

function command(name, text) {
  process.stdout.write(`::${name}::${escaped(text)}\n`);
}

/** A line in the step's log. */
export function info(text) {
  process.stdout.write(`${String(text).replace(/[\r\n]+/g, " ")}\n`);
}

/** A line in the step's log that only shows with step debug logging on. */
export const debug = (text) => command("debug", text);

/** A warning annotation on the run. */
export const warning = (text) => command("warning", text);

/** An error annotation on the run. It does not fail the step by itself. */
export const error = (text) => command("error", text);

/** Have the runner replace `value` with `***` wherever it is logged from here on. */
export function setSecret(value) {
  if (value) command("add-mask", value);
}

/** Set one of the step's outputs. Outside a runner there is nowhere to write it. */
export function setOutput(name, value, env = process.env) {
  if (!env.GITHUB_OUTPUT) return;
  const delimiter = `ghadelimiter_${randomUUID()}`;
  appendFileSync(env.GITHUB_OUTPUT, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
}
