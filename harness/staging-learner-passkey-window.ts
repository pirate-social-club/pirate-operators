// r4. One attended sign-in and sign-out for one disposable staging learner.
// For lead review before any use. Never CI, never production. An agent chooses
// every action from a screenshot. See r4/attended-window.ts and the guide.
import { createRequire } from "node:module";
import {
  AttendedStop,
  STAGING_ORIGIN,
  blockerText,
  openAttendedWindow,
  type AttendedWindow,
  type Browser,
} from "./attended-window.ts";

async function run(args: readonly string[]): Promise<void> {
  if (args.length !== 1 || args[0] !== `--origin=${STAGING_ORIGIN}`)
    throw new AttendedStop("origin_not_allowed");
  if (!process.stdin.isTTY) throw new AttendedStop("no_operator_at_terminal");
  const { chromium } = createRequire(new URL("../apps/web/package.json", import.meta.url))(
    "@playwright/test",
  ) as { chromium: { launch(options: Record<string, unknown>): Promise<Browser> } };
  // Default isolated launch. No profile, channel, extra switch or debug port.
  const browser = await chromium.launch({ headless: false });
  let learner: AttendedWindow | undefined;
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      screen: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      acceptDownloads: false,
    });
    learner = await openAttendedWindow({ browser, context, siteOrigin: STAGING_ORIGIN });
    await learner.signIn();
    await learner.signOut();
  } catch (error) {
    throw new AttendedStop(
      learner?.haltCode() ?? (error instanceof AttendedStop ? error.code : "unexpected_error"),
    );
  } finally {
    const deleted = learner
      ? await learner.dispose()
      : await browser.close().then(
          () => true,
          () => false,
        );
    if (learner?.sessionMayRemain())
      console.error("A staging session may still exist on the server. Tell the lead.");
    if (deleted) console.log("Deleted the test passkey, screenshots, context and browser.");
    else {
      console.error("Deletion was not confirmed. Close the test window and tell the lead.");
      process.exitCode = 1;
    }
  }
}

try {
  await run(process.argv.slice(2));
  console.log("Finished. Staging showed one sign-in and one sign-out.");
} catch (error) {
  const code = error instanceof AttendedStop ? error.code : "unexpected_error";
  console.error([`stopped with ${code}`, ...blockerText(code)].join("\n"));
  process.exitCode = 1;
}
