/** Isolated Approval Signing Page Worker entrypoint.
 * Serves only /operator-signing/manifest.json, /operator-signing?openerOrigin=...,
 * and static /assets/* verified against OPERATOR_SIGNING_PROFILE_JSON. No DB,
 * R2, Queue, or signing secrets exist in this Worker. */
import { CommunityError, text } from "../../packages/community/common.ts";
import { selectedNetwork } from "../network.ts";
import { createSigningPage } from "./signing.ts";

export interface SigningPageWorkerEnv {
  NETWORK: string;
  PUBLISHING_ORIGIN: string;
  OPERATOR_SIGNING_PROFILE_JSON: string;
  OPERATOR_SIGNING_CLOSURE_SHA256: string;
  ASSETS: Fetcher;
}

export default {
  async fetch(request: Request, env: SigningPageWorkerEnv): Promise<Response> {
    try {
      selectedNetwork(env.NETWORK);
      const profile = JSON.parse(text(env.OPERATOR_SIGNING_PROFILE_JSON, 64 * 1024));
      const handler = createSigningPage(
        profile,
        text(env.OPERATOR_SIGNING_CLOSURE_SHA256, 66),
        env.ASSETS,
        text(env.PUBLISHING_ORIGIN, 300),
      );
      return await handler(request);
    } catch (error) {
      return Response.json(
        { error: error instanceof CommunityError ? error.code : "operator_signing_unavailable" },
        { status: error instanceof CommunityError ? error.status : 503, headers: { "cache-control": "no-store" } },
      );
    }
  },
} satisfies ExportedHandler<SigningPageWorkerEnv>;
