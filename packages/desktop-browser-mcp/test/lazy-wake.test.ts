import { describe, expect, it } from "vitest";
import { consumeMcpFrames, requiresDesktopWake } from "../src/index.js";

describe("@t3-docker/desktop-browser-mcp lazy-wake stdio framing", () => {
  it("does NOT wake desktop on initialize, notifications/initialized, tools/list, or ping", () => {
    expect(
      requiresDesktopWake(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05" },
        }),
      ),
    ).toBe(false);

    expect(
      requiresDesktopWake(
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      ),
    ).toBe(false);

    expect(
      requiresDesktopWake(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })),
    ).toBe(false);

    expect(
      requiresDesktopWake(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" })),
    ).toBe(false);

    expect(requiresDesktopWake("")).toBe(false);
    expect(requiresDesktopWake("not-json")).toBe(false);
  });

  it("wakes desktop ONLY when single or batched tools/call frame arrives", () => {
    expect(
      requiresDesktopWake(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "browser_navigate", arguments: { url: "https://example.com" } },
        }),
      ),
    ).toBe(true);

    expect(
      requiresDesktopWake(
        JSON.stringify([
          { jsonrpc: "2.0", id: 5, method: "ping" },
          { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "browser_snapshot" } },
        ]),
      ),
    ).toBe(true);
  });

  it("reassembles split NDJSON chunks and Content-Length frames without data loss", () => {
    const line1 = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`;
    const line2 = `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "browser_tabs" } })}\n`;
    const combined = Buffer.from(line1 + line2, "utf8");

    // Feed first partial chunk
    const half = Math.floor(line1.length / 2);
    const step1 = consumeMcpFrames(combined.subarray(0, half));
    expect(step1.frames).toHaveLength(0);
    expect(step1.rest.length).toBe(half);

    // Feed rest of buffer containing remainder of line1 + full line2
    const step2 = consumeMcpFrames(Buffer.concat([step1.rest, combined.subarray(half)]));
    expect(step2.frames).toHaveLength(2);
    expect(step2.rest.length).toBe(0);
    expect(requiresDesktopWake(step2.frames[0]!.jsonText)).toBe(false);
    expect(requiresDesktopWake(step2.frames[1]!.jsonText)).toBe(true);

    // Also verify Content-Length header framing
    const body = JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call" });
    const headerFrame = Buffer.from(
      `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`,
      "utf8",
    );
    const parsedCl = consumeMcpFrames(headerFrame);
    expect(parsedCl.frames).toHaveLength(1);
    expect(parsedCl.rest.length).toBe(0);
    expect(requiresDesktopWake(parsedCl.frames[0]!.jsonText)).toBe(true);
  });
});
