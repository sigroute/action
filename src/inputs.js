// The inputs `action.yml` declares, by the name each has in the code. A test
// holds the two lists together.

import { getInput } from "./core.js";

export const INPUTS = {
  apiKey: "api-key",
  title: "title",
  summary: "summary",
  severity: "severity",
  status: "status",
  template: "template",
  body: "body",
  payload: "payload",
  attachment: "attachment",
  image: "image",
  collapseKey: "collapse-key",
  channels: "channels",
  runLink: "run-link",
  apiUrl: "api-url",
};

/** Every input, trimmed; `""` for one the workflow left out. */
export function readInputs(env = process.env) {
  return Object.fromEntries(
    Object.entries(INPUTS).map(([key, name]) => [key, getInput(name, env)]),
  );
}
