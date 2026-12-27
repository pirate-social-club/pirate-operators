import { untrack } from "solid-js";
import type { TriviaOutcome, TriviaView } from "../../../../deploy/linux/community-trivia.ts";
import { TriviaSetup, type SetupStage } from "./trivia-pages.tsx";

const requestId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)),
  byte => byte.toString(16).padStart(2, "0")).join("");

/** A check ID refers to a temporary pair held on this host. Never persist
 * form inputs or the check ID in the browser. Reopening reads only saved data. */
export function PairedTrivia(props: {
  view: TriviaView;
  send: (body: Record<string, unknown>) => Promise<TriviaOutcome>;
  onLeave: () => void;
}) {
  const { generation, saved } = untrack(() => props.view);
  const initial: SetupStage = saved
    ? { page: "connected", genius: "connected", router: "connected", ...saved }
    : { page: "genius" };
  let checkId: string | null = null;
  const act = async (body: Record<string, unknown>) => {
    const result = await props.send({ generation, ...body }).catch(error => {
      if (error?.code === "trivia_check_expired") checkId = null;
      throw error;
    });
    if (result.checkId) checkId = result.checkId;
    if (result.state === "connection-saved") { checkId = null; props.onLeave(); }
    return result;
  };
  async function discard() {
    if (!checkId) return;
    const old = checkId;
    checkId = null;
    // On a dropped cancel the host still erases the pair at its deadline.
    try { await act({ op: "cancel", checkId: old }); } catch {}
  }
  async function leave() {
    await discard();
    props.onLeave();
  }
  async function router(secret?: string) {
    const reply = await act(secret ? { op: "router", secret, checkId } : { op: "refresh", checkId });
    if (reply.state === "offline" || reply.state === "rejected") return reply.state;
    if (!reply.check) throw Error("trivia_check_missing");
    return reply.check;
  }
  return (
    <TriviaSetup
      saveOnly
      initial={initial}
      discard={discard}
      onBack={leave}
      onSkip={leave}
      checkGenius={async secret => {
        const reply = await act({ op: "genius", secret, requestId: requestId() });
        if (reply.state === "offline" || reply.state === "rejected") return reply.state;
        return "ok";
      }}
      checkRouter={router}
      refresh={() => router()}
      disconnect={async () => {
        const reply = await act({ op: "disconnect", requestId: requestId() });
        if (reply.state !== "connection-saved") throw Error("trivia_disconnect_failed");
      }}
      enable={async (settings, maxCents) => {
        const reply = await act({ op: "save", checkId, maxCents, ...settings, requestId: requestId() });
        if (reply.state === "offline" || reply.state === "rejected") return reply.state;
        if (reply.state === "review" && reply.check) return reply.check;
        if (reply.state !== "connection-saved") throw Error("trivia_save_failed");
      }}
    />
  );
}
