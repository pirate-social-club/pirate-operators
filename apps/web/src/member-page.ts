// This is the only executable module in the packed document. Even the async
// early reads wait for the first address check. Preloaded modules are inert.
import "./abort-signal-any.ts";
import { addressBinary, addressPath, checkAddressAnswer } from "../../../packages/community/phone-address.ts";
import { identity } from "../../../packages/community/member-reads.ts";
import { namedHost } from "../../../packages/community/named-host.ts";

const html = { ...document.documentElement.dataset };
const communityId = html.communityId!, origin = html.communityService!, revisionFloor = Number(html.addressRevision);
const storageKey = "pirate.address/" + communityId;
const loader = { ...document.getElementById("member-loader")!.dataset };
const status = document.getElementById("member-status")!;
document.getElementById("member-delay")!.remove();
const message = status.querySelector("p")!;
status.querySelector("button")!.onclick = () => location.reload();
let highest = revisionFloor;
let stopped = false;
let checking: Promise<void> | undefined;
let expires = 0;
const active = new AbortController();
let network = 0;
let wake: (() => void) | undefined;

function showFailure(text: string) {
  status.removeAttribute("data-video-feed");
  status.setAttribute("aria-busy", "false");
  status.querySelector<HTMLElement>("[data-feed-skeleton]")!.hidden = true;
  message.textContent = text;
  message.parentElement!.hidden = false;
}

function stop() {
  if (stopped) return;
  stopped = true;
  active.abort();
  wake?.();
  window.dispatchEvent(new Event("pirate-address-lost"));
  try {
    sessionStorage.removeItem("pirate.named-member.token");
    sessionStorage.removeItem("pirate.named-member.scope");
  } catch { /* Storage disabled. */ }
  for (const media of document.querySelectorAll("video,audio")) {
    (media as HTMLMediaElement).pause();
    media.removeAttribute("src");
    media.replaceChildren();
    (media as HTMLMediaElement).load();
  }
  showFailure("This community cannot be reached.");
  document.body.replaceChildren(status);
}

let checker: typeof import("./member-verify.ts") | undefined;
let tries = 0;
async function verify(signature: Uint8Array<ArrayBuffer>, bytes: Uint8Array<ArrayBuffer>) {
  const key = addressBinary(html.addressKey, 32);
  try {
    const publicKey = await crypto.subtle.importKey("raw", key, "Ed25519", false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", publicKey, signature, bytes);
  } catch {
    // A rejected import can live in the module map for the entire document.
    // Keep successful imports, but give each failed download a fresh URL.
    if (!checker) {
      const file: Promise<typeof import("./member-verify.ts")> = import(/* @vite-ignore */ loader.checker! + "?attempt=" + ++tries);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        checker = await Promise.race([file, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("checker_timeout")), 10_000);
        })]);
      } finally {
        clearTimeout(timer);
      }
    }
    return checker.ed25519.verify(signature, bytes, key, { zip215: false });
  }
}

function floor() {
  try {
    const seen = Number(localStorage.getItem(storageKey));
    if (Number.isSafeInteger(seen)) highest = Math.max(highest, seen);
  } catch { /* A storage-blocked page still remembers its own highest revision. */ }
  return highest;
}

async function prove() {
  if (location.protocol !== "https:" || !namedHost(location.hostname) || !Number.isSafeInteger(revisionFloor) || revisionFloor < 2) return false;
  let response: Response, text: string, nonce: string;
  try {
    nonce = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");
    response = await fetch(origin + addressPath + "?nonce=" + nonce, {
      mode: "cors", credentials: "omit", redirect: "error", cache: "no-store",
      referrerPolicy: "no-referrer", signal: AbortSignal.timeout(10_000),
    });
    if (response.status !== 200) return false;
    text = await response.text();
  } catch {
    // A timeout, interrupted body or refused redirect says nothing about
    // who holds the address. Keep the current document and try again.
    return false;
  }
  // A proxy can also close a streamed body without a length to compare.
  if (!text.trim() || (text.trimStart().startsWith("{") && !text.trimEnd().endsWith("}"))) return false;
  if (response.redirected ||
      response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json" ||
      response.headers.get("cache-control") !== "no-store") throw new Error("invalid_address_response");
  const value = JSON.parse(text);
  // The checker returning false disproves the answer. A checker that could
  // not run says nothing, even with a complete answer in hand.
  let unavailable = false;
  let revision: number;
  try {
    revision = await checkAddressAnswer(value, { origin, communityId, nonce, minimum: floor() }, async (signature, bytes) => {
      try { return await verify(signature, bytes); }
      catch (error) { unavailable = true; throw error; }
    });
  } catch (error) {
    if (unavailable) return "unverified";
    throw error;
  }
  if (stopped || revision < floor()) throw new Error("stale_address");
  highest = revision;
  try { localStorage.setItem(storageKey, String(highest)); } catch { /* In memory only. */ }
  return true;
}

// Every new service request waits on the same question. A network change
// during a check requires a fresh nonce before that queue can be released.
async function waitForAddress() {
  // After opening, recover from a short interruption more quickly.
  let delay = status.isConnected ? 4000 : 500;
  while (!stopped) {
    const before = network;
    const confirmed = await prove();
    if (before !== network) continue;
    if (confirmed === true) {
      expires = performance.now() + 30_000;
      return;
    }
    // Only a failed opening attempt warrants a message. A slow answer
    // still has its full deadline, and a mounted page stays in place.
    if (!expires) showFailure(confirmed === "unverified"
      ? "This community could not be verified." : "This community cannot be reached.");
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, delay);
      wake = () => { clearTimeout(timer); resolve(); };
    });
    wake = undefined;
    delay = Math.min(delay * 2, 30_000);
  }
  throw new Error("address_unavailable");
}

