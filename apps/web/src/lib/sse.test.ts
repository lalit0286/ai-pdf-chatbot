import { describe, expect, it } from "vitest";
import { createSseParser, type SseEvent } from "./sse";

function parse(chunks: string[]): SseEvent[] {
  const events: SseEvent[] = [];
  const parser = createSseParser((event) => events.push(event));
  for (const chunk of chunks) parser.push(chunk);
  return events;
}

describe("createSseParser", () => {
  it("reads named events, and only once their blank line arrives", () => {
    const events: SseEvent[] = [];
    const parser = createSseParser((event) => events.push(event));
    parser.push('event: sources\ndata: {"a":1}\n');
    expect(events).toEqual([]);
    parser.push("\nevent: delta\ndata: x\n\n");
    expect(events).toEqual([
      { event: "sources", data: '{"a":1}' },
      { event: "delta", data: "x" },
    ]);
  });

  it("handles events split anywhere, CRLF, comments and several data lines", () => {
    expect(
      parse([": keep-alive\r\n\r", "\nevent: de", "lta\r\ndata: one\r\nda", "ta: two\r\n\r\n"]),
    ).toEqual([{ event: "delta", data: "one\ntwo" }]);
  });

  it("calls an unnamed event 'message' and ignores unknown fields", () => {
    expect(parse(["id: 7\ndata: hi\n\n"])).toEqual([{ event: "message", data: "hi" }]);
  });
});
