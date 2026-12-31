import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { ApiError, Client, bytes } from "../src/client.js";
import { startMockApi } from "./support/mock-api.js";

let api;
afterEach(async () => {
  await api?.close();
  api = undefined;
});

/** A client of the stand-in API that records its waits instead of waiting. */
async function setUp(options) {
  api = await startMockApi(options);
  const waits = [];
  const lines = [];
  const client = new Client({
    apiUrl: `${api.url}/`,
    apiKey: "sk_test",
    userAgent: "sigroute-action/test",
    log: (line) => lines.push(line),
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
  return { client, waits, lines };
}

function fileOf(name, content) {
  const path = join(mkdtempSync(join(tmpdir(), "sigroute-action-")), name);
  writeFileSync(path, content);
  return { path, name, size: Buffer.byteLength(content) };
}

const fails = (promise, check) =>
  assert.rejects(promise, (cause) => {
    assert.ok(cause instanceof ApiError, String(cause));
    check(cause);
    return true;
  });

test("a publish is one authenticated POST of the envelope", async () => {
  const { client, waits } = await setUp();
  const id = await client.publish({ template: "text", title: "Hello ✓" });
  assert.match(id, /^[0-9a-f-]{36}$/);
  const [seen, ...others] = api.requests;
  assert.deepEqual(others, []);
  assert.equal(`${seen.method} ${seen.path}`, "POST /ingest/");
  assert.equal(seen.headers.authorization, "Bearer sk_test");
  assert.equal(seen.headers["content-type"], "application/json");
  assert.equal(seen.headers["user-agent"], "sigroute-action/test");
  assert.equal(Number(seen.headers["content-length"]), seen.body.length);
  assert.deepEqual(JSON.parse(seen.body.toString()), { template: "text", title: "Hello ✓" });
  assert.deepEqual(waits, []);
});

test("a refusal is not sent again, and says what SigRoute said", async () => {
  const { client, waits } = await setUp();
  api.next("POST /ingest/", {
    status: 400,
    body: { error: "bad request: payload has fields template 'text' does not: 'action'" },
  });
  await fails(client.publish({ template: "text", title: "t" }), (cause) => {
    assert.equal(cause.status, 400);
    assert.equal(
      cause.message,
      "The notification was not sent: SigRoute answered 400 " +
        "(bad request: payload has fields template 'text' does not: 'action').",
    );
  });
  assert.equal(api.requests.length, 1);
  assert.deepEqual(waits, []);
});

test("an unknown key points at the input", async () => {
  const { client } = await setUp();
  api.next("POST /ingest/", { status: 401, body: { error: "unauthorized: unknown API key" } });
  await fails(client.publish({ template: "text", title: "t" }), (cause) => {
    assert.match(cause.message, /answered 401 \(unauthorized: unknown API key\)\. Check the api-key input\.$/);
  });
  assert.equal(api.requests.length, 1);
});

test("a failure on SigRoute's side is tried three times in all", async () => {
  const { client, waits, lines } = await setUp();
  api.next("POST /ingest/", { status: 503, body: { message: "Service Unavailable" } });
  api.next("POST /ingest/", { status: 500, body: { error: "internal error: queue send failed" } });
  assert.match(await client.publish({ template: "text", title: "t" }), /^[0-9a-f-]{36}$/);
  assert.equal(api.requests.length, 3);
  assert.deepEqual(waits, [1_000, 4_000]);
  assert.match(lines[0], /answered 503 \(Service Unavailable\)\. Trying again in 1 s\.$/);

  for (let n = 0; n < 3; n += 1) api.next("POST /ingest/", { status: 502, body: "<html>Bad Gateway</html>" });
  await fails(client.publish({ template: "text", title: "t" }), (cause) => {
    assert.equal(cause.status, 502);
    assert.equal(cause.message, "The notification was not sent: SigRoute answered 502.");
  });
  assert.equal(api.requests.length, 6);
});

test("a rate limit is waited out as it says", async () => {
  const { client, waits } = await setUp();
  api.next("POST /ingest/", {
    status: 429,
    headers: { "Retry-After": "7" },
    body: { error: "Too many requests", code: "rate_limited" },
  });
  // Never longer than a minute, whatever the header says.
  api.next("POST /ingest/", { status: 429, headers: { "Retry-After": "86400" }, body: {} });
  await client.publish({ template: "text", title: "t" });
  assert.deepEqual(waits, [7_000, 60_000]);
});

test("a used-up quota is not waited for", async () => {
  const { client, waits } = await setUp();
  api.next("POST /ingest/", {
    status: 429,
    headers: { "Retry-After": "1209600" },
    body: { error: "too many requests: monthly quota of 1000 notifications reached", code: "quota_exceeded" },
  });
  await fails(client.publish({ template: "text", title: "t" }), (cause) => {
    assert.equal(cause.status, 429);
    assert.match(cause.message, /monthly quota of 1000 notifications reached/);
  });
  assert.equal(api.requests.length, 1);
  assert.deepEqual(waits, []);
});

test("no answer at all is tried again, then reported", async () => {
  const { client, waits } = await setUp();
  const gone = api.url;
  await api.close();
  api = undefined;
  const unreachable = new Client({
    apiUrl: gone,
    apiKey: "sk_test",
    userAgent: "sigroute-action/test",
    sleep: client.sleep,
  });
  await fails(unreachable.publish({ template: "text", title: "t" }), (cause) => {
    assert.equal(cause.status, undefined);
    assert.match(cause.message, /^The notification was not sent: .*ECONNREFUSED/);
  });
  assert.deepEqual(waits, [1_000, 4_000]);
});

test("an upload asks for an address, then sends the file there with its length", async () => {
  const { client } = await setUp({ maxBytes: 1024 });
  const content = Buffer.from("col_a,col_b\n1,2\n".repeat(40));
  const file = fileOf("skipped rows.csv", content);

  const url = await client.upload(file);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/skipped_rows\.csv\?max-bytes=1024&/);

  const [asked, sent, ...others] = api.requests;
  assert.deepEqual(others, []);
  assert.equal(`${asked.method} ${asked.path}`, "POST /uploads/");
  assert.equal(asked.headers.authorization, "Bearer sk_test");
  assert.equal(asked.headers.accept, "application/json");
  assert.deepEqual(JSON.parse(asked.body.toString()), { filename: "skipped rows.csv" });

  assert.equal(sent.method, "PUT");
  assert.equal(sent.headers["content-length"], String(content.length));
  assert.equal(sent.headers["transfer-encoding"], undefined);
  // The address is the permission: the key stays with the API.
  assert.equal(sent.headers.authorization, undefined);
  assert.ok(sent.body.equals(content));
});

test("an empty file is uploaded as one", async () => {
  const { client } = await setUp();
  await client.upload(fileOf("empty.log", ""));
  const [sent] = api.to("PUT /*");
  assert.equal(sent.headers["content-length"], "0");
  assert.equal(sent.body.length, 0);
});

test("a file over the plan's limit is not sent", async () => {
  const { client } = await setUp({ maxBytes: 1024 });
  await fails(client.upload(fileOf("build.log", "x".repeat(2048))), (cause) => {
    assert.equal(
      cause.message,
      "build.log was not uploaded: at 2 KB it is over the plan's limit of 1 KB for this file.",
    );
  });
  assert.deepEqual(api.to("PUT /*"), []);
});

test("a plan without uploads refuses the address", async () => {
  const { client } = await setUp();
  api.next("POST /uploads/", { status: 403, body: { error: "forbidden: the plan does not include uploads" } });
  await fails(client.upload(fileOf("a.pdf", "x")), (cause) => {
    assert.equal(cause.status, 403);
    assert.match(cause.message, /^a\.pdf was not uploaded: SigRoute answered 403 \(forbidden: /);
  });
  assert.equal(api.requests.length, 1);
});

test("a refusal that comes while the file is still being sent is the answer", async () => {
  const { client, waits } = await setUp();
  const file = fileOf("core.dump", Buffer.alloc(32 * 1024 * 1024));
  const address = `/${"a".repeat(32)}/core.dump`;
  api.next("POST /uploads/", { status: 200, body: { url: `${api.url}${address}`, method: "PUT" } });
  api.next(`PUT ${address}`, {
    early: true,
    status: 413,
    body: { error: "the file is too large", max_bytes: 1 },
  });
  await fails(client.upload(file), (cause) => {
    assert.equal(cause.status, 413);
    assert.equal(
      cause.message,
      "core.dump was not uploaded: SigRoute answered 413 (the file is too large).",
    );
  });
  assert.deepEqual(waits, []);
});

test("an upload that fails on the host's side is sent again", async () => {
  const { client, waits } = await setUp();
  const file = fileOf("a.bin", "x".repeat(4096));
  const address = `/${"b".repeat(32)}/a.bin`;
  api.next("POST /uploads/", { status: 200, body: { url: `${api.url}${address}`, method: "PUT" } });
  api.next(`PUT ${address}`, { status: 500, body: "<Error><Code>InternalError</Code></Error>" });
  assert.equal(await client.upload(file), `${api.url}${address}`);
  assert.deepEqual(
    api.to(`PUT ${address}`).map((sent) => sent.body.length),
    [4096, 4096],
  );
  assert.deepEqual(waits, [1_000]);
});

test("an answer without an address is not followed", async () => {
  const { client } = await setUp();
  api.next("POST /uploads/", { status: 200, body: { url: "file:///etc/passwd" } });
  await fails(client.upload(fileOf("a.pdf", "x")), (cause) => {
    assert.match(cause.message, /no address to upload to/);
  });
  assert.equal(api.requests.length, 1);
});

test("sizes read as a person would say them", () => {
  assert.equal(bytes(0), "0 bytes");
  assert.equal(bytes(812), "812 bytes");
  assert.equal(bytes(1024), "1 KB");
  assert.equal(bytes(1536), "1.5 KB");
  assert.equal(bytes(10 * 1024 * 1024), "10 MB");
  assert.equal(bytes(10.24 * 1024 * 1024), "10.2 MB");
  assert.equal(bytes(250 * 1024 * 1024 + 1), "250 MB");
  assert.equal(bytes(1024 ** 3), "1 GB");
  assert.equal(bytes(5 * 1024 ** 4), "5120 GB");
});
