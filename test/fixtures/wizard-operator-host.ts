// A simulated setup host for the attended operator tests, once behind a fake page
// transport and once on loopback for a real browser. No provider, wallet or chain.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { OperatorContext } from "../../harness/wizard-operator-pair-browser.ts";

export const ORIGIN = "http://127.0.0.1:8000";
export const SIGNING = "https://sign.example.test";
export const PUBLISHER = `0x${"2".repeat(40)}` as const;
// Public test values. None is a credential for any service.
export const KEYS = {
  pairingCode: "fixture-pairing-code",
  filebaseKey: "fixture-storage-key",
  elevenLabsKey: "fixture-speech-key",
};
export const SIGNING_CHECK = "/api/web2/signing-preflight";
export const POSTS = [
  "/pair",
  "/api/web2/identity-save",
  "/api/web2/storage-save",
  "/api/web2/dns-select",
  "/api/web2/dns-check",
  "/api/web2/speech-save",
  SIGNING_CHECK,
];
export const SCREENS = [
  { heading: "Name your community", label: "Community name", button: "Continue", action: "identity-save" },
  { heading: "Connect storage", label: "Filebase key", button: "Save", action: "storage-save" },
  { heading: "Domains", button: "Add Web2 domain" },
  { heading: "Add a domain", label: "Domain", button: "Continue", action: "dns-select" },
  { heading: "Connect your domain", button: "Check", action: "dns-check" },
  { heading: "Domains", button: "Continue" },
  { heading: "Connect speech", label: "ElevenLabs key", button: "Save", action: "speech-save" },
  { heading: "Connect your wallet", button: "Connect wallet" },
  { heading: "Turn on publishing", button: "Review limits" },
];
export const NAME = 0;
export const STORAGE = 1;
export const ADDRESSES = 2;
export const RECORDS = 4;
export const SPEECH = 6;
export const WALLET = 7;
const PUBLISHING = 8;

export type View = Record<string, any>;

const STALE_CODE = "web2_safe_block_stale";
/**
 * Replies to a signing check. The stale one has the status and code that
 * http.ts sends for a stale safe block. `null` is a reply that was lost.
 */
export const REPLIES = {
  ready: { status: 200, body: {} },
  stale: { status: 503, body: { code: STALE_CODE, error: "fixture" } },
  unavailable: { status: 503, body: { code: "web2_signing_unavailable", error: "fixture" } },
  "check unavailable": { status: 503, body: { code: "web2_activation_community_check_unavailable", error: "fixture" } },
  "stale code with another status": { status: 409, body: { code: STALE_CODE, error: "fixture" } },
  "no code": { status: 503, body: "fixture" },
  lost: null,
} as const;
export type Reply = (typeof REPLIES)[keyof typeof REPLIES];

