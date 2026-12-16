// Transport boundary for the attended operator setup. It is separate from the
// stock driver, whose setup scope also admits preparation and authorization.
import { isDeepStrictEqual } from "node:util";
import type { DriverBrowserSession } from "./wizard-driver-flow.ts";
import type { BlockedReason } from "./wizard-driver-protocol.ts";

export type OperatorReason =
  | BlockedReason
  | "bundle_origin_mismatch"
  | "forbidden_request"
  | "unexpected_window"
  | "signing_unavailable"
  | "window_closed"
  | "disposed";

export class OperatorRefusal extends Error {
  readonly reason: OperatorReason;
  constructor(reason: OperatorReason) {
    super(reason);
    this.reason = reason;
  }
}

/** Every write a fresh setup makes before Connect wallet, once each and in order. */
const EXPECTED_WRITES = [
  "/pair",
  "/api/web2/identity-save",
  "/api/web2/dns-select",
  "/api/web2/dns-check",
  "/api/web2/storage-save",
  "/api/web2/speech-save",
  "/api/web2/signing-preflight",
] as const;
export type OperatorWrite = (typeof EXPECTED_WRITES)[number];

/**
 * The writes left for a run that starts at this stage. With only the name
 * saved, the page offers no way past the name except saving it again.
 */
export function expectedWrites(start: number): OperatorWrite[] {
  return ["/pair", ...EXPECTED_WRITES.slice(start <= 1 ? 1 : start + 1)];
}

/** Connect wallet is deliberately absent. The owner alone can click it. */
export type OperatorButton = "Connect" | "Add domain" | "Add Web2 domain" | "Check" | "Continue" | "Save";

interface Locator {
  first(): Locator;
  count(): Promise<number>;
  fill(value: string, options: { timeout: number }): Promise<void>;
  click(options: { timeout: number }): Promise<void>;
  textContent(options: { timeout: number }): Promise<string | null>;
  isVisible(): Promise<boolean>;
  isEnabled(): Promise<boolean>;
}

interface Request {
  method(): string;
  url(): string;
}

interface Route {
  request(): Request;
  continue(): Promise<void>;
  abort(code: "blockedbyclient"): Promise<void>;
}

interface Page {
  on(event: "websocket", handler: () => void): unknown;
  off(event: "websocket", handler: () => void): unknown;
  url(): string;
  isClosed(): boolean;
  goto(url: string, options: { waitUntil: "domcontentloaded"; timeout: number }): Promise<unknown>;
  bringToFront(): Promise<void>;
  locator(selector: string): Locator;
  getByLabel(text: string): Locator;
  getByRole(role: "heading" | "button", options: { level?: number; name?: string; exact?: boolean }): Locator;
}

export interface OperatorContext {
  pages(): Page[];
  newPage(): Promise<Page>;
  on(event: "request", handler: (request: Request) => void): unknown;
  on(event: "page" | "dialog" | "close", handler: () => void): unknown;
  off(event: "request", handler: (request: Request) => void): unknown;
  off(event: "page", handler: () => void): unknown;
  route(url: string, handler: (route: Route) => Promise<void>): Promise<unknown>;
  unroute(url: string, handler: (route: Route) => Promise<void>): Promise<void>;
  request: {
    get(url: string, options: { timeout: number; maxRedirects: 0 }): Promise<{
      ok(): boolean;
      status(): number;
      headers(): Record<string, string>;
      json(): Promise<unknown>;
      dispose(): Promise<void>;
    }>;
  };
  close(): Promise<void>;
}

export interface OperatorSession {
  /** Admit one exact write, once, if verify still accepts the host when it is sent. */
  arm(write: OperatorWrite, verify?: () => Promise<unknown>): void;
  /** Throw the first refusal recorded by the guard or the observer. */
  check(): void;
  readState: DriverBrowserSession["readState"];
  open(): Promise<void>;
  pairingForm(): Promise<boolean>;
  fillPairingCode(code: string): Promise<void>;
  heading(): Promise<string | null>;
  alerted(): Promise<boolean>;
  fill(label: string, value: string): Promise<void>;
  click(button: OperatorButton): Promise<void>;
  connectReady(): Promise<boolean>;
  /**
   * Prove that exactly these writes were observed, then remove every guard and
   * listener. The page may or may not have sent the last one yet.
   */
  release(writes: OperatorWrite[], last?: OperatorWrite): Promise<void>;
  /** Remove the guard and listeners without any proof. Only for a replaced guard. */
  unbind(): Promise<void>;
}

const ACTION = { timeout: 10_000 };
const isRead = (request: Request) => request.method() === "GET" || request.method() === "HEAD";

