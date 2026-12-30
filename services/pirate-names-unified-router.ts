// Isolated unified HTTP router for `/api/pirate-names/*` on the claim server.
// Dispatches exact paths and HTTP methods across mounted member and operator
// handlers, with explicit extension slots for Slice P2 routes.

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
  readonly extensions?: readonly PirateNamesExtensionRoute[];
}

const CLAIM_ID_RE = /^\/api\/pirate-names\/claims\/0x[0-9a-f]{64}$/;
const CLAIM_RECONCILE_RE = /^\/api\/pirate-names\/claims\/0x[0-9a-f]{64}\/reconcile$/;
const OPERATOR_CLAIMS_ENABLED_RE = /^\/api\/pirate-names\/operator\/tlds\/[^/]+\/claims-enabled$/;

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
  if (OPERATOR_CLAIMS_ENABLED_RE.test(pathname)) {
    return "/api/pirate-names/operator/tlds/:tld/claims-enabled";
  }
  return "unmatched";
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

    // 1. Exact member routes
    const memberAllowed = Object.prototype.hasOwnProperty.call(MEMBER_EXACT_ROUTES, pathname)
      ? MEMBER_EXACT_ROUTES[pathname]
      : CLAIM_ID_RE.test(pathname)
        ? ["GET"]
        : CLAIM_RECONCILE_RE.test(pathname)
          ? ["POST"]
          : undefined;
    if (memberAllowed) {
      if (!memberAllowed.includes(method)) return methodNotAllowed(memberAllowed);
      return (await ports.memberClaims(request)) ?? notFound();
    }

    // 2. Operator claims-enabled route
    if (OPERATOR_CLAIMS_ENABLED_RE.test(pathname)) {
      if (!ports.operatorClaimsEnabled) return notFound();
      if (method !== "GET" && method !== "POST") return methodNotAllowed(["GET", "POST"]);
      return (await ports.operatorClaimsEnabled(request)) ?? notFound();
    }

    // 3. Extension route slots (Slice P2: C1a, C1b, C2, Small C3, Falling/Highest-Bid Auctions)
    for (const ext of extensions) {
      if (ext.match(pathname)) {
        if (!ext.methods.includes(method)) return methodNotAllowed(ext.methods);
        return (await ext.handle(request)) ?? notFound();
      }
    }

    return notFound();
  };
}