export async function temporaryDirectory(t: TestContext, name = "operator-") {
  const directory = realpathSync(await mkdtemp(join(tmpdir(), name)));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** Host state only. Setup effects are simulated, with no provider or wallet. */
export function host() {
  const view: View = {
    schema: "pirate.web2-wizard-view/1", revision: 4, phase: "empty", busy: false,
    signingOrigin: SIGNING, selection: null, communityAddress: null, observation: null, publishing: null,
    installPlan: null, enrollment: null, installationApproved: false, installationUnconfirmed: false,
    registrationRetryRequired: false, installationAvailable: true, controllerAuthorized: false,
    fundingAvailable: false, fundingAuthorized: false, activation: null, notice: "fixture",
    serverPublisher: { address: PUBLISHER },
    policy: { chainId: 6343, controllerInitialWei: "0", publisherInitialWei: "0" },
    dns: { selection: null, control: "pending", challenge: null, serverIpv4: "203.0.113.10" },
    mediaStorage: { state: "missing" }, speechCredential: { state: "missing" },
  };
  function apply(action: string, value: string) {
    if (action === "identity-save") {
      view.identity = { name: value };
      view.revision++;
    }
    if (action === "dns-select")
      // Seven days, as web2-dns-setup.ts gives each challenge.
      view.dns = { ...view.dns, selection: { hostname: value, name: view.identity.name },
        challenge: { txtName: "_pirate-challenge." + value, value: "fixture-challenge", expiresAt: Date.now() + 7 * 86_400_000 } };
    if (action === "dns-check")
      view.dns = { ...view.dns, control: "verified", verifiedHostname: view.dns.selection.hostname,
        routing: "answers", routingAddresses: ["203.0.113.10"] };
    if (action === "storage-save") view.mediaStorage = { state: "saved" };
    if (action === "speech-save") view.speechCredential = { state: "saved" };
  }
  return { view, apply };
}
export type Host = ReturnType<typeof host>;

/** Where the real page opens after pairing, from openingScreen in setup-order.ts. */
function openingScreen(view: View) {
  if (view.observation?.state === "running") return PUBLISHING;
  if (!view.identity?.name) return NAME;
  if (view.mediaStorage.state !== "saved") return STORAGE;
  if (!view.dns.selection) return ADDRESSES;
  if (view.dns.control !== "verified") return RECORDS;
  return view.speechCredential.state !== "saved" ? SPEECH : WALLET;
}

export interface Fake {
  view: View;
  delivered: string[];
  context: OperatorContext;
  /** Addresses opened in a second tab. */
  opened: string[];
  /** The reply to a state read. */
  state: { status: number; schema: string; available: boolean; headers: Record<string, string> };
  atDns(): void;
  send(method: string, target: string, reply?: Reply): Promise<boolean>;
  fire(event: string, value?: unknown): void;
  connectClicks(): number;
  connectReady(): boolean;
  /** The service restarts. The next load shows the form, and only this code fits it. */
  restart(code: string): void;
}
export interface FakeOptions {
  /** A host left by an earlier run. Omit for an untouched one. */
  host?: Host;
  arrive?: Record<number, (w: Fake) => unknown>;
  connect?: boolean;
  /** An alert that is already on the page when it opens. */
  openingAlert?: boolean;
  /** The service receives this action and declines it, so the page stays with an alert. */
  declines?: string;
  /** A heading shown in place of the usual one on a screen. */
  headings?: Record<number, string>;
  atDns?: (w: Fake) => void;
  /** The host's reply to each signing check on the wallet page, counted from 1. Ready if omitted. */
  signing?: (attempt: number) => Reply;
  /** How long the page waits before it sends a signing check again. */
  retryMs?: number;
  /** Which replies the page answers with another check. The retrying page does so only after a stale block. */
  retries?: "never" | "stale" | "always";
}

/** A page transport where a request reaches the host only if its route continues. */
export function fakeWizard(options: FakeOptions = {}): Fake {
  const { view, apply } = options.host ?? host();
  const { signing = () => REPLIES.ready, retryMs = 5, retries = "stale" } = options;
  const listeners = new Map<string, Set<(value: any) => void>>();
  const delivered: string[] = [];
  const opened: string[] = [];
  const state: Fake["state"] = { status: 200, schema: "pirate.web2-wizard-view/1", available: true, headers: {} };
  let guard: ((route: any) => Promise<void>) | undefined;
  let index = -1;
  let opening = -1;
  let typed = "";
  let connect = false;
  let connectClicks = 0;
  let alert = false;
  let restarted = false;
  let secondCode: string | undefined;

  const on = (event: string, fn: (value: any) => void) => {
    const current = listeners.get(event) ?? new Set<(value: any) => void>();
    listeners.set(event, current.add(fn));
  };
  const off = (event: string, fn: (value: any) => void) => listeners.get(event)?.delete(fn);
  const fire = (event: string, value?: unknown) => listeners.get(event)?.forEach((fn) => fn(value));

  async function send(method: string, target: string, reply: Reply = REPLIES.ready) {
    const url = new URL(target, ORIGIN).href;
    const request = { method: () => method, url: () => url, response: async () => reply && {
      status: () => reply.status,
      json: async () => {
        if (typeof reply.body === "string") throw Error("not JSON");
        return reply.body;
      },
    } };
    fire("request", request);
    let sent = !guard;
    await guard?.({ request: () => request, continue: async () => { sent = true; }, abort: async () => {} });
    if (sent) delivered.push(method + " " + target);
    return sent;
  }
  /** The wallet page's own check. It runs beside the page, so nothing waits for it. */
  async function checkSigning() {
    for (let attempt = 1; ; attempt++) {
      const reply = signing(attempt);
      if (!(await send("POST", SIGNING_CHECK, reply))) return;
      if (reply === REPLIES.ready) {
        connect = options.connect !== false;
        return;
      }
      // A page that is still waiting must not keep the test process alive.
      await delay(retryMs, undefined, { ref: false });
      if (retries === "never" || (retries === "stale" && reply !== REPLIES.stale)) {
        alert = true;
        return;
      }
    }
  }
  async function click(name: string) {
    if (index < 0) {
      assert.equal(name, "Connect");
      if (!(await send("POST", "/pair"))) return;
      if (secondCode !== undefined) assert.equal(typed, secondCode, "only the new code opens the restarted service");
      index = opening = openingScreen(view);
    } else {
      const { button, action } = SCREENS[index]!;
      assert.equal(name, button);
      if (index === WALLET) {
        connectClicks++;
        return;
      }
      if (action) {
        if (!(await send("POST", "/api/web2/" + action))) return;
        if (options.declines === action) {
          alert = true;
          return;
        }
        apply(action, typed);
      }
      index++;
    }
    await options.arrive?.[index]?.(wizard);
    if (index === WALLET) void checkSigning();
    if (index === PUBLISHING) await send("POST", SIGNING_CHECK);
  }
  const page = {
    on, off, url: () => ORIGIN + "/", isClosed: () => false, bringToFront: async () => {}, waitForLoadState: async () => {},
    goto: async () => {
      if (restarted) index = -1;
      restarted = false;
    },
    locator: (selector: string) => ({
      count: async () => selector.startsWith("form") ? Number(index < 0)
        : Number(alert || (Boolean(options.openingAlert) && index >= 0 && index === opening)),
      first: () => ({ fill: async (value: string) => { typed = value; } }),
    }),
    getByLabel: (label: string) => ({ first: () => ({ fill: async (value: string) => {
      assert.equal(label, SCREENS[index]!.label);
      typed = value;
    } }) }),
    getByRole: (role: string, query: { name?: string }) => ({
      first: () => ({ textContent: async () => options.headings?.[index] ?? SCREENS[index]?.heading ?? null }),
      count: async () => (role === "button" && query.name === "Connect wallet" && index !== WALLET ? 0 : 1),
      isVisible: async () => index === WALLET,
      isEnabled: async () => connect,
      click: () => click(query.name!),
    }),
  };
  const site = { goto: async (url: string) => { opened.push(url); }, url: () => opened.at(-1), isClosed: () => false,
    evaluate: async () => 1280 };
  const tabs: unknown[] = [page];
  const context = {
    on, off, pages: () => [...tabs], close: async () => {},
    newPage: async () => {
      tabs.push(site);
      return site;
    },
    route: async (_url: string, fn: (route: any) => Promise<void>) => { guard = fn; },
    unroute: async (_url: string, fn: unknown) => { if (guard === fn) guard = undefined; },
    request: { get: async () => ({
      ok: () => state.status === 200, status: () => state.status, headers: () => state.headers, dispose: async () => {},
      json: async () => ({ available: state.available, csrf: "a".repeat(64),
        view: { ...structuredClone(view), schema: state.schema } }),
    }) },
  };
  const wizard: Fake = { view, delivered, opened, state, send, fire, context: context as unknown as OperatorContext,
    atDns: () => options.atDns?.(wizard), connectClicks: () => connectClicks, connectReady: () => connect,
    restart(code) {
      restarted = true;
      secondCode = code;
    } };
  return wizard;
}

/** A loopback host serving the same screens to a real page. The first `stale` signing checks meet a stale block. */
export async function loopbackHost(t: TestContext, stale = 0) {
  const { view, apply } = host();
  const posts: string[] = [];
  let session = 1;
  let code: string | undefined;
  let down = false;
  let staleLeft = stale;
  const script = () => `
    const screens = ${JSON.stringify(SCREENS)}; let index = ${openingScreen(view)};
    const post = (action, value = "") => fetch("/api/web2/" + action, { method: "POST", body: value });
    async function render() {
      const s = screens[index];
      document.body.innerHTML = "<h1></h1>" + (s.label ? "<label><span></span><input></label>" : "") + "<button></button>";
      document.querySelector("h1").textContent = s.heading;
      if (s.label) document.querySelector("span").textContent = s.label;
      const button = document.querySelector("button");
      button.textContent = s.button;
      if (index >= ${WALLET}) {
        button.disabled = true;
        for (;;) {
          const reply = await post("signing-preflight");
          const { code } = await reply.json();
          if (reply.ok) break;
          if (code !== "${STALE_CODE}") return;
          await new Promise((done) => setTimeout(done, 200));
        }
        button.disabled = false;
      }
      button.onclick = async () => {
        if (index === ${WALLET}) { window.open("about:blank"); return post("prepare"); }
        if (index === ${PUBLISHING}) return post("publishing-prepare");
        if (s.action) await post(s.action, document.querySelector("input")?.value);
        index++; render();
      };
    }
    render();`;
  const form = `<!doctype html><form method="post" action="/pair"><input name="code"><button>Connect</button></form>`;
  const server = createServer(async (req, res) => {
    if (down) return void req.socket.destroy();
    let body = "";
    for await (const chunk of req) body += chunk;
    const paired = req.headers.cookie?.includes("paired=" + session);
    if (req.method === "POST") {
      posts.push(req.url!);
      if (req.url === "/pair") {
        if (code !== undefined && new URLSearchParams(body).get("code") !== code) {
          res.writeHead(403, { "content-type": "text/html" }).end("<!doctype html><h1>Pairing code required</h1>");
          return;
        }
        res.writeHead(303, { location: "/", "set-cookie": `paired=${session}; HttpOnly; SameSite=Strict; Path=/` }).end();
        return;
      }
      if (req.url === SIGNING_CHECK && staleLeft > 0) {
        staleLeft--;
        res.writeHead(REPLIES.stale.status, { "content-type": "application/json" }).end(JSON.stringify(REPLIES.stale.body));
        return;
      }
      apply(req.url!.slice("/api/web2/".length), body);
      res.end("{}");
    } else if (req.url === "/api/web2/state") {
      res.writeHead(paired ? 200 : 401, { "content-type": "application/json" })
        .end(JSON.stringify({ available: true, csrf: "a".repeat(64), view }));
    } else {
      res.writeHead(200, { "content-type": "text/html" }).end(paired
        ? `<!doctype html><body></body><script>${script()}</script>` : form);
    }
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return {
    origin: "http://127.0.0.1:" + (server.address() as AddressInfo).port, posts, view,
    /** The service stops, which also closes the forward to this desktop. */
    stop() { down = true; },
    /** The service and the forward are back, with a new session and a new code. */
    start(next: string) {
      down = false;
      session++;
      code = next;
    },
  };
}

export const EVALUATED = "2026-12-16T12:00:00.000Z";
/** A green report that makes the one Wizard read the stock evaluator makes. */
export const greenReport = async (bundle: any, options: any) => {
  await options.fetch(bundle.wizard.origin + "/api/web2/state");
  return {
    ok: true, exitCode: 0 as const, evaluatedAtIso: EVALUATED, refusals: [], waiting: [],
    rows: ["lifetimes", "signing_helper", "enrollment", "rpc", "dns"].map((section) => ({ section, check: "fixture" }))
      .concat([{ section: "wizard_providers", check: "storage_provider" }, { section: "wizard_providers", check: "speech_provider" }])
      .map((row) => ({ ...row, status: "PASS" as const, detail: "" })),
  };
};

// The real answer command.
const ANSWER = fileURLToPath(new URL("../../harness/wizard-operator-answer.ts", import.meta.url));
export const REFUSED = { code: 2, output: '{"error":"answer_refused"}\n' };
export const ANSWERED = { code: 0, output: '{"answered":true}\n' };
export function runAnswer(args: string[], stdin = "") {
  return new Promise<{ code: number | null; output: string }>((done, fail) => {
    const child = spawn(process.execPath, [ANSWER, ...args]);
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.stdin.on("error", () => {});
    child.once("error", fail);
    child.once("close", (code) => done({ code, output }));
    child.stdin.end(stdin);
  });
}
