import { liveFetch } from "./member-live.ts";
import { createSignal, onCleanup, onSettled, Show } from "solid-js";
import { stringToHex } from "viem";
import { liveStatusLocale } from "../live-status-locale.ts";
import { serverClock } from "../media/live-site-time.ts";
import type { EIP1193Provider } from "../media/live-storage-wallet.ts";
import { CheckoutUnavailable, networkUnconfirmed } from "./live-checkout.ts";
import { livePayerCatalog } from "./live-payer-locale.ts";
import { LivePaymentPage, PayFrame, type Screen, unconfirmed } from "./live-payment-status.tsx";

type Payer = { mossAddress: string; csrf: string; title?: string };
type Step =
  | { kind: "opening" | "signing" | "no-wallet" | "declined" | "failed" | "unconfirmed" | "not-found" | "unread" | "choose" }
  | { kind: "page"; payer: Payer | null };

/**
 * An invitation or a payment link, for whoever pays. The payer signs in with the
 * browser wallet that will pay, for this link alone. A host who is signed in to
 * the site in the same browser stays signed in.
 */
export function LivePayerPage(props: { route: string; community: string; leave: () => void }) {
  const locale = liveStatusLocale(), text = livePayerCatalog(locale);
  const base = "/api/live/payer/" + props.route.slice(2);
  const clock = serverClock();
  const lifetime = new AbortController();
  onCleanup(() => lifetime.abort());
  const [step, setStep] = createSignal<Step>({ kind: "opening" });
  const show = (next: Step) => { if (!lifetime.signal.aborted) setStep(next); };

  async function ask(action: string, body?: unknown, csrf?: string): Promise<Record<string, unknown>> {
    const sentAt = performance.now();
    const response = await liveFetch(base + action, {
      method: action ? "POST" : "GET", cache: "no-store", credentials: "same-origin",
      referrerPolicy: "no-referrer", redirect: "error",
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]),
      headers: { ...(body ? { "content-type": "application/json" } : {}), ...(csrf ? { "x-csrf-token": csrf } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    clock.heard(response.headers?.get("date") ?? null, sentAt);
    const answer = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) throw new CheckoutUnavailable(response.status,
      answer.error === "community_registration_confirming" ? answer.error : undefined);
    return answer;
  }
  function signedIn({ payer, csrf, title }: Record<string, unknown>): Step {
    if (typeof payer !== "string" || !/^0x[0-9a-f]{40}$/.test(payer) || typeof csrf !== "string" || !csrf)
      throw new CheckoutUnavailable();
    return { kind: "page", payer: { mossAddress: payer, csrf, title: typeof title === "string" ? title : undefined } };
  }
  const refusal = (error: unknown, otherwise: "failed" | "unread"): Step => ({
    kind: networkUnconfirmed(error) ? "unconfirmed"
      : error instanceof CheckoutUnavailable && error.status === 404 ? "not-found" : otherwise,
  });

  async function open() {
    show({ kind: "opening" });
    try { show(signedIn(await ask(""))); }
    catch (error) {
      show(error instanceof CheckoutUnavailable && error.status === 401 ? { kind: "page", payer: null }
        : refusal(error, "unread"));
    }
  }
  onSettled(() => { void open(); });

  async function signIn() {
    if (step().kind === "signing") return;
    const wallet = (window as Window & { ethereum?: EIP1193Provider }).ethereum;
    if (typeof wallet?.request !== "function") { show({ kind: "no-wallet" }); return; }
    show({ kind: "signing" });
    try {
      const accounts = await wallet.request({ method: "eth_requestAccounts" });
      const address: unknown = Array.isArray(accounts) ? accounts[0] : undefined;
      if (typeof address !== "string") throw new CheckoutUnavailable();
      const { id, message } = await ask("/challenge", { address });
      if (typeof id !== "string" || typeof message !== "string" || lifetime.signal.aborted) throw new CheckoutUnavailable();
      const signature = await wallet.request({ method: "personal_sign", params: [stringToHex(message), address] });
      show(signedIn(await ask("/verify", { id, signature })));
    } catch (error) {
      show((error as { code?: unknown } | null)?.code === 4001 ? { kind: "declined" } : refusal(error, "failed"));
    }
  }
  /** Ends only this payer's session. */
  async function otherWallet(payer: Payer) {
    show({ kind: "opening" });
    try {
      await ask("/sign-out", {}, payer.csrf);
      show({ kind: "choose" });
    } catch (error) {
      show({ kind: error instanceof CheckoutUnavailable && error.status === 401 ? "choose" : "unread" });
    }
  }

  const again = { label: text.tryAgain, press: () => void signIn() };
  const reopen = { label: text.tryAgain, press: () => void open() };
  const screen = (): Screen => {
    switch (step().kind) {
      case "signing": return { mark: "waiting", title: text.signing, detail: text.signingDetail };
      case "no-wallet": return { mark: "recoverable", title: text.noWallet, detail: text.noWalletDetail, button: again };
      case "declined": return { mark: "recoverable", title: text.declined, detail: text.declinedDetail, button: again };
      case "failed": return { mark: "recoverable", title: text.failed, detail: text.failedDetail, button: again };
      // The wallet hands over the account that is chosen there, so say where to change it.
      case "choose": return { title: text.choose, detail: text.chooseDetail, button: { ...again, label: text.signIn } };
      case "unread": return { mark: "recoverable", title: text.failed, button: reopen };
      case "not-found": return { mark: "uncertain", title: text.notFound, detail: text.notFoundDetail, button: reopen };
      case "unconfirmed": return { ...unconfirmed, button: reopen };
      default: return { mark: "waiting", title: text.opening };
    }
  };
  const page = () => {
    const now = step();
    return now.kind === "page" ? now : undefined;
  };
  return <Show when={page()} keyed fallback={
    <PayFrame locale={step().kind === "unconfirmed" ? undefined : locale} screen={screen()} onClose={props.leave}
      held={step().kind === "signing"} />
  }>
    {({ payer }) => <LivePaymentPage route={props.route} community={props.community} session={payer} title={payer?.title}
      clock={clock} leave={props.leave}
      signIn={() => void signIn()} otherWallet={payer ? () => void otherWallet(payer) : undefined} />}
  </Show>;
}
