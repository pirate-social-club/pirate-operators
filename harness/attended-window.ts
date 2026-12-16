// r4. One isolated test window, driven one attended action at a time.
// For lead review before any use. Never CI, never production.
//
// The attended operator is an agent. Before each action the driver saves one
// private screenshot and prints its path. The operator looks at it, then types
// one action that names that screenshot and one point on it. The driver taps
// that point once, or explains why it refused. It never picks an action itself.
//
// A virtual WebAuthn test authenticator exists only in this window and its MOSS
// popup. It answers for 20 seconds after CREATE and after APPROVE, once each,
// and is removed after sign-in. Its credentials are never requested or read.
// Forced kills can skip cleanup. Every normal ending or coded stop runs it.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";

export const STAGING_ORIGIN = "https://v1-stage.pirate.sc";
export const REHEARSAL_ORIGIN = "https://rehearsal-v1.hnsnode.dev";
/** The only passkey origin the app delegates to, services/community-application.ts:1033. */
export const MOSS_ORIGIN = "https://account.megaeth.com";
/** packages/community/accounts.ts:181-182. */
const STATEMENT =
  "Sign in to this community. This does not join, create a creator wallet or authorize spending.";

const ANSWER_LIMIT_MS = 180_000;
const PHASE_LIMIT_MS = 900_000;
const ARMED_MS = 20_000;
const QUIET_MS = 5_000;
const MAX_TURNS = 40;

export interface ElementHandle {
  contentFrame(): Promise<Frame | null>;
  boundingBox(): Promise<{ x: number; y: number } | null>;
  isVisible(): Promise<boolean>;
  evaluate<T>(fn: (node: Element) => T): Promise<T>;
}
export interface Locator {
  all(): Promise<Locator[]>;
  click(options?: { timeout?: number }): Promise<void>;
  isVisible(): Promise<boolean>;
  isEnabled(options?: { timeout?: number }): Promise<boolean>;
  first(): Locator;
  and(other: Locator): Locator;
  getByRole(role: string, options?: Record<string, unknown>): Locator;
  getAttribute(name: string, options?: { timeout?: number }): Promise<string | null>;
  textContent(options?: { timeout?: number }): Promise<string | null>;
  allTextContents(): Promise<string[]>;
}
export interface Frame {
  url(): string;
  locator(selector: string): Locator;
  getByText(text: string | RegExp, options?: Record<string, unknown>): Locator;
  frameElement(): Promise<ElementHandle>;
  evaluateHandle<A>(fn: (arg: A) => unknown, arg: A): Promise<{ asElement(): ElementHandle | null }>;
}
export interface Page {
  goto(url: string, options?: Record<string, unknown>): Promise<unknown>;
  reload(options?: Record<string, unknown>): Promise<unknown>;
  url(): string;
  frames(): Frame[];
  mainFrame(): Frame;
  isClosed(): boolean;
  viewportSize(): { width: number; height: number } | null;
  screenshot(options: Record<string, unknown>): Promise<Buffer>;
  mouse: { click(x: number, y: number): Promise<void> };
  getByRole(role: string, options?: Record<string, unknown>): Locator;
  getByText(text: string | RegExp, options?: Record<string, unknown>): Locator;
  locator(selector: string): Locator;
  evaluate<T, A>(fn: (arg: A) => Promise<T>, arg: A): Promise<T>;
  on(event: "framenavigated" | "close", listener: () => void): void;
}
interface CdpSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
}
interface Route {
  request(): { isNavigationRequest(): boolean };
  abort(code?: string): Promise<void>;
  continue(): Promise<void>;
}
export interface Context {
  newPage(): Promise<Page>;
  pages(): Page[];
  newCDPSession(page: Page): Promise<CdpSession>;
  route(match: (url: URL) => boolean, handler: (route: Route) => Promise<void>): Promise<void>;
  on(event: "page", listener: (page: Page) => void): void;
  on(event: "close", listener: () => void): void;
  close(): Promise<void>;
}
export interface Browser {
  newContext(options: Record<string, unknown>): Promise<Context>;
  isConnected(): boolean;
  close(): Promise<void>;
}
interface Authenticator {
  session: CdpSession;
  authenticatorId: string;
}

