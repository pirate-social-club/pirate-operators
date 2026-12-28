import { createSignal, onCleanup, Show } from "solid-js";
import { deviceRunsVerifierApp, verifierAppStore } from "../lib/verifier-device.ts";
import { memberFetch } from "../live/member-service.ts";
import type { VerifyDevice } from "../verification/verify-sheet.tsx";
import type { ShellIntegrations } from "./interfaces.ts";
import { commentWait, DiscussionSessionExpired, discussionTransport } from "./song-discussion-client.ts";

type Sheet = typeof import("../verification/verify-sheet.tsx").VerifySheet;
type Verify = NonNullable<ShellIntegrations["verifySongEngagement"]>;

export interface SongVerificationFixture {
  device?: VerifyDevice;
  transport: typeof fetch;
  simulateOpenApp?: (url: string) => void;
}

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
  const [waiting, setWaiting] = createSignal<{
    cancel: () => void; VerifySheet: Sheet; scan?: Scan; signal: AbortSignal; current: () => boolean;
  }>();
  let stop: (() => void) | undefined;
  onCleanup(() => stop?.());

  const verify: Verify = scope => new Promise<boolean>((resolve, reject) => {
    if (stop || !scope.current() || (source !== "member" && !source.transport)) return resolve(false);
    const controller = new AbortController();
    let poll: ReturnType<typeof setTimeout> | undefined;
    // The submitting tap owns the deadline, including lazy loading and readback.
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelUntil = Infinity;
    const finish = () => {
      clearTimeout(cancelTimer);
      clearTimeout(poll);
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
      setWaiting(undefined);
      // Ignore the outstanding poll even if the transport ignores abort.
      // The cancel response can still tell us that the session ended.
      cancelUntil = Date.now() + 5000;
      cancelTimer = setTimeout(abandon, 5000);
      void request("cancel", scope.signal).then(response => {
        if (response.status === 401) fail(new DiscussionSessionExpired());
        else abandon();
      }, abandon);
    };
    const step = async (action: "open" | "poll") => {
      const response = await request(action, controller.signal);
      if (controller.signal.aborted || !scope.current()) return;
      if (response.status === 401) throw new DiscussionSessionExpired();
      if (response.status !== 200)
        throw await commentWait(response) ?? new Error("Verification unavailable");
      const result = await response.json();
      if (controller.signal.aborted || !scope.current()) return;
      // An active membership completes at open, without showing a scan or polling.
      if (result.state === "complete") {
        finish();
        resolve(true);
        return;
      }
      if (result.state !== "pending") throw new Error("Invalid verification response");
      if (action === "open") {
        const [{ VerifySheet }, presentation] = await Promise.all([
          import("../verification/verify-sheet.tsx"),
          fixture?.simulateOpenApp && import("./song-scan.ts"),
        ]);
        if (controller.signal.aborted || !scope.current()) return;
        const scan = source === "member" ? await memberScan(result.launchUrl)
          : await presentation?.songScan(result.launchUrl, source.device);
        if (controller.signal.aborted || !scope.current()) return;
        setWaiting({ cancel, VerifySheet, scan, signal: controller.signal, current: scope.current });
        await step("poll");
      } else {
        poll = setTimeout(() => void step("poll").catch(failedStep), 1500);
      }
    };
    const failedStep = (error: unknown) => { if (!controller.signal.aborted) fail(error); };
    void step("open").catch(failedStep);
  });

  const Sheet = () => (
    <Show when={waiting()} keyed>
      {({ VerifySheet, cancel, scan, signal, current }) => {
        const [opened, setOpened] = createSignal(false);
        let launch = source === "member" ? (url: string) => location.assign(url) : source.simulateOpenApp;
        const openApp = () => {
          if (!scan || scan.device === "desktop" || !launch || signal.aborted || !current()) return;
          const send = launch;
          launch = undefined;
          setOpened(true);
          try { send(scan.url); } catch { cancel(); }
        };
        return (
          <VerifySheet device={scan?.device ?? fixture?.device ?? "desktop"} qrSrc={scan?.qrSrc}
            state={{ step: scan && !opened() ? "scan" : "waiting", method: "palm" }}
            onClose={cancel} onCancel={cancel} onBack={cancel}
            onChoose={cancel} onRetry={cancel} onOpenApp={openApp} />
        );
      }}
    </Show>
  );
  return { verify, Sheet };
}
