import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { pino, type Logger } from "pino";
import { fakeVector } from "../integrations/embeddings/fake";

/**
 * A local HTTP server standing in for an embedding API in tests, so the real
 * adapters, HTTP code and error handling run with no network or key.
 */
export interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: unknown;
}

export interface Reply {
  status?: number;
  headers?: Record<string, string>;
  /** Sent as JSON. */
  body?: unknown;
  /** Sent as is, instead of body. */
  raw?: string;
  /** Never answer (until the client gives up or the server closes). */
  hang?: boolean;
}

export type Handler = (request: RecordedRequest, index: number) => Reply;

export interface FakeServer {
  url: string;
  requests: RecordedRequest[];
  /** Replies for the next requests, in turn; then `fallback`. */
  queue(...replies: Reply[]): void;
  fallback: Handler;
  close(): Promise<void>;
}

export async function startFakeServer(fallback: Handler): Promise<FakeServer> {
  const requests: RecordedRequest[] = [];
  const queued: Reply[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let body: unknown;
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = text;
      }
      const request: RecordedRequest = {
        method: req.method ?? "",
        path: req.url ?? "",
        headers: req.headers,
        body,
      };
      requests.push(request);
      const reply = queued.shift() ?? fake.fallback(request, requests.length - 1);
      if (reply.hang) return;
      res.writeHead(reply.status ?? 200, {
        "content-type": "application/json",
        ...reply.headers,
      });
      res.end(reply.raw ?? JSON.stringify(reply.body ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  const fake: FakeServer = {
    url: `http://127.0.0.1:${port}`,
    requests,
    queue: (...replies) => queued.push(...replies),
    fallback,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  return fake;
}

const textsOf = (body: unknown): string[] => {
  const record = body as {
    requests?: { content: { parts: { text: string }[] } }[];
    input?: unknown;
  };
  if (record.requests) return record.requests.map((r) => r.content.parts[0]?.text ?? "");
  return Array.isArray(record.input) ? (record.input as string[]) : [String(record.input)];
};

/** A correct Gemini batchEmbedContents answer, vectors from the fake hashing. */
export const geminiOk =
  (dimensions: number): Handler =>
  ({ body }) => {
    const texts = textsOf(body);
    return {
      body: {
        embeddings: texts.map((text) => ({ values: fakeVector(text, dimensions) })),
        usageMetadata: { promptTokenCount: texts.length * 5 },
      },
    };
  };

/** A correct OpenAI /embeddings answer; with `shuffle`, `data` comes back reversed. */
export const openAIOk =
  (dimensions: number, options: { shuffle?: boolean } = {}): Handler =>
  ({ body }) => {
    const texts = textsOf(body);
    const data = texts.map((text, index) => ({
      object: "embedding",
      index,
      embedding: fakeVector(text, dimensions),
    }));
    if (options.shuffle) data.reverse();
    return {
      body: {
        object: "list",
        data,
        model: "m",
        usage: { prompt_tokens: texts.length * 5, total_tokens: texts.length * 5 },
      },
    };
  };

/** A correct Ollama /api/embed answer (vectors not normalized, to prove the client does it). */
export const ollamaOk =
  (dimensions: number): Handler =>
  ({ body }) => {
    const texts = textsOf(body);
    return {
      body: {
        model: "m",
        embeddings: texts.map((text) => fakeVector(text, dimensions)),
        total_duration: 1000,
        load_duration: 10,
        prompt_eval_count: texts.length * 5,
      },
    };
  };

/** The texts a recorded request carried, in order. */
export const requestTexts = (request: RecordedRequest) => textsOf(request.body);

/** A logger that keeps every line, to check what logs contain. */
export function memoryLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const logger = pino({ level: "trace" }, { write: (line: string) => lines.push(line) });
  return { logger, lines };
}

/** Records waits instead of sleeping, but still fails on abort like the real one. */
export function recordingSleep(): {
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  delays: number[];
} {
  const delays: number[] = [];
  return {
    delays,
    sleep: (ms, signal) => {
      delays.push(ms);
      if (signal.aborted) return Promise.reject(new Error("aborted"));
      return Promise.resolve();
    },
  };
}
