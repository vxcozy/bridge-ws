// Maximum prompt size: 512KB
const MAX_PROMPT_BYTES = 512 * 1024;
// Maximum system prompt size: 64KB
const MAX_SYSTEM_PROMPT_BYTES = 64 * 1024;
// Maximum images per message
const MAX_IMAGES = 4;
// Maximum single image size: 10MB base64
const MAX_IMAGE_BASE64_BYTES = 10 * 1024 * 1024;
// Allowed image MIME types
const ALLOWED_IMAGE_TYPES = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp",
]);
// Maximum projectId length
const MAX_PROJECT_ID_LENGTH = 128;
// Allowed projectId characters: alphanumeric, hyphens, underscores, dots
const PROJECT_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;
const MAX_MCP_BYTES = 16 * 1024;
const MAX_MCP_SERVERS = 8;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const PROMPT_FIELDS = [
  "type", "prompt", "requestId", "provider", "model", "systemPrompt",
  "projectId", "thinkingTokens", "images", "mcpServers", "tools",
] satisfies (keyof PromptMessage)[];

// --- Client → Agent messages ---

export interface PromptImage {
  media_type: string;
  data: string; // base64-encoded
}

export interface HttpMcpServer {
  type: "http";
  url: string;
  headers?: Record<string, string>;
}

export interface PromptMessage {
  type: "prompt";
  prompt: string;
  model?: string;
  systemPrompt?: string;
  projectId?: string;
  requestId: string;
  provider?: "claude" | "codex" | "ollama";
  thinkingTokens?: number;
  images?: PromptImage[];
  mcpServers?: Record<string, HttpMcpServer>;
  tools?: string[];
}

export interface CancelMessage {
  type: "cancel";
  requestId: string; // v2: required — must target a specific request
}

export type ClientMessage = PromptMessage | CancelMessage;

// --- Agent → Client messages ---

export interface ConnectedMessage {
  type: "connected";
  version: string;
  agent: string;
}

export interface ChunkMessage {
  type: "chunk";
  content: string;
  requestId: string;
  thinking?: boolean;
}

export interface CompleteMessage {
  type: "complete";
  requestId: string;
}

export interface ErrorMessage {
  type: "error";
  message: string;
  requestId?: string;
}

export type AgentMessage =
  | ConnectedMessage
  | ChunkMessage
  | CompleteMessage
  | ErrorMessage;

// --- Parsing & validation ---

export type ParseResult =
  | { ok: true; message: ClientMessage }
  | { ok: false; error: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unknownField(obj: Record<string, unknown>, allowed: string[], scope: string): string | undefined {
  const key = Object.keys(obj).find(key => !allowed.includes(key));
  if (key !== undefined) return `Unknown ${scope} field. Remove ${JSON.stringify(key.slice(0, 64))}.`;
}

function isHttpUrl(value: unknown): boolean {
  // URL.canParse alone accepts shorthand like "http:host" and strips newlines.
  return typeof value === "string" && /^https?:\/\/[^/?#]/i.test(value) &&
    !/[\x00-\x20\x7f\\]/.test(value) && URL.canParse(value);
}

function isToolList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(name =>
    typeof name === "string" && /^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(name)
  );
}

function validateMcpServers(servers: unknown): string | undefined {
  if (!isObject(servers)) return "Provide mcpServers as an object keyed by server name.";
  if (Object.keys(servers).length > MAX_MCP_SERVERS) {
    return `Reduce mcpServers to at most ${MAX_MCP_SERVERS} servers.`;
  }

  for (const [name, server] of Object.entries(servers)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
      return "Use 1–64 letters (A-Z, a-z), digits, underscores or hyphens for each mcpServers name.";
    }
    const path = `mcpServers.${name}`;
    if (!isObject(server)) return `Provide ${path} as an object with type and url.`;
    const extra = unknownField(server, ["type", "url", "headers"], path);
    if (extra) return extra;
    if (server.type !== "http") return `Set ${path}.type to "http".`;
    if (!isHttpUrl(server.url)) {
      return `Set ${path}.url to an absolute http:// or https:// URL.`;
    }
    if (server.headers === undefined) continue;
    if (!isObject(server.headers)) return `Provide ${path}.headers as an object of strings.`;
    for (const [key, value] of Object.entries(server.headers)) {
      if (!HEADER_NAME.test(key) || typeof value !== "string" || !PRINTABLE_ASCII.test(value)) {
        return `Use valid HTTP header names and printable ASCII string values in ${path}.headers.`;
      }
    }
  }
  // Check the shape first so deeply nested input cannot overflow JSON.stringify.
  if (Buffer.byteLength(JSON.stringify(servers)) > MAX_MCP_BYTES) {
    return `Reduce mcpServers to at most ${MAX_MCP_BYTES} bytes of JSON.`;
  }
}

