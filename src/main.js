// The action's entry point: read the inputs, upload what has to be uploaded,
// publish, report.

import { readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";

import { ApiError, Client, bytes } from "./client.js";
import * as core from "./core.js";
import { InputError, attach, buildPublish } from "./envelope.js";
import { readInputs } from "./inputs.js";

const DEFAULT_API_URL = "https://api.sigroute.com";

async function main(env) {
  const inputs = readInputs(env);
  if (!inputs.apiKey) {
    throw new InputError(
      "`api-key` is empty. Pass the topic's API key from a secret: `api-key: ${{ secrets.SIGROUTE_KEY }}`.",
    );
  }
  // It should be a secret already; this covers a key that was passed in plain.
  core.setSecret(inputs.apiKey);

  const { envelope, uploads, notes } = buildPublish(inputs, env);
  notes.forEach(core.info);

  const client = new Client({
    apiUrl: apiUrlOf(inputs.apiUrl || DEFAULT_API_URL),
    apiKey: inputs.apiKey,
    userAgent: `sigroute-action/${version()}`,
    log: core.info,
  });

  for (const { input, field, path, required } of uploads) {
    try {
      const file = fileAt(input, path, env);
      // Whoever holds the upload's address can attach the file for an hour,
      // so it goes into the publish and into no line of the log.
      attach(envelope, field, await client.upload(file));
      core.info(`Uploaded ${file.name} (${bytes(file.size)}).`);
    } catch (cause) {
      if (required || !(cause instanceof InputError || cause instanceof ApiError)) throw cause;
      core.warning(`${cause.message} The notification is sent without it.`);
    }
  }

  const publishId = await client.publish(envelope);
  core.setOutput("publish-id", publishId, env);
  core.info(
    publishId ? `Notification accepted (publish id ${publishId}).` : "Notification accepted.",
  );
}

/** The file an input names: a path in the workspace, or an absolute one. */
function fileAt(input, path, env) {
  const full = resolve(env.GITHUB_WORKSPACE || process.cwd(), path);
  const stat = statSync(full, { throwIfNoEntry: false });
  if (!stat) throw new InputError(`\`${input}\`: ${path} was not found.`);
  if (!stat.isFile()) throw new InputError(`\`${input}\`: ${path} is not a file.`);
  return { path: full, name: basename(full), size: stat.size };
}

/**
 * The API's address without a trailing slash. The key is sent to it, so it
 * has to be an https address - or this machine, for a stand-in.
 */
function apiUrlOf(text) {
  const url = URL.parse(text);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url?.hostname);
  if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && local))) {
    throw new InputError("`api-url` is an https address, like https://api.sigroute.com.");
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

function version() {
  return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
}

try {
  await main(process.env);
} catch (cause) {
  // What the workflow or the API got wrong is said in a sentence; anything
  // else is a fault of the action, and its stack is what helps.
  const expected = cause instanceof InputError || cause instanceof ApiError;
  core.error(expected ? cause.message : (cause?.stack ?? String(cause)));
  process.exitCode = 1;
}
