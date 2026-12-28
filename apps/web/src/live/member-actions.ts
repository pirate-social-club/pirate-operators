import { showUploadWait } from "../media/upload-wait.ts";
import {
  actionPrefix, memberAction, partBytes, partHeader, restartHeader, temporaryUploadStatus,
} from "../../../../packages/community/member-actions.ts";

type Tab = { token: string; marker: string; until: number };

export async function postFromPage(service: string, path: string, init: RequestInit, send: typeof fetch,
  tab: Tab, current: () => Tab | undefined) {
  const target = actionPrefix + path.slice(5);
  const method = init.method ?? "GET";
  const headers = new Headers(init.headers);
  if (init.credentials === "include" || headers.has("authorization") ||
      ((method !== "GET" || headers.has("x-csrf-token")) && headers.get("x-csrf-token") !== tab.marker))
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
  const file = path === "/api/profile/owner" && typeof init.body === "string" ? new Blob([init.body]) :
    route.upload && init.body instanceof Blob ? init.body : null;
  const transfer = file && crypto.randomUUID();
  let offset = 0, furthest = 0, pause = 500, deadline = 0, hide: (() => void) | undefined;
  const active = () => current() === tab && tab.until > Date.now();
  try {
    for (;;) {
      if (!active()) throw new Error("Sign in again to continue.");
      if (file) headers.set(partHeader, [transfer, offset, file.size].join(" "));
      const response = await guard((url, options) => {
        if (!active()) throw new Error("Sign in again to continue.");
        return send(url, options);
      }, service + target, {
        method, headers, body: file ? file.slice(offset, offset + partBytes) : init.body,
        signal: init.signal, mode: "cors", credentials: "omit", cache: "no-store",
        redirect: "error", referrerPolicy: "no-referrer",
      }).then(async reply => {
        // Fetch resolves on headers. Keep the transfer and offset until the
        // entire bounded reply is available to the caller, even on replay.
        // Chrome can expose an empty stream even for a 204 acknowledgement.
        if (!file || !reply.body || [204, 205, 304].includes(reply.status)) return reply;
        return new Response(await reply.arrayBuffer(), reply);
      }).catch(() => null);
      init.signal?.throwIfAborted();
      if (file && response?.status === 204 && offset + partBytes < file.size) {
        hide?.();
        hide = undefined;
        offset += partBytes;
        if (offset > furthest) {
          furthest = offset;
          pause = 500;
          deadline = 0;
        }
        continue;
      }
      // Only repeat an identified part. Never retry a reservation or seal.
      if (!file || !active() || (response && !temporaryUploadStatus(response.status))) {
        if (response) return response;
        throw new Error();
      }
      // Only the application losing its PUT requires a fresh stream. A
      // lost reply or a temporary owner-check failure keeps the same part.
      if (response?.headers.get(restartHeader) === "1") offset = 0;
      deadline ||= Date.now() + 90000;
      if (Date.now() + pause >= deadline) {
        if (response) return response;
        throw new Error();
      }
      hide ??= showUploadWait();
      await new Promise<void>((resolve, reject) => {
        const stop = () => { clearTimeout(timer); reject(init.signal?.reason); };
        const timer = setTimeout(() => {
          init.signal?.removeEventListener("abort", stop);
          resolve();
        }, pause);
        init.signal?.addEventListener("abort", stop, { once: true });
      });
      pause = Math.min(10000, pause * 2);
    }
  } catch {
    init.signal?.throwIfAborted();
    throw new TypeError("Community service unavailable");
  } finally { hide?.(); }
}
