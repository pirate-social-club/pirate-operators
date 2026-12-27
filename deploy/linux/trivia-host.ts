import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as Effect from "effect/Effect";
import { requireJob, TriviaFault } from "../../services/song-trivia-machine.ts";
import { englishMaxCents } from "../../services/song-trivia-prompts.ts";
import { triviaStore, type ConnectionPair, type ExecutionQuote, type PrivateAuthority } from "../../services/song-trivia-sqlite.ts";
import { triviaStep, type Simulation } from "../../services/song-trivia-step.ts";
import { publicationRevision, type PublicationEvidence } from "../../services/trivia-publication-revision.ts";
import { openTriviaConnections } from "./trivia-connections.ts";

type Connections = Awaited<ReturnType<typeof openTriviaConnections>>;
type Settings = Parameters<typeof openTriviaConnections>[0];
export interface TriviaInstallation {
  community: string;
  connections: Omit<Settings, "authorize" | "beforeReplace">;
  owner(): string | undefined;
  publication(post: string): PublicationEvidence | undefined;
  // Synchronous installation fence. The ceiling includes reservations already
  // represented by this community's UTC ledger. It is not an account balance.
  quote(pair: ConnectionPair): ExecutionQuote | undefined;
  now(): number;
  simulation: Simulation;
}
export type Command =
  | { op: "inspect" }
  | { op: "prepare"; revision: string; url?: string }
  | { op: "admit"; revision: string; request: string; url?: string }
  | { op: "receipt" | "abandon"; revision: string; request: string }
  | { op: "release"; revision: string; hold: string };

const communities = new Set<string>();
const leases = new Set<string>();

