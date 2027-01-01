import { createSignal, onCleanup, Show } from "solid-js";
import { deviceRunsVerifierApp, verifierAppStore, type VerifierAppStore } from "../lib/verifier-device.ts";
import { liveStatusLocale } from "../live-status-locale.ts";
import { memberFetch, namedChatLease, publicService } from "../live/member-service.ts";
import { recheckSessionOn401 } from "../live/session-recheck.ts";
import type { VerifyDevice } from "../verification/verify-sheet.tsx";
import type { ShellIntegrations } from "./interfaces.ts";
import { commentWait, DiscussionSessionExpired, discussionTransport, ScanEnded } from "./song-discussion-client.ts";

type Sheet = typeof import("../verification/verify-sheet.tsx").VerifySheet;
type Verify = NonNullable<ShellIntegrations["verifySongEngagement"]>;

export interface SongVerificationFixture {
  device?: VerifyDevice;
  transport: typeof fetch;
  simulateOpenApp?: (url: string) => void;
}

const askEvery = 1500, askAtMost = 12_000;
/** Longer than the server gives the provider and its verifier together. */
const answerLimit = 35_000;
/** Own bound for re-syncing a rotated .eth session marker after a failed pageshow refresh. */
const recheckLimit = 10_000;
/** An app that opens covers the page well before this, as for a prize. */
const appOpenLimit = 2500;

// Accept only the native URI emitted by the song provider. Keep it in this
// sheet, render codes locally and never use a launch as proof of membership.
async function memberScan(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 512) throw new Error("Invalid verification link");
  const params = new URL(raw).searchParams;
  const sessionId = params.get("sessionId") ?? "", key = params.get("key") ?? "";
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(sessionId) || !/^[A-Za-z0-9+/]{43}=$/.test(key) ||
      raw !== "veros://verify?" + new URLSearchParams({ sessionId, key, action: "verify" }))
    throw new Error("Invalid verification link");
  const device: VerifyDevice = !deviceRunsVerifierApp() ? "desktop" : verifierAppStore() === "google" ? "android" : "iphone";
  let qrSrc: string | undefined;
  if (device === "desktop") {
    const { default: QRCode } = await import("qrcode");
    qrSrc = await QRCode.toDataURL(raw, { width: 672, margin: 2 });
  }
  return { device, qrSrc, url: raw };
}

