// The action as the runner starts it: `node src/main.js` with the inputs in
// INPUT_* variables, against a stand-in for the API.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { INPUTS } from "../src/inputs.js";
import { startMockApi } from "./support/mock-api.js";

const MAIN = fileURLToPath(new URL("../src/main.js", import.meta.url));
const ACTION_YML = fileURLToPath(new URL("../action.yml", import.meta.url));

let api;
let workspace;
beforeEach(async () => {
  api = await startMockApi({ maxBytes: 1024 * 1024 });
  workspace = mkdtempSync(join(tmpdir(), "sigroute-action-"));
});
afterEach(async () => {
  await api.close();
});

/** Run the action with `inputs` (by their `action.yml` names). */
function run(inputs, env = {}) {
  const output = join(workspace, "github-output");
  writeFileSync(output, "");
  // The machine's own variables without a runner's, should the tests
  // themselves be running in a workflow.
  const own = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(GITHUB|INPUT|RUNNER)_/.test(name)),
  );
  const given = Object.fromEntries(
    Object.entries({ "api-key": "sk_test", "api-url": api.url, "run-link": "true", ...inputs }).map(
      ([name, value]) => [`INPUT_${name.toUpperCase()}`, value],
    ),
  );
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [MAIN],
      { env: { ...own, ...given, GITHUB_OUTPUT: output, GITHUB_WORKSPACE: workspace, ...env } },
      (failure, stdout, stderr) => {
        const outputs = {};
        const written = readFileSync(output, "utf8");
        // `name<<delimiter`, the value, the delimiter again.
        for (const [, name, , value] of written.matchAll(/^(.+?)<<(\S+)\n([\s\S]*?)\n\2$/gm)) {
          outputs[name] = value;
        }
        resolve({ code: failure?.code ?? 0, stdout, stderr, outputs });
      },
    );
  });
}

const published = () => api.to("POST /ingest/").map((seen) => JSON.parse(seen.body.toString()));

test("action.yml declares the inputs the code reads, and no others", () => {
  const yml = readFileSync(ACTION_YML, "utf8").replaceAll("\r\n", "\n");
  const block = yml.slice(yml.indexOf("\ninputs:\n"), yml.indexOf("\noutputs:\n"));
  const declared = [...block.matchAll(/^ {2}([a-z-]+):$/gm)].map(([, name]) => name);
  assert.deepEqual(declared.toSorted(), Object.values(INPUTS).toSorted());
  assert.match(yml, /^ {2}using: node24$/m);
  assert.match(yml, /^ {2}main: src\/main\.js$/m);
  assert.match(yml, /^ {2}publish-id:$/m);
});

test("a notification is published and its id is the step's output", async () => {
  const { code, stdout, outputs } = await run({
    title: "Deployed web to production",
    summary: "Version v2.4.1 is live.",
    severity: "ok",
    "collapse-key": "deploy-web",
    channels: "push, email",
  });
  assert.equal(code, 0, stdout);
  assert.deepEqual(published(), [
    {
      template: "text",
      severity: "ok",
      title: "Deployed web to production",
      summary: "Version v2.4.1 is live.",
      collapse_key: "deploy-web",
      channels: ["push", "email"],
    },
  ]);
  const [seen] = api.to("POST /ingest/");
  assert.equal(seen.headers.authorization, "Bearer sk_test");
  assert.match(seen.headers["user-agent"], /^sigroute-action\/\d+\.\d+\.\d+$/);
  assert.match(outputs["publish-id"], /^[0-9a-f-]{36}$/);
  assert.match(stdout, new RegExp(`Notification accepted \\(publish id ${outputs["publish-id"]}\\)\\.`));
  // The key is masked for the rest of the job, and never printed otherwise.
  assert.equal(stdout.split("sk_test").length - 1, 1);
  assert.match(stdout, /^::add-mask::sk_test$/m);
});

test("a job's status is all a workflow has to say", async () => {
  const { code, stdout } = await run(
    { status: "failure" },
    {
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_REPOSITORY: "acme/web",
      GITHUB_RUN_ID: "9917",
      GITHUB_RUN_NUMBER: "57",
      GITHUB_WORKFLOW: "CI",
      GITHUB_JOB: "build",
      GITHUB_EVENT_NAME: "push",
      GITHUB_ACTOR: "octocat",
      GITHUB_REF_NAME: "main",
      GITHUB_SHA: "4f2a91b0c3d4e5f60718293a4b5c6d7e8f901234",
    },
  );
  assert.equal(code, 0, stdout);
  assert.deepEqual(published(), [
    {
      template: "text",
      severity: "critical",
      title: "CI failed: acme/web (main)",
      summary: "Job build · run #57 · push by octocat · 4f2a91b",
      payload: {
        actions: [{ label: "View run", url: "https://github.com/acme/web/actions/runs/9917" }],
      },
    },
  ]);
});

