import { liveStatusLocale, type LocaleCode } from "../live-status-locale.ts";

/** The server's refusals while the chain confirms slowly, or has not confirmed
 * a change of the community yet. Each ends by itself. */
const CODES = new Set(["community_authority_unavailable", "community_configuration_changed"]);
export const chainWaitCode = (code: unknown) => typeof code === "string" && CODES.has(code);
export const waitsForChain = (error: unknown) =>
  chainWaitCode((error as { code?: unknown } | null | undefined)?.code);

/** How long a page that waits leaves the server alone before it asks again. */
export const CHAIN_WAIT_MS = 15_000;

const words = {
  en: {
    title: "Waiting for the network",
    page: "This page goes on by itself.",
    posting: "Posting comes back by itself.",
    signIn: "Sign-in goes on by itself.",
    action: "Waiting for the network. Try again soon.",
  },
  ar: {
    title: "في انتظار الشبكة",
    page: "ستتابع هذه الصفحة من تلقاء نفسها.",
    posting: "سيعود النشر من تلقاء نفسه.",
    signIn: "سيتابع تسجيل الدخول من تلقاء نفسه.",
    action: "في انتظار الشبكة. حاول مرة أخرى بعد قليل.",
  },
};
export const chainWaitWords = (locale: LocaleCode = liveStatusLocale()) =>
  words[locale === "ar" ? "ar" : "en"];
