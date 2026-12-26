// The rule of the game, without storage or chain. Amounts are whole coins.
//
// A member's coins follow from the set of days they took part, never from the
// order in which results arrive. So a dance judged a week later still counts
// for the day it was danced and mends the streak around it.

/** The app's shared learning day, clock version 1: 17:00 UTC to 17:00 UTC
 * (pirate-operators, docs/contracts/learning-records.md, section 5). */
export const EPOCH = 1_793_552_400;
export const DAY = 86_400;
export const dayOf = (seconds: number) => Math.floor((seconds - EPOCH) / DAY);
/** The Monday of that day's week. A day is called after the one on which it
 * ends; day 0 ended on Monday, 2 November 2026. */
export const mondayOf = (day: number) => Math.floor(day / 7) * 7;

/** What the owner decides. Changes apply from a day on, never backwards. */
export interface Rules { from: number; perDay: number; streak: boolean }

/** 10% more per day in a row, double from day eleven on. */
export const daily = (r: Rules, position: number) => r.streak ? Math.floor((r.perDay * Math.min(10 + position - 1, 20)) / 10) : r.perDay;
/** Five days' worth on day 7, twenty days' worth on day 30 and every 30 after. */
export const bonus = (r: Rules, position: number) => !r.streak ? 0 : position === 7 ? r.perDay * 5 : position % 30 === 0 ? r.perDay * 20 : 0;
export const nextBonus = (r: Rules, position: number) => {
  if (!r.streak) return null;
  const day = bonusDay(position);
  return { day, coins: bonus(r, day) };
};
const bonusDay = (position: number) => (position < 7 ? 7 : (Math.floor(position / 30) + 1) * 30);
/** The next bonus by the rules of the day on which it falls, if the streak goes
 * on from `first`, the next day that can still count. */
export const upcoming = (rules: readonly Rules[], position: number, first: number) => nextBonus(ruleOn(rules, first + bonusDay(position) - position - 1), position);

export interface Earned { day: number; position: number; coins: number; bonus: number }
/** What a set of days is worth. Days must be sorted and distinct. */
export function earned(days: readonly number[], rules: readonly Rules[]): Earned[] {
  let position = 0, before = NaN;
  return days.map((day) => {
    position = day === before + 1 ? position + 1 : 1;
    before = day;
    const r = ruleOn(rules, day);
    return { day, position, coins: daily(r, position), bonus: bonus(r, position) };
  });
}
/** What one more day brings: its own coins, and what it adds to the days after
 * it when it mends a streak. Never less than nothing, so coins that were once
 * earned stay earned whatever arrives later. */
export function brings(days: readonly number[], day: number, rules: readonly Rules[]) {
  const before = earned(days, rules), after = earned([...days, day].sort((a, b) => a - b), rules);
  const sum = (e: Earned[], f: (d: Earned) => number) => e.reduce((s, d) => s + f(d), 0);
  const all = Math.max(0, sum(after, (d) => d.coins + d.bonus) - sum(before, (d) => d.coins + d.bonus));
  const extra = Math.min(all, Math.max(0, sum(after, (d) => d.bonus) - sum(before, (d) => d.bonus)));
  return { coins: all - extra, bonus: extra };
}
export function ruleOn(rules: readonly Rules[], day: number): Rules {
  const r = rules.filter((x) => x.from <= day).sort((a, b) => b.from - a.from)[0];
  if (!r) throw new Error("coin_not_started");
  return r;
}

/** For setup: how many days the coins last if this many members never miss one. */
export function lasts(coins: number, members: number, r: Omit<Rules, "from">): number {
  const rule = { ...r, from: 0 };
  let left = coins, days = 0;
  for (; days < 3650; days++) {
    left -= members * (daily(rule, days + 1) + bonus(rule, days + 1));
    if (left < 0) break;
  }
  return days;
}
