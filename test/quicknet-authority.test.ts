import assert from "node:assert/strict";
import test from "node:test";
import { applyWeb2PrivatePracticeToGraph } from "../deploy/linux/web2-private-practice-release.ts";
import { installedAuthorityFixture } from "./quicknet-authority-fixture.ts";
import { authorizedKaraokeReader } from "../services/quicknet-karaoke-server.ts";
import { karaokePublicationRoute } from "../services/karaoke-publication-proof.ts";
import { signInV4 } from "../services/learning-sign-in.ts";
import { admittedLearningProfile } from "../services/learning-profile.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { Env } from "../services/runtime.ts";

test("installed private V5 Karaoke and Quicknet confer no V4 publication permission", () => {
  const { baseGraph, produced, learning, communityId, profile } =
    installedAuthorityFixture();
  const { graph } = applyWeb2PrivatePracticeToGraph(baseGraph, produced);
  assert.equal(produced.profile.activities.karaoke?.kind, "private-v5");
  assert.equal(produced.profile.activities.study, null);
  const app = Object.fromEntries(
    graph.applicationBindings.map((b) => [b.name, b.text]),
  );
  const actor = graph.actors.find(
    (a) => a.service === learning.karaokeOperator.service,
  )!;
  const op = Object.fromEntries(actor.bindings.map((b) => [b.name, b.text]));
  assert.equal(
    JSON.parse(app.STUDY_PRIVATE_V5_PROFILE!).contract,
    learning.contract,
  );
  assert.equal(op.STUDY_PRIVATE_V5_PROFILE, app.STUDY_PRIVATE_V5_PROFILE);
  assert.equal(op.RESULTS_V4_CONTRACT, undefined);
  assert.equal(admittedLearningProfile(op as unknown as Env), false);
  const config = {
    communityId,
    learningRecords: learning.contract,
    chainId: 6343,
  } as CommunityConfig;
  assert.equal(signInV4(app, config), undefined);
  const unavailable = () => assert.fail("unexpected external call");
  const binding = { fetch: unavailable } as unknown as Fetcher;
  assert.throws(
    () =>
      authorizedKaraokeReader({ ...app, KARAOKE_OPERATOR: binding })({
        db: {} as D1Database,
        config,
        profile,
        operatorAddress: learning.karaokeOperator.address,
        signatureChainId: 6343,
        reads: {
          client: {
            getTransactionReceipt: unavailable,
            readContract: unavailable,
          },
        } as never,
      }),
    /reward_publication_unavailable/,
  );
});

test("Quicknet rejects V4 bindings smuggled into the private Karaoke graph", () => {
  for (const path of ["application", "file", "actor", "retained"]) {
    const { baseGraph, produced, learning } = installedAuthorityFixture();
    const injected = {
      name: "STUDY_RESULTS_V4_CONTRACT",
      text: learning.contract,
    };
    if (path === "application") baseGraph.applicationBindings.push(injected);
    if (path === "file")
      baseGraph.secretBindings.push({
        name: injected.name,
        path: "/run/unused",
      });
    if (path === "actor" || path === "retained") {
      const operator = produced.actors.find(
        (a) => a.service === learning.karaokeOperator.service,
      )!;
      operator.bindings.push({
        name: "RESULTS_V4_CONTRACT",
        text: learning.contract,
      });
      if (path === "retained") {
        baseGraph.actors.push(operator);
        produced.actors = produced.actors.filter((a) => a !== operator);
      }
    }
    assert.throws(
      () => applyWeb2PrivatePracticeToGraph(baseGraph, produced),
      /web2_quicknet_publication_authority_conflict/,
      path,
    );
  }
});

test("a private operator cannot serve V4 receipts by aliasing its contract", async () => {
  const { baseGraph, produced, learning } = installedAuthorityFixture();
  const { graph } = applyWeb2PrivatePracticeToGraph(baseGraph, produced);
  const actor = graph.actors.find(
    (a) => a.service === learning.karaokeOperator.service,
  )!;
  const env = Object.fromEntries(actor.bindings.map((b) => [b.name, b.text]));
  const request = new Request("http://service/karaoke-publication-proof", {
    method: "POST",
    body: JSON.stringify({ ids: [], opensAt: 1, cutoffAt: 2 }),
  });
  await assert.rejects(
    karaokePublicationRoute(
      request,
      { ...env, RESULTS_V4_CONTRACT: learning.contract } as unknown as Env,
      {} as never,
    ),
    /reward_publication_unavailable/,
  );
});