export function parseClientMessage(raw: string): ParseResult {
  let data: unknown;

  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, error: "Invalid JSON" };
  }

  if (!isObject(data)) {
    return { ok: false, error: "Message must be a JSON object" };
  }

  const obj = data;
  const type = obj["type"];

  if (typeof type !== "string") {
    return { ok: false, error: "Missing or invalid 'type' field" };
  }

  switch (type) {
    case "prompt": {
      const extra = unknownField(obj, PROMPT_FIELDS, "prompt");
      if (extra) return { ok: false, error: extra };

      const prompt = obj["prompt"];
      if (typeof prompt !== "string" || prompt.length === 0) {
        return { ok: false, error: "Missing or empty 'prompt' field" };
      }

      if (new TextEncoder().encode(prompt).byteLength > MAX_PROMPT_BYTES) {
        return { ok: false, error: `Prompt exceeds maximum size of ${MAX_PROMPT_BYTES} bytes` };
      }

      const requestId = obj["requestId"];
      if (typeof requestId !== "string" || requestId.length === 0) {
        return { ok: false, error: "Missing or empty 'requestId' field" };
      }

      const model = obj["model"];
      const systemPrompt = obj["systemPrompt"];
      const projectId = obj["projectId"];
      const provider = obj["provider"];
      const thinkingTokens = obj["thinkingTokens"];
      const { mcpServers, tools } = obj;
      if (mcpServers !== undefined) {
        const error = validateMcpServers(mcpServers);
        if (error) return { ok: false, error };
      }
      if (tools !== undefined && !isToolList(tools)) {
        return { ok: false, error: "Provide tools as an array of individual built-in names or an empty array." };
      }
      if (provider === "ollama" && (tools !== undefined || mcpServers !== undefined)) {
        return { ok: false, error: "Ollama does not support mcpServers or tools. Omit both fields or use a CLI provider." };
      }

      if (typeof systemPrompt === "string" && new TextEncoder().encode(systemPrompt).byteLength > MAX_SYSTEM_PROMPT_BYTES) {
        return { ok: false, error: `System prompt exceeds maximum size of ${MAX_SYSTEM_PROMPT_BYTES} bytes` };
      }

      if (typeof projectId === "string") {
        if (projectId.length > MAX_PROJECT_ID_LENGTH) {
          return { ok: false, error: `projectId exceeds maximum length of ${MAX_PROJECT_ID_LENGTH}` };
        }
        if (!PROJECT_ID_PATTERN.test(projectId)) {
          return { ok: false, error: "projectId contains invalid characters (allowed: alphanumeric, hyphens, underscores, dots)" };
        }
      }

      if (typeof provider === "string" && provider !== "claude" && provider !== "codex" && provider !== "ollama") {
        return { ok: false, error: `Unknown provider: "${provider}" (supported: claude, codex, ollama)` };
      }

      // Parse images (optional array of { media_type, data })
      let parsedImages: PromptImage[] | undefined;
      const rawImages = obj["images"];
      if (Array.isArray(rawImages) && rawImages.length > 0) {
        if (rawImages.length > MAX_IMAGES) {
          return { ok: false, error: `Too many images (max ${MAX_IMAGES})` };
        }
        parsedImages = [];
        for (const img of rawImages) {
          if (typeof img !== "object" || img === null) {
            return { ok: false, error: "Each image must be an object with media_type and data" };
          }
          const imgObj = img as Record<string, unknown>;
          const extra = unknownField(imgObj, ["media_type", "data"], "image");
          if (extra) return { ok: false, error: extra };
          if (typeof imgObj["media_type"] !== "string" || typeof imgObj["data"] !== "string") {
            return { ok: false, error: "Each image must have string media_type and data fields" };
          }
          if (!ALLOWED_IMAGE_TYPES.has(imgObj["media_type"])) {
            return { ok: false, error: `Unsupported image type: ${String(imgObj["media_type"]).slice(0, 50)} (allowed: png, jpeg, gif, webp)` };
          }
          if (imgObj["data"].length > MAX_IMAGE_BASE64_BYTES) {
            return { ok: false, error: `Image exceeds maximum size of ${MAX_IMAGE_BASE64_BYTES} bytes` };
          }
          parsedImages.push({ media_type: imgObj["media_type"], data: imgObj["data"] });
        }
      }

      return {
        ok: true,
        message: {
          type: "prompt",
          prompt,
          model: typeof model === "string" ? model : undefined,
          systemPrompt: typeof systemPrompt === "string" ? systemPrompt : undefined,
          projectId: typeof projectId === "string" ? projectId : undefined,
          requestId,
          provider: provider === "codex" ? "codex" : provider === "ollama" ? "ollama" : "claude",
          thinkingTokens: typeof thinkingTokens === "number" && thinkingTokens >= 0 ? thinkingTokens : undefined,
          images: parsedImages,
          mcpServers: mcpServers as PromptMessage["mcpServers"],
          tools,
        },
      };
    }

    case "cancel": {
      const extra = unknownField(obj, ["type", "requestId"], "cancel");
      if (extra) return { ok: false, error: extra };
      const requestId = obj["requestId"];
      if (typeof requestId !== "string" || requestId.length === 0) {
        return { ok: false, error: "Missing or empty 'requestId' field in cancel message" };
      }
      return {
        ok: true,
        message: { type: "cancel", requestId },
      };
    }

    default:
      return { ok: false, error: `Unknown message type: ${String(type).slice(0, 50)}` };
  }
}

// --- Serialization ---

export function serializeMessage(message: AgentMessage): string {
  return JSON.stringify(message);
}
