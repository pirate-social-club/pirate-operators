import { web2RequestTimeoutMs } from "../packages/community-setup/web2-request-timeout.ts";
import type { DriverBrowserSession, PublishingCheckpoint } from "./wizard-driver-flow.ts";
import type { PairedStateSnapshot } from "./wizard-driver-protocol.ts";
import { createDriverPostGate, driverViewAllowsAction } from "./wizard-driver-post.ts";

interface PwLocator {
  count(): Promise<number>;
  first(): PwLocator;
  fill(value: string, options?: { timeout?: number }): Promise<void>;
  click(options?: { timeout?: number }): Promise<void>;
  waitFor(options?: { state?: "visible"; timeout?: number }): Promise<void>;
  textContent(options?: { timeout?: number }): Promise<string | null>;
}

interface PwApiResponse {
  dispose(): Promise<void>;
  ok(): boolean;
  status(): number;
  headers(): Record<string, string>;
  json(): Promise<unknown>;
}

interface PwRoute {
  request(): {
    method(): string;
    url(): string;
    isNavigationRequest(): boolean;
    frame(): { parentFrame(): unknown };
    redirectedFrom(): unknown;
  };
  fallback(): Promise<void>;
  continue(): Promise<void>;
  abort(errorCode?: string): Promise<void>;
}

interface PwResponse {
  ok(): boolean;
  status(): number;
  url(): string;
  request(): { method(): string };
}

interface PwPage {
  mainFrame(): unknown;
  opener(): Promise<PwPage | null>;
  close(): Promise<void>;
  once(event: "close", handler: () => void): unknown;
  on(event: "response", handler: (response: PwResponse) => void): unknown;
  off(event: "response", handler: (response: PwResponse) => void): unknown;
  url(): string;
  isClosed(): boolean;
  waitForURL(
    predicate: (url: URL) => boolean,
    options: { timeout: number; waitUntil: "commit" },
  ): Promise<void>;
  goto(url: string, options?: { waitUntil?: "domcontentloaded" | "load"; timeout?: number }): Promise<unknown>;
  locator(selector: string): PwLocator;
  getByLabel(text: string): PwLocator;
  getByRole(
    role: "heading" | "button",
    options?: { level?: number; name?: string; exact?: boolean },
  ): PwLocator;
  waitForLoadState(state?: "domcontentloaded" | "load", options?: { timeout?: number }): Promise<void>;
  waitForResponse(predicate: (res: PwResponse) => boolean, options?: { timeout?: number }): Promise<PwResponse>;
  waitForEvent(event: "popup", options?: { timeout?: number }): Promise<PwPage>;
}

export interface PwContext {
  pages(): PwPage[];
  on(event: "page", handler: (page: PwPage) => void): unknown;
  off(event: "page", handler: (page: PwPage) => void): unknown;
  unroute(url: string, handler: (route: PwRoute) => Promise<void>): Promise<void>;
  newPage(): Promise<PwPage>;
  route(url: string, handler: (route: PwRoute) => Promise<void>): Promise<{ dispose(): Promise<void> }>;
  request: {
    get(url: string, options?: { timeout?: number; maxRedirects: number }): Promise<PwApiResponse>;
    post(url: string, options: { timeout: number; maxRedirects: number; headers: Record<string, string>;
      data: Record<string, unknown> }): Promise<PwApiResponse>;
  };
  close(): Promise<void>;
}

