import assert from "node:assert/strict";
import { test } from "node:test";
import { hashJson } from "../../../packages/community/common.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../../../packages/community/owner-policy.ts";
import { ownerAuthorizationTypedData } from "../../../packages/community/owner-authorization-typed-data.ts";
import { ownerGrantDigest, type OwnerBudgetGrant } from "../../../packages/release/owner-grant.ts";
import type { Web2WizardView } from "../src/web2-api.ts";
import { signingWire } from "../src/web2-moss-window.ts";
import {
  advancePublishingClockAnchor,
  createPublishingClockAnchor,
  isExpiredPreparedPublishing,
  isFuturePreparedPublishing,
  publishingClockNow,
  publishingReview,
  requireCurrentPublishing,
} from "../src/web2-publishing-review.ts";

const COMMUNITY_ID = ("0x" + "11".repeat(32)) as `0x${string}`;
const DIRECTORY = ("0x" + "22".repeat(20)) as `0x${string}`;
const CONTROLLER = ("0x" + "33".repeat(20)) as `0x${string}`;
const PUBLISHER = ("0x" + "44".repeat(20)) as `0x${string}`;
const POSTS = ("0x" + "55".repeat(20)) as `0x${string}`;
const POLICY = {
  version: CATALOG_OWNER_POLICY_VERSION,
  sha256: CATALOG_OWNER_POLICY_HASH,
};

function makeView(overrides?: {
  validFrom?: number;
  expiresAt?: number;
  live?: boolean;
  authorized?: boolean;
  attached?: boolean;
  pending?: boolean;
  grantAttached?: boolean;
  activationPending?: boolean;
  renewal?: unknown;
  busy?: boolean;
  revision?: number;
  songs?: number;
}): Web2WizardView {
  const validFrom = overrides?.validFrom ?? 1_765_836_800;
  const expiresAt = overrides?.expiresAt ?? validFrom + 3600;
  const unsignedGrant = {
    schema: "pirate.owner-publishing-grant/1" as const,
    communityId: COMMUNITY_ID,
    communityOrigin: "https://songs.example.com",
    ownerWallet: CONTROLLER,
    policy: POLICY,
    destination: {
      chainId: 6343,
      postsContract: POSTS,
      publisher: PUBLISHER,
    },
    validFrom,
    expiresAt,
    limits: {
      songs: overrides?.songs ?? 3,
      pinAdds: 15,
      pinBytes: "67108864",
      recognitionRequests: 12,
      postFeeWei: "9007199254740993",
    },
  };
  const grant: OwnerBudgetGrant = {
    ...unsignedGrant,
    sha256: ownerGrantDigest(unsignedGrant as OwnerBudgetGrant),
  };
  const authorization = {
    schema: "pirate.owner-publishing-authorization/2" as const,
    communityId: COMMUNITY_ID,
    ownerWallet: CONTROLLER,
    policy: POLICY,
    validFrom,
    expiresAt,
  };
  const typedData = signingWire(
    ownerAuthorizationTypedData(authorization, {
      schema: "pirate.community-config/4",
      chainId: 6343,
      communityId: COMMUNITY_ID,
      directory: DIRECTORY,
    }),
  );
  const selectionDigest = hashJson({ grant });
  return {
    schema: "pirate.web2-wizard-view/1",
    revision: overrides?.revision ?? 7,
    phase: "funded",
    busy: overrides?.busy ?? false,
    signingOrigin: "https://signing.fixture.example",
    serverPublisher: { address: PUBLISHER },
    challenge: { domain: { verifyingContract: DIRECTORY } },
    selection: {
      communityId: COMMUNITY_ID,
      origin: "https://songs.example.com",
      controller: CONTROLLER,
      publisher: PUBLISHER,
      name: "Wizard Garden",
    },
    policy: {
      chainId: 6343,
      admissionPolicy: POLICY,
    },
    publishing: {
      selection: { grant, selectionDigest },
      authorization,
      typedData,
      requestDigest: hashJson(typedData),
      live: overrides?.live ?? true,
      authorized: overrides?.authorized ?? false,
      grantAttached: overrides?.grantAttached ?? false,
      activationPending: overrides?.activationPending ?? false,
      attached: overrides?.attached ?? false,
      pending: overrides?.pending ?? false,
      ...(overrides?.renewal ? { renewal: overrides.renewal } : {}),
    },
  } as unknown as Web2WizardView;
}

