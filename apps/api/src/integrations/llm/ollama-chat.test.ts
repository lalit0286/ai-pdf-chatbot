import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { LLMError, type ChatMessage, type GenerationEvent } from "@pdf-chat/ai-core";
import { afterEach, describe, expect, it } from "vitest";
import { createOllamaChat, type OllamaChatOptions } from "./ollama-chat";

/**
 * A stand-in for Ollama's /api/chat that streams exactly what each test
 * scripts: lines, pauses and splits in the middle of a line, so the real
 * adapter's streaming, timeouts and errors run with no model.
 */
type Script = (res: ServerResponse, body: Record<string, unknown>) => Promise<void> | void;

interface ChatServer {
  url: string;
  bodies: Record<string, unknown>[];
  /** Resolves when the client closed its connection. */
  closed: Promise<void>;
  close(): Promise<void>;
}

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function chatServer(script: Script): Promise<ChatServer> {
  const bodies: Record<string, unknown>[] = [];
  let markClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => (markClosed = resolve));
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      bodies.push(body);
      res.on("close", markClosed);
      void script(res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    bodies,
    closed,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const piece = (content: string, thinking?: string) =>
  line({ model: "m", message: { role: "assistant", content, ...(thinking && { thinking }) } });
const done = (reason = "stop", prompt = 40, evalCount = 3) =>
  line({
    model: "m",
    message: { role: "assistant", content: "" },
    done: true,
    done_reason: reason,
    prompt_eval_count: prompt,
    eval_count: evalCount,
  });

/** Streams the lines, then ends the response. */
const stream =
  (...lines: string[]): Script =>
  (res) => {
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    for (const l of lines) res.write(l);
    res.end();
  };

const MESSAGES: ChatMessage[] = [
  { role: "system", content: "Answer from the passages." },
  { role: "user", content: "Question: can I keep a dog?" },
];

function chat(url: string, options: Partial<OllamaChatOptions> = {}) {
  return createOllamaChat({
    baseUrl: url,
    model: "qwen3:4b",
    contextLength: 4096,
    sampling: { temperature: 0.6, top_k: 20 },
    think: true,
    idleTimeoutMs: 5000,
    ...options,
  });
}

async function collect(
  events: AsyncIterable<GenerationEvent>,
): Promise<{ events: GenerationEvent[]; text: string }> {
  const all: GenerationEvent[] = [];
  for await (const event of events) all.push(event);
  const text = all.map((e) => (e.type === "text" ? e.text : "")).join("");
  return { events: all, text };
}

async function llmError(promise: Promise<unknown>): Promise<LLMError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof LLMError) return error;
    throw error;
  }
  throw new Error("expected an LLMError");
}

async function closedPort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

