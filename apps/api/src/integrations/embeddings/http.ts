import { EmbeddingError } from "@pdf-chat/ai-core";

export interface JsonResponse {
  status: number;
  headers: Headers;
  /** Parsed JSON, or undefined when the body is not JSON. */
  body: unknown;
}

/**
 * POSTs JSON and reads the answer, turning transport failures into typed
 * errors. The caller's signal carries both cancellation and the timeout
 * (AbortSignal.timeout), told apart by the abort reason.
 *
 * Error messages name the host only: never the full URL, headers or body.
 */
export async function postJson(
  url: string,
  options: {
    headers: Record<string, string>;
    body: unknown;
    signal: AbortSignal;
    provider: string;
  },
): Promise<JsonResponse> {
  const { signal, provider } = options;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...options.headers },
      body: JSON.stringify(options.body),
      signal,
      redirect: "error",
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: parseJson(text) };
  } catch (error) {
    throw transportError(error, signal, provider, new URL(url).host);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Why a fetch failed: our timeout, our cancellation, or the network. */
export function abortError(signal: AbortSignal, provider: string): EmbeddingError {
  const reason: unknown = signal.reason;
  if (reason instanceof EmbeddingError) return reason;
  if (reason instanceof DOMException && reason.name === "TimeoutError") {
    return new EmbeddingError("timeout", `${provider} did not answer within the timeout`, {
      provider,
    });
  }
  return new EmbeddingError("cancelled", "the embedding request was cancelled", { provider });
}

function transportError(
  error: unknown,
  signal: AbortSignal,
  provider: string,
  host: string,
): EmbeddingError {
  if (signal.aborted) return abortError(signal, provider);
  // undici puts the reason (ECONNREFUSED, ENOTFOUND, …) in `cause.code`.
  const cause = error instanceof Error ? error.cause : undefined;
  const code =
    cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string"
      ? ` (${cause.code})`
      : "";
  return new EmbeddingError("network", `could not reach ${host}${code}`, { provider });
}

/**
 * How long a 429 or 503 asks us to wait, in milliseconds: `retry-after-ms`
 * (OpenAI), then `Retry-After` in seconds or as an HTTP date.
 */
export function retryAfterMs(headers: Headers, now = Date.now()): number | undefined {
  const ms = headers.get("retry-after-ms");
  if (ms !== null && /^\d+(\.\d+)?$/.test(ms.trim())) return Math.ceil(Number(ms));
  const value = headers.get("retry-after")?.trim();
  if (!value) return undefined;
  if (/^\d+(\.\d+)?$/.test(value)) return Math.ceil(Number(value) * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

const TOO_LONG = /too long|too many tokens|context length|maximum.*tokens|exceeds?.*(limit|max)/i;

/**
 * The generic meaning of an HTTP status. Adapters refine it first (quota vs
 * rate limit, invalid key reported as 400).
 */
export function errorForStatus(
  status: number,
  details: { provider: string; message: string | undefined; retryAfterMs?: number },
): EmbeddingError {
  const { provider, message } = details;
  const suffix = message ? `: ${message}` : "";
  const meta = { provider, status, retryAfterMs: details.retryAfterMs };
  if (status === 401 || status === 403) {
    return new EmbeddingError(
      "authentication",
      `${provider} refused the API key (HTTP ${status})${suffix}`,
      meta,
    );
  }
  if (status === 402) {
    return new EmbeddingError(
      "quota_exhausted",
      `${provider}: payment required (HTTP 402)${suffix}`,
      meta,
    );
  }
  if (status === 429) {
    return new EmbeddingError("rate_limited", `${provider} rate limit (HTTP 429)${suffix}`, meta);
  }
  if (status === 408) {
    return new EmbeddingError("timeout", `${provider} timed out (HTTP 408)${suffix}`, meta);
  }
  if (status >= 500) {
    return new EmbeddingError("server_error", `${provider} failed (HTTP ${status})${suffix}`, meta);
  }
  if (status === 413 || (message !== undefined && TOO_LONG.test(message))) {
    return new EmbeddingError(
      "input_too_long",
      `${provider} says the input is too long (HTTP ${status})${suffix}`,
      meta,
    );
  }
  return new EmbeddingError(
    "invalid_request",
    `${provider} rejected the request (HTTP ${status})${suffix}`,
    meta,
  );
}

const WINDOW = 16;

/**
 * A provider's error message, made safe to log and to put in an error:
 * shortened, with secrets replaced, and withheld entirely if it quotes any
 * of the input (servers sometimes echo the offending value).
 */
export function safeProviderMessage(
  message: unknown,
  sensitive: { secrets: readonly (string | undefined)[]; texts: readonly string[] },
): string | undefined {
  if (typeof message !== "string" || message.trim() === "") return undefined;
  let safe = message.replace(/\s+/g, " ").trim().slice(0, 300);
  for (const secret of sensitive.secrets) {
    if (secret && secret.length >= 8) safe = safe.split(secret).join("[redacted]");
  }
  for (let i = 0; i + WINDOW <= safe.length; i++) {
    const window = safe.slice(i, i + WINDOW);
    if (sensitive.texts.some((text) => text.includes(window))) {
      return "[provider message withheld: it quoted the input]";
    }
  }
  return safe;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
