// Isolated unified HTTP router for `/api/pirate-names/*` on the claim server.
// Dispatches exact paths and HTTP methods across all mounted member and
// operator handlers (member claims, operator claims-enabled, C1a, C1b, C2,
// Small C3, Falling Auction, Highest-Bid Auction), plus explicit extension slots.

export type PirateNamesRouteHandler = (request: Request) => Promise<Response | null>;

export interface PirateNamesExtensionRoute {
  readonly id: string;
  readonly match: (pathname: string) => boolean;
  readonly methods: readonly string[];
  readonly handle: PirateNamesRouteHandler;
}

export interface PirateNamesUnifiedRouterPorts {
  readonly memberClaims: PirateNamesRouteHandler;
  readonly operatorClaimsEnabled?: PirateNamesRouteHandler;
  readonly operatorNamesRead?: PirateNamesRouteHandler;
  readonly operatorPolicy?: PirateNamesRouteHandler;
  readonly operatorWrite?: PirateNamesRouteHandler;
  readonly memberPayments?: PirateNamesRouteHandler;
  readonly fallingAuction?: PirateNamesRouteHandler;
  readonly highestBidAuction?: PirateNamesRouteHandler;
  readonly extensions?: readonly PirateNamesExtensionRoute[];
}

const CLAIM_ID_RE = /^\/api\/pirate-names\/claims\/0x[0-9a-f]{64}$/;
const CLAIM_RECONCILE_RE = /^\/api\/pirate-names\/claims\/0x[0-9a-f]{64}\/reconcile$/;
const OPERATOR_CLAIMS_ENABLED_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/claims-enabled$/;
const OPERATOR_TLD_DETAIL_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+$/;
const OPERATOR_TLD_RECORDS_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/records$/;
const OPERATOR_TLD_POLICY_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/policy$/;
const OPERATOR_TLD_OVERRIDES_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/overrides$/;
const OPERATOR_TLD_WRITE_PREVIEW_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/write-preview$/;
const OPERATOR_TLD_WRITE_RESUME_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/write-resume$/;
const OPERATOR_FALLING_CREATE_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/auctions\/create$/;
const OPERATOR_FALLING_CANCEL_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/auctions\/[1-9][0-9]*\/cancel$/;
const MEMBER_FALLING_BUY_RE = /^\/api\/pirate-names\/member\/auctions\/[1-9][0-9]*\/buy$/;
const OPERATOR_HIGHEST_CREATE_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/highest-bid-auctions\/create$/;
const OPERATOR_HIGHEST_CANCEL_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/highest-bid-auctions\/[1-9][0-9]*\/cancel$/;
const MEMBER_HIGHEST_BID_RE = /^\/api\/pirate-names\/member\/highest-bid-auctions\/[1-9][0-9]*\/bid$/;
const MEMBER_HIGHEST_SETTLE_RE = /^\/api\/pirate-names\/member\/highest-bid-auctions\/[1-9][0-9]*\/settle$/;
const MEMBER_HIGHEST_REFUND_EXPIRED_RE = /^\/api\/pirate-names\/member\/highest-bid-auctions\/[1-9][0-9]*\/refund-expired$/;

const BASE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

function replyJson(body: unknown, status: number, extraHeaders?: Record<string, string>): Response {
  return Response.json(body, {
    status,
    headers: { ...BASE_HEADERS, ...extraHeaders },
  });
}

function methodNotAllowed(allowed: readonly string[]): Response {
  return replyJson({ error: "method_not_allowed" }, 405, { allow: allowed.join(", ") });
}

function notFound(): Response {
  return replyJson({ error: "not_found" }, 404);
}

const MEMBER_EXACT_ROUTES: Readonly<Record<string, readonly string[]>> = {
  "/api/pirate-names/tlds": ["GET"],
  "/api/pirate-names/mine": ["GET"],
  "/api/pirate-names/holdings": ["GET"],
  "/api/pirate-names/received": ["GET"],
  "/api/pirate-names/primary": ["GET", "PUT", "DELETE"],
  "/api/pirate-names/suggest": ["GET"],
  "/api/pirate-names/quote": ["GET"],
  "/api/pirate-names/claims": ["POST"],
};