describe("Ollama chat adapter", () => {
  it("streams the answer and ends with how it finished and the token counts", async () => {
    const server = await chatServer(stream(piece("Yes, "), piece("with consent [1]."), done()));
    const { events, text } = await collect(
      chat(server.url).generate(MESSAGES, { maxOutputTokens: 512 }),
    );
    expect(text).toBe("Yes, with consent [1].");
    expect(events.at(-1)).toEqual({
      type: "done",
      finishReason: "stop",
      usage: { promptTokens: 40, outputTokens: 3 },
    });
  });

  it("sends the model, the messages, think and the options Ollama needs", async () => {
    const server = await chatServer(stream(done()));
    await collect(chat(server.url).generate(MESSAGES, { maxOutputTokens: 512 }));
    expect(server.bodies[0]).toEqual({
      model: "qwen3:4b",
      messages: MESSAGES,
      stream: true,
      think: true,
      options: { num_ctx: 4096, num_predict: 512, temperature: 0.6, top_k: 20 },
    });
  });

  it("leaves think out when the model's default is wanted", async () => {
    const server = await chatServer(stream(done()));
    await collect(
      chat(server.url, { think: undefined }).generate(MESSAGES, { maxOutputTokens: 64 }),
    );
    expect(server.bodies[0]).not.toHaveProperty("think");
  });

  it("says once that the model is thinking, and never passes the reasoning on", async () => {
    const server = await chatServer(
      stream(piece("", "The passage says"), piece("", " a cat or dog."), piece("Yes [1]."), done()),
    );
    const { events, text } = await collect(
      chat(server.url).generate(MESSAGES, { maxOutputTokens: 512 }),
    );
    expect(events.filter((e) => e.type === "thinking")).toHaveLength(1);
    expect(events[0]).toEqual({ type: "thinking" });
    expect(text).toBe("Yes [1].");
    expect(JSON.stringify(events)).not.toContain("passage says");
  });

  it("reassembles lines and characters split across chunks", async () => {
    const whole = piece("Grüße [1]") + done();
    const bytes = Buffer.from(whole, "utf8");
    const server = await chatServer(async (res) => {
      res.writeHead(200);
      // One byte at a time splits lines and the two-byte "ü" alike.
      for (const byte of bytes) {
        res.write(Buffer.from([byte]));
        await sleep(0);
      }
      res.end();
    });
    const { text } = await collect(chat(server.url).generate(MESSAGES, { maxOutputTokens: 64 }));
    expect(text).toBe("Grüße [1]");
  });

  it("reads a last line that has no newline", async () => {
    const server = await chatServer(stream(piece("Done."), done().trimEnd()));
    const { events } = await collect(chat(server.url).generate(MESSAGES, { maxOutputTokens: 64 }));
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  it('reports an answer cut off at the length limit as "length"', async () => {
    const server = await chatServer(stream(piece("The tenant may"), done("length", 40, 64)));
    const { events } = await collect(chat(server.url).generate(MESSAGES, { maxOutputTokens: 64 }));
    expect(events.at(-1)).toMatchObject({ finishReason: "length" });
  });

  it("refuses, before sending, a prompt that does not fit the context with the answer", async () => {
    const server = await chatServer(stream(done()));
    const long: ChatMessage[] = [{ role: "user", content: "word ".repeat(4000) }];
    const error = await llmError(
      collect(chat(server.url).generate(long, { maxOutputTokens: 512 })),
    );
    expect(error.kind).toBe("context_overflow");
    expect(error.temporary).toBe(false);
    expect(server.bodies).toHaveLength(0);
  });

  it("fails when Ollama counted far fewer prompt tokens than were sent: it shortened them", async () => {
    // Ollama 0.40.26 shortens an over-long chat prompt without an error.
    const prompt: ChatMessage[] = [{ role: "user", content: "word ".repeat(2000) }];
    const server = await chatServer(stream(piece("Rent is due"), done("stop", 900, 3)));
    const error = await llmError(
      collect(chat(server.url).generate(prompt, { maxOutputTokens: 512 })),
    );
    expect(error.kind).toBe("context_overflow");
    expect(error.message).toMatch(/shortened the prompt/);
  });

  it("turns an error line in the middle of the stream into a temporary server error", async () => {
    const server = await chatServer(
      stream(piece("Yes"), line({ error: "an error was encountered while running the model" })),
    );
    const seen: GenerationEvent[] = [];
    const error = await llmError(
      (async () => {
        for await (const event of chat(server.url).generate(MESSAGES, { maxOutputTokens: 64 }))
          seen.push(event);
      })(),
    );
    expect(seen).toEqual([{ type: "text", text: "Yes" }]);
    expect(error.kind).toBe("server_error");
    expect(error.temporary).toBe(true);
    expect(error.message).toMatch(/while running the model/);
  });

  it("treats a stream that ends without done as incomplete, even after HTTP 200", async () => {
    const server = await chatServer(stream(piece("Yes, you")));
    const error = await llmError(
      collect(chat(server.url).generate(MESSAGES, { maxOutputTokens: 64 })),
    );
    expect(error.kind).toBe("invalid_response");
  });

  it("rejects a line that is not JSON", async () => {
    const server = await chatServer(stream("<html>proxy error</html>\n"));
    const error = await llmError(
      collect(chat(server.url).generate(MESSAGES, { maxOutputTokens: 64 })),
    );
    expect(error.kind).toBe("invalid_response");
  });

  it("names the exact pull command when the model is not downloaded", async () => {
    // Ollama 0.40.26 answers 404 {"error":"model 'nope-model:1b' not found"}.
    const server = await chatServer((res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "model 'qwen3:4b' not found" }));
    });
    const error = await llmError(
      collect(chat(server.url).generate(MESSAGES, { maxOutputTokens: 64 })),
    );
    expect(error.kind).toBe("model_not_found");
    expect(error.message).toContain("ollama pull qwen3:4b");
  });

  it("maps other HTTP failures: 5xx is temporary, 4xx is not", async () => {
    const server500 = await chatServer((res) => {
      res.writeHead(500);
      res.end(JSON.stringify({ error: "llama runner process has terminated" }));
    });
    const e500 = await llmError(
      collect(chat(server500.url).generate(MESSAGES, { maxOutputTokens: 64 })),
    );
    expect([e500.kind, e500.temporary]).toEqual(["server_error", true]);

    const server400 = await chatServer((res) => {
      res.writeHead(400);
      res.end(JSON.stringify({ error: "invalid options" }));
    });
    const e400 = await llmError(
      collect(chat(server400.url).generate(MESSAGES, { maxOutputTokens: 64 })),
    );
    expect([e400.kind, e400.temporary]).toEqual(["invalid_request", false]);
  });

  it("says Ollama is not running, and how to start it, when nothing listens", async () => {
    const port = await closedPort();
    const error = await llmError(
      collect(chat(`http://127.0.0.1:${port}`).generate(MESSAGES, { maxOutputTokens: 64 })),
    );
    expect(error.kind).toBe("network");
    expect(error.temporary).toBe(true);
    expect(error.message).toMatch(/Ollama is not running at 127\.0\.0\.1:\d+.*ollama serve/);
  });

  it("times out when Ollama sends nothing for too long, between lines too", async () => {
    const silent = await chatServer(() => undefined);
    const before = await llmError(
      collect(chat(silent.url, { idleTimeoutMs: 100 }).generate(MESSAGES, { maxOutputTokens: 64 })),
    );
    expect(before.kind).toBe("timeout");

    const stalls = await chatServer((res) => {
      res.writeHead(200);
      res.write(piece("Yes"));
    });
    const between = await llmError(
      collect(chat(stalls.url, { idleTimeoutMs: 100 }).generate(MESSAGES, { maxOutputTokens: 64 })),
    );
    expect(between.kind).toBe("timeout");
  });

  it("keeps waiting while lines keep arriving, however long the whole answer takes", async () => {
    const server = await chatServer(async (res) => {
      res.writeHead(200);
      for (let i = 0; i < 6; i++) {
        res.write(piece(`${i}`));
        await sleep(40);
      }
      res.end(done());
    });
    const { text } = await collect(
      chat(server.url, { idleTimeoutMs: 100 }).generate(MESSAGES, { maxOutputTokens: 64 }),
    );
    expect(text).toBe("012345");
  });

  it("stops and closes the connection when the caller cancels", async () => {
    const server = await chatServer(async (res) => {
      res.writeHead(200);
      for (;;) {
        if (res.destroyed) return;
        res.write(piece("more "));
        await sleep(10);
      }
    });
    const controller = new AbortController();
    const error = await llmError(
      (async () => {
        for await (const event of chat(server.url).generate(MESSAGES, {
          maxOutputTokens: 64,
          signal: controller.signal,
        })) {
          if (event.type === "text") controller.abort();
        }
      })(),
    );
    expect(error.kind).toBe("cancelled");
    await server.closed;
  });

  it("closes the connection when the caller stops reading early", async () => {
    const server = await chatServer(async (res) => {
      res.writeHead(200);
      for (;;) {
        if (res.destroyed) return;
        res.write(piece("more "));
        await sleep(10);
      }
    });
    for await (const event of chat(server.url).generate(MESSAGES, { maxOutputTokens: 64 })) {
      if (event.type === "text") break;
    }
    await server.closed;
  });

  it("reports where the text goes, without the scheme", () => {
    expect(chat("http://localhost:11434").info).toEqual({
      provider: "ollama",
      endpoint: "localhost:11434",
      model: "qwen3:4b",
      contextLength: 4096,
    });
  });
});
