import assert from "node:assert/strict";
import test from "node:test";
import { hashJson } from "../packages/community/common.ts";
import {
  applyWeb2PrivatePracticeToGraph,
  buildWeb2PrivatePracticeFromPolicy,
} from "../deploy/linux/web2-private-practice-release.ts";
import {
  quicknetOperatorAuthority,
  requireQuicknetAuthority,
} from "../services/quicknet-offchain-authority.ts";
import { installedAuthorityFixture } from "./quicknet-authority-fixture.ts";

function selection(sharedSigner = false) {
  const { baseGraph, deployment, learning, profile, communityId } = installedAuthorityFixture();
  const op = learning.karaokeOperator;
  if (sharedSigner) op.operatorKeyFile = op.signerKeyFile.replace("/run/", "/run/./");
  const config = { communityId, chainId: 6343, publisher: op.issuerAddress, learningRecords: learning.contract };
  // Independent signed-template preimage. Enrollment assigns communityId later.
  const source = hashJson({
    schema: "pirate.quicknet-karaoke-operator/1", chainId: 6343,
    operator: op.address, issuer: op.issuerAddress, contract: learning.contract, token: profile.token,
  });
  const selected = { ...profile, resultSourceHash: source };
  const produced = buildWeb2PrivatePracticeFromPolicy(deployment, baseGraph.durableScope, {
    schema: "pirate.web2-private-practice-policy/1", learning, rewards: { profile: selected },
  });
  return { baseGraph, produced, config, selected, source, op };
}

const pin = "QUICKNET_KARAOKE_SOURCE";

test("private V5 alone cannot select off-chain Rewards or acquire a source from a base graph", () => {
  const { baseGraph, produced } = installedAuthorityFixture();
  const { graph } = applyWeb2PrivatePracticeToGraph(baseGraph, produced);
  assert(!graph.applicationBindings.some(b => b.name === pin));
  assert(!graph.actors.some(actor => actor.bindings.some(b => b.name === pin)));
  baseGraph.applicationBindings.push({ name: pin, text: selection().source });
  assert.throws(() => applyWeb2PrivatePracticeToGraph(baseGraph, produced), /authority_conflict/);
});

test("signed off-chain selection requires both original bindings and the selected operator", () => {
  assert.throws(() => selection(true), /authority_conflict/);
  for (const fault of ["app", "operator", "both", "issuer", "service", "alias", "secret", "actor",
    "token", "token-file", "operator-file", "operator-token", "community"]) {
    const { baseGraph, produced, op } = selection();
    const actor = produced.actors.find(a => a.service === op.service)!;
    const app = produced.applicationBindings;
    if (fault === "app" || fault === "both") produced.applicationBindings = app.filter(b => b.name !== pin);
    if (fault === "operator" || fault === "both") actor.bindings = actor.bindings.filter(b => b.name !== pin);
    if (fault === "issuer") actor.bindings.find(b => b.name === "ISSUER")!.text = op.address;
    if (fault === "service") app.find(b => b.name === "KARAOKE_OPERATOR")!.service = "other";
    if (fault === "alias") actor.bindings.push({ name: "STUDY_RESULTS_V4_CONTRACT", text: op.address });
    if (fault === "secret") baseGraph.secretBindings.push({ name: pin, path: "/run/unused" });
    if (fault === "actor") produced.actors = [];
    if (fault === "token") baseGraph.applicationBindings.push({ name: "KARAOKE_PAYMENT_TOKEN", text: op.address });
    if (fault === "token-file") baseGraph.secretBindings.push({ name: "KARAOKE_PAYMENT_TOKEN", path: "/run/unused" });
    if (fault === "operator-file") actor.bindings.find(b => b.name === "PRIVATE_KEY")!.file = op.signerKeyFile;
    if (fault === "operator-token") actor.bindings.push({ name: "PAYMENT_TOKEN", text: op.address });
    if (fault === "community") actor.bindings.find(b => b.name === "COMMUNITY_ADDRESS")!.text = op.address;
    assert.throws(() => applyWeb2PrivatePracticeToGraph(baseGraph, produced), /authority_conflict/, fault);
  }
});

test("the factory confirms the installed operator's own V5 authority before accepting Rewards", async () => {
  const { baseGraph, produced, config, selected, source, op } = selection();
  const { graph } = applyWeb2PrivatePracticeToGraph(baseGraph, produced);
  const actor = graph.actors.find(a => a.service === op.service)!;
  const app = Object.fromEntries(graph.applicationBindings.map(b => [b.name, b.text]));
  const operator = Object.fromEntries(actor.bindings.map(b => [b.name, b.text]));
  assert.equal(app[pin], source);
  assert.equal(operator[pin], source);
  let probes = 0;
  const admit = (local = {}, remote = {}, policy = selected, identity = config) =>
    requireQuicknetAuthority({
      ...app, ...local, KARAOKE_OPERATOR: {
        async fetch(url: string, init: RequestInit) {
          probes++;
          assert.equal(url, "http://service/quicknet-karaoke-authority");
          assert.equal(init.method, "POST");
          assert.equal(init.body, "{}");
          return quicknetOperatorAuthority({ ...operator, ...remote });
        },
      } as unknown as Fetcher,
    }, identity, policy);
  const unavailable = /web2_quicknet_publication_authority_conflict/;
  await admit();
  assert.equal(probes, 1);
  await assert.rejects(admit({ KARAOKE_PAYMENT_TOKEN: op.address }), unavailable);
  await assert.rejects(admit({ KARAOKE_PAYMENT_TOKEN: "" }), unavailable);
  await assert.rejects(admit({ [pin]: undefined }), unavailable);
  await assert.rejects(admit({ STUDY_RESULTS_V4_CONTRACT: config.learningRecords }), unavailable);
  await assert.rejects(admit({}, {}, { ...selected, resultSourceHash: hashJson("other") }), unavailable);
  await assert.rejects(admit({}, {}, selected, { ...config, publisher: op.address }), unavailable);
  assert.equal(probes, 1);
  for (const change of [
    { [pin]: undefined }, { [pin]: hashJson("other") }, { ISSUER: op.address },
    { RESULTS_V4_CONTRACT: config.learningRecords }, { SERVICE_MODE: undefined },
    { PAYMENT_TOKEN: op.address }, { PAYMENT_TOKEN: "" }, { PAYMENT_ASSET: op.address },
    { COMMUNITY_ADDRESS: op.address }, { COMMUNITY_ID: hashJson("another community") },
    { OPERATOR_ADDRESS: op.issuerAddress }, { OPERATOR_ADDRESS: undefined }, { SIGNATURE_CHAIN_ID: "31337" }, { ROLE: "community" },
    { STUDY_PRIVATE_V5_PROFILE: undefined },
    { STUDY_PRIVATE_V5_PROFILE: JSON.stringify({
      ...JSON.parse(operator.STUDY_PRIVATE_V5_PROFILE!), releaseHash: hashJson("different release"),
    }) },
  ]) await assert.rejects(admit({}, change), unavailable);
  await assert.rejects(requireQuicknetAuthority({ ...app }, config, selected), unavailable);
  await admit({ KARAOKE_PAYMENT_TOKEN: selected.token }, { PAYMENT_TOKEN: selected.token });
});
