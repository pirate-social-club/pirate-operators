import { geniusURL, type OwnerTrivia, type TriviaPublication, type TriviaStatus } from "../packages/community/trivia-jobs.ts";
import { manualTrivia } from "./song-trivia-manual.ts";

type Simulation = Parameters<typeof manualTrivia>[0];
type Access = { owner: boolean; genius: boolean; router: boolean; dailyCents: number };

// Fixture-only, one community and one simulated day. The host registers its
// trusted publication binding separately from a browser's optional URL.
// Nothing here opens a socket, installs a worker or authorizes paid work.
export function simulatedTriviaDay(communityId: string, access: () => Access) {
  const budget = { reserved: 0 };
  const ready = () => {
    try {
      const { genius, router } = access();
      return genius && router;
    } catch { return false; }
  };
  const revisions = new Map<string, ReturnType<typeof create>>();
  const posts = new Map<string, ReturnType<typeof create>>();
  function create(post: TriviaPublication, host: Simulation, order: number) {
    const revision = host.post.postRevision;
    const identity = Symbol();
    const current = (): boolean => posts.get(post.postId)?.identity === identity;
    const listeners = new Set<() => void>();
    let status: TriviaStatus = { state: "idle", linked: false };
    let verified: ReturnType<ReturnType<typeof manualTrivia>["view"]>["quiz"];
    let task = Promise.resolve(), delivered = false, automatic = false;
    const allowed = () => current() && ready() && (automatic || access().owner);
    const service = manualTrivia({
      ...host,
      visibility: quiz => { if (current()) verified = quiz; },
      get inputNanoUsd() { return host.inputNanoUsd; },
      get outputNanoUsd() { return host.outputNanoUsd; },
      get dailyCents() { return access().dailyCents; },
      complete: request => host.complete(request),
      // A registered publication has its own stable fixture authority. It
      // never grants the posting session a manual owner action.
      access: () => !allowed() ? undefined : automatic
        ? { role: "owner", actor: "publication" } : host.access(),
    }, budget);
    function notify(value: TriviaStatus) {
      status = value;
      for (const listener of listeners) {
        try { listener(); } catch { /* One closed view cannot stop the job. */ }
      }
    }
    async function run(url?: string): Promise<TriviaStatus> {
      const before = new Set(service.view().quiz?.questions.map(q => q.id));
      const offer = await service.check(url);
      const outcome = typeof offer === "object" ? await service.confirm(offer.quoteId) : offer;
      const { quiz, linked, allowed: visible } = service.view();
      if (!visible) return { state: "failed", linked };
      if (outcome === "applied" && quiz) {
        const count = quiz.questions.filter(q => !before.has(q.id)).length;
        if (count) return { state: "added", count, linked };
      }
      const unchanged = ["unchanged", "no-source", "unsuitable", "restored", "suppressed", "empty"].includes(outcome);
      return { state: unchanged ? "unchanged" : "failed", linked };
    }
    function start(auto: boolean, url?: string) {
      if (!current() || !ready() || status.state === "running" || (!auto && !access().owner)) return;
      if (status.linked ? url !== undefined : !url || !geniusURL(url)) return;
      if (auto && delivered) return;
      // A manual add also supersedes a late delivery from the form.
      delivered = true;
      automatic = auto;
      task = Promise.resolve().then(() => run(url)).catch((): TriviaStatus => ({
        state: "failed", linked: status.linked,
      })).then(result => {
        automatic = false;
        notify(result);
      });
      notify({ state: "running", linked: status.linked });
    }
    const owner: OwnerTrivia = {
      read: () => ({ ...status }),
      subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
      generate(url) { start(false, url); },
    };
    return {
      identity, revision, order, retire: () => service.cancel(), submissionId: post.submissionId, owner,
      deliver: (url: string) => start(true, url),
      settled: () => task,
      study: () => current() ? structuredClone(verified) : undefined,
    };
  }
  function register(post: TriviaPublication, host: Simulation, order = 1) {
    if (post.communityId !== communityId || !post.postId || !post.submissionId || !host.post.postRevision || post.postRevision !== host.post.postRevision)
      throw Error("trivia_publication_invalid");
    const version = JSON.stringify([post.postId, post.postRevision]);
    const prior = revisions.get(version);
    if (prior) return prior;
    const previous = posts.get(post.postId);
    if (!Number.isSafeInteger(order) || order <= (previous?.order ?? 0)) throw Error("trivia_publication_order");
    const record = create({ ...post }, host, order);
    previous?.retire();
    revisions.set(version, record);
    posts.set(post.postId, record);
    return record;
  }
  function published(event: TriviaPublication & { url: string }) {
    const record = posts.get(event.postId);
    if (event.communityId === communityId && record && record.submissionId === event.submissionId && record.revision === event.postRevision)
      record.deliver(event.url);
  }
  return { register, published, ready, reserved: () => budget.reserved };
}