export function normalizePirateNamesRoute(pathname: string): string {
  if (pathname === "/healthz") return "/healthz";
  if (Object.prototype.hasOwnProperty.call(MEMBER_EXACT_ROUTES, pathname)) {
    return pathname;
  }
  if (CLAIM_ID_RE.test(pathname)) return "/api/pirate-names/claims/:requestId";
  if (CLAIM_RECONCILE_RE.test(pathname)) return "/api/pirate-names/claims/:requestId/reconcile";
  if (OPERATOR_CLAIMS_ENABLED_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld/claims-enabled";
  if (pathname === "/api/pirate-names/operator/tlds") return "/api/pirate-names/operator/tlds";
  if (OPERATOR_TLD_DETAIL_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld";
  if (OPERATOR_TLD_RECORDS_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld/records";
  if (OPERATOR_TLD_POLICY_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld/policy";
  if (OPERATOR_TLD_OVERRIDES_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld/overrides";
  if (pathname === "/api/pirate-names/operator/gift-recipient") return "/api/pirate-names/operator/gift-recipient";
  if (OPERATOR_TLD_WRITE_PREVIEW_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld/write-preview";
  if (OPERATOR_TLD_WRITE_RESUME_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld/write-resume";
  if (pathname === "/api/pirate-names/member/payments/quote") return "/api/pirate-names/member/payments/quote";
  if (pathname === "/api/pirate-names/member/payments/resume") return "/api/pirate-names/member/payments/resume";
  if (pathname === "/api/pirate-names/member/reminders") return "/api/pirate-names/member/reminders";
  if (pathname === "/api/pirate-names/auctions") return "/api/pirate-names/auctions";
  if (pathname === "/api/pirate-names/auctions/resume") return "/api/pirate-names/auctions/resume";
  if (MEMBER_FALLING_BUY_RE.test(pathname)) return "/api/pirate-names/member/auctions/:lotId/buy";
  if (OPERATOR_FALLING_CREATE_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld/auctions/create";
  if (OPERATOR_FALLING_CANCEL_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld/auctions/:lotId/cancel";
  if (pathname === "/api/pirate-names/highest-bid-auctions") return "/api/pirate-names/highest-bid-auctions";
  if (pathname === "/api/pirate-names/highest-bid-auctions/resume") return "/api/pirate-names/highest-bid-auctions/resume";
  if (MEMBER_HIGHEST_BID_RE.test(pathname)) return "/api/pirate-names/member/highest-bid-auctions/:lotId/bid";
  if (MEMBER_HIGHEST_SETTLE_RE.test(pathname)) return "/api/pirate-names/member/highest-bid-auctions/:lotId/settle";
  if (MEMBER_HIGHEST_REFUND_EXPIRED_RE.test(pathname)) return "/api/pirate-names/member/highest-bid-auctions/:lotId/refund-expired";
  if (pathname === "/api/pirate-names/member/highest-bid-auctions/claim-refund") return "/api/pirate-names/member/highest-bid-auctions/claim-refund";
  if (OPERATOR_HIGHEST_CREATE_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld/highest-bid-auctions/create";
  if (OPERATOR_HIGHEST_CANCEL_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld/highest-bid-auctions/:lotId/cancel";
  return "unmatched";
}

function dispatchHandler(
  handler: PirateNamesRouteHandler | undefined,
  allowedMethods: readonly string[],
  method: string,
  request: Request,
): Promise<Response> {
  if (!handler) return Promise.resolve(notFound());
  if (!allowedMethods.includes(method)) return Promise.resolve(methodNotAllowed(allowedMethods));
  return handler(request).then((res) => res ?? notFound());
}

export function createPirateNamesUnifiedRouter(
  ports: PirateNamesUnifiedRouterPorts,
): (request: Request) => Promise<Response | null> {
  const extensions = ports.extensions ?? [];

  return async (request: Request): Promise<Response | null> => {
    const pathname = new URL(request.url).pathname;
    if (pathname !== "/api/pirate-names" && !pathname.startsWith("/api/pirate-names/")) {
      return null;
    }

    const method = request.method.toUpperCase();

    // 1. Exact member claims routes
    const memberAllowed = Object.prototype.hasOwnProperty.call(MEMBER_EXACT_ROUTES, pathname)
      ? MEMBER_EXACT_ROUTES[pathname]
      : CLAIM_ID_RE.test(pathname)
        ? ["GET"]
        : CLAIM_RECONCILE_RE.test(pathname)
          ? ["POST"]
          : undefined;
    if (memberAllowed) {
      return dispatchHandler(ports.memberClaims, memberAllowed, method, request);
    }

    // 2. Operator claims-enabled route
    if (OPERATOR_CLAIMS_ENABLED_RE.test(pathname)) {
      return dispatchHandler(ports.operatorClaimsEnabled, ["GET", "POST"], method, request);
    }

    // 3. C1a: Operator TLD read routes
    if (
      pathname === "/api/pirate-names/operator/tlds" ||
      OPERATOR_TLD_DETAIL_RE.test(pathname) ||
      OPERATOR_TLD_RECORDS_RE.test(pathname)
    ) {
      return dispatchHandler(ports.operatorNamesRead, ["GET"], method, request);
    }

    // 4. C1b: Operator policy, overrides, and gift-recipient routes
    if (OPERATOR_TLD_POLICY_RE.test(pathname) || OPERATOR_TLD_OVERRIDES_RE.test(pathname)) {
      return dispatchHandler(ports.operatorPolicy, ["GET"], method, request);
    }
    if (pathname === "/api/pirate-names/operator/gift-recipient") {
      return dispatchHandler(ports.operatorPolicy, ["POST"], method, request);
    }

    // 5. C2: Operator unsigned write preview & resume routes
    if (OPERATOR_TLD_WRITE_PREVIEW_RE.test(pathname) || OPERATOR_TLD_WRITE_RESUME_RE.test(pathname)) {
      return dispatchHandler(ports.operatorWrite, ["POST"], method, request);
    }

    // 6. Small C3: Member paid Buy/Renew quote, resume, and expiry reminders
    if (pathname === "/api/pirate-names/member/reminders") {
      return dispatchHandler(ports.memberPayments, ["GET"], method, request);
    }
    if (
      pathname === "/api/pirate-names/member/payments/quote" ||
      pathname === "/api/pirate-names/member/payments/resume"
    ) {
      return dispatchHandler(ports.memberPayments, ["POST"], method, request);
    }

    // 7. Falling-price auction routes
    if (pathname === "/api/pirate-names/auctions") {
      return dispatchHandler(ports.fallingAuction, ["GET"], method, request);
    }
    if (
      pathname === "/api/pirate-names/auctions/resume" ||
      MEMBER_FALLING_BUY_RE.test(pathname) ||
      OPERATOR_FALLING_CREATE_RE.test(pathname) ||
      OPERATOR_FALLING_CANCEL_RE.test(pathname)
    ) {
      return dispatchHandler(ports.fallingAuction, ["POST"], method, request);
    }

    // 8. Highest-bid auction routes
    if (pathname === "/api/pirate-names/highest-bid-auctions") {
      return dispatchHandler(ports.highestBidAuction, ["GET"], method, request);
    }
    if (
      pathname === "/api/pirate-names/highest-bid-auctions/resume" ||
      MEMBER_HIGHEST_BID_RE.test(pathname) ||
      MEMBER_HIGHEST_SETTLE_RE.test(pathname) ||
      MEMBER_HIGHEST_REFUND_EXPIRED_RE.test(pathname) ||
      pathname === "/api/pirate-names/member/highest-bid-auctions/claim-refund" ||
      OPERATOR_HIGHEST_CREATE_RE.test(pathname) ||
      OPERATOR_HIGHEST_CANCEL_RE.test(pathname)
    ) {
      return dispatchHandler(ports.highestBidAuction, ["POST"], method, request);
    }

    // 9. Extension route slots (grouped by path so no extension shadows another)
    for (const ext of extensions) {
      if (ext.match(pathname)) {
        if (!ext.methods.includes(method)) return methodNotAllowed(ext.methods);
        return (await ext.handle(request)) ?? notFound();
      }
    }

    return notFound();
  };
}
