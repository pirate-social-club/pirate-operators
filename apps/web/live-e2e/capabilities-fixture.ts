import type { Page } from "@playwright/test";
import type { CommunityCapabilities } from "../src/api-contract.ts";

/** GET /api/capabilities/opening, as the server derives it: what a page needs
 * to open, and nothing about posting. Of rewards only that the wallet has them. */
export function openingAnswer<T extends object>(full: T) {
  const { rewards, ...rest } = full as T & { rewards?: boolean; rewardsPage?: true };
  return {
    ...rest,
    ...(rewards ? { rewardsPage: true } : {}),
    creatorConnection: false,
    upload: false,
    publication: false,
    ...("publicVideoPublishing" in full ? { publicVideoPublishing: false } : {}),
  };
}

/** Both routes answer for the same community. */
export async function serveCapabilities(page: Page, origin: string, full: CommunityCapabilities) {
  await page.route(origin + "/api/capabilities", (route) => route.fulfill({ json: full }));
  await page.route(origin + "/api/capabilities/opening", (route) => route.fulfill({ json: openingAnswer(full) }));
}

/** The full answer waits, as for the chain, until it is released. */
export async function holdFullAnswer(page: Page, origin: string, answer: () => { status?: number; json: object }) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(origin + "/api/capabilities", async (route) => {
    await held;
    await route.fulfill(answer());
  });
  return async () => {
    const answered = page.waitForResponse(origin + "/api/capabilities");
    release();
    await (await answered).finished();
  };
}
