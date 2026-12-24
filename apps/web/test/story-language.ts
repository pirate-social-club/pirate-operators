/** A story's `beforeEach` for the live app's Arabic, which it takes from the address only. */
export function inArabic() {
  const before = location.href, url = new URL(before);
  url.searchParams.set("lang", "ar");
  history.replaceState(history.state, "", url);
  return () => history.replaceState(history.state, "", before);
}
