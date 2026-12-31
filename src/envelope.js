// What the inputs say, as the body of a publish. Nothing here touches the
// network or the disk: the same inputs and environment always give the same
// envelope.

/** Something wrong with what the workflow passed in. */
export class InputError extends Error {
  constructor(message) {
    super(message);
    this.name = "InputError";
  }
}

// SigRoute's limits (https://docs.sigroute.com/publish/limits/). A publish
// over one of them is refused whole, and text that comes from a commit
// message or a tool's output is as long as it is - so the three free-text
// inputs are cut to fit instead of losing the notification.
const TITLE_MAX = 500;
const SUMMARY_MAX = 4000;
const BODY_MAX = 10_000;
const ACTIONS_MAX = 5;

/** A job's or a step's result, and what a notification about it says. */
const RESULTS = {
  success: { severity: "ok", did: "succeeded" },
  failure: { severity: "critical", did: "failed" },
  cancelled: { severity: "warn", did: "was cancelled" },
  skipped: { severity: "info", did: "was skipped" },
};

/**
 * The publish the inputs ask for.
 *
 * @param {{
 *   title?: string, summary?: string, severity?: string, status?: string,
 *   template?: string, body?: string, payload?: string, attachment?: string,
 *   image?: string, collapseKey?: string, channels?: string, runLink?: string,
 * }} inputs Each as the workflow wrote it, trimmed; `""` or absent when not given.
 * @param {Record<string, string | undefined>} env The runner's `GITHUB_*` variables.
 * @returns {{
 *   envelope: Record<string, unknown>,
 *   uploads: { input: string, field: string, path: string, required: boolean }[],
 *   notes: string[],
 * }} The body for `POST /ingest/`; the files to upload first, each with the
 *   payload field its address goes in ({@link attach}); and what was changed
 *   on the way, for the log.
 */
export function buildPublish(inputs, env = {}) {
  const notes = [];
  const fitted = (name, text, max) => {
    const { text: fit, cut } = fitText(text ?? "", max);
    if (cut) notes.push(`The ${name} was cut to ${max} characters.`);
    return fit;
  };

  const result = resultOf(inputs.status);
  const title = fitted("title", inputs.title, TITLE_MAX) || (result && resultTitle(result, env));
  if (!title) {
    throw new InputError("Give the notification a `title`, or a `status` to write one from.");
  }
  const summary =
    fitted("summary", inputs.summary, SUMMARY_MAX) || (result && resultSummary(env)) || "";
  const severity = (inputs.severity || result?.severity || "").toLowerCase();
  const template = (inputs.template || (inputs.image ? "media" : "text")).toLowerCase();
  const channels = channelsOf(inputs.channels);

  let payload = payloadOf(inputs.payload);
  const uploads = [];
  // An input that stands for a payload field, where the payload has it too.
  const once = (input, field) => {
    if (payload && field in payload) {
      throw new InputError(`\`${field}\` is set twice: by \`${input}\` and in \`payload\`.`);
    }
  };
  if (inputs.body) {
    once("body", "body");
    payload = { ...payload, body: fitted("body", inputs.body, BODY_MAX) };
  }
  // A picture comes first: a `media` notification is nothing without it,
  // while a file that can't be attached leaves a notification worth sending.
  for (const [input, field, required] of [
    ["image", "image_url", true],
    ["attachment", "attachment_url", false],
  ]) {
    const value = inputs[input];
    if (!value) continue;
    once(input, field);
    if (/^https?:\/\//i.test(value)) {
      payload = { ...payload, [field]: value };
    } else {
      uploads.push({ input, field, path: value, required });
    }
  }
  if (flag("run-link", inputs.runLink, true)) payload = withRunLink(payload, env);

  const envelope = { template };
  if (severity) envelope.severity = severity;
  envelope.title = title;
  if (summary) envelope.summary = summary;
  if (inputs.collapseKey) envelope.collapse_key = inputs.collapseKey;
  if (channels) envelope.channels = channels;
  if (payload) envelope.payload = payload;
  return { envelope, uploads, notes };
}

/** Put an uploaded file's address in the envelope's payload, in the `field` it was uploaded for. */
export function attach(envelope, field, url) {
  envelope.payload = { ...envelope.payload, [field]: url };
}

function resultOf(status) {
  if (!status) return undefined;
  const result = RESULTS[status.toLowerCase()];
  if (!result) {
    throw new InputError(
      `\`status\` is "${status}"; it is one of ${Object.keys(RESULTS).join(", ")} - pass \`job.status\`.`,
    );
  }
  return result;
}