/** Codes only. No page text, address, message or browser error is reported. */
export class AttendedStop extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`stopped with ${code}`);
    this.code = code;
  }
}

/** Fixed text for a stop the operator must not work around. */
export function blockerText(code: string): readonly string[] {
  if (["operator_blocked", "extra_condition", "extra_requirement", "handle_prompt"].includes(code))
    return [
      "Handoff blocked. A step beyond one new passkey and one plain sign-in was requested.",
      "That step is not authorized for this run. Do not complete it, retry or switch accounts.",
      "Tell the lead which kind of step it was.",
    ];
  if (
    [
      "wallet_frame",
      "unexpected_window",
      "unexpected_prompt",
      "extra_prompt",
      "moss_still_open",
      "session_without_approval",
    ].includes(code)
  )
    return [
      "Something unexpected appeared. The driver cannot tell whether it asked for anything.",
      "Approve nothing and do not retry. Tell the lead what kind of window or prompt it was.",
    ];
  return [];
}

/** Waits at most five seconds. False means the work failed or did not finish. */
export const within = (work: Promise<unknown>) =>
  Promise.race([work.then(() => true, () => false), sleep(5_000, false)]);

/** One typed answer. Ctrl-C, Ctrl-D or a closed terminal ends the wait at once. */
export async function askTerminal(
  prompt: string,
  accept: (answer: string) => boolean,
  limitMs: number,
  halted?: AbortSignal,
): Promise<string> {
  if (!process.stdin.isTTY) throw new AttendedStop("no_operator_at_terminal");
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const closed = new AbortController();
  terminal.once("close", () => closed.abort());
  const signals = [closed.signal, AbortSignal.timeout(limitMs)];
  if (halted) signals.push(halted);
  const signal = AbortSignal.any(signals);
  try {
    for (;;) {
      const answer = (await terminal.question(prompt, { signal })).trim();
      if (accept(answer)) return answer;
      console.log("That answer is not one of the choices. Nothing was done.");
    }
  } catch {
    throw new AttendedStop(closed.signal.aborted ? "terminal_closed" : "checkpoint_timeout");
  } finally {
    terminal.close();
  }
}

// Any field, tick box or menu in MOSS is an extra requirement.
const EXTRA_INPUT =
  'input:not([type="hidden"]), textarea, select, [role="checkbox"], [role="switch"], [role="textbox"]';
// Any of this wording in MOSS stops the run, even in a footer or a link.
const EXTRA_CONDITION =
  /\b(terms|conditions|privacy policy|consent|agree|recover|recovery|seed phrase|secret phrase|private key|back ?up|e-?mail|phone number|verification code|verify your (identity|device)|captcha|not a robot|are you human|add funds|deposit|top up|transaction|network fee|gas fee|spend|spending|typed data|permissions?)\b/i;
const REFUSED_MOSS_CONTROL =
  /\b(existing|already|import|recover|restore|log ?in|switch|another|google|apple|skip)\b/i;
const MESSAGE_SCREEN =
  /wants you to sign in with your Ethereum account|This does not join, create a creator wallet|\bsign(ature)? (this |the )?(message|request)\b/i;

type Phase = "sign_in" | "open_song" | "sign_out";
type Kind = "TAP" | "CREATE" | "APPROVE";
interface Shot {
  id: number;
  surface: Page;
  png: Buffer;
}