function confirmAddress(force = false): Promise<void> {
  if (stopped) return Promise.reject(new Error("address_unavailable"));
  if (checking) return checking;
  if (!force && performance.now() < expires) return Promise.resolve();
  checking = waitForAddress().catch(error => { stop(); throw error; }).finally(() => { checking = undefined; });
  return checking;
}

function changed() {
  if (stopped) return;
  network++;
  wake?.();
  void confirmAddress(true).catch(stop);
}

// A recheck never cancels an upload already in flight. Only a false proof
// or the caller's own cancellation can abort a running request.
const guarded: NonNullable<Window["pirateAddressGuard"]> = async (send, input, options) => {
  const request = new URL(String(input));
  if (request.origin !== origin) throw new Error("unexpected_member_service");
  const signal = options?.signal ? AbortSignal.any([active.signal, options.signal]) : active.signal;
  signal.throwIfAborted();
  const named = request.pathname.startsWith("/api/named/");
  const check = confirmAddress(named);
  // A caller can leave the queue without cancelling confirmation for the rest.
  if (checking && options?.signal) {
    let cancel!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
    });
    try { await Promise.race([check, cancelled]); }
    finally { signal.removeEventListener("abort", cancel); }
  } else await check;
  signal.throwIfAborted();
  try {
    const response = await send(input, { ...options, signal });
    signal.throwIfAborted();
    if (response.ok && ["/.well-known/pirate-client.json", "/api/public/community", "/api/feed"].includes(request.pathname)) {
      const boot = await response.clone().json();
      if (boot.communityId !== communityId ||
          (request.pathname === "/.well-known/pirate-client.json" && boot.canonicalOrigin !== html.communityOrigin)) {
        stop();
        throw new Error("wrong_community");
      }
    }
    if (!response.ok && (named || (response.status !== 429 && response.status !== 503))) void confirmAddress(true).catch(stop);
    signal.throwIfAborted();
    return response;
  } catch (error) {
    if (!signal.aborted) void confirmAddress(true).catch(stop);
    throw error;
  }
};

// Only an untouched opening failure may reload the tab. A manual retry
// cancels even a probe still waiting for an address check.
const untouched = new AbortController();
for (const event of ["pointerdown", "click", "keydown", "input", "change", "submit", "play", "hashchange", "popstate", "pagehide"])
  addEventListener(event, () => untouched.abort(), { capture: true, signal: untouched.signal });
addEventListener("pirate-opening-failed", event => {
  const shown = (event as CustomEvent<() => boolean>).detail;
  const current = () => !stopped && !untouched.signal.aborted && shown();
  let delay = 4000;
  async function check() {
    if (!current()) return;
    try {
      // Only the app serves this description. Its opening reads never ask for it.
      const response = await guarded(fetch, origin + identity, {
        credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
        signal: AbortSignal.any([untouched.signal, AbortSignal.timeout(10_000)]),
      });
      if (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)) return;
      const community = response.ok && await response.json();
      if (community?.schema === "pirate.community-config/4" && community.communityId === communityId &&
          current() && !document.hidden) {
        history.replaceState({ ...history.state, pirateReload: Date.now() }, "");
        location.reload();
        return;
      }
    } catch { /* A lost probe leaves the member's retry button alone. */ }
    if (current()) setTimeout(check, delay = Math.min(delay * 2, 30_000));
  }
  const remaining = Number(history.state?.pirateReload ?? 0) + 60_000 - Date.now();
  setTimeout(check, Math.max(delay, remaining));
}, { once: true, signal: untouched.signal });

function start() {
  if (stopped) return;
  status.setAttribute("data-video-feed", "loading");
  status.setAttribute("aria-busy", "true");
  status.querySelector<HTMLElement>("[data-feed-skeleton]")!.hidden = false;
  message.parentElement!.hidden = true;
  window.pirateAddressGuard = guarded;
  window.pirateAddressRetry = () => wake?.();
  window.pirateMediaWait = tap => {
    if (!stopped && !checking && performance.now() < expires) return;
    // Give the element its user gesture now, without asking the service
    // for a byte. Keep that same element for the eventual source and play.
    if (!stopped && tap?.paused && (!tap.src || tap.error)) {
      tap.removeAttribute("src");
      tap.load();
      void tap.play().catch(() => {});
      tap.pause();
    }
    return confirmAddress();
  };
  const load = (src: string, required: boolean) => {
    const script = document.createElement("script");
    script.type = "module";
    script.src = src;
    if (required) {
      const deadline = setTimeout(() => !stopped && showFailure("This page is taking longer than usual."), 15_000);
      script.onerror = () => { clearTimeout(deadline); if (!stopped) showFailure("This page could not be loaded."); };
      script.onload = () => { clearTimeout(deadline); if (!stopped) status.remove(); };
    }
    document.head.append(script);
  };
  load(loader.early!, false);
  for (const href of loader.styles!.split(" ").filter(Boolean)) {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    document.head.append(link);
  }
  load(loader.entry!, true);
}

// Even a visible idle tab may outlive a move to another address.
setInterval(() => {
  if (!document.hidden && !stopped) void confirmAddress().catch(stop);
}, 30_000);
addEventListener("online", changed);
addEventListener("offline", changed);
addEventListener("pageshow", event => { if (event.persisted) changed(); });
addEventListener("storage", event => { if (event.key === storageKey && Number(event.newValue) > highest) changed(); });
document.addEventListener("visibilitychange", () => { if (!document.hidden) changed(); });
(navigator as Navigator & { connection?: EventTarget }).connection?.addEventListener?.("change", changed);
void confirmAddress().then(start).catch(stop);
