// One HTTP request over node:http / node:https. Not `fetch`: a file has to be
// sent from disk with its length declared, and `fetch` sends a stream chunked.

import http from "node:http";
import https from "node:https";
import { createReadStream } from "node:fs";

/**
 * Send one request and read the whole answer.
 *
 * `body` is a string; `file` is `{ path, size }` and is streamed from disk
 * with `Content-Length: size` - SigRoute's upload host refuses a `PUT`
 * without a length, and one with a `Transfer-Encoding`. `timeout` is how long
 * the connection may stay silent, in milliseconds, not a limit on the whole
 * transfer.
 *
 * Resolves with `{ status, headers, body }` whatever the status; rejects only
 * when no answer came.
 */
export function request(url, { method = "GET", headers = {}, body, file, timeout = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const transport = target.protocol === "http:" ? http : https;
    const length = file ? file.size : Buffer.byteLength(body ?? "");
    let source;
    let answered = false;

    const req = transport.request(
      target,
      { method, headers: { ...headers, "Content-Length": length } },
      (res) => {
        // An answer that comes before the file has been sent in full (a
        // refusal) is the answer: stop sending.
        answered = true;
        source?.destroy();
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          if (!req.writableEnded) req.destroy();
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );

    req.setTimeout(timeout, () => {
      req.destroy(new Error(`no answer within ${Math.round(timeout / 1000)} seconds`));
    });
    // Once the answer has begun, a broken connection on the sending side
    // (the host closing it after a refusal) is not what happened to the
    // request.
    req.on("error", (cause) => {
      if (!answered) reject(cause);
    });

    if (file && file.size > 0) {
      source = createReadStream(file.path, { start: 0, end: file.size - 1 });
      source.on("error", (cause) => req.destroy(cause));
      source.pipe(req);
    } else {
      req.end(file ? undefined : body);
    }
  });
}