export function createSongVerification(source: "member" | SongVerificationFixture) {
  const fixture = source === "member" ? undefined : source;
  type Scan = Awaited<ReturnType<typeof import("./song-scan.ts").songScan>>;
  const [waiting, setWaiting] = createSignal<undefined | {
    cancel: () => void; VerifySheet: Sheet; scan?: Scan; signal: AbortSignal; current: () => boolean;
    whenKnown: (act: () => void) => void;
  }>(undefined, { ownedWrite: true }); // Leaving the page during a scan closes it from a cleanup.
  let stop: (() => void) | undefined;
  onCleanup(() => stop?.());

  const verify: Verify = scope => new Promise<boolean>((resolve, reject) => {
    if (stop || !scope.current() || (source !== "member" && !source.transport)) return resolve(false);
    const controller = new AbortController();
    let poll: ReturnType<typeof setTimeout> | undefined;
    // The question under way. A newer one takes its place, and its late answer counts for nothing.
    let asking: AbortController | undefined;
    let missed = 0;
    // Whether the scan is known to wait still, and what is held until it is. An
    // answer from before the page was left, or none at all, does not tell.
    let known = true, held: (() => void) | undefined;
    const whenKnown = (act: () => void) => {
      if (known) return act();
      held = act;
      if (!asking) void ask();
    };
    // The submitting tap owns the deadline, including lazy loading and readback.
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelUntil = Infinity;
    const finish = () => {
      clearTimeout(cancelTimer);
      clearTimeout(poll);
      asking?.abort();
      scope.signal.removeEventListener("abort", abandon);
      controller.abort();
      stop = undefined;
      setWaiting(undefined);
    };
    const abandon = () => {
      if (stop !== abandon) return;
      finish();
      resolve(false);
    };
    const fail = (error: unknown) => {
      if (stop !== abandon) return;
      finish();
      reject(error);
    };
    stop = abandon;
    scope.signal.addEventListener("abort", abandon, { once: true });
    if (source === "member") window.addEventListener("pirate-address-lost", abandon, { signal: controller.signal });

    const ensureMarker = async (signal: AbortSignal) => {
      if (source !== "member" || !publicService || !globalThis.window?.pirateAddressGuard) return true;
      if (namedChatLease(scope.csrf)) return true;
      await new Promise<void>(resolve => {
        if (signal.aborted) return resolve();
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, recheckLimit);
        signal.addEventListener("abort", done, { once: true });
        void recheckSessionOn401().finally(done);
      });
      return !signal.aborted && !!namedChatLease(scope.csrf);
    };
    const request = (verification: "open" | "poll" | "cancel", signal: AbortSignal) =>
      memberFetch(`/api/posts/${scope.postId}/engagement`, {
        method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error", signal,
        headers: { "content-type": "application/json", "x-csrf-token": scope.csrf },
        body: JSON.stringify({ ...scope.command, verification }),
      }, discussionTransport({
        signal, current: () => scope.current() && Date.now() < cancelUntil,
      }, fixture?.transport));
    const cancel = () => {
      if (stop !== abandon || controller.signal.aborted) return;
      controller.abort();
      clearTimeout(poll);
      asking?.abort();
      setWaiting(undefined);
      // Ignore the outstanding poll even if the transport ignores abort.
      // The cancel response can still tell us that the session ended.
      cancelUntil = Date.now() + 5000;
      const cancelStop = new AbortController();
      const onScopeAbort = () => cancelStop.abort();
      scope.signal.addEventListener("abort", onScopeAbort, { once: true });
      cancelTimer = setTimeout(() => { cancelStop.abort(); abandon(); }, 5000);
      void ensureMarker(cancelStop.signal).then(synced => {
        if (!synced) return abandon();
        return request("cancel", cancelStop.signal).then(response => {
          if (response.status === 401) fail(new DiscussionSessionExpired());
          else abandon();
        });
      }, abandon).finally(() => scope.signal.removeEventListener("abort", onScopeAbort));
    };
    const complete = () => { finish(); resolve(true); };
    // A question that got no answer says nothing about the scan, so it is asked again
    // until the server ends the scan or the member does.
    const ask = async () => {
      clearTimeout(poll);
      asking?.abort();
      const question = asking = new AbortController();
      const limit = setTimeout(() => question.abort(), answerLimit);
      let status = 0, body: { state?: unknown; error?: unknown } | undefined;
      try {
        if (await ensureMarker(question.signal)) {
          const response = await request("poll", question.signal);
          status = response.status;
          body = await response.json();
        }
      } catch { /* lost, or cut off part-way */ }
      clearTimeout(limit);
      if (asking !== question || controller.signal.aborted || !scope.current()) return;
      if (status === 401) return fail(new DiscussionSessionExpired());
      if (status === 200 && body?.state === "complete") return complete();
      const pending = status === 200 && body?.state === "pending";
      const unanswered = !body || status >= 500 || [408, 425, 429].includes(status) ||
        (status === 409 && body.error === "verification_pending");
      if (!pending && !unanswered) {
        const over = body?.error === "verification_changed", refused = body?.error === "verification_refused";
        return fail(over || refused ? new ScanEnded(refused) : new Error("Verification unavailable"));
      }
      asking = undefined;
      missed = pending ? 0 : missed + 1;
      poll = setTimeout(() => void ask(), Math.min(askEvery * 2 ** missed, askAtMost));
      known = pending && document.visibilityState !== "hidden";
      if (!known) return;
      const act = held;
      held = undefined;
      act?.();
    };
    const open = async () => {
      if (!await ensureMarker(controller.signal)) {
        if (controller.signal.aborted || !scope.current()) return;
        throw new Error("Verification unavailable");
      }
      const response = await request("open", controller.signal);
      if (controller.signal.aborted || !scope.current()) return;
      if (response.status === 401) throw new DiscussionSessionExpired();
      if (response.status !== 200)
        throw await commentWait(response) ?? new Error("Verification unavailable");
      const result = await response.json();
      if (controller.signal.aborted || !scope.current()) return;
      // An active membership completes at open, without showing a scan or polling.
      if (result.state === "complete") return complete();
      if (result.state !== "pending") throw new Error("Invalid verification response");
      const [{ VerifySheet }, presentation] = await Promise.all([
        import("../verification/verify-sheet.tsx"),
        fixture?.simulateOpenApp && import("./song-scan.ts"),
      ]);
      if (controller.signal.aborted || !scope.current()) return;
      const scan = source === "member" ? await memberScan(result.launchUrl)
        : await presentation?.songScan(result.launchUrl, source.device);
      if (controller.signal.aborted || !scope.current()) return;
      setWaiting({ cancel, VerifySheet, scan, signal: controller.signal, current: scope.current, whenKnown });
      // A phone that comes back from Very.org, or online again, asks at once.
      const again = () => {
        if (document.visibilityState === "hidden") {
          known = false;
          held = undefined;
          return;
        }
        missed = 0;
        void ask();
      };
      document.addEventListener("visibilitychange", again, { signal: controller.signal });
      window.addEventListener("pageshow", again, { signal: controller.signal });
      window.addEventListener("online", again, { signal: controller.signal });
      await ask();
    };
    void open().catch((error: unknown) => { if (!controller.signal.aborted) fail(error); });
  });

  const Sheet = () => (
    <Show when={waiting()} keyed>
      {({ VerifySheet, cancel, scan, signal, current, whenKnown }) => {
        const [step, setStep] = createSignal<"scan" | "waiting" | "notOpened">(scan ? "scan" : "waiting");
        const [returned, setReturned] = createSignal(false);
        const [gettingApp, setGettingApp] = createSignal<VerifierAppStore | null>(null);
        const launch = source === "member" ? (url: string) => location.assign(url) : source.simulateOpenApp;
        // `asked`: for Very.org, and for no store since. `opening`: until the page stayed in view.
        let asked = false, opening = false, unopened: ReturnType<typeof setTimeout> | undefined;
        onCleanup(() => clearTimeout(unopened));
        const openApp = () => {
          if (!scan || scan.device === "desktop" || !launch || opening || signal.aborted || !current()) return;
          opening = asked = true;
          setReturned(false);
          setStep("waiting");
          whenKnown(() => {
            unopened = setTimeout(() => { opening = false; setStep("notOpened"); }, appOpenLimit);
            try { launch(scan.url); } catch { cancel(); }
          });
        };
        // Also after a system question that took longer to answer. Whoever comes
        // back can open the app again, once the scan is known to wait still.
        const covered = () => {
          if (!asked) return;
          if (document.visibilityState !== "hidden") return whenKnown(() => setReturned(true));
          clearTimeout(unopened);
          opening = false;
          setReturned(false);
          setStep("waiting");
        };
        document.addEventListener("visibilitychange", covered, { signal });
        const getApp = (store: VerifierAppStore) => {
          asked = false;
          if (scan?.device === "desktop") setGettingApp(store);
        };
        return (
          <VerifySheet device={scan?.device ?? fixture?.device ?? "desktop"} qrSrc={scan?.qrSrc}
            locale={liveStatusLocale()} state={{ step: step(), method: "palm", returned: returned() }}
            gettingApp={gettingApp()} onGetApp={getApp}
            onClose={cancel} onCancel={cancel} onBack={() => gettingApp() ? setGettingApp(null) : cancel()}
            onChoose={cancel} onRetry={cancel} onOpenApp={openApp} />
        );
      }}
    </Show>
  );
  return { verify, Sheet };
}
