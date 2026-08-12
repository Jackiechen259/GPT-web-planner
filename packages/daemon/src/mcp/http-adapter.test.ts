import { describe, expect, it } from "bun:test";
import { MCP_ENDPOINT_PATH } from "@repobridge/shared";
import { bunRequestToWeb, isMcpPath, toBunResponse } from "./http-adapter.js";

describe("bunRequestToWeb", () => {
  it("normalizes a request preserving method, url, headers and body", async () => {
    const original = new Request(`http://127.0.0.1:39871${MCP_ENDPOINT_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": "sess-1",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });

    const copy = bunRequestToWeb(original);

    expect(copy.method).toBe("POST");
    expect(copy.url).toBe(original.url);
    expect(copy.headers.get("content-type")).toBe("application/json");
    expect(copy.headers.get("mcp-session-id")).toBe("sess-1");
    await expect(copy.json()).resolves.toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    });
  });

  it("passes through GET requests without a body", () => {
    const original = new Request(`http://127.0.0.1:39871${MCP_ENDPOINT_PATH}`, {
      method: "GET",
      headers: { accept: "text/event-stream" },
    });
    const copy = bunRequestToWeb(original);
    expect(copy.method).toBe("GET");
    expect(copy.body).toBeNull();
  });
});

describe("toBunResponse", () => {
  it("re-wraps a web Response preserving status, headers and body", async () => {
    const original = new Response("payload", {
      status: 202,
      headers: { "x-test": "yes", "content-type": "text/plain" },
    });

    const copy = toBunResponse(original);

    expect(copy.status).toBe(202);
    expect(copy.headers.get("x-test")).toBe("yes");
    expect(copy.headers.get("content-type")).toBe("text/plain");
    await expect(copy.text()).resolves.toBe("payload");
  });
});

describe("isMcpPath", () => {
  it("recognises the shared MCP endpoint path and rejects others", () => {
    expect(isMcpPath(MCP_ENDPOINT_PATH)).toBe(true);
    expect(isMcpPath("/health")).toBe(false);
    expect(isMcpPath("/mcp/")).toBe(false);
  });
});
