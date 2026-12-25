// Shared wording and session flag when the owner has restricted this account.
import { createSignal } from "solid-js";
import { liveStatusLocale, type LocaleCode } from "../live-status-locale.ts";

const sentence = {
  en: "Your account is restricted. You can still watch and claim prizes.",
  ar: "حسابك مقيّد. لا يزال بإمكانك المشاهدة والمطالبة بالجوائز.",
} as const;
const failedVideo = {
  en: "Your video couldn’t be posted. Your account was restricted at the time.",
  ar: "تعذّر نشر الفيديو. كان حسابك مقيّدًا في ذلك الوقت.",
} as const;
export const accountRestrictedSentence = (locale: LocaleCode = liveStatusLocale()) => sentence[locale];
export const restrictedVideoFailedText = (locale: LocaleCode = liveStatusLocale()) => failedVideo[locale];
export const blockedAccountsHeading = (locale: LocaleCode = liveStatusLocale()) =>
  locale === "ar" ? "الحسابات المحظورة" : "Blocked accounts";
export const blockedAccountsFailedText = (locale: LocaleCode = liveStatusLocale()) =>
  locale === "ar" ? "تعذّر تحميل الحسابات المحظورة." : "Couldn’t load blocked accounts.";
const [restricted, setRestricted] = createSignal(false, { ownedWrite: true });
const [checking, setChecking] = createSignal(false, { ownedWrite: true });
let sessionCheck: (() => Promise<boolean>) | null = null, inFlight: Promise<boolean> | null = null;
export const isAccountRestricted = () => restricted();
export const isCheckingAccountRestricted = () => checking();
export const setAccountRestricted = (value: boolean) => { setRestricted(value); };
export const setRestrictedSessionCheck = (check: (() => Promise<boolean>) | null) => {
  sessionCheck = check;
  if (!check) { inFlight = null; setChecking(false); }
};
/** Reads `/api/session` once on a 403 refusal to tell restriction from sign-out. */
export function checkAccountRestricted(fetcher: typeof fetch = fetch): Promise<boolean> {
  if (restricted()) return Promise.resolve(true);
  if (inFlight) return inFlight;
  setChecking(true);
  let pending: Promise<boolean>;
  try {
    pending = sessionCheck ? sessionCheck() : fetcher("/api/session", { credentials: "same-origin", cache: "no-store", headers: { accept: "application/json" } })
      .then((r) => (r.ok ? (r.json() as Promise<{ blocked?: unknown }>) : null))
      .then((body) => { const blocked = body?.blocked === true; if (blocked) setRestricted(true); return blocked; });
  } catch { setChecking(false); return Promise.resolve(false); }
  const run = pending.catch(() => false).finally(() => { if (inFlight === run) { inFlight = null; setChecking(false); } });
  return (inFlight = run);
}
export function recheckIfForbidden(error: unknown): void {
  const f = error as { status?: number; code?: string; evidence?: { endpointStatus?: number; path?: string } } | null;
  if ((f?.status === 403 || f?.evidence?.endpointStatus === 403) &&
    f?.code !== "learning_session_unavailable" && f?.evidence?.path !== "/api/session")
    void checkAccountRestricted();
}
