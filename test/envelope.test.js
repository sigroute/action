import assert from "node:assert/strict";
import { test } from "node:test";

import { InputError, attach, buildPublish, fitText } from "../src/envelope.js";

/** What a runner sets for a push to `main` of `acme/web`. */
const RUN = {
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
};
const RUN_URL = "https://github.com/acme/web/actions/runs/9917";

const refuses = (inputs, pattern, env = {}) =>
  assert.throws(
    () => buildPublish(inputs, env),
    (cause) => cause instanceof InputError && pattern.test(cause.message),
  );

test("a title alone is the smallest publish", () => {
  const { envelope, uploads, notes } = buildPublish({ title: "Hello" });
  assert.deepEqual(envelope, { template: "text", title: "Hello" });
  assert.deepEqual(uploads, []);
  assert.deepEqual(notes, []);
});

test("the envelope's fields are passed on under the API's names", () => {
  const { envelope } = buildPublish({
    template: "alert",
    title: "High CPU",
    summary: "Above 92%\nfor 8 minutes.",
    severity: "Critical",
    collapseKey: "cpu-api-03",
    channels: "push, email",
    payload: '{"key_values": [{"label": "Host", "value": "api-03"}]}',
    runLink: "false",
  });
  assert.deepEqual(envelope, {
    template: "alert",
    severity: "critical",
    title: "High CPU",
    summary: "Above 92%\nfor 8 minutes.",
    collapse_key: "cpu-api-03",
    channels: ["push", "email"],
    payload: { key_values: [{ label: "Host", value: "api-03" }] },
  });
});

test("a title is required, unless a status writes one", () => {
  refuses({}, /title/);
  refuses({ summary: "only this" }, /title/);
  assert.equal(buildPublish({ status: "failure" }).envelope.title, "Workflow failed");
});

test("a status fills in the title, the summary and the severity", () => {
  const { envelope } = buildPublish({ status: "failure", runLink: "false" }, RUN);
  assert.deepEqual(envelope, {
    template: "text",
    severity: "critical",
    title: "CI failed: acme/web (main)",
    summary: "Job build · run #57 · push by octocat · 4f2a91b",
  });
  for (const [status, severity, title] of [
    ["success", "ok", "CI succeeded: acme/web (main)"],
    ["cancelled", "warn", "CI was cancelled: acme/web (main)"],
    ["skipped", "info", "CI was skipped: acme/web (main)"],
    ["Success", "ok", "CI succeeded: acme/web (main)"],
  ]) {
    const made = buildPublish({ status }, RUN).envelope;
    assert.equal(made.severity, severity);
    assert.equal(made.title, title);
  }
});

test("a status leaves alone what the workflow said itself", () => {
  const { envelope } = buildPublish(
    { status: "failure", title: "Deploy broke", summary: "See the log.", severity: "warn" },
    RUN,
  );
  assert.equal(envelope.title, "Deploy broke");
  assert.equal(envelope.summary, "See the log.");
  assert.equal(envelope.severity, "warn");
});

test("a pull request is named by its branch, and not by its merge commit", () => {
  const { envelope } = buildPublish(
    { status: "failure" },
    { ...RUN, GITHUB_EVENT_NAME: "pull_request", GITHUB_REF_NAME: "42/merge", GITHUB_HEAD_REF: "fix-login" },
  );
  assert.equal(envelope.title, "CI failed: acme/web (fix-login)");
  assert.equal(envelope.summary, "Job build · run #57 · pull_request by octocat");
});

test("an unknown status is refused with the ones there are", () => {
  refuses({ status: "broken" }, /success, failure, cancelled, skipped/);
});

test("the run link is the payload's only button, or its quiet last one", () => {
  const alone = buildPublish({ title: "t" }, RUN).envelope;
  assert.deepEqual(alone.payload, { actions: [{ label: "View run", url: RUN_URL }] });

  const beside = buildPublish(
    { title: "t", payload: '{"actions": [{"label": "Logs", "url": "https://example.com/logs"}]}' },
    RUN,
  ).envelope;
  assert.deepEqual(beside.payload.actions, [
    { label: "Logs", url: "https://example.com/logs" },
    { label: "View run", url: RUN_URL, style: "ghost" },
  ]);
});

test("the run link is left out when asked, when there is no room, and when it is there", () => {
  assert.equal(buildPublish({ title: "t", runLink: "false" }, RUN).envelope.payload, undefined);
  assert.equal(buildPublish({ title: "t", runLink: "FALSE" }, RUN).envelope.payload, undefined);
  // Outside a workflow run there is nothing to link to.
  assert.equal(buildPublish({ title: "t" }, {}).envelope.payload, undefined);

  const five = Array.from({ length: 5 }, (_, n) => ({ label: `${n}`, url: `https://example.com/${n}` }));
  const full = buildPublish({ title: "t", payload: JSON.stringify({ actions: five }) }, RUN);
  assert.deepEqual(full.envelope.payload.actions, five);

  const own = [{ label: "Open the run", url: RUN_URL }];
  const twice = buildPublish({ title: "t", payload: JSON.stringify({ actions: own }) }, RUN);
  assert.deepEqual(twice.envelope.payload.actions, own);

  refuses({ title: "t", runLink: "yes" }, /run-link/);
});

