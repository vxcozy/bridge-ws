# Reference

> **Complete technical reference for bridge-ws.**
>
> This document lists every CLI flag, environment variable, wire protocol message, and HTTP endpoint.

---

## CLI

```
bridge-ws [options]
```

### Options

| Flag | Default | Description |
|------|---------|-------------|
| `-p, --port <port>` | `9999` | WebSocket server port (1–65535) |
| `-H, --host <host>` | `localhost` | WebSocket server bind address |
| `-c, --claude-path <path>` | `claude` | Path to the Claude CLI binary |
| `--codex-path <path>` | `codex` | Path to the Codex CLI binary |
| `--ollama-url <url>` | `http://localhost:11434` | Base URL of the Ollama HTTP API |
| `-t, --timeout <seconds>` | `300` | Limit each request to 1–3600 whole seconds. Use `--timeout 0` to disable the bridge timeout. You can still cancel a request. |
| `--log-level <level>` | `info` | Log verbosity: `debug`, `info`, `warn`, `error`, `silent` |
| `--origins <origins>` | _(any)_ | Comma-separated allowlist of permitted origins |
| `--max-turns <n>` | _(unlimited)_ | Max agentic turns per Claude request |
| `--tools <tools>` | _(all tools)_ | Comma-separated allowlist of Claude built-ins. Requests can only narrow it. |
| `--version` | — | Print version and exit |
| `--help` | — | Print help and exit |

### Environment variables

| Variable | Description |
|----------|-------------|
| `BRIDGE_WS_API_KEY` | When set, clients must supply this value as a Bearer token in the `Authorization` header on connect |

---

## Wire protocol

All messages are JSON objects sent as UTF-8 text frames over a WebSocket connection.

### Connection lifecycle

1. Client opens a WebSocket connection to `ws://<host>:<port>`.
2. Server sends a `connected` message immediately on successful connection.
3. Client sends `prompt` messages; server responds with `chunk` and `complete` messages.
4. Either party may close the connection at any time.

---

### Client → Server messages

#### `prompt`

Send a prompt to the AI agent.

```json
{
  "type": "prompt",
  "prompt": "Your question or task here",
  "requestId": "unique-id-for-this-request",
  "provider": "claude",
  "projectId": "my-project",
  "tools": [],
  "mcpServers": {
    "room": {
      "type": "http",
      "url": "https://host.example/mcp",
      "headers": { "Authorization": "Bearer <short-lived-room-token>" }
    }
  },
  "model": "claude-opus-4-6",
  "systemPrompt": "You are a helpful assistant.",
  "thinkingTokens": 1024,
  "images": [
    { "media_type": "image/png", "data": "<base64>" }
  ]
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `type` | `"prompt"` | yes | Message type |
| `prompt` | string | yes | The prompt text. Maximum 512 KB. |
| `requestId` | string | yes | Unique identifier for this request. Must not match any active request on this connection. |
| `provider` | `"claude"` \| `"codex"` \| `"ollama"` | no | Which AI agent to use. Defaults to `"claude"`. Unknown values are rejected. |
| `projectId` | string | no | Scopes the request to a subdirectory. Alphanumeric, hyphens, underscores, dots only. Max 128 chars. |
| `model` | string | no | Model identifier passed to the CLI. Behaviour depends on the provider. |
| `systemPrompt` | string | no | System prompt override. Maximum 64 KB. |
| `thinkingTokens` | integer | no | Extended thinking token budget (Claude only, non-negative). |
| `mcpServers` | object | no | Up to 8 named HTTP MCP servers for this turn. Maximum 16,384 bytes of compact UTF-8 JSON for the entire map. |
| `tools` | string[] | no | Built-in tool selection for this turn. Use one name per element, e.g. `["Read", "Grep"]`. See provider limits below. |
| `images` | array | no | Up to 4 images. Each: `{ "media_type": string, "data": string }`. Supported types: `image/png`, `image/jpeg`, `image/gif`, `image/webp`. Max 10 MB per image. |

##### Request tools

Each `mcpServers` key must match `[A-Za-z0-9_-]{1,64}`. Each value requires `type: "http"` and an absolute `http://` or `https://` string in `url`. Optional `headers` maps HTTP header names to printable ASCII strings (space through `~`). Header names must be ASCII HTTP tokens. The bridge rejects unknown fields in each server entry and ignores extra fields on prompts, images and cancellations. Built-in names must match `[A-Za-z0-9_][A-Za-z0-9_-]*`.

