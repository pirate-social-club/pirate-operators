import type { Page, Route } from "@playwright/test";

/** Handles the first matching request only, like `page.route` with `times: 1`,
 * but the route stays. When Playwright removes the last route of a page it stops
 * interception, and a request that the page sends at that moment can hang until
 * it times out. The Wizard reads its state at once after a failed action. */
export async function routeFirst(page: Page, url: string, handle: (route: Route) => unknown) {
  let handled = false;
  await page.route(url, (route) => {
    if (handled) return route.fallback();
    handled = true;
    return handle(route);
  });
}
