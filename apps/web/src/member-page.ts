// This is the only executable module in the packed document. Even the async
// early reads wait for the first address check. Preloaded modules are inert.
import "./abort-signal-any.ts";
import { addressBinary, addressPath, checkAddressAnswer } from "../../../packages/community/phone-address.ts";
import { namedHost } from "../../../packages/community/named-host.ts";

const html = { ...document.documentElement.dataset };
const communityId = html.communityId!, origin = html.communityService!, revisionFloor = Number(html.addressRevision);
const storageKey = "pirate.address/" + communityId;
const status = document.getElementById("member-status")!;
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
  clearTimeout(slow);
  status.removeAttribute("data-video-feed");
  status.setAttribute("aria-busy", "false");
  status.querySelector<HTMLElement>("[data-feed-skeleton]")!.hidden = true;
  message.textContent = text;
  message.parentElement!.hidden = false;
}

const slow = setTimeout(() => showFailure("This community cannot be reached."), 3000);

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

async function verify(signature: Uint8Array<ArrayBuffer>, bytes: Uint8Array<ArrayBuffer>) {
  const key = addressBinary(html.addressKey, 32);
  try {
    const publicKey = await crypto.subtle.importKey("raw", key, "Ed25519", false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", publicKey, signature, bytes);
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "NotSupportedError")) throw error;
    const { ed25519 } = await import("@noble/curves/ed25519");
    return ed25519.verify(signature, bytes, key, { zip215: false });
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
  if (location.protocol !== "https:" || !namedHost(location.hostname) || !Number.isSafeInteger(revisionFloor) || revisionFloor < 2) throw new Error("named_page_required");
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");
  let response: Response, text: string;
  try {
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
  if (response.redirected ||
      response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json" ||
      response.headers.get("cache-control") !== "no-store") throw new Error("invalid_address_response");
  // A proxy can also close a streamed body without a length to compare.
  if (!text.trim() || (text.trimStart().startsWith("{") && !text.trimEnd().endsWith("}"))) return false;
  const value = JSON.parse(text);
  const revision = await checkAddressAnswer(value, { origin, communityId, nonce, minimum: floor() }, verify);
  if (stopped || revision < floor()) throw new Error("stale_address");
  highest = revision;
  try { localStorage.setItem(storageKey, String(highest)); } catch { /* In memory only. */ }
  return true;
}

// Every new service request waits on the same question. A network change
// during a check requires a fresh nonce before that queue can be released.
async function waitForAddress() {
  // Allow a slow first reply time to arrive before offering a reload. Once
  // the app has mounted, a short interruption can recover more quickly.
  let delay = status.isConnected ? 4000 : 500;
  while (!stopped) {
    const before = network;
    const confirmed = await prove();
    if (before !== network) continue;
    if (confirmed) {
      expires = performance.now() + 30_000;
      return;
    }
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
  const signal = active.signal;
  await confirmAddress(request.pathname.startsWith("/api/named/"));
  signal.throwIfAborted();
  options?.signal?.throwIfAborted();
  try {
    const response = await send(input, { ...options, signal: options?.signal
      ? AbortSignal.any([signal, options.signal]) : signal });
    signal.throwIfAborted();
    if (response.ok && ["/.well-known/pirate-client.json", "/api/public/community", "/api/feed"].includes(request.pathname)) {
      const boot = await response.clone().json();
      if (boot.communityId !== communityId ||
          (request.pathname === "/.well-known/pirate-client.json" && boot.canonicalOrigin !== html.communityOrigin)) {
        stop();
        throw new Error("wrong_community");
      }
    }
    if (!response.ok) void confirmAddress(true).catch(stop);
    signal.throwIfAborted();
    return response;
  } catch (error) {
    if (!signal.aborted && !options?.signal?.aborted) void confirmAddress(true).catch(stop);
    throw error;
  }
};

function start() {
  if (stopped) return;
  clearTimeout(slow);
  status.setAttribute("data-video-feed", "loading");
  status.setAttribute("aria-busy", "true");
  status.querySelector<HTMLElement>("[data-feed-skeleton]")!.hidden = false;
  message.parentElement!.hidden = true;
  window.pirateAddressGuard = guarded;
  const loader = document.getElementById("member-loader")!.dataset;
  const load = (src: string, required: boolean) => {
    const script = document.createElement("script");
    script.type = "module";
    script.src = src;
    if (required) {
      script.onerror = () => { if (!stopped) showFailure("This page could not be loaded."); };
      script.onload = () => { if (!stopped) status.remove(); };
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