/** Install the same navigation, state and mutation controls on one isolated context. */
export async function bindWizardBrowser(
  origin: string,
  context: PwContext,
  close = () => context.close(),
): Promise<DriverBrowserSession> {
  let allowPairOnce = true;
  const gate = createDriverPostGate();
  let verify: ((view: Record<string, any>, action: string) => boolean) | undefined;

  // Block all mutating POSTs (including mount auto-effects during /pair redirect)
  // except a single POST /pair, until the current checkpoint is verified.
  await context.route(`${origin}/**`, async (route) => {
    const method = route.request().method();
    const pathname = new URL(route.request().url()).pathname;
    if (method === "GET" || method === "HEAD") {
      await route.continue();
      return;
    }
    if (method === "POST" && pathname === "/pair" && allowPairOnce) {
      allowPairOnce = false;
      await route.continue();
      return;
    }
    if (method === "POST" && pathname.startsWith("/api/web2/") && route.request().url() === origin + pathname) {
      const action = pathname.slice("/api/web2/".length);
      const allowed = await gate.permit(action, async () => {
        const state = await session.readState();
        if (!state.ok) return false;
        const view = state.snapshot.view as Record<string, any>;
        return driverViewAllowsAction(action, view) && Boolean(verify?.(view, action));
      }).catch(() => false);
      if (allowed) return route.continue();
    }
    await route.abort("blockedbyclient");
  });

  const page = context.pages()[0] ?? (await context.newPage());

  const assertPageOrigin = () => {
    if (new URL(page.url()).origin !== origin) throw new Error("invalid_origin");
  };
  let signingOrigin: string | null = null;
  let prompt: PwPage | null = null;
  async function postCheckpoint(action: "installation-observe" | "publishing-prepare", snapshot: PairedStateSnapshot) {
    assertPageOrigin();
    const { revision, selection } = snapshot.view;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 ||
        !/^[a-f0-9]{64}$/.test(snapshot.csrf)) return false;
    const data = action === "installation-observe" ? { revision } :
      { revision, ownerWallet: (selection as { controller: string }).controller, rolesReviewed: true };
    const response = await context.request.post(origin + "/api/web2/" + action, {
      timeout: 180_000, maxRedirects: 0, data,
      headers: { Origin: origin, "Content-Type": "application/json", "X-Wizard-Token": snapshot.csrf },
    });
    try { return response.ok(); }
    finally { await response.dispose(); }
  }

  const session: DriverBrowserSession = {
    allowMutations(scope, check) {
      gate.set(scope);
      verify = check;
    },
    activationHeld: gate.activationHeld,
    preflightHeld: gate.preflightHeld,
    observeInstallation: snapshot => postCheckpoint("installation-observe", snapshot),
    preparePublishing: snapshot => postCheckpoint("publishing-prepare", snapshot),
    async goto(url: string) {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
    },
    async hasPairingForm() {
      assertPageOrigin();
      if (page.url() !== origin + "/") return false;
      const inputCount = await page.locator('form[action="/pair"] input[name="code"]').count();
      const btnCount = await page.getByRole("button", { name: "Connect", exact: true }).count();
      return inputCount > 0 && btnCount > 0;
    },
    async submitPairingCode(code: string) {
      await page.locator('form[action="/pair"] input[name="code"]').first().fill(code, { timeout: 10_000 });
      await page.getByRole("button", { name: "Connect", exact: true }).first().click({ timeout: 10_000 });
      await page.waitForLoadState("domcontentloaded", { timeout: 15_000 });
      return !(await page.locator('form[action="/pair"] input[name="code"]').count());
    },
    async readState() {
      assertPageOrigin();
      const res = await context.request.get(`${origin}/api/web2/state`, {
        timeout: 10_000,
        maxRedirects: 0,
      });
      try {
        if (!res.ok()) return { ok: false as const, status: res.status() };
        const body = (await res.json()) as Record<string, unknown>;
        if (
          body.available !== true ||
          typeof body.csrf !== "string" ||
          !body.view ||
          typeof body.view !== "object"
        ) {
          return { ok: false as const, status: 500 };
        }
        const view = body.view as Record<string, unknown>;
        if (view.schema !== "pirate.web2-wizard-view/1") return { ok: false as const, status: 500 };
        signingOrigin = typeof view.signingOrigin === "string" ? view.signingOrigin : null;
        const remRaw = res.headers()["x-pirate-session-remaining-seconds"];
        const sessionRemainingSeconds = remRaw && /^\d+$/.test(remRaw) ? Number(remRaw) : undefined;
        const serverTimeRaw = res.headers()["x-pirate-server-time-seconds"]?.trim();
        const parsedServerTime = serverTimeRaw && /^\d+$/.test(serverTimeRaw) ? Number(serverTimeRaw) : undefined;
        const serverTimeSeconds =
          parsedServerTime !== undefined && Number.isSafeInteger(parsedServerTime) && parsedServerTime > 0
            ? parsedServerTime
            : undefined;
        const snapshot: PairedStateSnapshot = {
          csrf: body.csrf,
          view: body.view as Record<string, unknown>,
          sessionRemainingSeconds,
          ...(serverTimeSeconds !== undefined ? { serverTimeSeconds } : {}),
        };
        return { ok: true as const, snapshot };
      } finally {
        await res.dispose();
      }
    },
    async currentHeading() {
      const heading = page.getByRole("heading", { level: 1 });
      if ((await heading.count()) === 0) return null;
      const text = await heading.first().textContent({ timeout: 5_000 });
      return text?.trim() ?? null;
    },
    async hasStoppedAlert() {
      return (await page.locator('[data-reason], [role="alert"]').count()) > 0;
    },
    async fillField(label: string, value: string) {
      assertPageOrigin();
      await page.getByLabel(label).first().fill(value, { timeout: 10_000 });
    },
    async clickButton(label: string) {
      await page.getByRole("button", { name: label, exact: true }).first().click({ timeout: 10_000 });
    },
    async clickButtonAndWaitAction(label: string, action: string, timeoutMs: number) {
      const expectedUrl = `${origin}/api/web2/${action}`;
      const [res] = await Promise.all([
        page.waitForResponse((res) => res.request().method() === "POST" && res.url() === expectedUrl, {
          timeout: timeoutMs,
        }),
        page.getByRole("button", { name: label, exact: true }).click({ timeout: 10_000 }),
      ]);
      return { ok: res.ok(), status: res.status() };
    },
    async clickButtonAndWaitPopup(label, timeoutMs, checkpoint) {
      if (!signingOrigin || !signingOrigin.startsWith("https://")) return false;
      if (checkpoint) {
        assertPageOrigin();
        // The paired proxy may close the reservation before the session
        // page has rendered. Preserve the refusal independently of the DOM.
        let ended = false;
        const observe = (response: PwResponse) => {
          if (response.url() === origin + "/api/web2/state" && response.request().method() === "GET" &&
              (response.status() === 401 || response.status() === 403)) ended = true;
        };
        page.on("response", observe);
        try {
          prompt = await publishingPopup(context, page, origin, signingOrigin, label, timeoutMs, checkpoint);
          return ended ? "session_ended" as const : !!prompt && !prompt.isClosed();
        } finally {
          page.off("response", observe);
        }
      }
      const deadline = Date.now() + timeoutMs;
      const button = page.getByRole("button", { name: label, exact: true });
      if (label === "Connect wallet") {
        const alert = page.locator('[data-reason], [role="alert"]').first();
        const ready = await Promise.race([
          button.waitFor({ state: "visible", timeout: Math.min(timeoutMs, 10_000) }).then(() => "button" as const),
          alert.waitFor({ state: "visible", timeout: Math.min(timeoutMs, 10_000) }).then(() => "alert" as const),
        ]).catch(() => "timeout" as const);
        if (ready !== "button") return false;
      }
      const [popup] = await Promise.all([
        page.waitForEvent("popup", { timeout: Math.max(1, deadline - Date.now()) }).catch(() => null),
        button.click({ timeout: Math.max(1, Math.min(10_000, deadline - Date.now())) }),
      ]);
      if (!popup || popup.isClosed()) return false;
      try {
        await popup.waitForURL(
          (url) => url.origin === signingOrigin && url.pathname === "/operator-signing",
          { timeout: Math.max(1, deadline - Date.now()), waitUntil: "commit" },
        );
        prompt = popup;
        return !popup.isClosed();
      } catch {
        return false;
      }
    },
    promptClosed: () => prompt?.isClosed() ?? false,
    close,
  };
  return session;
}