// Only created by the injected private dispatcher. The installation owns the
// lease and any real authority bridge. No polling, default provider or poster.
export async function openTriviaHost(input: TriviaInstallation) {
  const { connections, community } = input;
  const installation = connections.installationId;
  requireJob(community && !communities.has(community) && !leases.has(installation), "busy");
  communities.add(community);
  leases.add(installation);
  let closed = false, changing = false, epoch = 0;
  let snapshot: Awaited<ReturnType<Connections["snapshot"]>> | undefined;
  let reader: Connections | undefined;
  let db: DatabaseSync | undefined;
  const pages = new Set<Connections>();
  const work = new Set<Promise<unknown>>();
  const stop = new AbortController();

  function live() { requireJob(!closed, "denied"); }
  async function held() {
    try { await connections.lease.assertHeld(); }
    catch {
      snapshot = undefined;
      throw new TriviaFault("fenced");
    }
  }
  function track<T>(fn: () => Promise<T>) {
    live();
    const task = fn();
    work.add(task);
    const done = () => { work.delete(task); };
    void task.then(done, done);
    return task;
  }
  function owner() {
    live();
    let id;
    try { id = input.owner(); } catch { throw new TriviaFault("denied"); }
    requireJob(id, "denied");
    return id;
  }
  function principal(session: () => string | undefined, expected?: string) {
    const id = owner();
    requireJob(session() === id && (!expected || expected === id), "denied");
    return id;
  }
  function published(id: string) {
    live();
    try { return publicationRevision(community, id, input.publication(id)); }
    catch { throw new TriviaFault("denied"); }
  }
  // Called under the connection writer lock, immediately before replacement.
  // Never revive an earlier snapshot, including after a lost commit reply.
  function invalidate() {
    live();
    changing = true;
    epoch++;
    snapshot = undefined;
    return () => { changing = false; epoch++; };
  }
  async function refresh() {
    live();
    requireJob(!changing, "denied");
    const version = epoch;
    const pair = await reader!.snapshot();
    requireJob(!closed && !changing && version === epoch, "denied");
    snapshot = pair;
    return version;
  }
  const authority: PrivateAuthority = {
    owner(post) {
      requireJob(published(post.postId).postRevision === post.postRevision, "denied");
      return owner();
    },
    settings() {
      live();
      const saved = snapshot?.router.saved;
      requireJob(!changing && snapshot?.genius.saved && saved, "denied");
      return { geniusGeneration: snapshot.genius.generation, routerGeneration: snapshot.router.generation,
        model: saved.model, dailyCents: saved.dailyCents };
    },
    quote(pair) {
      try {
        const q = input.quote({ geniusGeneration: pair.geniusGeneration, routerGeneration: pair.routerGeneration, model: pair.model });
        const saved = snapshot?.router.saved;
        const model = saved?.check.models.find(item => item.id === pair.model);
        if (!q || !saved || !model || !Number.isSafeInteger(model.questionCents) || !Number.isSafeInteger(model.maxCents) ||
            model.maxCents < 0 || model.maxCents > saved.dailyCents) return;
        if (englishMaxCents(q.inputNanoUsd, q.outputNanoUsd, { maxCalls: 2, maxQuestions: 1 }) > model.questionCents!) return;
        return q;
      } catch { return; }
    },
    now: () => input.now(),
  };

  // An authenticated settings page gets only its own service. No raw
  // credentials, custody operations or checked hints go to the job store.
  function settings(kind: "genius" | "openrouter", session: () => string | undefined) {
    return track(async () => {
      const id = principal(session);
      const authorize = () => { principal(session, id); };
      const page = await openTriviaConnections({ ...connections, authorize, beforeReplace: invalidate });
      try { authorize(); }
      catch (error) { await page.dispose(); throw error; }
      pages.add(page);
      return {
        read: () => track(async () => {
          const view = await page[kind].read();
          authorize();
          return view;
        }),
        act: (body: Record<string, unknown>) => track(async () => {
          const result = await page[kind].act(body);
          authorize();
          return result;
        }),
        async dispose() { await page.dispose(); pages.delete(page); },
      };
    });
  }
  let closing: Promise<void> | undefined;
  function close() {
    if (closing) return closing;
    closed = true;
    stop.abort();
    closing = (async () => {
      try {
        await Promise.allSettled([...work, ...Array.from(pages, page => page.dispose()), reader?.dispose()]);
        if (db?.isOpen) db.close();
      } finally {
        snapshot = undefined;
        communities.delete(community);
        leases.delete(installation);
      }
    })();
    return closing;
  }

  try {
    reader = await openTriviaConnections(connections);
    await held();
    db = new DatabaseSync(join(connections.root, "community-trivia", "jobs.db"));
    const store = triviaStore(db, community, () => { throw new TriviaFault("denied"); }, authority);
    const requests = store.privateRequests;
    store.recover();
    function command(id: string, session: () => string | undefined, action: Command) {
      return track(async () => {
        const actor = principal(session);
        const post = published(id);
        const revision = post.postRevision;
        requireJob(action.op === "inspect" || action.revision === revision, "denied");
        async function resolve() {
          if (action.op === "abandon" || action.op === "release") {
            await held();
            principal(session, actor);
          }
          switch (action.op) {
            case "inspect": return requests.inspect(post, actor);
            case "receipt": return requests.inspect(post, actor, action.request);
            case "abandon": return requests.abandon(post, actor, { request: action.request });
            case "release": return requests.abandon(post, actor, { hold: action.hold });
            case "admit": {
              const prior = requests.prior(post, actor, action.request, action.url);
              if (prior) return prior;
              break;
            }
            case "prepare": break;
            default: throw new TriviaFault("invalid");
          }
          const version = await refresh();
          await held();
          principal(session, actor);
          requireJob(version === epoch, "denied");
          return action.op === "admit" ? requests.admit(post, actor, action.request, action.url) :
            requests.prepare(post, actor, action.url);
        }
        const result = await resolve();
        principal(session, actor);
        requireJob(published(id).postRevision === revision, "denied");
        return { revision, ...result };
      });
    }

    // A later wake needs a fresh queue snapshot, even if the previous batch
    // is still running. Each explicit wake owns at most 32 claims.
    let tail: Promise<unknown> = Promise.resolve();
    function wake() {
      const prior = tail;
      const task = track(async () => {
        await prior;
        live();
        for (const id of requests.queued()) {
          // An inconclusive read or lost lease never consumes a queued job.
          // A confirmed disconnect is different and is settled by the step.
          const version = await refresh();
          live();
          const { simulation } = input;
          const outcome = await Effect.runPromise(Effect.result(triviaStep(store, id, {
            provider: { ...simulation.provider, signal: stop.signal },
            async checkpoint() {
              await held();
              return version === epoch && !changing && !closed;
            },
            complete: request => simulation.complete(request),
          })));
          if (outcome._tag === "Failure" && ["storage", "corrupt", "fenced"].includes(outcome.failure.code)) throw outcome.failure;
        }
        live();
        return { more: requests.queued().length > 0 };
      });
      tail = task.catch(() => {});
      return task;
    }
    return { close, settings, command, wake };
  } catch (error) {
    await close();
    throw error;
  }
}