export async function bindOperatorBrowser(origin: string, context: OperatorContext): Promise<OperatorSession> {
  const armed = new Map<string, () => Promise<unknown>>();
  const observed: string[] = [];
  let refusal: OperatorRefusal | undefined;
  const refuse = (reason: OperatorReason) => { refusal ??= new OperatorRefusal(reason); };

  const guard = async (route: Route) => {
    const request = route.request();
    if (isRead(request) && new URL(request.url()).origin === origin) return route.continue();
    const verify = request.method() === "POST" ? armed.get(request.url()) : undefined;
    let reason: OperatorReason = "forbidden_request";
    if (verify && !refusal) {
      armed.delete(request.url());
      try {
        await verify();
        if (!refusal) return await route.continue();
      } catch (error) {
        reason = error instanceof OperatorRefusal ? error.reason : "runtime_error";
      }
    }
    refuse(reason);
    await route.abort("blockedbyclient");
  };
  // This record does not depend on the guard. It includes attempts the guard blocked.
  const observe = (request: Request) => {
    if (!/^(https?|wss?):/.test(request.url())) return;
    if (!isRead(request)) observed.push(request.method() + " " + request.url());
    else if (new URL(request.url()).origin !== origin) refuse("forbidden_request");
  };
  const onWindow = () => refuse("unexpected_window");
  const onSocket = () => refuse("forbidden_request");

  await context.route("**/*", guard);
  const page = context.pages()[0] ?? (await context.newPage());
  context.on("request", observe);
  context.on("page", onWindow);
  page.on("websocket", onSocket);

  const form = () => page.locator('form[action="/pair"] input[name="code"]');
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  function check() {
    if (refusal) throw refusal;
    if (page.isClosed()) throw new OperatorRefusal("window_closed");
    if (context.pages().length !== 1) throw new OperatorRefusal("unexpected_window");
  }
  function assertOrigin() {
    check();
    if (new URL(page.url()).origin !== origin) throw new OperatorRefusal("invalid_origin");
  }
  async function unbind() {
    context.off("request", observe);
    context.off("page", onWindow);
    page.off("websocket", onSocket);
    // The guard goes last. A click before this completes is refused, not half-handled.
    await context.unroute("**/*", guard);
  }

  return {
    check,
    unbind,
    arm(write, verify = async () => {}) {
      armed.set(origin + write, verify);
    },
    async readState() {
      const response = await context.request.get(origin + "/api/web2/state", { ...ACTION, maxRedirects: 0 });
      try {
        if (!response.ok()) return { ok: false, status: response.status() };
        const body = (await response.json()) as { available?: unknown; csrf?: unknown; view?: Record<string, unknown> };
        if (body.available !== true || typeof body.csrf !== "string" ||
            body.view?.schema !== "pirate.web2-wizard-view/1") return { ok: false, status: 500 };
        // The host's own clock, as the stock driver reads it.
        const time = response.headers()["x-pirate-server-time-seconds"]?.trim() ?? "";
        const serverTimeSeconds = /^[1-9][0-9]*$/.test(time) && Number.isSafeInteger(Number(time)) ? Number(time) : undefined;
        return { ok: true, snapshot: { csrf: body.csrf, view: body.view,
          ...(serverTimeSeconds === undefined ? {} : { serverTimeSeconds }) } };
      } finally {
        await response.dispose();
      }
    },
    async open() {
      await page.goto(origin + "/", { waitUntil: "domcontentloaded", timeout: 15_000 });
    },
    async pairingForm() {
      assertOrigin();
      return (await form().count()) > 0;
    },
    async fillPairingCode(code) {
      assertOrigin();
      await form().first().fill(code, ACTION);
    },
    async heading() {
      const heading = page.getByRole("heading", { level: 1 });
      if ((await heading.count()) === 0) return null;
      return (await heading.first().textContent({ timeout: 5_000 }))?.trim() ?? null;
    },
    async alerted() {
      return (await page.locator('[data-reason], [role="alert"], [aria-invalid="true"]').count()) > 0;
    },
    async fill(label, value) {
      assertOrigin();
      await page.getByLabel(label).first().fill(value, ACTION);
    },
    async click(name) {
      assertOrigin();
      await button(name).click(ACTION);
    },
    async connectReady() {
      const connect = button("Connect wallet");
      return (await connect.count()) === 1 && (await connect.isVisible()) && (await connect.isEnabled());
    },
    async release(writes, last) {
      await page.bringToFront();
      assertOrigin();
      const posts = (expected: OperatorWrite[]) => expected.map((write) => "POST " + origin + write);
      if (!isDeepStrictEqual(observed, posts(writes)) && !(last && isDeepStrictEqual(observed, posts([...writes, last]))))
        throw new OperatorRefusal("forbidden_request");
      // Without a listener Playwright dismisses the owner's dialogs. Leave them open.
      context.on("dialog", () => {});
      await unbind();
      if (refusal) throw refusal;
    },
  };
}