test("a file in the workspace is uploaded and attached", async () => {
  const report = "passed,failed\n1281,3\n";
  writeFileSync(join(workspace, "report.csv"), report);
  const { code, stdout } = await run({
    title: "Nightly tests",
    attachment: "report.csv",
    payload: '{"key_values": [{"label": "Failed", "value": "3"}]}',
  });
  assert.equal(code, 0, stdout);

  assert.deepEqual(JSON.parse(api.to("POST /uploads/")[0].body.toString()), { filename: "report.csv" });
  const [sent] = api.to("PUT /*");
  assert.equal(sent.body.toString(), report);
  const [{ payload }] = published();
  assert.deepEqual(payload.key_values, [{ label: "Failed", value: "3" }]);
  assert.match(payload.attachment_url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/report\.csv\?/);
  assert.equal(new URL(payload.attachment_url).pathname, sent.path);

  assert.match(stdout, /^Uploaded report\.csv \(21 bytes\)\.$/m);
  // The upload's address is a permission: it is in no line of the log.
  assert.doesNotMatch(stdout, /Signature=|[0-9a-f]{32}/);
});

test("a picture is uploaded and makes a media notification", async () => {
  writeFileSync(join(workspace, "checkout.png"), Buffer.from("89504e470d0a1a0a", "hex"));
  const { code, stdout } = await run({
    title: "Visual test failed",
    image: "checkout.png",
    payload: '{"image_caption": "Checkout page"}',
  });
  assert.equal(code, 0, stdout);
  const [{ template, payload }] = published();
  assert.equal(template, "media");
  assert.equal(payload.image_caption, "Checkout page");
  assert.match(payload.image_url, /\/[0-9a-f]{32}\/checkout\.png\?/);
});

test("a file that is not there costs a warning, not the notification", async () => {
  const { code, stdout } = await run({ title: "Build failed", attachment: "missing/build.log" });
  assert.equal(code, 0, stdout);
  assert.match(
    stdout,
    /^::warning::`attachment`: missing\/build\.log was not found\. The notification is sent without it\.$/m,
  );
  assert.deepEqual(published(), [{ template: "text", title: "Build failed" }]);
  assert.deepEqual(api.to("POST /uploads/"), []);
});

test("a file that cannot be uploaded costs a warning, not the notification", async () => {
  writeFileSync(join(workspace, "core.dump"), Buffer.alloc(1536 * 1024));
  const { code, stdout } = await run({ title: "Crash", attachment: "core.dump" });
  assert.equal(code, 0, stdout);
  assert.match(
    stdout,
    /^::warning::core\.dump was not uploaded: at 1\.5 MB it is over the plan's limit of 1 MB for this file\. The notification is sent without it\.$/m,
  );
  assert.deepEqual(published(), [{ template: "text", title: "Crash" }]);
});

test("a picture that is not there fails the step: there is nothing to show", async () => {
  const { code, stdout } = await run({ title: "Visual test failed", image: "nope.png" });
  assert.equal(code, 1);
  assert.match(stdout, /^::error::`image`: nope\.png was not found\.$/m);
  assert.deepEqual(published(), []);
});

test("a refused publish fails the step with SigRoute's reason", async () => {
  api.next("POST /ingest/", {
    status: 400,
    body: { error: "bad request: payload.steps: a pipeline needs at least one step" },
  });
  const { code, stdout, outputs } = await run({ title: "Deploying", template: "pipeline", payload: "{}" });
  assert.equal(code, 1);
  assert.match(
    stdout,
    /^::error::The notification was not sent: SigRoute answered 400 \(bad request: payload\.steps: a pipeline needs at least one step\)\.$/m,
  );
  assert.deepEqual(outputs, {});
});

test("a mistake in the inputs fails the step before anything is sent", async () => {
  for (const [inputs, said] of [
    [{}, /^::error::Give the notification a `title`/m],
    [{ title: "t", payload: "{oops" }, /^::error::`payload` is not valid JSON/m],
    [{ title: "t", "api-key": "" }, /^::error::`api-key` is empty/m],
    [{ title: "t", "api-url": "http://api.sigroute.com" }, /^::error::`api-url` is an https address/m],
    [{ title: "t", "api-url": "not a url" }, /^::error::`api-url` is an https address/m],
  ]) {
    const { code, stdout } = await run(inputs);
    assert.equal(code, 1, JSON.stringify(inputs));
    assert.match(stdout, said);
  }
  assert.deepEqual(api.requests, []);
});

test("what SigRoute says cannot start a workflow command of its own", async () => {
  api.next("POST /ingest/", { status: 400, body: { error: "bad request\n::add-mask::oops" } });
  const { stdout } = await run({ title: "t" });
  assert.match(stdout, /^::error::.*bad request%0A::add-mask::oops/m);
  assert.doesNotMatch(stdout, /^::add-mask::oops/m);
});
