import type { CommunityOwner } from "./community-contracts.ts";
import {
  readCsrfRefusal,
  recheckSessionOn401,
  recoverSessionCsrf,
} from "../live/session-recheck.ts";
export class CommunityPortError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
export function communityHttp(
  owner: CommunityOwner,
  transport: typeof fetch = fetch,
  onForbidden?: () => void,
) {
  return async <T>(
    path: string,
    init: RequestInit = {},
    signal?: AbortSignal,
  ): Promise<T> => {
    owner.assert();
    if (
      !path.startsWith("/api/") ||
      path.startsWith("//") ||
      /[\\\r\n]/.test(path)
    )
      throw new Error("Invalid community service path");
    const isWrite = Boolean(init.method && !["GET", "HEAD"].includes(init.method));
    const dispatch = (token?: string) => {
      const headers = new Headers(init.headers);
      headers.set("accept", "application/json");
      if (isWrite && token) headers.set("x-csrf-token", token);
      const signals = [
        owner.signal,
        AbortSignal.timeout(init.method === "PUT" ? 120000 : 30000),
        ...(signal ? [signal] : []),
      ];
      return transport(path, {
        ...init,
        headers,
        credentials: "same-origin",
        cache: "no-store",
        signal: AbortSignal.any(signals),
      });
    };
    const sentCsrf = isWrite ? owner.current.session.csrf : undefined;
    let response = await dispatch(sentCsrf);
    let parsed403 = false;
    let refusedBody: Record<string, unknown> | null = null;
    if (isWrite && sentCsrf && response.status === 403) {
      const refused = await readCsrfRefusal(response);
      if (refused.csrfRequired) {
        const recovered = await recoverSessionCsrf(sentCsrf);
        if (recovered.kind === "same-account" && owner.active()) {
          response = await dispatch(recovered.csrf);
          if (response.status === 403) {
            const again = await readCsrfRefusal(response);
            if (again.csrfRequired) {
              throw new CommunityPortError(403, "csrf_required");
            }
            parsed403 = true;
            refusedBody = again.body;
            onForbidden?.();
          }
        } else {
          throw new CommunityPortError(403, "csrf_required");
        }
      } else {
        parsed403 = true;
        refusedBody = refused.body;
        onForbidden?.();
      }
    }
    if (response.status === 401) void recheckSessionOn401();
    const body = (parsed403
      ? refusedBody
      : ((await response.json()) as { error?: unknown } | null)) as {
      error?: unknown;
    } | null;
    if (!response.ok)
      throw new CommunityPortError(
        response.status,
        typeof body?.error === "string"
          ? body.error
          : "community_service_unavailable",
      );
    // A late reply is returned for durable reconciliation. The operation owner
    // must persist it, then fence notifications and every subsequent command.
    return body as T;
  };
}
export type CommunityHttp = ReturnType<typeof communityHttp>;
export const jsonWrite = (body: unknown, extra?: HeadersInit): RequestInit => ({
  method: "POST",
  headers: {
    "content-type": "application/json",
    ...Object.fromEntries(new Headers(extra)),
  },
  body: JSON.stringify(body),
});
