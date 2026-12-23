import { BaseError, HttpRequestError, LimitExceededRpcError, TimeoutError, type Hex, type PublicClient } from "viem";
import { insist } from "./common.ts";

/** How long one safe block and the answers read at it may be used again,
 * counted from the moment the block was asked for. */
export const SAFE_VIEW_MS = 5_000;
const VIEWS = 32;
const ANSWERS = 512;

/** What a view belongs to. Another community, configuration or endpoint never
 * shares anything with it. */
export interface SafeViewScope {
  communityId: string;
  /** Digest of what the caller checks against, such as its Directory profile.
   * Callers compare the configuration they find by themselves, at every use. */
  configuration: string;
  endpoint: string;
}
interface View {
  askedAt: number;
  number: bigint;
  head: unknown;
  /** Asked together with the block. Never kept apart from it. */
  chainId: number;
  answers: Map<string, { answer: unknown; arrivals: number }>;
  /** How many live answers have arrived. A look at a block proves only what had
   * arrived before it was asked for. */
  arrivals: number;
  /** The hash seen at each height. Two of them at one height end the view. */
  hashes: Map<bigint, Hex>;
  /** Set for good, also for a use that is still running on it. */
  ended: boolean;
}
/** The endpoint did not answer. Asking everything again would only add load. */
const outage = (error: unknown) =>
  error instanceof BaseError &&
  !!error.walk((e) => e instanceof HttpRequestError || e instanceof TimeoutError || e instanceof LimitExceededRpcError);

/** A contract's description is long and constant, so its place in the question
 * is taken by a number of its own. Another description is another question. */
const described = new WeakMap<object, number>();
let descriptions = 0;
/** Same question, same text. A bigint and its decimal text must differ. */
const question = (method: string, args: unknown) =>
  method +
  JSON.stringify(args, (key, value) => {
    if (typeof value === "bigint") return { bigint: String(value) };
    if (key !== "abi" || typeof value !== "object" || !value) return value;
    if (!described.has(value)) described.set(value, ++descriptions);
    return described.get(value);
  });

/**
 * One checked safe block, with the chain's answers at that block, for readers
 * that EXPLICITLY ask for it. Every other reader stays live. What must see the
 * present chain never comes here: the last look before a broadcast, a paid pin,
 * a reservation or a payment, and every renewal of a permission.
 *
 * Only the block and answers are kept, never a verdict: callers judge times,
 * permission windows and the age of the block by their own clock at every use.
 * Only finished answers are kept, so nobody waits for another visitor's request.
 */
