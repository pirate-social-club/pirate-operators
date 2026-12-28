import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as Effect from "effect/Effect";
import { insist } from "../../packages/community/common.ts";
import { requireJob, TriviaFault } from "../../services/song-trivia-machine.ts";
import { englishMaxCents } from "../../services/song-trivia-prompts.ts";
import { triviaStore, type ConnectionPair, type ExecutionQuote, type PrivateAuthority } from "../../services/song-trivia-sqlite.ts";
import { triviaStep, type Simulation } from "../../services/song-trivia-step.ts";
import type { AcceptedOrder } from "../../services/trivia-publication-order.ts";
import { publicationRevision, type PublicationEvidence } from "../../services/trivia-publication-revision.ts";
import { openTriviaConnections } from "./trivia-connections.ts";
import { openTriviaWitness, type TriviaWitness } from "./trivia-witness.ts";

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
  /** The site's own record of a published song. The witness keeps it before
   * publication() may rely on it. */
  order?(post: string): AcceptedOrder | undefined;
  publication(post: string, order?: AcceptedOrder): PublicationEvidence | undefined;
  /** The post that this account reserved with this submission. */
  submission?(submission: string, account: string): string | undefined;
  // Synchronous installation fence. The ceiling includes reservations already
  // represented by this community's UTC ledger. It is not an account balance.
  quote(pair: ConnectionPair): ExecutionQuote | undefined;
  /** Reads current prices and credit, for quote() to answer from. */
  prepareQuote?(pair: ConnectionPair, reserved: (day: number) => number, connections: Connections): Promise<void>;
  /** The saved key's total at the provider in nano-USD. Null if it cannot be read.
   * An installation without this port never settles an unanswered call. */
  usage?(router: number, connections: Connections): Promise<number | null>;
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
export interface SongView { revision: string; state: string; linked?: boolean; request?: string; added?: number }
// No answer can still arrive after this time. The provider's total then shows
// whether the lost call cost anything. Without that total, a day must pass.
const settleAfter = 10 * 60_000, settleBlind = 24 * 60 * 60_000;
const linkLifetime = 7 * 24 * 60 * 60_000;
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
  let witness: TriviaWitness;
  let store: ReturnType<typeof triviaStore>;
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
    await raise();
  }
  // Kept on disk before anything relies on the higher revision.
  async function raise() {
    let seen;
    try { seen = input.controllerRevision(); } catch { return; }
    if (typeof seen === "bigint" && seen > BigInt(witness.controller())) await witness.raiseController(String(seen));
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
    // Also refuses an old answer of the Directory after a restart.
    requireJob(typeof revision === "bigint" && revision > 0n && revision >= BigInt(witness.controller()), "denied");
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
    try { return publicationRevision(community, id, input.publication(id, witness.song(id))); }
    catch { throw new TriviaFault("denied"); }
  }
  async function observe(id: string) {
    if (!input.order) return;
    let seen;
    try { seen = input.order(id); } catch { throw new TriviaFault("denied"); }
    requireJob(seen, "denied");
    await witness.accept(id, seen);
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
    await price(pair);
    requireJob(!closed && !changing && version === epoch, "denied");
    snapshot = pair;
    return version;
  }
  async function price(pair: typeof snapshot) {
    const saved = pair?.router.saved;
    if (!saved || !pair?.genius.saved || !input.prepareQuote) return;
    // Without a price quote() has no answer, and that refuses the work.
    await input.prepareQuote({ geniusGeneration: pair.genius.generation, routerGeneration: pair.router.generation, model: saved.model },
      store.reservedOn, reader!).catch(() => {});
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
    witness: {
      sent: id => !!witness.call(id),
      holds: post => witness.calls().some(([, call]) => call.open && call.post === post),
      reserved: day => witness.reserved(day),
    },
  };
  function settingsReady() {
    try { return !!authority.quote(authority.settings()); } catch { return false; }
  }

  // An authenticated settings page gets only its own service. No raw
  // credentials, custody operations or checked hints go to the job store.
  const settings = {
    // What is saved. A check that nobody has saved yet never shows here.
    read: (kind: Service, session: Session) => track(async () => {
      await raise();
      const current = holder(session);
      const view = await reader![kind].read();
      requireJob(holder(session) === current, "denied");
      return view;
    }),
    // An unsaved check stays with the page, service, account and controller
    // revision that made it. Each request brings its own session, checked
    // until it returns.
    act: (kind: Service, session: Session, id: string, body: Record<string, unknown>) => track(async () => {
      await raise();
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
        await witness?.drain();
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
    witness = await openTriviaWitness({ root: connections.root, lease: connections.lease, community });
    reader = await openTriviaConnections({ ...connections, controllerRevision });
    await held();
    db = new DatabaseSync(join(connections.root, "community-trivia", "jobs.db"));
    store = triviaStore(db, community, () => { throw new TriviaFault("denied"); }, authority);
    const requests = store.privateRequests;
    store.recover();
    store.restart(witness.calls(), input.now());
    function command(id: string, session: Session, action: Command) {
      return track(async () => {
        await raise();
        const actor = principal(session);
        await observe(id);
        principal(session, actor);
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

    // What the screens see. A read never changes a request.
    function view(id: string, actor: string, request?: string): SongView {
      const post = published(id), revision = post.postRevision;
      const { state, ...found } = requests.inspect(post, actor, request) as { state: string; request?: string; added?: number };
      if (state === "unconfirmed") return { revision, state };
      const linked = store.linked(post);
      if (state === "none" && store.links.has(id)) return { revision, state: "running", linked };
      const shown = state === "stale" || state === "abandoned" ? "failed" : state === "prepared" ? "held" : state;
      return { revision, state: shown, linked, ...(shown !== "held" && found.request ? { request: found.request } : {}),
        ...(found.added === undefined ? {} : { added: found.added }) };
    }
    const songs = {
      ready: (session: Session) => track(async () => {
        await raise();
        const actor = principal(session);
        await refresh();
        principal(session, actor);
        try { authority.settings(); return { ready: true }; } catch { return { ready: false }; }
      }),
      read: (id: string, session: Session, request?: string) => track(async () => {
        await raise();
        const actor = principal(session);
        await seen(id);
        return view(id, principal(session, actor), request);
      }),
      generate: (id: string, session: Session, action: { revision: string; request: string; url?: string }) => track(async () => {
        await raise();
        const actor = principal(session);
        await seen(id);
        principal(session, actor);
        const { revision, request, url } = action;
        const post = published(id);
        insist(post.postRevision === revision, "trivia_song_changed", 409);
        if (!requests.findRequest(post, actor, request, url)) {
          const version = await refresh();
          await held();
          principal(session, actor);
          requireJob(version === epoch, "busy");
          insist(published(id).postRevision === revision, "trivia_song_changed", 409);
          insist(settingsReady(), "trivia_not_ready", 409);
          requests.generate(post, actor, request, url);
        }
        return view(id, principal(session, actor), request);
      }),
      // The form's link. The song may not be published for a while yet.
      link: (session: Session, submission: string, url: string) => track(async () => {
        await raise();
        const actor = principal(session), post = input.submission?.(submission, actor);
        insist(post, "trivia_song_missing", 404);
        await refresh();
        await held();
        principal(session, actor);
        let controller;
        try { controller = authority.settings().controllerRevision; } catch { insist(false, "trivia_not_ready", 409); }
        return store.links.keep(submission, post, actor, controller!, url, input.now());
      }),
      /** For the public page. Nothing about sources, explanations, owners or money. */
      questions: (id: string) => track(async () => {
        await observe(id);
        const quiz = store.study(published(id));
        return quiz && { revision: quiz.revision, questions: quiz.questions.map(q => ({ id: q.id, prompt: q.prompt,
          options: q.choices.map((text, i) => ({ id: q.choiceIds[i]!, text })), correctOptionId: q.answerId })) };
      }),
    };
    async function seen(id: string) {
      try { await observe(id); published(id); }
      catch (error) {
        if (error instanceof TriviaFault && error.code === "denied") insist(false, "trivia_song_missing", 404);
        throw error;
      }
    }

    // Ends an unanswered call. It never sends anything again, and the day keeps
    // the whole reservation, so waiting only decides when a new press is possible.
    async function settle() {
      // A stop after the result was stored and before the witness heard of it.
      for (const [id, call] of witness.calls()) if (call.open && store.known(id) === "done") await witness.settled(id);
      if (!input.usage) return;
      for (const [id, call] of witness.calls()) {
        if (!call.open) continue;
        const phase = store.known(id);
        if (phase === "reading" || phase === "dispatched") continue;
        const age = input.now() - call.at;
        if (age < settleAfter) continue;
        const total = call.before === null ? null : await input.usage(call.router, reader!).catch(() => null) ?? null;
        if (total === null && age < settleBlind) continue;
        await witness.settled(id, total === null ? null : Math.ceil(Math.max(0, total - call.before!) / 10_000_000));
      }
      // Without an open call here, nothing more can come of it. That includes a
      // stop after the ledger's note and before the witness, when nothing was sent.
      for (const id of store.uncertain()) if (!witness.call(id)?.open) store.settle(id);
    }
    async function startLinks() {
      for (const link of store.links.all()) {
        let actor;
        try {
          actor = owner();
          requireJob(actor === link.owner && controllerRevision() === link.controller && input.now() - link.at < linkLifetime, "denied");
        } catch { store.links.drop(link.post); continue; }
        try { await observe(link.post); published(link.post); }
        catch (error) {
          if (error instanceof TriviaFault && error.code === "denied") continue; // Not published yet.
          throw error;
        }
        const version = await refresh();
        await held();
        requireJob(version === epoch, "denied");
        try { store.links.generate(published(link.post), actor, link.url); }
        catch (error) {
          if (!(error instanceof TriviaFault) || ["storage", "corrupt", "fenced"].includes(error.code)) throw error;
          store.links.drop(link.post);
        }
      }
    }

    // A later wake needs a fresh queue snapshot, even if the previous batch
    // is still running. Each explicit wake owns at most 32 claims.
    let tail: Promise<unknown> = Promise.resolve();
    function wake() {
      const prior = tail;
      const task = track(async () => {
        await prior;
        live();
        await settle();
        await startLinks();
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
              await price(snapshot); // A long song outlasts one price.
              await held();
              return version === epoch && !changing && !closed;
            },
            async sending(id) {
              // Replaced keys end the job here, before anything is sent.
              requireJob(snapshot, "denied");
              const router = snapshot.router.generation;
              const before = witness.call(id) ? null : await input.usage?.(router, reader!).catch(() => null) ?? null;
              await witness.sending(id, { ...store.sending(id), at: input.now(), before, router });
            },
            completeMs: simulation.completeMs,
            complete: request => simulation.complete(request),
          })));
          if (store.known(id) === "done") await witness.settled(id);
          if (outcome._tag === "Failure" && ["storage", "corrupt", "fenced"].includes(outcome.failure.code)) throw outcome.failure;
        }
        live();
        return { more: requests.queued().length > 0 };
      });
      tail = task.catch(() => {});
      return task;
    }
    return { close, settings, songs, command, wake };
  } catch (error) {
    await close();
    throw error;
  }
}
