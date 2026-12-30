// Isolated unified HTTP router for `/api/pirate-names/*` on the claim server.
// Dispatches exact paths and HTTP methods across mounted member, operator,
// payment, and auction handlers, with explicit extension slots.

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
  readonly memberPayment?: PirateNamesRouteHandler;
  readonly memberStoreRead?: PirateNamesRouteHandler;
  readonly fallingAuction?: PirateNamesRouteHandler;
  readonly highestBidAuction?: PirateNamesRouteHandler;
  readonly extensions?: readonly PirateNamesExtensionRoute[];
}

const CLAIM_ID_RE = /^\/api\/pirate-names\/claims\/0x[0-9a-f]{64}$/;
const CLAIM_RECONCILE_RE = /^\/api\/pirate-names\/claims\/0x[0-9a-f]{64}\/reconcile$/;
const CLAIM_RESUME_RE = /^\/api\/pirate-names\/claims\/0x[0-9a-f]{64}\/resume$/;
const OPERATOR_CLAIMS_ENABLED_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/claims-enabled$/;
const OPERATOR_TLD_DETAIL_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+$/;
const OPERATOR_TLD_RECORDS_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/records$/;
const OPERATOR_TLD_POLICY_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/policy$/;
const OPERATOR_TLD_OVERRIDES_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/overrides$/;
const OPERATOR_WRITE_PREVIEW_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/write-preview$/;
const OPERATOR_WRITE_RESUME_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/write-resume$/;
const OPERATOR_FALLING_CREATE_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/auctions\/create$/;
const OPERATOR_FALLING_CANCEL_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/auctions\/[1-9][0-9]*\/cancel$/;
const OPERATOR_FALLING_RESUME_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/auctions\/resume$/;
const MEMBER_FALLING_BUY_RE = /^\/api\/pirate-names\/member\/auctions\/[1-9][0-9]*\/buy$/;
const OPERATOR_HIGHEST_CREATE_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/highest-bid-auctions\/create$/;
const OPERATOR_HIGHEST_CANCEL_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/highest-bid-auctions\/[1-9][0-9]*\/cancel$/;
const OPERATOR_HIGHEST_RESUME_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/highest-bid-auctions\/resume$/;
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

function isMemberStoreRead(pathname: string): boolean {
  return pathname === "/api/pirate-names/member/store/listings" || pathname === "/api/pirate-names/member/store/terms";
}