export function safeViews(now: () => number = Date.now) {
  const views = new Map<string, View>(),
    configurations = new Map<string, string>();
  let forgotten = 0;
  // A clock that ran backwards says nothing about the age.
  const usable = (view: View) => {
    const age = now() - view.askedAt;
    return !view.ended && age >= 0 && age < SAFE_VIEW_MS;
  };
  const current = (id: string) => {
    const view = views.get(id);
    if (!view || usable(view)) return view;
    views.delete(id);
    return undefined;
  };
  const end = (id: string, view: View | undefined) => {
    if (!view) return;
    view.ended = true;
    if (views.get(id) === view) views.delete(id);
  };
  const keep = (id: string, view: View) => {
    views.delete(id);
    views.set(id, view);
    for (const oldest of views.keys()) {
      if (views.size <= VIEWS) break;
      views.delete(oldest);
    }
  };
  function reader(client: PublicClient, id: string, used: { remembered: boolean; outage: boolean }) {
    // This use stays on the view it began with, even when that is replaced meanwhile.
    let mine = current(id);
    // The two questions that open a view, shared only inside this one use.
    let opening: { chainId: Promise<number>; head: ReturnType<typeof client.getBlock>; done: Promise<void> } | undefined;
    const open = () => {
      if (opening) return opening;
      const askedAt = now(),
        before = forgotten,
        chainId = client.getChainId(),
        head = client.getBlock({ blockTag: "safe" });
      const done = Promise.all([chainId, head])
        .then(([chainId, head]) => {
          // Forgotten while the question was under way: it may be older than the reason.
          if (typeof head.number !== "bigint" || !head.hash || before !== forgotten) return;
          mine = { askedAt, chainId, number: head.number, head: structuredClone(head), answers: new Map(),
            arrivals: 0, hashes: new Map([[head.number, head.hash]]), ended: false };
          // A slower question never replaces the answer to a later one.
          const other = views.get(id);
          if (!other || other.askedAt <= askedAt) keep(id, mine);
        })
        // Each caller hears of the failure of its own question.
        .catch((error) => { used.outage ||= outage(error); })
        .finally(() => { opening = undefined; });
      return (opening = { chainId, head, done });
    };
    const answered = async (
      method: "getCode" | "readContract" | "call" | "getBlock" | "getTransactionReceipt",
      args: { blockNumber?: bigint },
    ) => {
      const live = async () => {
        try {
          return await (client[method] as (args: unknown) => Promise<unknown>)(args);
        } catch (error) {
          used.outage ||= outage(error);
          throw error;
        }
      };
      const view = mine;
      const pinned = method === "getTransactionReceipt" ||
        (typeof args?.blockNumber === "bigint" && !!view && args.blockNumber <= view.number);
      if (!view || !pinned || !usable(view)) return live();
      const key = question(method, args),
        // Its hash names a block by itself, so a plain look needs no later look.
        look = method === "getBlock" && !(args as { includeTransactions?: boolean }).includeTransactions,
        kept = view.answers.get(key);
      if (kept && (!look || kept.arrivals === view.arrivals)) {
        used.remembered = true;
        return structuredClone(kept.answer);
      }
      const arrivals = view.arrivals;
      let answer: unknown;
      try {
        answer = await live();
      } catch (error) {
        // A revert is an answer about the block too. No answer at all is none.
        if (!look && !outage(error)) view.arrivals++;
        throw error;
      }
      if (!look) view.arrivals++;
      if (method === "getBlock") {
        const { hash } = answer as { hash?: Hex }, seen = view.hashes.get(args.blockNumber!);
        if (!hash || (seen && seen !== hash)) {
          end(id, view);
          return answer;
        }
        view.hashes.set(args.blockNumber!, hash);
      }
      if (method === "getTransactionReceipt" &&
        !((answer as { blockNumber?: bigint })?.blockNumber! <= view.number)) return answer;
      if (kept || view.answers.size < ANSWERS) view.answers.set(key, { answer: structuredClone(answer), arrivals });
      return answer;
    };
    const method = (name: Parameters<typeof answered>[0]) => ({
      enumerable: true,
      value: (args: { blockNumber?: bigint }) => answered(name, args),
    });
    return Object.create(client, {
      getChainId: {
        enumerable: true,
        async value() {
          const view = current(id);
          if (!view) return open().chainId;
          mine = view;
          used.remembered = true;
          return view.chainId;
        },
      },
      getCode: method("getCode"),
      readContract: method("readContract"),
      call: method("call"),
      getTransactionReceipt: method("getTransactionReceipt"),
      getBlock: {
        enumerable: true,
        async value(args?: { blockTag?: string; blockNumber?: bigint; includeTransactions?: boolean }) {
          if (args?.blockTag !== "safe" || args.includeTransactions) return answered("getBlock", args ?? {});
          const view = (mine = current(id));
          if (view) {
            used.remembered = true;
            return structuredClone(view.head);
          }
          const { head: asked, done } = open(),
            head = await asked;
          await done;
          return head;
        },
      },
    }) as PublicClient;
  }
  return {
    /** Runs one check on the remembered view. A refusal is never owed to what
     * was remembered: the view ends and the check runs once more, live. So
     * `check` may run twice. It must not send, spend or decide anything; a
     * cache row it writes again is harmless. An endpoint
     * that does not answer is reported at once, not asked everything again. If
     * a check tolerates that silence and then refuses, its refusal may rest on
     * the view: for seconds at most, and only ever towards no. */
    async read<T>(client: PublicClient, scope: SafeViewScope, check: (client: PublicClient) => Promise<T>): Promise<T> {
      insist(scope.communityId && scope.configuration && scope.endpoint, "safe_view_scope_required", 503);
      const id = JSON.stringify([scope.communityId, scope.configuration, scope.endpoint]),
        used = { remembered: false, outage: false };
      try {
        return await check(reader(client, id, used));
      } catch (error) {
        end(id, views.get(id));
        if (!used.remembered || used.outage) throw error;
        return check(client);
      }
    },
    /** Every live reader reports the configuration it found. Another one than
     * before ends what is shared about this community. */
    seen(communityId: string, configuration: string) {
      const before = configurations.get(communityId);
      if (before === configuration) return;
      configurations.delete(communityId);
      configurations.set(communityId, configuration);
      for (const oldest of configurations.keys()) {
        if (configurations.size <= VIEWS) break;
        configurations.delete(oldest);
      }
      if (before) this.forget(communityId);
    },
    /** A planning read only fills the place of a live one that has not come yet. */
    planned(communityId: string, configuration: string) {
      if (!configurations.has(communityId)) this.seen(communityId, configuration);
    },
    /** After a broadcast of our own, or once a newer configuration was seen. */
    forget(communityId: string) {
      forgotten++;
      for (const [id, view] of [...views]) if (JSON.parse(id)[0] === communityId) end(id, view);
    },
  };
}
export type SafeViews = ReturnType<typeof safeViews>;
/** What a caller that plans or reports hands to its reader. */
export interface SharedSafeView {
  views: SafeViews;
  scope: SafeViewScope;
}
