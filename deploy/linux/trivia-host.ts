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
type Session = () => string | undefined;
export type Service = "genius" | "openrouter";
export interface TriviaInstallation {
  community: string;
  connections: Omit<Settings, "authorize" | "beforeReplace" | "controllerRevision">;
  owner(): string | undefined;
  // The Directory's origin controllerRevision, from the same block as the
  // controller behind owner(). Every transfer raises it, including one that
  // hands the community back. Not the configuration revision, which any
  // change of settings raises.
  controllerRevision(): bigint | undefined;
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

interface Page { holder: string; busy: boolean; authorize: () => void; opened: Promise<Connections> }
// Pages that were never closed give way to new ones.
const maxPages = 8;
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
  const pages = new Map<string, Page>();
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
  function controllerRevision() {
    live();
    let revision;
    try { revision = input.controllerRevision(); } catch { throw new TriviaFault("denied"); }
    requireJob(typeof revision === "bigint" && revision > 0n, "denied");
    return String(revision);
  }
  function principal(session: Session, expected?: string) {
    const id = owner();
    requireJob(session() === id && (!expected || expected === id), "denied");
    return id;
  }
  function holder(session: Session) {
    return JSON.stringify([principal(session), controllerRevision()]);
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
      const saved = snapshot?.router.saved, controller = controllerRevision();
      // Both keys were typed in under the snapshot's controller. It must still
      // be the current one at every prepare, admit and call.
      requireJob(!changing && snapshot?.controller === controller && snapshot.genius.saved && saved, "denied");
      return { controllerRevision: controller, geniusGeneration: snapshot.genius.generation, routerGeneration: snapshot.router.generation,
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
  const settings = {
    // What is saved. A check that nobody has saved yet never shows here.
    read: (kind: Service, session: Session) => track(async () => {
      const current = holder(session);
      const view = await reader![kind].read();
      requireJob(holder(session) === current, "denied");
      return view;
    }),
    // An unsaved check stays with the page, service, account and controller
    // revision that made it. Each request brings its own session, checked
    // until it returns.
    act: (kind: Service, session: Session, id: string, body: Record<string, unknown>) => track(async () => {
      const current = holder(session);
      const authorize = () => requireJob(holder(session) === current, "denied");
      const key = JSON.stringify([current, kind, id]);
      if (body.op === "close") {
        await retire(key);
        return { state: "ok" };
      }
      for (const [other, page] of pages) if (!page.busy && page.holder !== current) void retire(other);
      let page = pages.get(key);
      requireJob(!page?.busy, "busy");
      if (!page) {
        if (pages.size >= maxPages) {
          const idle = [...pages].find(([, item]) => !item.busy);
          requireJob(idle, "busy");
          void retire(idle[0]);
        }
        const added: Page = { holder: current, busy: true, authorize, opened: openTriviaConnections({
          ...connections, controllerRevision, authorize: () => added.authorize(), beforeReplace: invalidate }) };
        pages.set(key, page = added);
      }
      page.busy = true;
      page.authorize = authorize;
      try {
        const result = await (await page.opened)[kind].act(body);
        authorize();
        return result;
      } catch (error) {
        // A page that could not open must not refuse every later attempt.
        await page.opened.catch(() => { if (pages.get(key) === page) pages.delete(key); });
        throw error;
      } finally { page.busy = false; }
    }),
  };
  // Clears an unsaved key at once, then waits for a write already under way.
  function retire(key: string) {
    const page = pages.get(key);
    pages.delete(key);
    return page?.opened.then(opened => opened.dispose(), () => {});
  }
  let closing: Promise<void> | undefined;
  function close() {
    if (closing) return closing;
    closed = true;
    stop.abort();
    closing = (async () => {
      try {
        await Promise.allSettled([...work, ...Array.from(pages.keys(), retire), reader?.dispose()]);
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
    reader = await openTriviaConnections({ ...connections, controllerRevision });
    await held();
    db = new DatabaseSync(join(connections.root, "community-trivia", "jobs.db"));
    const store = triviaStore(db, community, () => { throw new TriviaFault("denied"); }, authority);
    const requests = store.privateRequests;
    store.recover();
    function command(id: string, session: Session, action: Command) {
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