test("server clock anchor absorbs +/-2m browser skew without backward extension", () => {
  const validFrom = 1_765_836_800;
  const expiresAt = validFrom + 60;

  // Browser clock -2m behind server at exact validFrom boundary.
  const behindAnchor = createPublishingClockAnchor(validFrom, (validFrom - 120) * 1000, 1000);
  const behindNow = publishingClockNow(behindAnchor, (validFrom - 120) * 1000, 1000);
  assert.equal(behindNow, validFrom);

  // Backward wall-clock jump after receipt cannot move anchored time backwards.
  const afterBackJump = publishingClockNow(behindAnchor, (validFrom - 600) * 1000, 6000);
  assert.equal(afterBackJump, validFrom + 5);

  // Browser clock +2m ahead of server does not prematurely trip expiresAt.
  const aheadAnchor = createPublishingClockAnchor(validFrom, (validFrom + 120) * 1000, 2000);
  const aheadNow = publishingClockNow(aheadAnchor, (validFrom + 125) * 1000, 7000);
  assert.equal(aheadNow, validFrom + 5);
  assert(aheadNow < expiresAt);

  // Advancing 60s on the skewed clock reaches exact expiry.
  const aheadExpired = publishingClockNow(aheadAnchor, (validFrom + 180) * 1000, 62_000);
  assert.equal(aheadExpired, expiresAt);

  // Unskewed clock with sub-second truncation + RTT reaches expiresAt on setFixedTime(expiresAt * 1000).
  const unskewedAnchor = createPublishingClockAnchor(validFrom, validFrom * 1000 + 850, 3000);
  assert.equal(publishingClockNow(unskewedAnchor, expiresAt * 1000, 3000), expiresAt);

  // Advancing across snapshots never moves time backwards.
  const advanced = advancePublishingClockAnchor(aheadAnchor, validFrom + 2, (validFrom + 125) * 1000, 7000);
  assert.equal(publishingClockNow(advanced, (validFrom + 125) * 1000, 7000), validFrom + 5);
});

test("publishingReview renders terse copy with human units and exact unit details", () => {
  const validFrom = 1_765_836_800;
  const view = makeView({ validFrom });
  const review = publishingReview(view, validFrom);
  assert.deepEqual(review.window, [
    { label: "Starts", value: "2025-12-15 22:13:20 UTC" },
    { label: "Ends", value: "2025-12-15 23:13:20 UTC" },
  ]);
  assert.deepEqual(review.limits, [
    { label: "Songs", value: "3" },
    { label: "Storage", value: "0.0625 GiB", detail: "67108864 bytes" },
    { label: "Uploads", value: "15" },
    { label: "Song checks", value: "12" },
    { label: "Post fees", value: "0.009007199254740993 ETH", detail: "9007199254740993 wei" },
  ]);

  // Fail closed outside [validFrom, expiresAt).
  assert.throws(() => publishingReview(view, validFrom - 1));
  assert.throws(() => publishingReview(view, validFrom + 3600));
});

test("requireCurrentPublishing keeps view.publishing immutable and rejects drift", () => {
  const validFrom = 1_765_836_800;
  const reviewed = makeView({ validFrom });
  const identical = makeView({ validFrom });
  assert.equal("observedAt" in (reviewed.publishing as Record<string, unknown>), false);
  assert.doesNotThrow(() => requireCurrentPublishing(reviewed, identical, validFrom + 16));
  assert.throws(() => requireCurrentPublishing(reviewed, identical, validFrom + 3600));

  const changedLimits = makeView({ validFrom, songs: 4 });
  assert.throws(() => requireCurrentPublishing(reviewed, changedLimits, validFrom + 16));
});

test("isExpiredPreparedPublishing and isFuturePreparedPublishing distinguish expired vs not-started preparations", () => {
  const validFrom = 1_765_836_800;
  const expiresAt = validFrom + 3600;
  assert.equal(isExpiredPreparedPublishing(makeView({ validFrom, expiresAt, live: false }), expiresAt), true);
  assert.equal(isFuturePreparedPublishing(makeView({ validFrom, expiresAt, live: false }), expiresAt), false);
  // live: false with nowSeconds < validFrom is not-started, never expired.
  assert.equal(isExpiredPreparedPublishing(makeView({ validFrom, expiresAt, live: false }), validFrom - 1), false);
  assert.equal(isFuturePreparedPublishing(makeView({ validFrom, expiresAt, live: false }), validFrom - 1), true);
  assert.equal(isExpiredPreparedPublishing(makeView({ validFrom, expiresAt, live: true }), expiresAt), false);
  assert.equal(isFuturePreparedPublishing(makeView({ validFrom, expiresAt, live: true }), validFrom - 1), false);
  assert.equal(isExpiredPreparedPublishing(makeView({ validFrom, expiresAt, live: false, authorized: true }), expiresAt), false);
  assert.equal(isExpiredPreparedPublishing(makeView({ validFrom, expiresAt, live: false, attached: true }), expiresAt), false);
  assert.equal(isExpiredPreparedPublishing(makeView({ validFrom, expiresAt, live: false, pending: true }), expiresAt), false);
  assert.equal(isExpiredPreparedPublishing(makeView({ validFrom, expiresAt, live: false, grantAttached: true }), expiresAt), false);
  assert.equal(isExpiredPreparedPublishing(makeView({ validFrom, expiresAt, live: false, activationPending: true }), expiresAt), false);
  assert.equal(isExpiredPreparedPublishing(makeView({ validFrom, expiresAt, live: false, renewal: { state: "pending" } }), expiresAt), false);
  assert.equal(isExpiredPreparedPublishing(makeView({ validFrom, expiresAt, live: false, busy: true }), expiresAt), false);
});