The bridge rejects `$` in server URLs and header values to prevent the CLI from expanding environment variables.

Send both fields again on each turn that needs them, including continuations. The bridge authorizes tools on the supplied servers to run without an interactive prompt. Only accept trusted clients and endpoints.

Each supplied MCP tool call can wait up to 24 hours for approval and execution, even if the server sends no progress updates. In `--print` mode, the bridge sets both `MCP_TOOL_TIMEOUT` and `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT` to `86400000` milliseconds when `mcpServers` is present.

The bridge's 300-second default still limits the whole turn. Start the bridge with `--timeout 0` for longer waits.

For Claude, the bridge uses only names present in both the operator's `--tools` allowlist and the request's `tools` list. If only one list is supplied, the bridge uses it unchanged. If neither is supplied, the CLI uses its defaults.

| Provider | `mcpServers` | `tools` |
|----------|--------------|---------|
| Claude | `--mcp-config '{"mcpServers":{…}}' --strict-mcp-config` selects only the supplied servers. `{}` selects none. `--allowedTools` grants `mcp__<name>__*` for each supplied server. | `[]` or an empty intersection passes `--tools "" --strict-mcp-config`, disabling built-ins and the guest's own MCP servers. |
| Codex | Each server uses `-c mcp_servers.<name>.url=…`, optional `http_headers` (a TOML inline table including any Authorization header) and `default_tools_approval_mode="approve"`. The bridge starts with `-c mcp_servers={}`. | `[]` requests the restrictions below. Named lists return an error. |
| Ollama | Unsupported. Omit this field. | Unsupported. Omit this field. |

**Codex limits.** With either field, `exec` and `exec resume` use `--ignore-user-config --strict-config`. The CLI still handles its own login. With `tools: []`, the bridge disables shell execution, image viewing, web search, apps, plugins and goals. It skips project instructions, selects a minimal read-only filesystem profile without workspace grants and sets `approval_policy="never"` to prevent escalation.

Codex 0.178.0 still offers `apply_patch` (the read-only profile refuses writes), MCP resource tools, `request_user_input_async`, agent tools and `sleep`. **It cannot guarantee zero built-ins or zero local file access.** Use external isolation if guest files must be inaccessible.

