// A stand-in for SigRoute's API, for the tests: `POST /uploads/`, the `PUT`
// of an upload and `POST /ingest/`, answered the way the real ones answer and
// recorded for the test to look at.
//
// Run by itself it listens on a port and prints a line of JSON per request:
//
//   node test/support/mock-api.js 8787

import { randomUUID } from "node:crypto";
import http from "node:http";
import { fileURLToPath } from "node:url";

/**
 * @param {{ port?: number, maxBytes?: number }} [options] `maxBytes` is the
 *   plan's limit for an upload; left out, the plan sets none.
 */
export async function startMockApi({ port = 0, maxBytes } = {}) {
  /** Every request so far: `{ method, path, headers, body }`, `body` a Buffer. */
  const requests = [];
  /** Answers to give instead of the usual one, a queue per `"METHOD /path"`. */
  const queued = new Map();
  let url = "";

  const usual = ({ method, path, headers, body }) => {
    const key = /^Bearer \S+$/.test(headers.authorization ?? "");
    if (method === "POST" && path === "/uploads/") {
      if (!key) return { status: 401, body: { error: "unauthorized: missing Authorization header" } };
      const { filename = "file" } = JSON.parse(body.toString() || "{}");
      const name = filename.replace(/[^A-Za-z0-9._-]/g, "_");
      const id = randomUUID().replaceAll("-", "");
      const limit = maxBytes === undefined ? "" : `max-bytes=${maxBytes}&`;
      return {
        status: 200,
        body: {
          url: `${url}/${id}/${name}?${limit}Expires=1&Signature=s`,
          method: "PUT",
          expires_at: "2027-01-15T09:00:00Z",
          expires_in: 3600,
          ...(maxBytes === undefined ? {} : { max_bytes: maxBytes }),
        },
      };
    }
    if (method === "PUT" && /^\/[0-9a-f]{32}\/[A-Za-z0-9._-]+$/.test(path)) {
      // The upload host's rules: a declared length, never a chunked body.
      if (headers["content-length"] === undefined || headers["transfer-encoding"] !== undefined) {
        return { status: 411, body: { error: "a Content-Length is required" } };
      }
      if (maxBytes !== undefined && Number(headers["content-length"]) > maxBytes) {
        return { status: 413, body: { error: "the file is too large", max_bytes: maxBytes } };
      }
      return { status: 200, body: "" };
    }
    if (method === "POST" && path === "/ingest/") {
      if (!key) return { status: 401, body: { error: "unauthorized: missing Authorization header" } };
      let envelope;
      try {
        envelope = JSON.parse(body.toString());
      } catch (cause) {
        return { status: 400, body: { error: `bad request: ${cause.message}` } };
      }
      if (typeof envelope?.title !== "string" || typeof envelope?.template !== "string") {
        return { status: 400, body: { error: "bad request: missing field `title`" } };
      }
      return { status: 202, body: { message: "Notification accepted", publish_id: randomUUID() } };
    }
    return { status: 404, body: { error: "not found: route not found" } };
  };

  const server = http.createServer((req, res) => {
    const seen = {
      method: req.method,
      path: new URL(req.url, "http://mock").pathname,
      headers: req.headers,
      body: Buffer.alloc(0),
    };
    requests.push(seen);
    const send = (answer) => {
      const text = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body);
      res.writeHead(answer.status, { "Content-Type": "application/json", ...answer.headers });
      res.end(text);
      api.onRequest?.(seen, answer);
    };
    const route = `${seen.method} ${seen.path}`;
    // An `early` answer is given on the request's headers, as an edge
    // refuses an upload: the body is still on its way, and is let go.
    if (queued.get(route)?.[0]?.early) {
      send(queued.get(route).shift());
      req.resume();
      return;
    }
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      seen.body = Buffer.concat(chunks);
      send(queued.get(route)?.shift() ?? usual(seen));
    });
  });

  await new Promise((resolve) => {
    server.listen(port, "127.0.0.1", resolve);
  });
  url = `http://127.0.0.1:${server.address().port}`;

  const api = {
    url,
    requests,
    /** The requests to `"METHOD /path"`; a path ending in `*` matches by prefix. */
    to(route) {
      const [method, path] = route.split(" ");
      return requests.filter(
        (seen) =>
          seen.method === method &&
          (path.endsWith("*") ? seen.path.startsWith(path.slice(0, -1)) : seen.path === path),
      );
    },
    /** Answer the next request to `"METHOD /path"` with `answer` instead of the usual one. */
    next(route, answer) {
      queued.set(route, [...(queued.get(route) ?? []), answer]);
    },
    onRequest: undefined,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => {
        server.close(resolve);
      });
    },
  };
  return api;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const api = await startMockApi({ port: Number(process.argv[2] ?? 8787) });
  api.onRequest = ({ method, path, headers, body }, answer) => {
    const json = headers["content-type"]?.startsWith("application/json");
    console.log(
      JSON.stringify({
        method,
        path,
        status: answer.status,
        ...(json ? { body: JSON.parse(body.toString() || "null") } : { bytes: body.length }),
      }),
    );
  };
  console.error(`mock SigRoute API on ${api.url}`);
}