/** `CI failed: acme/web (main)`. */
function resultTitle(result, env) {
  // A pull request's own branch, where there is one: its ref is `42/merge`.
  const branch = env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME;
  let title = `${env.GITHUB_WORKFLOW || "Workflow"} ${result.did}`;
  if (env.GITHUB_REPOSITORY) title += `: ${env.GITHUB_REPOSITORY}`;
  if (branch) title += ` (${branch})`;
  return fitText(title, TITLE_MAX).text;
}

/** `Job build · run #57 · push by octocat · 4f2a91b`, of whatever the runner says. */
function resultSummary(env) {
  const parts = [];
  if (env.GITHUB_JOB) parts.push(`Job ${env.GITHUB_JOB}`);
  if (env.GITHUB_RUN_NUMBER) parts.push(`run #${env.GITHUB_RUN_NUMBER}`);
  if (env.GITHUB_EVENT_NAME) {
    parts.push(env.GITHUB_EVENT_NAME + (env.GITHUB_ACTOR ? ` by ${env.GITHUB_ACTOR}` : ""));
  }
  // Not for a pull request: there the commit is the merge the run was made
  // for, which nobody knows by its hash.
  if (env.GITHUB_SHA && !env.GITHUB_HEAD_REF) parts.push(env.GITHUB_SHA.slice(0, 7));
  return parts.join(" · ");
}

/** `push`, `push, email`, a name a line, or the API's own `["push", "email"]`. */
function channelsOf(text) {
  if (!text) return undefined;
  let names;
  if (text.startsWith("[")) {
    try {
      names = JSON.parse(text);
    } catch {
      names = undefined;
    }
    if (!Array.isArray(names) || names.some((name) => typeof name !== "string")) {
      throw new InputError('`channels` is a list of names, like `push, email` or `["push", "email"]`.');
    }
  } else {
    names = text.split(/[\s,]+/).filter(Boolean);
    if (names.length === 0) return undefined;
  }
  return [...new Set(names.map((name) => name.toLowerCase()))];
}

function payloadOf(text) {
  if (!text) return undefined;
  let payload;
  try {
    payload = JSON.parse(text);
  } catch (cause) {
    throw new InputError(`\`payload\` is not valid JSON: ${cause.message}`);
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new InputError("`payload` is a JSON object, the template's fields: `{ ... }`.");
  }
  return payload;
}

function flag(name, text, otherwise) {
  if (!text) return otherwise;
  const value = text.toLowerCase();
  if (value === "true") return true;
  if (value === "false") return false;
  throw new InputError(`\`${name}\` is \`true\` or \`false\`.`);
}

/**
 * The payload with a button that opens the workflow run - unless it has one
 * for that address already, has no room for another, or there is no run to
 * link to. Beside buttons of the workflow's own it is the quiet one.
 */
function withRunLink(payload, env) {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: run } = env;
  if (!server || !repository || !run) return payload;
  const url = `${server}/${repository}/actions/runs/${run}`;
  const actions = payload?.actions ?? [];
  // Not a list: the API will say so, in its own words.
  if (!Array.isArray(actions)) return payload;
  if (actions.length >= ACTIONS_MAX || actions.some((action) => action?.url === url)) {
    return payload;
  }
  const button = { label: "View run", url };
  if (actions.length > 0) button.style = "ghost";
  return { ...payload, actions: [...actions, button] };
}

// What a terminal reads as colour, cursor movement (CSI) or a window title
// and hyperlinks (OSC) - a tool's output is full of them, and without the
// escape character in front the rest would be left behind as "[31m".
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

/** Whether SigRoute delivers the character: no control character but tab and the line breaks. */
function deliverable(char) {
  const code = char.codePointAt(0);
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    (code >= 0x20 && code <= 0xfffd) ||
    code >= 0x10000
  );
}

/**
 * `text` as SigRoute will take it: terminal escape sequences and
 * undeliverable characters removed, then cut to `max` characters, the last
 * of them an ellipsis when something was cut off.
 */
export function fitText(text, max) {
  const chars = [...text.toWellFormed().replace(ANSI, "")].filter(deliverable);
  if (chars.length <= max) return { text: chars.join("").trim(), cut: false };
  return { text: `${chars.slice(0, max - 1).join("").trimEnd()}…`, cut: true };
}
