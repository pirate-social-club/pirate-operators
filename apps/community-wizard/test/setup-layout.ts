// Layout probe for setup pages, shared by the Storybook check and the
// installed-route browser tests. Evaluated in the page; returns problems.
// At phone width every heading, review value and action must sit inside the
// viewport with no horizontal scrolling, and review values must not be cut
// off. At desktop width the step rail stays a 280 px column beside the page.
export function setupLayoutProblems({ desktop }: { desktop: boolean }): string[] {
  const width = innerWidth;
  const height = innerHeight;
  const problems: string[] = [];
  const name = (el: Element) => (el.textContent || el.getAttribute("aria-label") || el.tagName).trim().replace(/\s+/g, " ").slice(0, 60);
  const inside = (el: Element, what: string) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) problems.push(`${what} "${name(el)}" has no size`);
    else if (r.left < -0.5 || r.right > width + 0.5 || r.top < -0.5 || r.bottom > height + 0.5)
      problems.push(`${what} "${name(el)}" outside the ${width}x${height} view at ${Math.round(r.left)},${Math.round(r.top)}-${Math.round(r.right)},${Math.round(r.bottom)}`);
  };
  // Storybook keeps its own hidden headings outside the story root.
  const scope = document.querySelector("#storybook-root") ?? document;
  const page = document.scrollingElement!;
  if (page.scrollWidth > width + 0.5) problems.push(`page scrolls horizontally: ${page.scrollWidth} > ${width}`);
  for (const h of scope.querySelectorAll("h1")) inside(h, "heading");
  for (const dd of scope.querySelectorAll("main dd")) {
    inside(dd, "review value");
    if (dd.scrollWidth > dd.clientWidth + 0.5) problems.push(`review value "${name(dd)}" is cut off`);
  }
  for (const action of scope.querySelectorAll("main button, main a[href]")) inside(action, "action");
  const nav = scope.querySelector('nav[aria-label="Setup steps"]');
  if (nav) {
    for (const item of nav.querySelectorAll("li")) inside(item, "step");
    const r = nav.getBoundingClientRect();
    if (desktop && (Math.round(r.width) !== 280 || r.height < 400))
      problems.push(`desktop step rail is ${Math.round(r.width)}x${Math.round(r.height)}, not a 280 px column`);
  }
  return problems;
}
