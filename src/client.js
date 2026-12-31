// SigRoute's publish API as the action uses it: POST /uploads/ for an address
// to send a file to, a PUT of the file to that address, POST /ingest/ for the
// notification. https://docs.sigroute.com/publish/request/

import { request } from "./http.js";

/** Waits before the second and the third attempt of a request, in milliseconds. */
const RETRY_WAITS = [1_000, 4_000];
/** The longest a `Retry-After` is waited for. SigRoute's rate limits say a minute at most. */
const RETRY_AFTER_MAX = 60_000;
/** How long a connection may stay silent. The API answers a publish within 29 seconds. */
const TIMEOUT = 30_000;
const UPLOAD_TIMEOUT = 60_000;

/** A request that SigRoute refused, or that got no answer. */
export class ApiError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, retry?: boolean, retryAfter?: number }} [detail]
   *   `status` is absent when no answer came; `retryAfter` is in milliseconds.
   */
  constructor(message, { status, retry = false, retryAfter } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.retry = retry;
    this.retryAfter = retryAfter;
  }
}

export class Client {
  /**
   * @param {{
   *   apiUrl: string,
   *   apiKey: string,
   *   userAgent: string,
   *   log?: (line: string) => void,
   *   sleep?: (ms: number) => Promise<void>,
   * }} options
   */
  constructor({ apiUrl, apiKey, userAgent, log = () => {}, sleep = wait }) {
    this.apiUrl = apiUrl.replace(/\/+$/, "");
    this.apiKey = apiKey;
    this.userAgent = userAgent;
    this.log = log;
    this.sleep = sleep;
  }

  /** Publish one notification. Answers the publish id. */
  async publish(envelope) {
    const answer = await this.#attempts("The notification was not sent", () =>
      request(`${this.apiUrl}/ingest/`, {
        method: "POST",
        headers: this.#apiHeaders(),
        body: JSON.stringify(envelope),
        timeout: TIMEOUT,
      }),
    );
    return json(answer.body)?.publish_id ?? "";
  }

  /**
   * Upload the file at `path` (`size` bytes) under `name`. Answers the
   * upload's address, which a publish within the hour takes as its
   * `attachment_url` or `image_url` - once.
   */
  async upload({ path, name, size }) {
    const failed = `${name} was not uploaded`;
    const issued = await this.#attempts(failed, () =>
      request(`${this.apiUrl}/uploads/`, {
        method: "POST",
        headers: this.#apiHeaders(),
        body: JSON.stringify({ filename: name }),
        timeout: TIMEOUT,
      }),
    );
    const { url, max_bytes: limit } = json(issued.body) ?? {};
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
      throw new ApiError(`${failed}: the API answered no address to upload to.`);
    }
    // The upload host would refuse it too, after the connection is made.
    if (typeof limit === "number" && size > limit) {
      throw new ApiError(
        `${failed}: at ${bytes(size)} it is over the plan's limit of ${bytes(limit)} for this file.`,
      );
    }
    await this.#attempts(failed, () =>
      request(url, {
        method: "PUT",
        // Not the API key: the address is the permission.
        headers: { "Content-Type": "application/octet-stream", "User-Agent": this.userAgent },
        file: { path, size },
        timeout: UPLOAD_TIMEOUT,
      }),
    );
    return url;
  }

  #apiHeaders() {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": this.userAgent,
    };
  }

  /**
   * Make a request until it is answered with a 2xx, at most three times. It
   * is made again only where that can help: no answer, a 5xx, or a rate
   * limit (waited out as its `Retry-After` says) - never a refusal, and
   * never a used-up monthly quota.
   */
  async #attempts(failed, send) {
    for (let attempt = 0; ; attempt += 1) {
      let failure;
      try {
        const answer = await send();
        if (answer.status >= 200 && answer.status < 300) return answer;
        failure = refusal(failed, answer);
      } catch (cause) {
        failure = new ApiError(`${failed}: ${unanswered(cause)}.`, { retry: true });
      }
      if (!failure.retry || attempt >= RETRY_WAITS.length) throw failure;
      const pause = failure.retryAfter ?? RETRY_WAITS[attempt];
      this.log(`${failure.message} Trying again in ${Math.ceil(pause / 1000)} s.`);
      await this.sleep(pause);
    }
  }
}

/** The error for an answer that is not a 2xx. */
function refusal(failed, { status, headers, body }) {
  // SigRoute's errors are `{"error": "...", "code": "..."}`; what stands in
  // front of the API (the gateway) says `message`.
  const said = json(body);
  const reason = [said?.error, said?.message].find((text) => typeof text === "string");
  let message = `${failed}: SigRoute answered ${status}${reason ? ` (${reason})` : ""}.`;
  if (status === 401) message += " Check the api-key input.";

  if (status === 429 && said?.code !== "quota_exceeded") {
    const seconds = Number.parseInt(headers["retry-after"], 10);
    const retryAfter = Number.isFinite(seconds)
      ? Math.min(Math.max(seconds, 1) * 1000, RETRY_AFTER_MAX)
      : undefined;
    return new ApiError(message, { status, retry: true, retryAfter });
  }
  return new ApiError(message, { status, retry: status >= 500 });
}

/** Why no answer came. A connection tried on several addresses fails as a group with no message of its own. */
function unanswered(cause) {
  return cause?.message || cause?.errors?.[0]?.message || cause?.code || "the connection failed";
}

function json(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A size for a person to read: `812 bytes`, `1.4 MB`. */
export function bytes(size) {
  if (size < 1024) return `${size} bytes`;
  const units = ["KB", "MB", "GB"];
  let value = size / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`;
}

function wait(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
