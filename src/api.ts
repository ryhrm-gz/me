export const MEMORY_TYPES = ["fact", "event", "instruction", "task"] as const;
export const MEMORY_STATUSES = ["active", "pending", "superseded", "deleted"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export type Memory = {
  id: string;
  type: MemoryType;
  topic_key: string | null;
  summary: string;
  content: string;
  event_at: string | null;
  status: MemoryStatus;
  pinned: boolean;
  source: string;
  superseded_by: string | null;
  search_queries: string[];
  created_at: string;
  updated_at: string;
};

export type JsonSchema = {
  type?: string;
  enum?: string[];
  default?: unknown;
  description?: string;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  maxLength?: number;
  properties?: Record<string, JsonSchema>;
  required?: string[];
};

export type ToolInfo = { name: string; description: string; write: boolean; destructive: boolean; input: JsonSchema | null };
export type ToolResult = { content: { type: string; text: string }[]; isError?: boolean };

export type Grant = { id: string; clientId: string; clientName: string | null; scope: string[]; createdAt: number };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string; message?: string };
  if (!res.ok) throw new ApiError(res.status, json.message ?? json.error ?? `HTTP ${res.status}`);
  return json;
}

export const api = {
  me: () => request<{ userId: string }>("GET", "/me"),
  list: (q: { type?: string; status?: string; cursor?: string | null; limit?: number }) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== null && v !== "") params.set(k, String(v));
    return request<{ items: Memory[]; cursor: string | null }>("GET", `/memories?${params}`);
  },
  get: (id: string) => request<{ memory: Memory; history: Memory[] }>("GET", `/memories/${encodeURIComponent(id)}`),
  update: (id: string, patch: Partial<Pick<Memory, "summary" | "content" | "topic_key" | "search_queries" | "event_at" | "pinned">>) =>
    request<{ memory: Memory }>("PATCH", `/memories/${encodeURIComponent(id)}`, patch),
  approve: (id: string) => request("POST", `/memories/${encodeURIComponent(id)}/approve`),
  reject: (id: string) => request("POST", `/memories/${encodeURIComponent(id)}/reject`),
  remove: (id: string) => request("DELETE", `/memories/${encodeURIComponent(id)}`),
  profile: () => request<{ markdown: string }>("GET", "/profile"),
  reindex: () => request<{ count: number }>("POST", "/reindex"),
  tools: () => request<{ items: ToolInfo[] }>("GET", "/tools"),
  runTool: (name: string, args: Record<string, unknown>) =>
    request<ToolResult>("POST", `/tools/${encodeURIComponent(name)}`, { arguments: args }),
  grants: () => request<{ items: Grant[] }>("GET", "/grants"),
  revokeGrant: (id: string) => request("DELETE", `/grants/${encodeURIComponent(id)}`),
};
