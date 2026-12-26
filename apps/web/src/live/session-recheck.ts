// Shared 401 session recheck and 403 csrf_required recovery hooks registered by
// live entry; no-ops in isolated tests/stories.
import { liveStatusLocale, type LocaleCode } from "../live-status-locale.ts";

let sessionRecheck: (() => Promise<void>) | null = null;
let rechecking: Promise<void> | null = null;

export type CsrfRecoveryResult =
  | { readonly kind: "same-account"; readonly csrf: string }
  | { readonly kind: "other-account" }
  | { readonly kind: "signed-out" }
  | { readonly kind: "unavailable" };

let csrfRecovery: ((staleCsrf: string) => Promise<CsrfRecoveryResult>) | null = null;
let csrfRecovering: { stale: string; run: Promise<CsrfRecoveryResult> } | null = null;

export function setSessionRecheck(check: (() => Promise<void>) | null) {
  sessionRecheck = check;
  if (!check) rechecking = null;
}

export function recheckSessionOn401(): Promise<void> {
  if (!sessionRecheck) return Promise.resolve();
  if (rechecking) return rechecking;
  const run = Promise.resolve().then(() => sessionRecheck?.()).catch(() => {}).finally(() => {
    if (rechecking === run) rechecking = null;
  });
  return (rechecking = run);
}

export function setCsrfRecovery(
  recover: ((staleCsrf: string) => Promise<CsrfRecoveryResult>) | null,
) {
  csrfRecovery = recover;
  if (!recover) csrfRecovering = null;
}

export function recoverSessionCsrf(staleCsrf: string): Promise<CsrfRecoveryResult> {
  if (!csrfRecovery || !staleCsrf) return Promise.resolve({ kind: "unavailable" });
  if (csrfRecovering && csrfRecovering.stale === staleCsrf) return csrfRecovering.run;
  const run = Promise.resolve()
    .then(() => csrfRecovery?.(staleCsrf) ?? ({ kind: "unavailable" } as const))
    .catch((): CsrfRecoveryResult => ({ kind: "unavailable" }))
    .finally(() => {
      if (csrfRecovering?.run === run) csrfRecovering = null;
    });
  csrfRecovering = { stale: staleCsrf, run };
  return run;
}

/** Reads a 403 JSON body without awaiting non-JSON or stalled intermediary streams.
 * Returns csrfRequired=true only when the server explicitly refused before doing anything. */
export async function readCsrfRefusal(
  response: Response,
): Promise<{ readonly csrfRequired: boolean; readonly body: Record<string, unknown> | null }> {
  if (response.status !== 403) return { csrfRequired: false, body: null };
  const type = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!type.includes("application/json") && !type.includes("+json")) {
    return { csrfRequired: false, body: null };
  }
  const raw = await response.json().catch(() => null);
  const body =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  return { csrfRequired: body?.error === "csrf_required", body };
}

export function csrfRefusalMessage(
  kind: Exclude<CsrfRecoveryResult["kind"], "same-account">,
  locale: LocaleCode = liveStatusLocale(),
): string {
  if (locale === "ar") {
    if (kind === "other-account") return "تم تسجيل الدخول بحساب آخر.";
    if (kind === "signed-out") return "تم تسجيل خروجك. سجّل الدخول للمتابعة.";
    return "تغيّرت الجلسة. أعد تحميل الصفحة للمتابعة.";
  }
  if (kind === "other-account") return "Another account is signed in.";
  if (kind === "signed-out") return "You were signed out. Sign in to continue.";
  return "This changed. Reload to continue.";
}