export function normalizePirateNamesRoute(pathname: string): string {
  if (pathname === "/healthz") return "/healthz";
  if (isMemberStoreRead(pathname)) return pathname;
  if (Object.prototype.hasOwnProperty.call(MEMBER_EXACT_ROUTES, pathname)) {
    return pathname;
  }
  if (CLAIM_ID_RE.test(pathname)) return "/api/pirate-names/claims/:requestId";
  if (CLAIM_RECONCILE_RE.test(pathname)) return "/api/pirate-names/claims/:requestId/reconcile";
  if (CLAIM_RESUME_RE.test(pathname)) return "/api/pirate-names/claims/:requestId/resume";
  if (OPERATOR_CLAIMS_ENABLED_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld/claims-enabled";
  if (pathname === "/api/pirate-names/operator/tlds") return pathname;
  if (OPERATOR_TLD_DETAIL_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld";
  if (OPERATOR_TLD_RECORDS_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld/records";
  if (OPERATOR_TLD_POLICY_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld/policy";
  if (OPERATOR_TLD_OVERRIDES_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld/overrides";
  if (pathname === "/api/pirate-names/operator/gift-recipient") return pathname;
  if (OPERATOR_WRITE_PREVIEW_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld/write-preview";
  if (OPERATOR_WRITE_RESUME_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld/write-resume";
  if (
    pathname === "/api/pirate-names/member/payments/quote" ||
    pathname === "/api/pirate-names/member/payments/resume" ||
    pathname === "/api/pirate-names/member/reminders"
  ) {
    return pathname;
  }
  if (pathname === "/api/pirate-names/auctions" || pathname === "/api/pirate-names/auctions/resume") {
    return pathname;
  }
  if (OPERATOR_FALLING_CREATE_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld/auctions/create";
  if (OPERATOR_FALLING_CANCEL_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld/auctions/:lotId/cancel";
  if (OPERATOR_FALLING_RESUME_RE.test(pathname)) return "/api/pirate-names/operator/tlds/:tld/auctions/resume";
  if (MEMBER_FALLING_BUY_RE.test(pathname)) return "/api/pirate-names/member/auctions/:lotId/buy";
  if (
    pathname === "/api/pirate-names/highest-bid-auctions" ||
    pathname === "/api/pirate-names/highest-bid-auctions/resume" ||
    pathname === "/api/pirate-names/member/highest-bid-auctions/claim-refund"
  ) {
    return pathname;
  }
  if (OPERATOR_HIGHEST_CREATE_RE.test(pathname)) {
    return "/api/pirate-names/operator/tlds/:tld/highest-bid-auctions/create";
  }
  if (OPERATOR_HIGHEST_CANCEL_RE.test(pathname)) {
    return "/api/pirate-names/operator/tlds/:tld/highest-bid-auctions/:lotId/cancel";
  }
  if (OPERATOR_HIGHEST_RESUME_RE.test(pathname)) {
    return "/api/pirate-names/operator/tlds/:tld/highest-bid-auctions/resume";
  }
  if (MEMBER_HIGHEST_BID_RE.test(pathname)) return "/api/pirate-names/member/highest-bid-auctions/:lotId/bid";
  if (MEMBER_HIGHEST_SETTLE_RE.test(pathname)) return "/api/pirate-names/member/highest-bid-auctions/:lotId/settle";
  if (MEMBER_HIGHEST_REFUND_EXPIRED_RE.test(pathname)) {
    return "/api/pirate-names/member/highest-bid-auctions/:lotId/refund-expired";
  }
  return "unmatched";
}

interface MountedMatcher {
  readonly match: (pathname: string) => boolean;
  readonly methods: readonly string[];
  readonly handler: PirateNamesRouteHandler | undefined;
}

export function createPirateNamesUnifiedRouter(
  ports: PirateNamesUnifiedRouterPorts,
): (request: Request) => Promise<Response | null> {
  const extensions = ports.extensions ?? [];

  const mountedMatchers: readonly MountedMatcher[] = [
    // Operator claims-enabled
    { match: (p) => OPERATOR_CLAIMS_ENABLED_RE.test(p), methods: ["GET", "POST"], handler: ports.operatorClaimsEnabled },
    // C1a: Operator names read
    {
      match: (p) =>
        p === "/api/pirate-names/operator/tlds" ||
        OPERATOR_TLD_DETAIL_RE.test(p) ||
        OPERATOR_TLD_RECORDS_RE.test(p),
      methods: ["GET"],
      handler: ports.operatorNamesRead,
    },
    // C1b: Operator policy & gift-recipient
    {
      match: (p) => OPERATOR_TLD_POLICY_RE.test(p) || OPERATOR_TLD_OVERRIDES_RE.test(p),
      methods: ["GET"],
      handler: ports.operatorPolicy,
    },
    {
      match: (p) => p === "/api/pirate-names/operator/gift-recipient",
      methods: ["POST"],
      handler: ports.operatorPolicy,
    },
    // C2: Operator write preview & resume
    {
      match: (p) => OPERATOR_WRITE_PREVIEW_RE.test(p) || OPERATOR_WRITE_RESUME_RE.test(p),
      methods: ["POST"],
      handler: ports.operatorWrite,
    },
    // Small C3: Member direct payments & expiry reminders
    {
      match: (p) =>
        p === "/api/pirate-names/member/payments/quote" ||
        p === "/api/pirate-names/member/payments/resume",
      methods: ["POST"],
      handler: ports.memberPayment,
    },
    {
      match: (p) => p === "/api/pirate-names/member/reminders",
      methods: ["GET"],
      handler: ports.memberPayment,
    },
    // Falling Auction
    {
      match: (p) => p === "/api/pirate-names/auctions",
      methods: ["GET"],
      handler: ports.fallingAuction,
    },
    {
      match: (p) =>
        p === "/api/pirate-names/auctions/resume" ||
        OPERATOR_FALLING_RESUME_RE.test(p) ||
        OPERATOR_FALLING_CREATE_RE.test(p) ||
        OPERATOR_FALLING_CANCEL_RE.test(p) ||
        MEMBER_FALLING_BUY_RE.test(p),
      methods: ["POST"],
      handler: ports.fallingAuction,
    },
    // Highest-Bid Auction
    {
      match: (p) => p === "/api/pirate-names/highest-bid-auctions",
      methods: ["GET"],
      handler: ports.highestBidAuction,
    },
    {
      match: (p) =>
        p === "/api/pirate-names/highest-bid-auctions/resume" ||
        OPERATOR_HIGHEST_RESUME_RE.test(p) ||
        p === "/api/pirate-names/member/highest-bid-auctions/claim-refund" ||
        OPERATOR_HIGHEST_CREATE_RE.test(p) ||
        OPERATOR_HIGHEST_CANCEL_RE.test(p) ||
        MEMBER_HIGHEST_BID_RE.test(p) ||
        MEMBER_HIGHEST_SETTLE_RE.test(p) ||
        MEMBER_HIGHEST_REFUND_EXPIRED_RE.test(p),
      methods: ["POST"],
      handler: ports.highestBidAuction,
    },
  ];

  return async (request: Request): Promise<Response | null> => {
    const pathname = new URL(request.url).pathname;
    if (pathname !== "/api/pirate-names" && !pathname.startsWith("/api/pirate-names/")) {
      return null;
    }

    const method = request.method.toUpperCase();

    // 1. Exact member claim routes
    const memberAllowed = Object.prototype.hasOwnProperty.call(MEMBER_EXACT_ROUTES, pathname)
      ? MEMBER_EXACT_ROUTES[pathname]
      : CLAIM_ID_RE.test(pathname)
        ? ["GET"]
        : CLAIM_RECONCILE_RE.test(pathname) || CLAIM_RESUME_RE.test(pathname)
          ? ["POST"]
          : undefined;
    if (memberAllowed) {
      if (!memberAllowed.includes(method)) return methodNotAllowed(memberAllowed);
      return (await ports.memberClaims(request)) ?? notFound();
    }

    // Reserve Store reads even when disabled. Extensions must never serve them.
    if (isMemberStoreRead(pathname)) {
      if (!ports.memberStoreRead) return notFound();
      if (method !== "GET") return methodNotAllowed(["GET"]);
      return (await ports.memberStoreRead(request)) ?? notFound();
    }

    // 2. First-class mounted operator, payment, and auction routes
    for (const route of mountedMatchers) {
      if (route.match(pathname)) {
        if (!route.handler) break;
        if (!route.methods.includes(method)) return methodNotAllowed(route.methods);
        return (await route.handler(request)) ?? notFound();
      }
    }

    // 3. Extension route slots
    for (const ext of extensions) {
      if (ext.match(pathname)) {
        if (!ext.methods.includes(method)) return methodNotAllowed(ext.methods);
        return (await ext.handle(request)) ?? notFound();
      }
    }

    return notFound();
  };
}
