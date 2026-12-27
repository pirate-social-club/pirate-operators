import { actionPrefix, memberAction, partBytes, partHeader } from "../../../../packages/community/member-actions.ts";

type Tab = { token: string; marker: string; until: number };

export async function postFromPage(service: string, path: string, init: RequestInit, send: typeof fetch,
  tab: Tab, current: () => Tab | undefined) {
  const target = actionPrefix + path.slice(5);
  const method = init.method ?? "GET";
  const headers = new Headers(init.headers);
  if (init.credentials === "include" || headers.has("authorization") ||
      (method !== "GET" && headers.get("x-csrf-token") !== tab.marker))
    throw new Error("Sign in again to continue.");
  headers.delete("x-csrf-token");
  headers.set("authorization", "Bearer " + tab.token);
  if (init.body instanceof Blob && !headers.has("content-type"))
    headers.set("content-type", init.body.type || "video/mp4");
  const route = memberAction(target, method, headers);
  if (!route || method === "OPTIONS" || !!route.limit !== (init.body != null) ||
      [...headers.keys()].some(k => k !== "accept" && !route.fields.includes(k)))
    throw new Error("This action is unavailable on this page.");
  const guard = window.pirateAddressGuard!;
  // Keep each request inside the shared listener's five-minute write
  // deadline. A continuation is acknowledged only by the entrance.
  const file = route.upload && init.body instanceof Blob && init.body.size > partBytes ? init.body : null;
  const transfer = file && crypto.randomUUID();
  let offset = 0, notice: HTMLElement | undefined;
  try {
    for (;;) {
      if (file) headers.set(partHeader, [transfer, offset, file.size].join(" "));
      const response = await guard((url, options) => {
        if (current() !== tab || tab.until <= Date.now()) throw new Error("Sign in again to continue.");
        return send(url, options);
      }, service + target, {
        method, headers, body: file ? file.slice(offset, offset + partBytes) : init.body, signal: init.signal, mode: "cors", credentials: "omit",
        cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
      });
      if (file && response.status === 204 && offset + partBytes < file.size) {
        notice?.remove();
        notice = undefined;
        offset += partBytes;
        continue;
      }
      // Only repeat a refusal issued before admission. The composer owns
      // reconciliation after any error with a possibly stored file.
      if (!route.upload || response.status !== 429 ||
          (await response.clone().json().catch(() => null) as { error?: string } | null)?.error !== "member_upload_busy") return response;
      if (!notice) {
        notice = document.createElement("div");
        notice.setAttribute("role", "status");
        notice.style.cssText = "position:fixed;inset:1rem 1rem auto;z-index:9999;padding:1rem;background:#202020;color:white";
        notice.textContent = "All available upload slots are in use. Waiting to send your file.";
        document.body.appendChild(notice);
      }
      await new Promise(resolve => setTimeout(resolve, 2000));
      init.signal?.throwIfAborted();
    }
  } catch {
    init.signal?.throwIfAborted();
    throw new TypeError("Community service unavailable");
  } finally { notice?.remove(); }
}
