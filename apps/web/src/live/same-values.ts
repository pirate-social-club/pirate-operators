/** A keyed page is mounted again for a new value only, not for a new object. */
export function sameValues<T extends object>(before: T | null, after: T | null, except?: keyof T): boolean {
  if (before === after) return true;
  if (!before || !after) return false;
  return (Object.keys(after) as (keyof T)[]).every((key) =>
    key === except || Object.is(before[key], after[key]));
}