// Only Approval 3 reserves a blank child while the Wizard rechecks the grant.
// Intercept the first top-level navigation before the signing host can see it.
// A timed-out or cancelled read must never release a late navigation.
async function publishingPopup(
  context: PwContext, page: PwPage, origin: string, signingOrigin: string,
  label: string, timeoutMs: number, checkpoint: PublishingCheckpoint,
): Promise<PwPage | null> {
  const target = signingOrigin + "/operator-signing?openerOrigin=" + encodeURIComponent(origin);
  const mounted = page.url();
  if (context.pages().length !== 1 || mounted !== origin + "/?setup=linux-web2") return null;
  let child: PwPage | undefined, attempted = false, active = true;
  let finish!: (popup: PwPage | null) => void;
  const result = new Promise<PwPage | null>(resolve => {
    finish = popup => {
      if (!active) return;
      active = false;
      resolve(popup);
    };
  });
  const cancel = () => finish(null);
  const reserve = (candidate: PwPage) => {
    if (child || candidate.url() !== "about:blank") return cancel();
    child = candidate;
    child.once("close", cancel);
  };
  const live = () => active && !page.isClosed() && page.url() === mounted &&
    !!child && !child.isClosed() && context.pages().length === 2;
  const reserved = () => live() && child?.url() === "about:blank";
  let timer: ReturnType<typeof setTimeout>;
  const budget = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(cancel, ms);
  };
  const guard = async (route: PwRoute) => {
    const request = route.request();
    if (!request.isNavigationRequest()) return route.fallback();
    try {
      const frame = request.frame();
      if (frame.parentFrame()) return route.fallback();
      if (attempted || !child || frame !== child.mainFrame() || request.method() !== "GET" ||
          request.redirectedFrom() || request.url() !== target || !reserved()) throw Error("unexpected_navigation");
      attempted = true;
      const popup = child;
      budget(timeoutMs);
      if (await popup.opener() !== page || !reserved()) throw Error("reservation_lost");
      await checkpoint(reserved);
      if (!reserved()) throw Error("reservation_lost");
      // Start the original HTTPS proof budget only once the route can proceed.
      budget(timeoutMs);
      // Playwright advances fallback only after this handler returns. Arm
      // both observers before release and settle the outer wait separately.
      // Cancellation wins over a late response, commit or opener lookup.
      const proof = Promise.all([
        popup.waitForResponse(response => response.request() === request && response.url() === target,
          { timeout: timeoutMs }),
        popup.waitForURL(url => url.href === target, { timeout: timeoutMs, waitUntil: "commit" }),
      ]);
      void proof.then(async ([response]) => {
        if (!response.ok() || !live() || popup.url() !== target) return cancel();
        if (await popup.opener() !== page || !live() || popup.url() !== target) return cancel();
        finish(popup);
      }).catch(cancel);
      return route.fallback().catch(cancel);
    } catch {
      cancel();
      await route.abort("blockedbyclient").catch(() => {});
    }
  };
  context.on("page", reserve);
  await context.route("**/*", guard);
  let confirmed: PwPage | null = null;
  try {
    budget(timeoutMs);
    const [popup] = await Promise.all([
      page.waitForEvent("popup", { timeout: timeoutMs }).catch(() => null),
      page.getByRole("button", { name: label, exact: true }).click({ timeout: 10_000 }),
    ]);
    if (!popup || popup !== child) return null;
    if (!attempted) budget(web2RequestTimeoutMs("GET", "/api/web2/state"));
    confirmed = await result;
    return confirmed;
  } finally {
    cancel();
    clearTimeout(timer!);
    context.off("page", reserve);
    // On uncertainty the session is terminal. Leave the guard closed until
    // context teardown, even if a late response tries to navigate a child.
    if (!confirmed) await child?.close().catch(() => {});
    else await context.unroute("**/*", guard);
  }
}
