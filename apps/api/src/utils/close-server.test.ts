import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { closeServer } from "./close-server";

async function startServer(listener: RequestListener) {
  const server = createServer(listener).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}` };
}

describe("closeServer", () => {
  it("lets an open request finish", async () => {
    const { server, url } = await startServer((_req, res) => {
      setTimeout(() => res.end("done"), 100);
    });
    const received = once(server, "request");
    const response = fetch(url).then((res) => res.text());
    await received;

    await expect(closeServer(server, 5_000)).resolves.toEqual({ drained: true });
    await expect(response).resolves.toBe("done");
  });

  it("cuts off a request that outlives the timeout", async () => {
    const { server, url } = await startServer(() => {
      // Never responds.
    });
    const received = once(server, "request");
    const failure = expect(fetch(url)).rejects.toThrow();
    await received;

    await expect(closeServer(server, 50)).resolves.toEqual({ drained: false });
    await failure;
  });
});
