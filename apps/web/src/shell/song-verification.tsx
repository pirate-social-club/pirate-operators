import { createSignal, onCleanup, Show } from "solid-js";
import { memberFetch } from "../live/member-service.ts";
import type { VerifyDevice } from "../verification/verify-sheet.tsx";
import type { ShellIntegrations } from "./interfaces.ts";
import { DiscussionSessionExpired } from "./song-discussion-client.ts";

type Sheet = typeof import("../verification/verify-sheet.tsx").VerifySheet;
type Verify = NonNullable<ShellIntegrations["verifySongEngagement"]>;

export interface SongVerificationFixture {
  device?: VerifyDevice;
  transport: typeof fetch;
  simulateOpenApp?: (url: string) => void;
}

// Only the simulated engagement endpoint supplies a result. Never follow
// launch URLs, accept browser callbacks or keep a local membership flag.
export function createSongVerification({ device, transport, simulateOpenApp }: SongVerificationFixture) {
  type Scan = Awaited<ReturnType<typeof import("./song-scan.ts").songScan>>;
  const [waiting, setWaiting] = createSignal<{
    cancel: () => void; VerifySheet: Sheet; scan?: Scan; signal: AbortSignal;
  }>();
  let stop: (() => void) | undefined;
  onCleanup(() => stop?.());

  const verify: Verify = scope => new Promise<boolean>((resolve, reject) => {
    if (stop || scope.signal.aborted || !transport) return resolve(false);
    const controller = new AbortController();
    let poll: ReturnType<typeof setTimeout> | undefined;
    let deadline = setTimeout(() => fail(new Error("Verification expired")), 120_000);
    const finish = () => {
      clearTimeout(deadline);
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

    const request = (verification: "open" | "poll" | "cancel", signal: AbortSignal) =>
      memberFetch(`/api/posts/${scope.postId}/engagement`, {
        method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error", signal,
        headers: { "content-type": "application/json", "x-csrf-token": scope.csrf },
        body: JSON.stringify({ ...scope.command, verification }),
      }, transport);
    const cancel = () => {
      if (stop !== abandon || controller.signal.aborted) return;
      controller.abort();
      clearTimeout(poll);
      setWaiting(undefined);
      // Ignore the outstanding poll even if the transport ignores abort.
      // The cancel response can still tell us that the session ended.
      clearTimeout(deadline);
      deadline = setTimeout(abandon, 5000);
      void request("cancel", scope.signal).then(response => {
        if (response.status === 401) fail(new DiscussionSessionExpired());
        else abandon();
      }, abandon);
    };
    const step = async (action: "open" | "poll") => {
      const response = await request(action, controller.signal);
      if (controller.signal.aborted) return;
      if (response.status === 401) throw new DiscussionSessionExpired();
      if (response.status !== 200) throw new Error("Verification unavailable");
      const result = await response.json();
      if (controller.signal.aborted) return;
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
          simulateOpenApp && import("./song-scan.ts"),
        ]);
        if (controller.signal.aborted) return;
        const scan = await presentation?.songScan(result.launchUrl, device);
        if (controller.signal.aborted) return;
        setWaiting({ cancel, VerifySheet, scan, signal: controller.signal });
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
      {({ VerifySheet, cancel, scan, signal }) => {
        const [opened, setOpened] = createSignal(false);
        let launch = simulateOpenApp;
        const openApp = () => {
          if (!scan || scan.device === "desktop" || !launch || signal.aborted) return;
          const send = launch;
          launch = undefined;
          setOpened(true);
          try { send(scan.url); } catch { cancel(); }
        };
        return (
          <VerifySheet device={scan?.device ?? device ?? "desktop"} qrSrc={scan?.qrSrc}
            state={{ step: scan && !opened() ? "scan" : "waiting", method: "palm" }}
            onClose={cancel} onCancel={cancel} onBack={cancel}
            onChoose={cancel} onRetry={cancel} onOpenApp={openApp} />
        );
      }}
    </Show>
  );
  return { verify, Sheet };
}
