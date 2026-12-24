# Repeats the failing case ROUNDS times in one setup and prints what each round measured.
import sys
p=sys.argv[1];s=open(p).read()
a='  await t.test("a write given up as lost that still ends is replaced at the next tick", async () => {'
b='  await t.test("a removal given up as lost that still ends is made up for at the next tick"'
i=s.index(a);j=s.index(b)
s=s[:i]+'''  await t.test("measured rounds", async () => {
    const delay = Number(process.env.READ_DELAY ?? 0), rounds: Record<string, unknown>[] = [];
    const wrap = <T extends object>(target: T, own: Record<string, (value: Function) => unknown>): T => new Proxy(target, {
      get(real, name) {
        const value: unknown = Reflect.get(real, name);
        if (typeof value !== "function") return value;
        return own[String(name)]?.(value.bind(real)) ?? value.bind(real);
      } });
    const slowDb = wrap(db, { withSession: (open) => (...args: unknown[]) => wrap(open(...args) as object, {
      batch: (batch) => async (...rest: unknown[]) => { await new Promise((d) => setTimeout(d, delay)); return batch(...rest) as unknown; } }) });
    for (let round = 0; round < Number(process.env.ROUNDS ?? 20); round++) {
      await later(10 * 60_000);
      const old = now, begun = performance.now(), { bucket: hanging, open } = slow();
      let put: number | undefined, stamp: number | undefined;
      const watched = wrap(hanging, { put: (write) => (...args: unknown[]) => {
        put = performance.now() - begun; stamp = (JSON.parse(String(args[1])) as { savedAt: number }).savedAt; return write(...args) as unknown; } });
      const said = await saveCheckedState({ store, db: delay ? slowDb : db, bucket: watched, communityId, now: () => now, patience: 20 }),
        reachedInTime = put !== undefined;
      await later(6 * 60_000);
      const saves = await save(), newer = now;
      open();
      const from = performance.now();
      let oldSeen = true;
      await until(async () => (await loaded()).savedAt === old).catch(() => { oldSeen = false; });
      const oldMs = performance.now() - from;
      await until(async () => (await save()) === "saved").catch(() => {});
      rounds.push({ round, said, saves, reachedInTime, putMs: put && Math.round(put), stampIsOld: stamp === old, stampIsNewer: stamp === newer, oldSeen, oldMs: Math.round(oldMs) });
    }
    for (const round of rounds) console.log("ROUND " + JSON.stringify(round));
  });
});
'''
open(p,"w").write(s)
