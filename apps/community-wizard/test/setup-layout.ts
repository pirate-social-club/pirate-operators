// Layout probe for setup pages, shared by the Storybook check and the
// installed-route browser tests. Evaluated in the page; returns problems.
// At every width each heading, review value and action must fit across the
// viewport with no horizontal scrolling. Review values and record names
// must not be cut off, unless a tap opens the name. From the lg breakpoint (1024 px) the step rail is a 280 px column
// beside the page; below it the steps sit above the page.
export function setupLayoutProblems({ rail }: { rail: boolean }): string[] {
  const width = innerWidth;
  const height = innerHeight;
  const problems: string[] = [];
  const name = (el: Element) => (el.textContent || el.getAttribute("aria-label") || el.tagName).trim().replace(/\s+/g, " ").slice(0, 60);
  // Settings and expanded approval details can be taller than the screen.
  const reachable = (el: Element, what: string) => {
    const r = el.getBoundingClientRect();
    const top = r.top + scrollY;
    if (r.width === 0 || r.height === 0) problems.push(`${what} "${name(el)}" has no size`);
    else if (r.left < -0.5 || r.right > width + 0.5 || top < -0.5 || top + r.height > page.scrollHeight + 0.5)
      problems.push(`${what} "${name(el)}" cannot be scrolled into the ${width}x${height} view`);
  };
  const inside = (el: Element, what: string) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) problems.push(`${what} "${name(el)}" has no size`);
    else if (r.left < -0.5 || r.right > width + 0.5 || r.top < -0.5 || r.bottom > height + 0.5)
      problems.push(`${what} "${name(el)}" outside the ${width}x${height} view at ${Math.round(r.left)},${Math.round(r.top)}-${Math.round(r.right)},${Math.round(r.bottom)}`);
  };
  // Storybook keeps its own hidden headings outside the story root.
  const scope = document.querySelector("#storybook-root") ?? document;
  const page = document.scrollingElement!;
  const checkWidth = () => {
    if (page.scrollWidth > width + 0.5) problems.push(`page scrolls horizontally: ${page.scrollWidth} > ${width}`);
  };
  const checkValue = (dd: Element) => {
    if (dd.closest("details")) reachable(dd, "review value");
    else inside(dd, "review value");
    if (dd.scrollWidth > dd.clientWidth + 0.5) problems.push(`review value "${name(dd)}" is cut off`);
  };
  checkWidth();
  for (const h of scope.querySelectorAll("h1")) inside(h, "heading");
  for (const dd of scope.querySelectorAll("main dd")) {
    if (!dd.closest("details:not([open])")) checkValue(dd);
  }
  // Collapsed content need not have layout boxes. Check it expanded at this
  // width, then restore the page for the next screenshot or interaction.
  for (const details of scope.querySelectorAll<HTMLDetailsElement>("main details:not([open])")) {
    details.open = true;
    try {
      checkWidth();
      for (const dd of details.querySelectorAll("dd")) checkValue(dd);
    } finally {
      details.open = false;
    }
  }
  // A long record value has a copy button and may be shortened. A name must be
  // readable: whole, or shortened in a button that opens it.
  for (const value of scope.querySelectorAll('main section[aria-label$=" record"] [title]'))
    if (
      value.previousElementSibling?.textContent === "Name" &&
      !value.matches("button[aria-expanded]") &&
      (value.scrollWidth > value.clientWidth + 0.5 || value.scrollHeight > value.clientHeight + 1)
    )
      problems.push(`record name "${name(value)}" is cut off`);
  for (const action of scope.querySelectorAll("main button, main a[href]"))
    if (action.closest(".setup-rows")) reachable(action, "action");
    else inside(action, "action");
  const nav = scope.querySelector('nav[aria-label="Setup steps"]');
  if (nav) {
    for (const item of nav.querySelectorAll("li")) inside(item, "step");
    const r = nav.getBoundingClientRect();
    if (rail && (Math.round(r.width) !== 280 || r.height < 400))
      problems.push(`step rail is ${Math.round(r.width)}x${Math.round(r.height)}, not a 280 px column`);
    if (!rail && Math.round(r.width) !== width)
      problems.push(`compact steps are ${Math.round(r.width)} px wide, not the full ${width}`);
  }
  return problems;
}