test("channels are read as a list in any of its spellings", () => {
  const channels = (text) => buildPublish({ title: "t", channels: text }).envelope.channels;
  assert.deepEqual(channels("email"), ["email"]);
  assert.deepEqual(channels("push,email"), ["push", "email"]);
  assert.deepEqual(channels("Push email"), ["push", "email"]);
  assert.deepEqual(channels("push\nemail\npush"), ["push", "email"]);
  assert.deepEqual(channels('["push", "email"]'), ["push", "email"]);
  assert.equal(channels(""), undefined);
  assert.equal(channels(","), undefined);
  // The API's to refuse, in its own words.
  assert.deepEqual(channels("sms"), ["sms"]);
  refuses({ title: "t", channels: '["push", 1]' }, /channels/);
  refuses({ title: "t", channels: "[push" }, /channels/);
});

test("the payload is a JSON object", () => {
  refuses({ title: "t", payload: "{steps: []}" }, /not valid JSON/);
  refuses({ title: "t", payload: "[1, 2]" }, /JSON object/);
  refuses({ title: "t", payload: "null" }, /JSON object/);
  refuses({ title: "t", payload: '"text"' }, /JSON object/);
  assert.deepEqual(buildPublish({ title: "t", payload: "{}" }).envelope.payload, {});
});

test("the body goes into the payload, beside what is there", () => {
  const { envelope } = buildPublish({
    title: "t",
    body: "line one\nline two",
    payload: '{"key_values": []}',
  });
  assert.deepEqual(envelope.payload, { key_values: [], body: "line one\nline two" });
  refuses({ title: "t", body: "a", payload: '{"body": "b"}' }, /`body` is set twice/);
});

test("a link is the file's address; a path is a file to upload", () => {
  const linked = buildPublish({ title: "t", attachment: "https://example.com/report.pdf?token=1" });
  assert.deepEqual(linked.envelope.payload, {
    attachment_url: "https://example.com/report.pdf?token=1",
  });
  assert.deepEqual(linked.uploads, []);

  const local = buildPublish({ title: "t", attachment: "out/report.pdf" });
  assert.equal(local.envelope.payload, undefined);
  assert.deepEqual(local.uploads, [
    { input: "attachment", field: "attachment_url", path: "out/report.pdf", required: false },
  ]);

  attach(local.envelope, "attachment_url", "https://uploads.sigroute.com/abc/report.pdf");
  assert.deepEqual(local.envelope.payload, {
    attachment_url: "https://uploads.sigroute.com/abc/report.pdf",
  });
});

test("an image makes it a media notification, and is uploaded before a file", () => {
  const { envelope, uploads } = buildPublish({
    title: "t",
    image: "shot.png",
    attachment: "trace.zip",
    payload: '{"image_caption": "Checkout page"}',
  });
  assert.equal(envelope.template, "media");
  assert.deepEqual(
    uploads.map(({ input, required }) => [input, required]),
    [
      ["image", true],
      ["attachment", false],
    ],
  );
  assert.equal(buildPublish({ title: "t", image: "a.png", template: "incident" }).envelope.template, "incident");
  assert.deepEqual(buildPublish({ title: "t", image: "HTTPS://example.com/a.png" }).envelope.payload, {
    image_url: "HTTPS://example.com/a.png",
  });
});

test("a file named twice is refused", () => {
  refuses(
    { title: "t", attachment: "a.pdf", payload: '{"attachment_url": "https://example.com/b.pdf"}' },
    /`attachment_url` is set twice/,
  );
  refuses(
    { title: "t", image: "https://example.com/a.png", payload: '{"image_url": "https://example.com/b.png"}' },
    /`image_url` is set twice/,
  );
});

test("text is cut to SigRoute's limits, and says so", () => {
  const { envelope, notes } = buildPublish({
    title: "t".repeat(600),
    summary: "s".repeat(4000),
    body: "b".repeat(10_001),
  });
  assert.equal([...envelope.title].length, 500);
  assert.ok(envelope.title.endsWith("t…"));
  assert.equal(envelope.summary, "s".repeat(4000));
  assert.equal([...envelope.payload.body].length, 10_000);
  assert.deepEqual(notes, [
    "The title was cut to 500 characters.",
    "The body was cut to 10000 characters.",
  ]);
});

test("a limit counts characters, not UTF-16 units", () => {
  const { text, cut } = fitText("🚀".repeat(501), 500);
  assert.equal(cut, true);
  assert.equal([...text].length, 500);
  assert.equal(text, `${"🚀".repeat(499)}…`);
  assert.deepEqual(fitText("🚀".repeat(500), 500), { text: "🚀".repeat(500), cut: false });
});

test("what a terminal would read, and what cannot be delivered, is taken out", () => {
  assert.equal(fitText("\u001b[1;31mFAIL\u001b[0m tests/login.test.js", 100).text, "FAIL tests/login.test.js");
  assert.equal(fitText("\u001b]8;;https://example.com\u0007link\u001b]8;;\u0007", 100).text, "link");
  assert.equal(fitText("bell\u0007 null\u0000 esc\u001b", 100).text, "bell null esc");
  assert.equal(fitText("a\ufffeb\uffffc", 100).text, "abc");
  assert.equal(fitText("tab\there\nnext\r\nline", 100).text, "tab\there\nnext\r\nline");
  // Half of a surrogate pair is not a character JSON can carry.
  assert.equal(fitText("a\ud83db", 100).text, "a\ufffdb");
});
