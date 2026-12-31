/** Request-local diagnostics. Names and counts only; never URLs, arguments,
 * wallet addresses, signatures or provider response contents. */
export class RequestTiming {
  private readonly enabled: boolean;

  /** A serving lease can outlive any number of requests. Keep no samples for it. */
  constructor(mode: "request" | "disabled" = "request") {
    this.enabled = mode === "request";
  }

  private readonly started = performance.now();
  private readonly entries = new Map<string, { ms: number; count: number }>();

  /** When a call to the chain was open. Those asked together overlap. */
  private readonly chain: [number, number][] = [];

  /** One answer of the chain, just received, by any client of this request. */
  readonly chainCall = (method: string, ms: number) => {
    if (!this.enabled) return;
    const now = performance.now();
    this.record(`rpc_${method}`, ms);
    this.chain.push([now - ms, now]);
  };

  /** The chain on the clock: how long at least one call was open, since the sums
   * by method count a batch of twelve twelve times. A round begins when no call
   * is open; the longest one says whether they are all slow or a single one is. */
  private chainOnTheClock() {
    const rounds: [number, number][] = [];
    for (const [from, to] of [...this.chain].sort((a, b) => a[0] - b[0])) {
      const last = rounds.at(-1);
      if (last && from <= last[1]) last[1] = Math.max(last[1], to);
      else rounds.push([from, to]);
    }
    const lengths = rounds.map(([from, to]) => to - from),
      open = lengths.reduce((sum, ms) => sum + ms, 0);
    return [
      `chain;dur=${open.toFixed(1)};desc="${this.chain.length} calls"`,
      `chain_longest_round;dur=${Math.max(...lengths).toFixed(1)};desc="${rounds.length} rounds"`,
    ];
  }

  record(name: string, ms: number) {
    if (!this.enabled) return;
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(name)) return;
    const entry = this.entries.get(name) ?? { ms: 0, count: 0 };
    entry.ms += ms;
    entry.count++;
    this.entries.set(name, entry);
  }

  async measure<T>(name: string, work: () => Promise<T>): Promise<T> {
    const started = performance.now();
    try {
      return await work();
    } finally {
      this.record(name, performance.now() - started);
    }
  }

  header() {
    return [
      `total;dur=${(performance.now() - this.started).toFixed(1)}`,
      ...(this.chain.length ? this.chainOnTheClock() : []),
      ...Array.from(
        this.entries,
        ([name, { ms, count }]) =>
          `${name};dur=${ms.toFixed(1)};desc="${count} calls"`,
      ),
    ].join(", ");
  }
}

/** The same database, whose requests the timing counts as `db`. Statements stay
 * those of the real one, which gets them back in a batch. */
export function timedDatabase(db: D1Database, timing: RequestTiming): D1Database {
  const real = new WeakMap<object, D1PreparedStatement>(),
    statement = (inner: D1PreparedStatement): D1PreparedStatement => {
      const outer = new Proxy(inner, {
        get(target, key) {
          const value: unknown = Reflect.get(target, key, target);
          if (typeof value !== "function") return value;
          if (key === "bind") return (...values: unknown[]) => statement(target.bind(...values));
          const call = (...args: unknown[]) => Reflect.apply(value, target, args) as Promise<unknown>;
          return key === "first" || key === "all" || key === "run" || key === "raw"
            ? (...args: unknown[]) => timing.measure("db", () => call(...args))
            : call;
        },
      });
      real.set(outer, inner);
      return outer;
    },
    over = <T extends D1Database | D1DatabaseSession>(database: T): T =>
      new Proxy(database, {
        get(target, key) {
          const value: unknown = Reflect.get(target, key, target);
          if (typeof value !== "function") return value;
          if (key === "prepare") return (sql: string) => statement(target.prepare(sql));
          if (key === "batch")
            return (all: D1PreparedStatement[]) =>
              timing.measure("db", () => target.batch(all.map((one) => real.get(one) ?? one)));
          if (key === "withSession")
            return (...args: unknown[]) => over(Reflect.apply(value, target, args) as D1DatabaseSession);
          return (...args: unknown[]) => Reflect.apply(value, target, args) as unknown;
        },
      });
  return over(db);
}
