// End-to-end integration test for the local clickable Member Names preview server
// and adapter connecting ManageNames (#821) and UsernamesSetup (#880) to real
// C1a, C1b, and C2 handlers on a disposable local Anvil V5 stack.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startMemberNamesPreviewServer } from "../harness/hns-member-names-preview-server.ts";
import {
  buildC2EntranceProbeChanges,
  buildC2GiftChanges,
  buildC2PricingChanges,
  buildC2ReviewPin,
  buildC2SalesToggleChanges,
  formatGiftLockedTerms,
  formatRoyaltyPercent,
  hasConfiguredPaidPrices,
  mapGiftRecipientResponse,
  mapOperatorRecordsToManage,
  mapOperatorRecordsToSetup,
  mapOperatorTldToManage,
  mapOperatorTldToSetup,
  mapOverridesToManage,
  mapPolicyToLengthPrices,
  quoteGiftRenewalUsdm,
  type OperatorGiftRecipientJson,
  type OperatorOverridesJson,
  type OperatorPolicyJson,
  type OperatorTldRecordsJson,
  type OperatorTldSummaryJson,
  type OperatorWritePreviewResponseJson,
} from "../packages/community-names/operator-preview-adapter.ts";

async function getJson<T>(url: string, init?: RequestInit): Promise<{ status: number; data: T }> {
  const res = await fetch(url, init);
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

test("Member Names local preview server connects C1a, C1b, C2, and local Anvil end-to-end", { timeout: 120_000 }, async (t) => {
  const server = await startMemberNamesPreviewServer({ port: 0, buildClientIfMissing: false });
  t.after(() => server.close());
  const base = server.baseUrl;

  // 1. HTML serving on /
  const htmlRes = await fetch(`${base}/`);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get("content-type") ?? "", /^text\/html/i);
  const html = await htmlRes.text();
  assert.ok(html.includes("<div id=\"app\">") || html.includes("id=\"app\""));

  const infoRes = await getJson<{
    chainId: number;
    registry: string;
    operator: string;
    entranceLabel: string;
    sampleMember: { handle: string; wallet: string };
    extraTestWallet: string;
  }>(`${base}/api/preview/info`);
  assert.equal(infoRes.status, 200);
  assert.equal(infoRes.data.chainId, 31337);
  assert.equal(infoRes.data.entranceLabel, "club");

  // 2. C1a TLD list + joined found Handshake mapping + unknown count handling
  const tldsRes = await getJson<{ tlds: OperatorTldSummaryJson[] }>(`${base}/api/pirate-names/operator/tlds`);
  assert.equal(tldsRes.status, 200);
  assert.equal(tldsRes.data.tlds.length, 2);

  const harborRaw = tldsRes.data.tlds.find((item) => item.tld === "harbor");
  const lightsRaw = tldsRes.data.tlds.find((item) => item.tld === "lights");
  assert.ok(harborRaw);
  assert.ok(lightsRaw);

  const harborView = mapOperatorTldToManage(harborRaw);
  assert.equal(harborView.name, "harbor");
  assert.equal(harborView.state, "working");
  assert.equal(harborView.claims, true);
  assert.equal(harborView.claimed, 1);

  const lightsView = mapOperatorTldToManage(lightsRaw);
  assert.equal(lightsView.name, "lights");
  assert.equal(lightsView.state, "not-working");
  assert.equal(lightsView.claims, false);
  // Unknown count must stay undefined, never 0
  assert.equal(lightsRaw.countsKnown, false);
  assert.equal(lightsView.claimed, undefined);
  assert.equal(lightsView.needsSwitch, true);

  const lightsSetup = mapOperatorTldToSetup(lightsRaw);
  assert.equal(lightsSetup.state, "not-working");
  assert.equal(lightsSetup.needsSwitch, true);

  const lightsRecRes = await getJson<OperatorTldRecordsJson>(
    `${base}/api/pirate-names/operator/tlds/lights/records`,
  );
  assert.equal(lightsRecRes.status, 200);
  const mappedRecords = mapOperatorRecordsToManage(lightsRecRes.data);
  const glue4 = mappedRecords.find((r) => r.type === "GLUE4");
  assert.ok(glue4);
  assert.equal(glue4.state, "wrong");
  assert.equal(glue4.value, "ns1.lights. 203.0.113.7");
  assert.equal(glue4.found, "ns1.lights. 198.51.100.4");
  const extraNs = mappedRecords.find((r) => r.type === "NS" && r.state === "wrong");
  assert.ok(extraNs);
  assert.equal(extraNs.value, undefined);
  assert.equal(extraNs.found, "ns1.legacy-host.example.");

  const setupRecords = mapOperatorRecordsToSetup(lightsRecRes.data);
  assert.ok(setupRecords.some((r) => r.type === "GLUE4" && r.status === "mismatch"));
  // Removal-only legacy NS (expected === null) must never appear in Setup connect records
  assert.ok(!setupRecords.some((r) => r.value === "ns1.legacy-host.example."));

  // Verify unreachable HSD maps to unknown state cleanly
  const modeRes = await getJson<{ lightsHsdMode: string }>(`${base}/api/preview/hsd-mode`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "unknown" }),
  });
  assert.equal(modeRes.status, 200);
  const lightsUnknownRes = await getJson<OperatorTldSummaryJson>(`${base}/api/pirate-names/operator/tlds/lights`);
  assert.equal(mapOperatorTldToManage(lightsUnknownRes.data).state, "unknown");
  assert.equal(mapOperatorTldToSetup(lightsUnknownRes.data).state, "unknown");

  // 3. C1b policy/pricing + overrides + bidirectional username <-> wallet gift lookup
  const policyRes = await getJson<OperatorPolicyJson>(`${base}/api/pirate-names/operator/tlds/harbor/policy`);
  assert.equal(policyRes.status, 200);
  const uiPrices = mapPolicyToLengthPrices(policyRes.data);
  assert.equal(uiPrices.length, 8);
  assert.deepEqual(uiPrices[0], { first: "0", after: "1" }); // 8+ chars first year fixed Free
  assert.deepEqual(uiPrices[7], { first: "500", after: "1000" }); // 1 char
  assert.equal(formatRoyaltyPercent(policyRes.data.royaltyBps), "5");

  const overridesRes = await getJson<OperatorOverridesJson>(`${base}/api/pirate-names/operator/tlds/harbor/overrides`);
  assert.equal(overridesRes.status, 200);
  const mappedOverrides = mapOverridesToManage(overridesRes.data);
  assert.equal(mappedOverrides.own, "club");
  assert.deepEqual(
    mappedOverrides.premiums.map((p) => p.label),
    ["dj", "radio"],
  );
  assert.deepEqual(mappedOverrides.reserved, ["admin", "support"]);

  // Username -> wallet lookup
  const byName = await getJson<OperatorGiftRecipientJson>(`${base}/api/pirate-names/operator/gift-recipient`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: "nightowl.harbor" }),
  });
  assert.equal(byName.status, 200);
  assert.deepEqual(mapGiftRecipientResponse(byName.data), {
    wallet: infoRes.data.sampleMember.wallet,
    name: "nightowl.harbor",
  });

  // Wallet -> username lookup
  const byWallet = await getJson<OperatorGiftRecipientJson>(`${base}/api/pirate-names/operator/gift-recipient`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: infoRes.data.sampleMember.wallet }),
  });
  assert.equal(byWallet.status, 200);
  assert.deepEqual(mapGiftRecipientResponse(byWallet.data), {
    wallet: infoRes.data.sampleMember.wallet,
    name: "nightowl.harbor",
  });

  // Missing username lookup
  const notFound = await getJson<OperatorGiftRecipientJson>(`${base}/api/pirate-names/operator/gift-recipient`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: "nobody.harbor" }),
  });
  assert.equal(notFound.status, 200);
  assert.equal(mapGiftRecipientResponse(notFound.data), null);

  // 4. C2 unsigned write preview -> local Anvil execution -> canonical resume -> refreshed C1b state
  async function previewSignAndResume(
    tld: string,
    changes: unknown,
    surface: "manage" | "setup" = "manage",
  ): Promise<OperatorWritePreviewResponseJson> {
    const freshPolicy = await getJson<OperatorPolicyJson>(`${base}/api/pirate-names/operator/tlds/${tld}/policy`);
    assert.equal(freshPolicy.status, 200);
    const review = buildC2ReviewPin(freshPolicy.data);
    let stepRes = await getJson<OperatorWritePreviewResponseJson>(
      `${base}/api/pirate-names/operator/tlds/${tld}/write-preview`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-preview-surface": surface },
        body: JSON.stringify({ review, changes }),
      },
    );
    assert.equal(stepRes.status, 200, JSON.stringify(stepRes.data));
    while (stepRes.data.status === "ready" && stepRes.data.call && stepRes.data.planId) {
      const signRes = await getJson<{ transactionHash: string; status: string }>(`${base}/api/preview/sign`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tld, call: stepRes.data.call }),
      });
      assert.equal(signRes.status, 200, JSON.stringify(signRes.data));
      assert.equal(signRes.data.status, "success");

      stepRes = await getJson<OperatorWritePreviewResponseJson>(
        `${base}/api/pirate-names/operator/tlds/${tld}/write-resume`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-preview-surface": surface },
          body: JSON.stringify({ planId: stepRes.data.planId, transactionHash: signRes.data.transactionHash }),
        },
      );
      assert.equal(stepRes.status, 200, JSON.stringify(stepRes.data));
    }
    return stepRes.data;
  }

  // 4a. Update length prices + royalty bps (2-step C2 plan: setLengthPrices + setRoyaltyBps)
  // UI index 2 is 6 characters ($5 -> $10), keeping monotonicity: 7-char $5 <= 6-char $10 <= 5-char $25.
  const nextUiPrices = uiPrices.map((p, idx) => (idx === 2 ? { first: "10" } : p));
  const pricingDone = await previewSignAndResume(
    "harbor",
    buildC2PricingChanges(policyRes.data, nextUiPrices, "7.5"),
  );
  assert.equal(pricingDone.status, "complete");
  assert.equal(pricingDone.completed, 2);

  const policyAfterPricing = await getJson<OperatorPolicyJson>(`${base}/api/pirate-names/operator/tlds/harbor/policy`);
  assert.equal(policyAfterPricing.data.royaltyBps, 750);
  const pricesAfter = mapPolicyToLengthPrices(policyAfterPricing.data);
  assert.deepEqual(pricesAfter[2], { first: "10" });

  // 4b. Toggle claimsEnabled via server setter (no tx) and salesEnabled via C2
  const claimsOff = await getJson<{ tld: string; claimsEnabled: boolean }>(
    `${base}/api/preview/tlds/harbor/claims-enabled`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ claimsEnabled: false }),
    },
  );
  assert.equal(claimsOff.status, 200);
  assert.equal(claimsOff.data.claimsEnabled, false);
  const harborClaimsOff = await getJson<OperatorTldSummaryJson>(`${base}/api/pirate-names/operator/tlds/harbor`);
  assert.equal(mapOperatorTldToManage(harborClaimsOff.data).claims, false);
  assert.equal(harborClaimsOff.data.salesEnabled, true);

  const salesOff = await previewSignAndResume("harbor", buildC2SalesToggleChanges(false), "setup");
  assert.equal(salesOff.status, "complete");
  const policySalesOff = await getJson<OperatorPolicyJson>(`${base}/api/pirate-names/operator/tlds/harbor/policy`);
  assert.equal(policySalesOff.data.salesEnabled, false);

  const claimsOn = await getJson<{ tld: string; claimsEnabled: boolean }>(
    `${base}/api/preview/tlds/harbor/claims-enabled`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ claimsEnabled: true }),
    },
  );
  assert.equal(claimsOn.status, 200);
  assert.equal(claimsOn.data.claimsEnabled, true);

  const salesOn = await previewSignAndResume("harbor", buildC2SalesToggleChanges(true), "setup");
  assert.equal(salesOn.status, "complete");
  const policySalesOn = await getJson<OperatorPolicyJson>(`${base}/api/pirate-names/operator/tlds/harbor/policy`);
  assert.equal(policySalesOn.data.salesEnabled, true);

  // 4b-2. Setup Add TLD serves dedicated .dock records and refuses other names cleanly
  const dockRes = await getJson<OperatorTldRecordsJson>(`${base}/api/preview/setup-records/dock`);
  assert.equal(dockRes.status, 200);
  assert.equal(dockRes.data.tld, "dock");
  const dockSetupRecords = mapOperatorRecordsToSetup(dockRes.data);
  assert.ok(dockSetupRecords.some((r) => r.type === "NS" && r.value === "ns1.dock."));
  assert.ok(dockSetupRecords.some((r) => r.type === "GLUE4" && r.value === "ns1.dock. 198.51.100.20"));
  assert.ok(dockSetupRecords.some((r) => r.type === "AAAA" && r.value === "ns1.dock. 2001:db8::20"));
  const otherAddRes = await getJson<{ error: string }>(`${base}/api/preview/setup-records/other`);
  assert.equal(otherAddRes.status, 400);
  assert.equal(otherAddRes.data.error, "preview_only_dock");

  // 4c. Gift a new name and verify C1a activeCount increments + gift lookup finds it
  const giftDone = await previewSignAndResume(
    "harbor",
    buildC2GiftChanges("beacon", infoRes.data.extraTestWallet),
  );
  assert.equal(giftDone.status, "complete");
  const harborAfterGift = await getJson<OperatorTldSummaryJson>(`${base}/api/pirate-names/operator/tlds/harbor`);
  assert.equal(mapOperatorTldToManage(harborAfterGift.data).claimed, 2);

  const giftedLookup = await getJson<OperatorGiftRecipientJson>(`${base}/api/pirate-names/operator/gift-recipient`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: "beacon.harbor" }),
  });
  assert.equal(giftedLookup.status, 200);
  assert.deepEqual(mapGiftRecipientResponse(giftedLookup.data), {
    wallet: infoRes.data.extraTestWallet,
    name: "beacon.harbor",
  });

  // 4d. Confirm club.<tld> community entrance guard refusal (409 protected_entrance)
  const freshForGuard = await getJson<OperatorPolicyJson>(`${base}/api/pirate-names/operator/tlds/harbor/policy`);
  const guardRes = await getJson<OperatorWritePreviewResponseJson>(
    `${base}/api/pirate-names/operator/tlds/harbor/write-preview`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        review: buildC2ReviewPin(freshForGuard.data),
        changes: buildC2EntranceProbeChanges("club"),
      }),
    },
  );
  assert.equal(guardRes.status, 409);
  assert.equal(guardRes.data.error, "protected_entrance");
  assert.equal(guardRes.data.call, undefined);

  // 4e. Regression: distinct long tiers (8/9/10-char) are preserved on shorter-tier edits,
  // and royalty-only saves omit `tiers` completely.
  const tenTierPolicy: OperatorPolicyJson = {
    ...freshForGuard.data,
    royaltyBps: 500,
    hasExtraTiers: true,
    distinctLongRenewals: true,
    lengthPrices: [
      ...freshForGuard.data.lengthPrices!.slice(0, 7),
      { length: 8, repeats: false, primaryPrice: "not_for_sale", annualRenewalPrice: "1000000" },
      { length: 9, repeats: false, primaryPrice: "not_for_sale", annualRenewalPrice: "500000" },
      { length: 10, repeats: true, primaryPrice: "not_for_sale", annualRenewalPrice: "250000" },
    ],
  };
  const tenTierUi = mapPolicyToLengthPrices(tenTierPolicy);
  const royaltyOnlyChanges = buildC2PricingChanges(tenTierPolicy, tenTierUi, "6");
  assert.equal(royaltyOnlyChanges.tiers, undefined);
  assert.equal(royaltyOnlyChanges.royaltyBps, 600);

  const shorterEditUi = tenTierUi.map((p, idx) => (idx === 2 ? { first: "12" } : p));
  const shorterEditChanges = buildC2PricingChanges(tenTierPolicy, shorterEditUi, "5");
  assert.ok(shorterEditChanges.tiers);
  assert.equal(shorterEditChanges.tiers.length, 10);
  assert.equal(shorterEditChanges.tiers[7]!.renewal, "1000000");
  assert.equal(shorterEditChanges.tiers[8]!.renewal, "500000");
  assert.equal(shorterEditChanges.tiers[9]!.renewal, "250000");

  // 4f. Regression: gift renewal quote uses full policy.lengthPrices (actual visible length clamped
  // to final repeating tier), emoji/punycode canonical visual length, and label-specific overrides.
  assert.equal(quoteGiftRenewalUsdm("lighthouse", tenTierPolicy, overridesRes.data), "0.25");
  assert.equal(quoteGiftRenewalUsdm("lighthous", tenTierPolicy, overridesRes.data), "0.5");
  assert.equal(quoteGiftRenewalUsdm("nightowl", tenTierPolicy, overridesRes.data), "1");
  assert.equal(quoteGiftRenewalUsdm("radio", tenTierPolicy, overridesRes.data), "180");
  // Single emoji and its punycode form xn--qg8h are visually 1 character -> 1-char tier ($1000/yr)
  assert.equal(quoteGiftRenewalUsdm("🌊", policyRes.data, overridesRes.data), "1000");
  assert.equal(quoteGiftRenewalUsdm("xn--qg8h", policyRes.data, overridesRes.data), "1000");
  assert.equal(hasConfiguredPaidPrices(tenTierPolicy, overridesRes.data), true);
  assert.equal(
    formatGiftLockedTerms({
      status: "ready",
      effects: [{ method: "gift", before: {}, after: { annualRenewalPrice: "3000000" }, policyRevision: "1" }],
    }),
    "First year free, then $3 per year.",
  );
});
