import type {
  LiveSetupCreateResponse,
  LiveSetupReadResponse,
  LiveSetupView,
} from "../../../../packages/community/live.ts";

async function parse<T>(response: Response): Promise<T> {
  let body: { error?: unknown } | null = null;
  try {
    body = await response.json();
  } catch {
    throw new Error("live_service_unavailable");
  }
  if (!response.ok) {
    throw new Error(typeof body?.error === "string" ? body.error : "live_service_unavailable");
  }
  return body as T;
}

/** Same-origin authenticated live setup transport. */
export function liveClient(csrf: () => string, transport: typeof fetch = fetch) {
  const call = async <T>(path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (init.method && !["GET", "HEAD"].includes(init.method)) headers.set("x-csrf-token", csrf());
    return parse<T>(await transport(path, { ...init, headers, credentials: "same-origin" }));
  };
  return {
    async createSetup(input: { requestId: string; title: string }): Promise<LiveSetupView> {
      const reply = await call<LiveSetupCreateResponse>("/api/live/setup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      return reply.setup;
    },
    async readSetup(id: string): Promise<LiveSetupView> {
      const reply = await call<LiveSetupReadResponse>(`/api/live/setup/${id}`);
      return reply.setup;
    },
    async goLive(id: string): Promise<LiveSetupView> {
      const reply = await call<LiveSetupReadResponse>(`/api/live/setup/${id}/go-live`, { method: "POST" });
      return reply.setup;
    },
  };
}
