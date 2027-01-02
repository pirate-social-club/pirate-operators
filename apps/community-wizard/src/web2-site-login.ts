import { getAddress, zeroHash, type Address, type Hex } from "viem";
import { exact, hashJson, insist, object } from "../../../packages/community/common.ts";
import { namedHost } from "../../../packages/community/named-host.ts";
import {
  ordinarySignInMessage,
  supportsOrdinarySignIn,
} from "../../../packages/community/ordinary-sign-in.ts";

export const SITE_LOGIN_REQUEST_SCHEMA =
  "pirate.web2-site-login-request/1" as const;
export const SITE_LOGIN_SCOPE = "local-installer" as const;
export const SITE_LOGIN_WINDOW_SECONDS = 300 as const;
export const SITE_LOGIN_SIGNATURE_MIN_BYTES = 65 as const;
export const SITE_LOGIN_SIGNATURE_MAX_BYTES = 16384 as const;
export const SITE_LOGIN_SIGNATURE_RE =
  /^0x(?:[0-9a-fA-F]{2}){65,16384}(?![\s\S])/;

const lowercaseHex64 = /^[0-9a-f]{64}$/;
const lowercaseAddress = (v: unknown): v is Address =>
  typeof v === "string" &&
  /^0x[0-9a-f]{40}(?![\s\S])/.test(v) &&
  !/^0x0+$/.test(v);
const nonZeroBytes32 = (v: unknown): v is Hex =>
  typeof v === "string" &&
  /^0x[0-9a-f]{64}(?![\s\S])/.test(v) &&
  v !== zeroHash;

export interface SiteLoginRequestData {
  schema: typeof SITE_LOGIN_REQUEST_SCHEMA;
  scope: typeof SITE_LOGIN_SCOPE;
  action: "login" | "logout";
  stage: "draft" | "pending";
  origin: string;
  requestSha256: string;
  nonce?: string;
  disconnect?: true;
}

export interface SiteLoginWalletRequest {
  channel: Hex;
  openerOrigin: string;
  signingOrigin: string;
  expectedController: Address | null;
  requestDigest: Hex;
  data: SiteLoginRequestData;
}

export type SiteLoginWalletResult =
  | {
      status: "success";
      address: Address;
      signature: Hex;
      issuedAt: number;
      expiresAt: number;
    }
  | { status: "cancelled" }
  | { status: "error"; code: string };

export function approvedSiteLoginOrigin(
  value: unknown,
  signingOrigin: string,
): string {
  insist(typeof value === "string", "web2_wallet_request_invalid");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    insist(false, "web2_wallet_request_invalid");
  }
  const hostname = url.hostname;
  insist(
    url.protocol === "https:" &&
      url.origin === value &&
      !url.username &&
      !url.password &&
      !url.port &&
      hostname.length <= 200 &&
      hostname.includes(".") &&
      namedHost(hostname) &&
      hostname !== "localhost" &&
      !hostname.endsWith(".localhost") &&
      !hostname.endsWith(".eth") &&
      value !== signingOrigin &&
      supportsOrdinarySignIn(value),
    "web2_wallet_request_invalid",
  );
  return value;
}

export function checkedSiteLoginData(
  data: unknown,
  expectedController: Address | null,
  signingOrigin: string,
): SiteLoginRequestData {
  let d: Record<string, unknown>;
  try {
    d = object(data);
  } catch {
    insist(false, "web2_wallet_request_invalid");
  }
  insist(
    d.schema === SITE_LOGIN_REQUEST_SCHEMA &&
      d.scope === SITE_LOGIN_SCOPE &&
      (d.action === "login" || d.action === "logout") &&
      (d.stage === "draft" || d.stage === "pending"),
    "web2_wallet_request_invalid",
  );
  if (d.action === "logout") {
    try {
      exact(d, ["schema", "scope", "action", "stage", "origin", "requestSha256"]);
    } catch {
      insist(false, "web2_wallet_request_invalid");
    }
    insist(
      d.stage === "draft" && lowercaseAddress(expectedController),
      "web2_wallet_request_invalid",
    );
  } else {
    const hasDisconnect = Object.prototype.hasOwnProperty.call(d, "disconnect");
    try {
      exact(
        d,
        hasDisconnect
          ? [
              "schema",
              "scope",
              "action",
              "stage",
              "origin",
              "requestSha256",
              "nonce",
              "disconnect",
            ]
          : [
              "schema",
              "scope",
              "action",
              "stage",
              "origin",
              "requestSha256",
              "nonce",
            ],
      );
    } catch {
      insist(false, "web2_wallet_request_invalid");
    }
    if (d.stage === "pending") {
      insist(
        lowercaseAddress(expectedController),
        "web2_wallet_request_invalid",
      );
    } else {
      insist(
        expectedController === null || lowercaseAddress(expectedController),
        "web2_wallet_request_invalid",
      );
    }
    if (hasDisconnect) {
      insist(
        d.disconnect === true &&
          d.stage === "draft" &&
          expectedController === null,
        "web2_wallet_request_invalid",
      );
    }
  }
  insist(
    typeof d.requestSha256 === "string" &&
      lowercaseHex64.test(d.requestSha256),
    "web2_wallet_request_invalid",
  );
  const origin = approvedSiteLoginOrigin(d.origin, signingOrigin);
  if (d.action === "logout") {
    return {
      schema: SITE_LOGIN_REQUEST_SCHEMA,
      scope: SITE_LOGIN_SCOPE,
      action: "logout",
      stage: "draft",
      origin,
      requestSha256: d.requestSha256,
    };
  }
  insist(
    typeof d.nonce === "string" &&
      lowercaseHex64.test(d.nonce) &&
      d.nonce !== d.requestSha256,
    "web2_wallet_request_invalid",
  );
  return {
    schema: SITE_LOGIN_REQUEST_SCHEMA,
    scope: SITE_LOGIN_SCOPE,
    action: "login",
    stage: d.stage,
    origin,
    requestSha256: d.requestSha256,
    nonce: d.nonce,
    ...(d.disconnect === true ? { disconnect: true as const } : {}),
  };
}

export function siteLoginRequestDigest(input: {
  channel: Hex;
  openerOrigin: string;
  signingOrigin: string;
  expectedController: Address | null;
  data: SiteLoginRequestData;
}): Hex {
  insist(nonZeroBytes32(input.channel), "web2_wallet_request_invalid");
  return hashJson({
    purpose: "site-login",
    network: "testnet",
    channel: input.channel,
    openerOrigin: input.openerOrigin,
    signingOrigin: input.signingOrigin,
    expectedController: input.expectedController,
    data: input.data,
  });
}

export function siteLoginMessage(
  data: SiteLoginRequestData,
  connectedAddress: Address,
  issuedAt: number,
): string {
  insist(
    lowercaseAddress(connectedAddress) &&
      Number.isSafeInteger(issuedAt) &&
      issuedAt > 0,
    "web2_wallet_request_invalid",
  );
  const token = data.action === "login" ? data.nonce! : data.requestSha256;
  return ordinarySignInMessage(
    data.origin,
    getAddress(connectedAddress),
    token,
    issuedAt * 1000,
  );
}

export function isValidSiteLoginSignature(value: unknown): value is Hex {
  return typeof value === "string" && SITE_LOGIN_SIGNATURE_RE.test(value);
}