export interface AttendedWindow {
  readonly page: Page;
  /** One new passkey and one approved message, then the passkey is removed. */
  signIn(): Promise<void>;
  openSong(title: string): Promise<void>;
  signOut(): Promise<void>;
  /** Shows the site, then waits for GO with that screenshot's number. */
  confirm(lines: readonly string[]): Promise<void>;
  /** Set once the window has stopped itself. */
  haltCode(): string | undefined;
  /** True if a session was approved or seen and sign-out was never confirmed. */
  sessionMayRemain(): boolean;
  /** Deletes passkeys, screenshots, context and browser. True if confirmed. */
  dispose(): Promise<boolean>;
}

const originOf = (url: string) =>
  url === "" || url.startsWith("about:") ? "blank" : new URL(url).origin;
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
async function anyVisible(matches: Locator): Promise<boolean> {
  for (const match of await matches.all()) if (await match.isVisible()) return true;
  return false;
}

export async function openAttendedWindow(options: {
  browser: Browser;
  context: Context;
  siteOrigin: string;
}): Promise<AttendedWindow> {
  const { browser, context, siteOrigin } = options;
  if (siteOrigin !== STAGING_ORIGIN && siteOrigin !== REHEARSAL_ORIGIN)
    throw new AttendedStop("origin_not_allowed");
  if (!process.stdin.isTTY) throw new AttendedStop("no_operator_at_terminal");

  const shots = await mkdtemp(join(tmpdir(), "learner-shots-"));
  const authenticators = new Map<Page, Authenticator>();
  const attaching = new Set<Promise<void>>();
  const halt = new AbortController();
  let site: Page | undefined;
  let finished = false;
  let armed = false;
  let retired = false;
  let signedIn = false;
  let signInTapped = false;
  let created = false;
  let approved = false;
  let sessionSeen = false;
  let signOutTapped = false;
  let signedOut = false;
  let shotId = 0;

  const removeAuthenticators = async () => {
    const removed = await Promise.all(
      [...authenticators].map(
        async ([page, { session, authenticatorId }]) =>
          page.isClosed() ||
          (await within(session.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId }))),
      ),
    );
    authenticators.clear();
    return removed.every(Boolean);
  };
  let disposal: Promise<boolean> | undefined;
  const dispose = () => {
    finished = true;
    return (disposal ??= (async () => {
      await removeAuthenticators();
      await within(context.close());
      const closed = (await within(browser.close())) && !browser.isConnected();
      return (await within(rm(shots, { recursive: true, force: true }))) && closed;
    })());
  };
  const stop = (code: string) => {
    if (!finished && !halt.signal.aborted) halt.abort(code);
  };
  // Fail closed at once, even while the terminal is waiting for the operator.
  halt.signal.addEventListener("abort", () => void dispose());
  const check = () => {
    if (halt.signal.aborted) throw new AttendedStop(String(halt.signal.reason));
  };
  const fail = (code: string): never => {
    stop(code);
    check();
    throw new AttendedStop(code);
  };

  function checkOrigins(): void {
    const pages = context.pages();
    if (pages.length > (signedIn ? 1 : 2))
      return stop(signedIn ? "moss_still_open" : "too_many_windows");
    for (const page of pages) {
      const top = originOf(page.url());
      if (page === site ? top !== siteOrigin : top !== MOSS_ORIGIN && top !== "blank")
        return stop("foreign_origin");
      for (const frame of page.frames())
        if (frame !== page.mainFrame() && ![MOSS_ORIGIN, "blank"].includes(originOf(frame.url())))
          return stop("foreign_origin");
    }
  }

  const setPresence = (entry: Authenticator, enabled: boolean) =>
    entry.session.send("WebAuthn.setAutomaticPresenceSimulation", {
      authenticatorId: entry.authenticatorId,
      enabled,
    });
  async function attach(page: Page): Promise<void> {
    try {
      const session = await context.newCDPSession(page);
      await session.send("WebAuthn.enable");
      if (retired) return;
      const { authenticatorId } = (await session.send("WebAuthn.addVirtualAuthenticator", {
        options: {
          protocol: "ctap2",
          transport: "internal",
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
          automaticPresenceSimulation: false,
        },
      })) as { authenticatorId: string };
      const entry = { session, authenticatorId };
      authenticators.set(page, entry);
      if (armed) await setPresence(entry, true);
    } catch {
      if (!page.isClosed()) stop("authenticator_unavailable");
    }
  }
  async function arm(enabled: boolean): Promise<void> {
    armed = enabled;
    await Promise.all(attaching);
    for (const [page, entry] of authenticators)
      await setPresence(entry, enabled).catch(() => {
        if (!page.isClosed()) stop("authenticator_unavailable");
      });
  }

  const shellIs = (state: "anonymous" | "authenticated") =>
    anyVisible(site!.locator(`[data-shell-auth="${state}"]`));

  /** MOSS pages and frames that can be seen. Hidden preloaded frames are skipped. */
  async function mossFrames(): Promise<Frame[]> {
    const visible: Frame[] = [];
    for (const page of context.pages())
      for (const frame of page.frames())
        if (
          originOf(frame.url()) === MOSS_ORIGIN &&
          (frame === page.mainFrame() || (await (await frame.frameElement()).isVisible()))
        )
          visible.push(frame);
    return visible;
  }
  async function inspect(): Promise<void> {
    checkOrigins();
    // A session must never appear before the operator approves the message.
    // This comes first, so that another stop cannot hide a session left behind.
    if (!approved && (await shellIs("authenticated"))) {
      sessionSeen = true;
      stop("session_without_approval");
    }
    if (await anyVisible(site!.locator("[data-handle-mode]"))) stop("handle_prompt");
    if (await anyVisible(site!.locator('[data-sign-in-state="failed"], [data-sign-in-state="unavailable"]')))
      stop("sign_in_failed");
    if (signedIn && (await anyVisible(site!.locator('[role="dialog"], [role="alertdialog"]'))))
      stop("extra_prompt");
    for (const frame of await mossFrames()) {
      if (signedIn) stop("moss_still_open");
      if (await anyVisible(frame.locator(EXTRA_INPUT))) stop("extra_requirement");
      for (const match of await frame.getByText(EXTRA_CONDITION).all()) {
        if (!(await match.isVisible())) continue;
        // The app's own message says it does not authorize spending.
        const text = ((await match.textContent({ timeout: 1_000 })) ?? "").replace(/\s+/g, " ");
        if (EXTRA_CONDITION.test(text.replaceAll(STATEMENT, ""))) stop("extra_condition");
      }
    }
    check();
  }
  /** A page can change while it is being read. Retry briefly, then stop. */
  async function strictInspect(): Promise<void> {
    for (let attempt = 0; attempt < 10; attempt++) {
      check();
      try {
        return await inspect();
      } catch {
        check();
        await sleep(500);
      }
    }
    fail("checkpoint_unreadable");
  }

  async function shell(state: "anonymous" | "authenticated", code: string): Promise<void> {
    const deadline = Date.now() + 45_000;
    while (!(await shellIs(state).catch(() => false))) {
      check();
      if (Date.now() >= deadline) fail(code);
      await sleep(250);
    }
  }

  const capture = (surface: Page) =>
    surface.screenshot({ type: "png", scale: "css", animations: "disabled", caret: "hide", timeout: 10_000 });
  async function look(): Promise<Shot> {
    for (let attempt = 0; attempt < 20; attempt++) {
      await strictInspect();
      const popup = context.pages().find((page) => page !== site);
      const surface = popup ?? site!;
      if (popup && originOf(popup.url()) === "blank") {
        await sleep(1_000);
        continue;
      }
      const png = await capture(surface).catch(() => undefined);
      // Check again, so a prompt that arrived during capture is never shown.
      await strictInspect();
      if (!png) {
        await sleep(500);
        continue;
      }
      await rm(join(shots, `shot-${shotId}.png`), { force: true });
      const path = join(shots, `shot-${++shotId}.png`);
      await writeFile(path, png, { mode: 0o600, flag: "wx" });
      console.log(`\nScreenshot ${shotId} shows the ${popup ? "MOSS window" : "site window"}: ${path}`);
      return { id: shotId, surface, png };
    }
    return fail("screenshot_unavailable");
  }

  async function ask(choices: string, accept: (answer: string) => boolean): Promise<string> {
    const answer = await askTerminal(
      `Type ${choices}, BLOCKED or STOP: `,
      (value) => value === "STOP" || value === "BLOCKED" || accept(value),
      ANSWER_LIMIT_MS,
      halt.signal,
    ).catch((error: unknown) => {
      check();
      return fail(error instanceof AttendedStop ? error.code : "unexpected_error");
    });
    if (answer === "STOP") fail("operator_stopped");
    if (answer === "BLOCKED") fail("operator_blocked");
    return answer;
  }

  /** Finds the one control under a point, through frames and open shadow roots. */
  async function controlAt(surface: Page, x: number, y: number) {
    let frame = surface.mainFrame();
    let left = 0;
    let top = 0;
    for (let depth = 0; depth < 4; depth++) {
      const element: ElementHandle | null = (
        await frame.evaluateHandle(
          (point) => {
            let node = document.elementFromPoint(point.x, point.y);
            while (node?.shadowRoot) {
              const inner = node.shadowRoot.elementFromPoint(point.x, point.y);
              if (!inner || inner === node) break;
              node = inner;
            }
            return node;
          },
          { x: x - left, y: y - top },
        )
      ).asElement();
      if (!element) return null;
      const child = await element.contentFrame();
      if (!child) {
        const control = await element.evaluate((start) => {
          let node: Element | null = start;
          while (node && !node.matches('button, a[href], [role="button"], [role="link"]')) {
            const root: Node = node.getRootNode();
            node = node.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
          }
          if (!node || node.matches(':disabled, [aria-disabled="true"]') || node.closest("[inert]"))
            return null;
          const name = node.getAttribute("aria-label") ?? (node as HTMLElement).innerText;
          return { name: name.replace(/\s+/g, " ").trim() };
        });
        return control && { ...control, frame };
      }
      const box = await element.boundingBox();
      if (!box) return null;
      left = box.x;
      top = box.y;
      frame = child;
    }
    return null;
  }

  async function plainMessageShown(frame: Frame): Promise<boolean> {
    const parts = [
      new RegExp(escaped(STATEMENT)),
      new RegExp(`URI: ${escaped(siteOrigin)}(?![\\w.:/-])`),
      /Chain ID: 6343(?!\d)/,
    ];
    for (const part of parts) if (!(await anyVisible(frame.getByText(part)))) return false;
    return true;
  }

  /** Taps once, or returns the reason it did not. */
  async function act(shot: Shot, kind: Kind, x: number, y: number, siteNames: readonly string[]) {
    const { surface } = shot;
    const size = surface.viewportSize();
    if (!size || x >= size.width || y >= size.height) return "That point is outside the screenshot.";
    const control = await controlAt(surface, x, y).catch(() => null);
    if (!control) return "There is no usable button or link at that point.";
    const origin = originOf(control.frame.url());
    if (origin === siteOrigin) {
      if (kind !== "TAP") return "Use TAP for controls on the site.";
      if (!siteNames.includes(control.name)) return "That site control is not part of this step.";
      if (control.name === "Sign in" && signInTapped) fail("sign_in_attempt_used");
    } else if (origin === MOSS_ORIGIN && !signedIn) {
      if (!control.name) return "That MOSS control has no readable name.";
      if (REFUSED_MOSS_CONTROL.test(control.name)) return "That MOSS control is not allowed.";
      const signing = await anyVisible(control.frame.getByText(MESSAGE_SCREEN));
      if (kind === "APPROVE") {
        if (!created) return "No new passkey has been created in this run.";
        if (!(await plainMessageShown(control.frame))) fail("message_not_verified");
      } else if (signing) return "This is a signing screen. Use APPROVE only if the message matches.";
      if (kind === "CREATE" && created) fail("second_passkey_request");
    } else return "That area cannot be used.";

    // The operator chose from this exact picture, so it must still be current.
    const now = await capture(surface).catch(() => undefined);
    await strictInspect();
    if (!now?.equals(shot.png)) return "The screen changed after the screenshot. Look again.";

    if (origin === siteOrigin && control.name === "Sign in") signInTapped = true;
    if (origin === siteOrigin && control.name === "Sign out") signOutTapped = true;
    if (kind === "CREATE") created = true;
    if (kind === "APPROVE") approved = true;
    try {
      if (kind !== "TAP") await arm(true);
      check();
      await surface.mouse.click(x, y).catch(() => {
        if (!surface.isClosed()) fail("tap_failed");
      });
      if (kind === "TAP") await sleep(1_500);
      else await sleep(ARMED_MS, undefined, { signal: halt.signal }).catch(() => undefined);
    } finally {
      if (kind !== "TAP") await arm(false);
    }
    check();
    return null;
  }

  async function steps(
    phase: Phase,
    lines: readonly string[],
    siteNames: readonly string[],
    done: () => Promise<boolean>,
  ): Promise<void> {
    console.log(["", ...lines].join("\n"));
    const endBy = Date.now() + PHASE_LIMIT_MS;
    const signing = phase === "sign_in";
    const pattern = signing
      ? /^(TAP|CREATE|APPROVE) (\d{1,4}) (\d{1,4}) (\d{1,4})$/
      : /^(TAP) (\d{1,4}) (\d{1,4}) (\d{1,4})$/;
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      if (Date.now() >= endBy) fail("checkpoint_timeout");
      const shot = await look();
      const answer = await ask(
        `LOOK, ${signing ? "TAP, CREATE or APPROVE" : "DONE or TAP"} with ${shot.id} x y`,
        (value) => value === "LOOK" || (!signing && value === "DONE") || pattern.test(value),
      );
      if (answer === "LOOK") continue;
      if (answer === "DONE") {
        if (await done()) return;
        console.log("That step is not finished yet.");
        continue;
      }
      const [, kind, id, x, y] = pattern.exec(answer)!;
      const refused =
        Number(id) === shot.id
          ? await act(shot, kind as Kind, Number(x), Number(y), siteNames)
          : "That is not the latest screenshot.";
      if (refused) console.log(`Nothing was tapped. ${refused}`);
      else if (kind === "APPROVE") return;
    }
    fail("too_many_steps");
  }

  async function signIn(): Promise<void> {
    await steps(
      "sign_in",
      [
        `Sign in to ${siteOrigin} once, with one new MOSS testnet account.`,
        "Look at every screenshot, then choose one action. x and y are its pixels.",
        "TAP presses one ordinary button. CREATE presses the button that creates the passkey.",
        "APPROVE presses the button that signs the message. CREATE and APPROVE work once each.",
        `The message must be plain text with URI ${siteOrigin} and Chain ID 6343.`,
        "It expires five minutes after the wallet connects, so do not wait.",
        "Type STOP if sign-in closes or is cancelled. Do not choose Sign in again.",
        "Type BLOCKED for terms, consent, email, recovery, funding, device checks, a second",
        "signature, a test for humans, or an offer of only existing accounts.",
      ],
      ["Sign in", "Profile", "For You", "Home", "Your Songs"],
      async () => false,
    );
    await shell("authenticated", "sign_in_not_confirmed");
    // The app keeps its "Signing in…" sheet open after the session exists.
    // Require five quiet seconds with no sheet, dialog or MOSS screen.
    const settleBy = Date.now() + 45_000;
    let quietSince = Date.now();
    while (Date.now() - quietSince < QUIET_MS) {
      await strictInspect();
      const mossOpen =
        context.pages().length > 1 || (await mossFrames().catch(() => [null])).length > 0;
      if (mossOpen || (await anyVisible(site!.locator("[data-sign-in-state]")).catch(() => true)))
        quietSince = Date.now();
      else if (await anyVisible(site!.locator('[role="dialog"], [role="alertdialog"]')))
        fail("extra_prompt");
      if (Date.now() >= settleBy) fail(mossOpen ? "moss_still_open" : "sign_in_not_confirmed");
      await sleep(250);
    }
    await shell("authenticated", "sign_in_not_confirmed");
    signedIn = true;
    retired = true;
    if (!(await removeAuthenticators())) fail("authenticator_not_removed");
    console.log("The site shows a signed-in learner. The test passkey has been deleted.");
  }

  async function openSong(title: string): Promise<void> {
    await steps(
      "open_song",
      [`Open the ${title} song page from the home page, then type DONE.`],
      ["For You", "Home", title],
      async () => new URL(site!.url()).hash.startsWith("#song-"),
    );
  }

  async function signOut(): Promise<void> {
    await steps(
      "sign_out",
      [
        "Sign out with Profile, then Settings, then Sign out. Then type DONE.",
        "DONE works only after Sign out has been tapped, because a failed session",
        "check can also make the site look signed out.",
      ],
      ["Profile", "Settings", "Sign out"],
      async () => signOutTapped && (await shellIs("anonymous")),
    );
    // A reload can briefly read anonymous, so look twice.
    await sleep(3_000);
    await shell("anonymous", "sign_out_not_confirmed");
    check();
    signedOut = true;
    console.log("The site shows the learner signed out.");
  }

  async function confirm(lines: readonly string[]): Promise<void> {
    console.log(["", ...lines].join("\n"));
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const shot = await look();
      // Naming the screenshot stops an earlier, repeated GO from counting here.
      const go = `GO ${shot.id}`;
      const answer = await ask(`LOOK or ${go}`, (value) => value === "LOOK" || value === go);
      if (answer === go) {
        await strictInspect();
        return;
      }
    }
    fail("too_many_steps");
  }

  try {
    // Blocks a page or frame from opening anywhere else. Redirects are not
    // offered to this handler, so checkOrigins() also checks where each landed.
    await context.route(
      (url) => url.origin !== siteOrigin && url.origin !== MOSS_ORIGIN,
      async (route) => {
        if (!route.request().isNavigationRequest()) return route.continue();
        stop("foreign_origin");
        await route.abort("blockedbyclient").catch(() => undefined);
      },
    );
    context.on("close", () => stop("window_closed"));
    context.on("page", (page) => {
      page.on("framenavigated", () => {
        if (site) checkOrigins();
      });
      page.on("close", () => {
        authenticators.delete(page);
        if (page === site) stop("window_closed");
      });
      const work = attach(page);
      attaching.add(work);
      void work.finally(() => attaching.delete(work));
      if (site) checkOrigins();
    });
    const page = await context.newPage();
    await Promise.all(attaching);
    check();
    await page.goto(siteOrigin, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() =>
      fail("origin_unreachable_or_untrusted"),
    );
    site = page;
    await strictInspect();
    await shell("anonymous", "not_a_fresh_visitor");
    // Watches between steps. Only typed steps treat an unreadable page as a stop.
    void (async () => {
      while (!finished && !halt.signal.aborted) {
        await inspect().catch(() => undefined);
        await sleep(500);
      }
    })();
    return {
      page,
      signIn,
      openSong,
      signOut,
      confirm,
      haltCode: () => (halt.signal.aborted ? String(halt.signal.reason) : undefined),
      sessionMayRemain: () => (approved || sessionSeen) && !signedOut,
      dispose,
    };
  } catch (error) {
    const code = halt.signal.aborted
      ? String(halt.signal.reason)
      : error instanceof AttendedStop
        ? error.code
        : "unexpected_error";
    if (!(await dispose())) console.error("Deletion was not confirmed. Tell the lead.");
    throw new AttendedStop(code);
  }
}
