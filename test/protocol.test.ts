import { describe, it, expect } from "vitest";
import { parseClientMessage } from "../src/server/protocol.js";

describe("parseClientMessage", () => {
  describe("prompt messages", () => {
    it("parses a minimal valid prompt", () => {
      const result = parseClientMessage(JSON.stringify({
        type: "prompt",
        prompt: "hello",
        requestId: "req-1",
      }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.message.type).toBe("prompt");
      expect(result.message.prompt).toBe("hello");
      expect(result.message.requestId).toBe("req-1");
    });

    it("defaults provider to claude when omitted", () => {
      const result = parseClientMessage(JSON.stringify({
        type: "prompt", prompt: "hi", requestId: "r1",
      }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.message.provider).toBe("claude");
    });

    it("accepts codex as provider", () => {
      const result = parseClientMessage(JSON.stringify({
        type: "prompt", prompt: "hi", requestId: "r1", provider: "codex",
      }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.message.provider).toBe("codex");
    });

    it("accepts ollama as provider", () => {
      const result = parseClientMessage(JSON.stringify({
        type: "prompt", prompt: "hi", requestId: "r1", provider: "ollama",
      }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.message.provider).toBe("ollama");
    });

    it("rejects unknown provider", () => {
      const result = parseClientMessage(JSON.stringify({
        type: "prompt", prompt: "hi", requestId: "r1", provider: "gpt4",
      }));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toMatch(/Unknown provider/);
    });

    it("rejects missing prompt", () => {
      const result = parseClientMessage(JSON.stringify({ type: "prompt", requestId: "r1" }));
      expect(result.ok).toBe(false);
    });

    it("rejects empty prompt", () => {
      const result = parseClientMessage(JSON.stringify({ type: "prompt", prompt: "", requestId: "r1" }));
      expect(result.ok).toBe(false);
    });

    it("rejects missing requestId", () => {
      const result = parseClientMessage(JSON.stringify({ type: "prompt", prompt: "hi" }));
      expect(result.ok).toBe(false);
    });

    it("rejects invalid projectId characters", () => {
      const result = parseClientMessage(JSON.stringify({
        type: "prompt", prompt: "hi", requestId: "r1", projectId: "../etc/passwd",
      }));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toMatch(/projectId/);
    });

    it("accepts valid projectId", () => {
      const result = parseClientMessage(JSON.stringify({
        type: "prompt", prompt: "hi", requestId: "r1", projectId: "my-project_1.0",
      }));
      expect(result.ok).toBe(true);
    });
  });

  describe("cancel messages", () => {
    it("parses a valid cancel with requestId", () => {
      const result = parseClientMessage(JSON.stringify({ type: "cancel", requestId: "req-1" }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.message.type).toBe("cancel");
      expect(result.message.requestId).toBe("req-1");
    });

    it("rejects cancel without requestId", () => {
      const result = parseClientMessage(JSON.stringify({ type: "cancel" }));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toMatch(/requestId/);
    });

    it("rejects cancel with empty requestId", () => {
      const result = parseClientMessage(JSON.stringify({ type: "cancel", requestId: "" }));
      expect(result.ok).toBe(false);
    });
  });

  describe("error cases", () => {
    it("rejects invalid JSON", () => {
      const result = parseClientMessage("not json");
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe("Invalid JSON");
    });

    it("rejects unknown message type", () => {
      const result = parseClientMessage(JSON.stringify({ type: "unknown" }));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toMatch(/Unknown message type/);
    });

    it("rejects non-object messages", () => {
      const result = parseClientMessage(JSON.stringify(["array"]));
      expect(result.ok).toBe(false);
    });
  });
});

describe("prompt tool configuration", () => {
  const server = { type: "http", url: "https://example.test/mcp" };
  function parse(fields: object) {
    return parseClientMessage(JSON.stringify({
      type: "prompt", prompt: "hi", requestId: "r1", ...fields,
    }));
  }

  it("preserves HTTP and HTTPS endpoints, optional headers and tool names", () => {
    const mcpServers = {
      "A_1-b": { ...server, headers: { Authorization: "Bearer EXAMPLE", "X.Test": " !~", Empty: "" } },
      local: { type: "http", url: "http://[::1]:8080/mcp?room=1" },
    };
    const tools = ["Read", "WebSearch"];
    expect(parse({ mcpServers, tools })).toMatchObject({ ok: true, message: { mcpServers, tools } });
  });

  const expansions = ["${HOME}", "${HOME:-fallback}", "$"];
  it.each(expansions)("rejects %s in MCP URLs", (value) => {
    const url = server.url + "?room=" + value;
    expect(parse({ mcpServers: { room: { ...server, url } } })).toMatchObject({
      ok: false, error: expect.stringContaining("Remove $ from mcpServers.room.url"),
    });
  });

  it.each(expansions)("rejects %s in MCP header values", (value) => {
    const headers = { Accept: "application/json", Authorization: "Bearer " + value };
    expect(parse({ mcpServers: { room: { ...server, headers } } })).toMatchObject({
      ok: false, error: expect.stringContaining("Remove $ from mcpServers.room.headers.Authorization"),
    });
  });

  it("preserves empty selections", () => {
    expect(parse({ mcpServers: {}, tools: [] })).toMatchObject({
      ok: true, message: { mcpServers: {}, tools: [] },
    });
  });

  it("accepts 8 servers and 64-character names and rejects a ninth server", () => {
    const servers = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [String(i).repeat(64), server]));
    expect(parse({ mcpServers: servers }).ok).toBe(true);
    expect(parse({ mcpServers: { ...servers, ninth: server } })).toMatchObject({
      ok: false, error: expect.stringContaining("8 servers"),
    });
  });

  it("counts the entire compact JSON map in UTF-8 bytes, including headers and escaping", () => {
    const mcpServers = { room: { ...server, url: server.url + "/é", headers: { X: '"\\' } } };
    const headers = mcpServers.room.headers;
    headers.X += "a".repeat(16384 - Buffer.byteLength(JSON.stringify(mcpServers)));
    expect(parse({ mcpServers }).ok).toBe(true);
    headers.X += "a";
    expect(parse({ mcpServers })).toMatchObject({ ok: false, error: expect.stringContaining("16384") });
  });

  it.each([null, false, "x", 5, []])("rejects non-object maps and entries (%j)", (value) => {
    expect(parse({ mcpServers: value })).toMatchObject({ ok: false, error: expect.stringContaining("mcpServers") });
    expect(parse({ mcpServers: { room: value } })).toMatchObject({ ok: false, error: expect.stringContaining("mcpServers.room") });
    expect(parse({ mcpServers: { room: { ...server, headers: value } } })).toMatchObject({
      ok: false, error: expect.stringContaining("headers"),
    });
  });

  it.each(["", "a".repeat(65), "a.b", "a=b", "a b", "å", "a\n"])("rejects server name %j", (name) => {
    expect(parse({ mcpServers: { [name]: server } })).toMatchObject({ ok: false, error: expect.stringContaining("name") });
  });

  it.each([undefined, "https", "stdio", "sse", 1])("rejects transport %j", (type) => {
    expect(parse({ mcpServers: { room: { ...server, type } } })).toMatchObject({
      ok: false, error: expect.stringContaining("room.type"),
    });
  });

  it.each([
    undefined, null, 1, "", "/mcp", "ftp://host", "file:///tmp/x", "ws://host", "http://", "http:host",
    "https:///host", "https://host:99999", "http://a b", "http://host/\n", "https://host/\x7f",
  ])("rejects URL %j", (url) => {
    expect(parse({ mcpServers: { room: { ...server, url } } })).toMatchObject({
      ok: false, error: expect.stringContaining("room.url"),
    });
  });

  it.each(["\r", "\n", "\t", "\0", "\x1f", "\x7f", "é"])("rejects %j in header keys and values", (char) => {
    for (const headers of [{ ["X" + char]: "value" }, { X: "value" + char }]) {
      expect(parse({ mcpServers: { room: { ...server, headers } } })).toMatchObject({
        ok: false, error: expect.stringContaining("room.headers"),
      });
    }
  });

  it.each([{ "": "x" }, { "bad key": "x" }, { "X:": "x" }, { X: 1 }, { X: [] }, { X: null }, { X: {} }])(
    "rejects malformed headers %j", (headers) => {
      expect(parse({ mcpServers: { room: { ...server, headers } } })).toMatchObject({
        ok: false, error: expect.stringContaining("room.headers"),
      });
    }
  );

  it.each([{ tools: [] }, { mcpServers: { room: server } }])(
    "rejects unsupported provider options %j", (fields) => {
      expect(parse({ provider: "ollama", ...fields })).toMatchObject({
        ok: false, error: expect.stringContaining("Omit both fields"),
      });
    }
  );

  it.each([null, {}, false, "Read", [null], [42], ["Read", ""], [" "], ["Read,Write"], ["--help"], ["Read\n"]]
    .map(tools => ({ tools })))("rejects invalid tool selection $tools", ({ tools }) => {
    expect(parse({ tools })).toMatchObject({ ok: false, error: expect.stringContaining("tools") });
  });

  it("an extra top-level field is ignored", () => {
    const result = parse({ tool: "extra" });
    expect(result).toMatchObject({ ok: true, message: { prompt: "hi", requestId: "r1" } });
    expect(result).not.toHaveProperty("message.tool");
  });

  it("ignores extra image fields", () => {
    const image = { media_type: "image/png", data: "eA==" };
    const result = parse({ images: [{ ...image, extra: true }] });
    expect(result).toMatchObject({ ok: true, message: { images: [image] } });
    expect(result).not.toHaveProperty("message.images.0.extra");
  });

  it("rejects unknown server fields without echoing values", () => {
    const result = parse({ mcpServers: { room: { ...server, command: "private-value" } } });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("Unknown mcpServers.room field") });
    expect(JSON.stringify(result)).not.toContain("private-value");
  });
});
