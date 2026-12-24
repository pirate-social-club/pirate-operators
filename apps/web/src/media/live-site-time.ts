/** How far the site's clock is ahead of `performance.now()`: at least, at most. */
type Ahead = readonly [least: number, most: number];

/** The site's clock, from the `Date` of its answers. A device can have its own
 * clock wrong. It is known once two answers in a row agree. An answer that does
 * not fit, from a proxy or after the device slept, leaves it unknown until the
 * next one shows which was right. */
export function siteTime() {
  let known: Ahead | undefined, odd: Ahead | undefined;
  const both = (a: Ahead | undefined, b: Ahead): Ahead | undefined => {
    const least = Math.max(a?.[0] ?? Infinity, b[0]), most = Math.min(a?.[1] ?? -Infinity, b[1]);
    // Half a second for clocks that drift apart.
    return least <= most + 500 ? [least, most] : undefined;
  };
  return {
    /** `sentAt` is `performance.now()` from before the request. */
    heard(date: string | null, sentAt: number) {
      const at = Date.parse(date ?? "");
      if (Number.isNaN(at)) return;
      // It was written after the request left, and names its second only.
      const ahead: Ahead = [at - performance.now(), at + 1_000 - sentAt];
      if (both(known, ahead)) odd = undefined;
      else {
        const agreed = both(odd, ahead);
        if (agreed) known = agreed;
        odd = agreed ? undefined : ahead;
      }
    },
    now: () => known && !odd ? known[0] + performance.now() : undefined,
  };
}