Both CLIs receive MCP headers in process arguments. Other processes with permission to inspect arguments may see them. Use scoped, short-lived credentials. See [the request example](howto.md#use-http-mcp-tools-for-one-request).

#### `cancel`

Cancel an in-flight request.

```json
{
  "type": "cancel",
  "requestId": "unique-id-to-cancel"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `type` | `"cancel"` | yes | Message type |
| `requestId` | string | yes | The `requestId` of the request to cancel. Must be non-empty. |

---

### Server → Client messages

#### `connected`

Sent immediately after a successful connection.

```json
{
  "type": "connected",
  "version": "2.1",
  "agent": "bridge-ws"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `type` | `"connected"` | Message type |
| `version` | string | Protocol version. Version `2.1` adds per-request `tools` and `mcpServers`. |
| `agent` | string | Server agent name |

#### `chunk`

A partial response fragment from the AI agent, streamed as it is produced.

```json
{
  "type": "chunk",
  "content": "partial response text",
  "requestId": "unique-id-for-this-request",
  "thinking": true
}
```

| Field | Type | Description |
|-------|------|-------------|
| `type` | `"chunk"` | Message type |
| `content` | string | A fragment of the AI response |
| `requestId` | string | Matches the `requestId` from the originating `prompt` message |
| `thinking` | boolean | Present and `true` when this chunk is extended thinking output (Claude only) |

#### `complete`

Sent once when a request finishes successfully. No more `chunk` messages will follow for this `requestId`.

```json
{
  "type": "complete",
  "requestId": "unique-id-for-this-request"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `type` | `"complete"` | Message type |
| `requestId` | string | Matches the `requestId` from the originating `prompt` message |

#### `error`

Sent when a request fails, is cancelled, or when a protocol violation occurs.

```json
{
  "type": "error",
  "message": "Human-readable description of the error",
  "requestId": "unique-id-for-this-request"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `type` | `"error"` | Message type |
| `message` | string | Error description |
| `requestId` | string or absent | Present when the error relates to a specific request. Absent for connection-level errors (e.g. invalid JSON, unknown message type). |

---

### Validation errors

The following conditions result in an `error` message (no `requestId` unless stated):

| Condition | Error message |
|-----------|---------------|
| Invalid JSON | `"Invalid JSON"` |
| Message is not a JSON object | `"Message must be a JSON object"` |
| Missing `type` field | `"Missing or invalid 'type' field"` |
| Unknown `type` value | `"Unknown message type: <value>"` |
| `prompt` missing or empty | `"Missing or empty 'prompt' field"` |
| `prompt` exceeds 512 KB | `"Prompt exceeds maximum size of ..."` |
| `requestId` missing or empty | `"Missing or empty 'requestId' field"` |
| Duplicate `requestId` (active) | `"Request <id> is already in progress"` (with `requestId`) |
| Unknown `provider` value | `"Unknown provider: \"<value>\" (supported: claude, codex, ollama)"` |
| `projectId` invalid chars | `"projectId contains invalid characters ..."` |
| `projectId` exceeds 128 chars | `"projectId exceeds maximum length of 128"` |
| `systemPrompt` exceeds 64 KB | `"System prompt exceeds maximum size of ..."` |
| Too many images | `"Too many images (max 4)"` |
| Unsupported image type | `"Unsupported image type: <value>"` |
| Image exceeds 10 MB | `"Image exceeds maximum size of ..."` |
| `cancel` missing `requestId` | `"Missing or empty 'requestId' field in cancel message"` |
| `cancel` unknown `requestId` | `"No active request with id: <id>"` (with `requestId`) |
| Request cancelled | `"Request cancelled"` (with `requestId`) |

---

### Connection close codes

| Code | Condition |
|------|-----------|
| `4001` | API key authentication failed |
| `4003` | Origin not in the allowed origins list |
| Normal close codes (1000, 1001, etc.) | Clean shutdown by either party |

---

## HTTP endpoints

The same port serves both WebSocket connections and HTTP health checks.

### `GET /healthz`

Returns server health status.

**Response** — `200 OK`, `Content-Type: application/json`:

```json
{
  "status": "ok",
  "connections": 3
}
```

| Field | Type | Description |
|-------|------|-------------|
| `status` | `"ok"` | Always `"ok"` when the server is running |
| `connections` | integer | Number of currently active WebSocket connections |

Any other path returns `404`.

---

## Library API

### `AgentWebSocketServer`

```ts
import { AgentWebSocketServer } from "bridge-ws";
```

#### Constructor options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `port` | number | — | **Required.** Listen port. |
| `host` | string | — | **Required.** Bind address. |
| `logger` | Logger | — | **Required.** Pino-compatible logger instance. |
| `claudePath` | string | `"claude"` | Path to the Claude CLI binary. |
| `codexPath` | string | `"codex"` | Path to the Codex CLI binary. |
| `ollamaUrl` | string | `"http://localhost:11434"` | Base URL of the Ollama HTTP API. |
| `timeoutMs` | number | `300000` | Per-request timeout in milliseconds. Set to `0` to disable it. |
| `allowedOrigins` | string[] | _(any)_ | Origin allowlist. |
| `maxPayload` | number | `52428800` | Maximum incoming WebSocket message size in bytes (50 MB). |
| `apiKey` | string | _(none)_ | Required Bearer token for connecting clients. |
| `maxTurns` | number | _(unlimited)_ | Max Claude agentic turns per request. |
| `tools` | string | _(all)_ | Comma-separated allowlist of Claude built-ins. Requests can only narrow it. |
| `agentName` | string | `"bridge-ws"` | Value sent in the `connected` message `agent` field. |
| `sessionDir` | string | _(cwd)_ | Base directory for per-project sessions. |
| `claudeRunnerFactory` | function | _(default)_ | Override Claude runner creation. Signature: `(logger: Logger) => Runner`. |
| `codexRunnerFactory` | function | _(default)_ | Override Codex runner creation. Same signature. |
| `ollamaRunnerFactory` | function | _(default)_ | Override Ollama runner creation. Same signature. |

#### Methods

| Method | Description |
|--------|-------------|
| `start(): Promise<void>` | Start the HTTP and WebSocket server. Rejects if the port is in use. |
| `stop(): void` | Gracefully stop the server, kill all active runners, close all connections. |

---

## Heartbeat

The server sends a WebSocket `ping` frame to every connected client every **30 seconds**. Clients that do not respond with a `pong` are terminated on the next heartbeat cycle.

Standard WebSocket clients (browsers, the `ws` npm package) handle ping/pong automatically.

---

**Next:** See [Explanation](explanation.md) for the reasoning behind these design choices.
