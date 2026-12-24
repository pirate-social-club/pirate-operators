import assert from "node:assert/strict";
import { hashText } from "../packages/community/common.ts";
import type { RewardChain } from "../packages/rewards/contracts.ts";
import {
  communityFetch, communityScheduled, type CommunityDependencies, type CommunityEnv,
} from "../services/community-application.ts";
import { quicknetOperatorAuthority } from "../services/quicknet-offchain-authority.ts";

// The installed actor owns the reply. No authority facts come from the request.
export function mountedOperator(actor: Record<string, string>, journal: Fetcher) {
  let probes = 0;
  const binding = (change: Record<string, string | undefined> = {}) => ({
    async fetch(url: string, init: RequestInit) {
      if (url !== "http://service/quicknet-karaoke-authority") return journal.fetch(url, init);
      assert.equal(init.method, "POST");
      assert.equal(init.body, "{}");
      probes++;
      return quicknetOperatorAuthority({ ...actor, ...change });
    },
  } as unknown as Fetcher);
  return { binding, probes: () => probes };
}

export async function checkMountedGates(input: {
  installed: CommunityEnv; ports: CommunityDependencies; pool: RewardChain;
  operator: ReturnType<typeof mountedOperator>; origin: string;
  reserve: (env: Partial<CommunityEnv>, ports?: CommunityDependencies) => Promise<Response>;
}) {
  const { installed, ports, pool, operator, origin, reserve } = input;
  const config = await ports.configuration();
  const changed = { ...ports, freshConfiguration: async () => ({ ...config, publisher: config.postsContract }) };
  const stale = { KARAOKE_OPERATOR: operator.binding({ ISSUER: config.postsContract }) };
  const authorityError = /web2_quicknet_publication_authority_conflict/;
  async function denied(change: Partial<CommunityEnv>, deps = ports) {
    const response = await reserve(change, deps);
    assert.equal(response.status, 503);
    assert.match(await response.text(), authorityError);
  }
  const programs = () => installed.DB.prepare("SELECT COUNT(*) AS n FROM reward_programs").first("n");
  const before = operator.probes();
  await denied({ QUICKNET_KARAOKE_SOURCE: undefined });
  await denied({ QUICKNET_KARAOKE_SOURCE: hashText("another selection") });
  await denied({ KARAOKE_OPERATOR_ADDRESS: config.postsContract });
  await denied({}, changed);
  assert.equal(operator.probes(), before);
  for (const change of [
    { QUICKNET_KARAOKE_SOURCE: undefined }, { QUICKNET_KARAOKE_SOURCE: hashText("other actor") },
    { RESULTS_V4_CONTRACT: config.learningRecords }, { OPERATOR_ADDRESS: config.postsContract },
    { ISSUER: config.postsContract },
    // A valid digest for another installation must still be rejected locally.
    { STUDY_PRIVATE_V5_PROFILE: JSON.stringify({
      ...JSON.parse(installed.STUDY_PRIVATE_V5_PROFILE!), releaseHash: hashText("different release"),
    }) },
  ]) {
    const count = operator.probes();
    await denied({ KARAOKE_OPERATOR: operator.binding(change) });
    assert.equal(operator.probes(), count + 1);
  }
  for (const injected of [{ sources: {} as never }, { verification: {} as never },
    { megapotFetch: async () => assert.fail("unexpected provider") }]) {
    const response = await reserve({}, { ...ports, rewards: { ...ports.rewards, ...injected } });
    assert.equal(response.status, 503);
    assert.match(await response.text(), /web2_quicknet_provider_refused/);
  }
  async function capability(env: CommunityEnv, change: Partial<CommunityDependencies> = {}) {
    const response = await communityFetch(new Request(origin + "/api/capabilities"), env, {
      ...ports, releaseRuntime: () => { throw Error("offline release"); }, ...change,
    });
    assert.equal(response.status, 200);
    return (await response.json() as { rewards?: boolean }).rewards;
  }
  assert.equal(await capability({ ...installed, ...stale }), undefined);
  assert.equal(await capability(installed), true);
  // The quick answer only says which wallet page to open, and only where the
  // community has chosen this very profile.
  const page = async (env: CommunityEnv, path = "/api/capabilities/opening") => {
    const response = await communityFetch(new Request(origin + path), env, {
      ...ports, releaseRuntime: () => { throw Error("offline release"); },
    });
    assert.equal(response.status, 200);
    const { rewards, rewardsPage } = await response.json() as { rewards?: boolean; rewardsPage?: true };
    return { rewards, rewardsPage };
  };
  const probed = operator.probes();
  assert.deepEqual(await page(installed), { rewards: undefined, rewardsPage: true });
  assert.deepEqual(await page({ ...installed, REWARDS_PROFILE_JSON: undefined }), { rewards: undefined, rewardsPage: undefined });
  assert.equal(operator.probes(), probed);
  // Chosen and not working now: no rewards, and still the same wallet page.
  const broken = { ...installed, ...stale };
  assert.deepEqual(await page(broken), { rewards: undefined, rewardsPage: true });
  assert.deepEqual(await page(broken, "/api/capabilities"), { rewards: undefined, rewardsPage: true });
  // Settings that the wallet's own read refuses: the plain wallet, from both.
  const refused = { ...installed, WEB2_REWARDS_MEGAPOT_RPC_URL: "https://rpc.example" };
  for (const path of ["/api/capabilities/opening", "/api/capabilities"])
    assert.deepEqual(await page(refused, path), { rewards: undefined, rewardsPage: undefined });
  // The operator is asked while another check is still waiting, not after it.
  let askedWhileWaiting = false;
  const asked = operator.probes();
  assert.equal(await capability(installed, {
    privateDance: async () => {
      for (let i = 0; i < 100 && operator.probes() === asked; i++)
        await new Promise((done) => setTimeout(done, 20));
      askedWhileWaiting = operator.probes() > asked;
      throw Error("offline dance");
    },
  }), true);
  assert.equal(askedWhileWaiting, true);
  // Authority that changed after the first read is refused.
  assert.equal(await capability(installed, changed), undefined);
  await communityScheduled(installed, ports);
  assert.equal(await programs(), 0);

  // Once funded, the audit is observable. A failed gate permits only guard recovery.
  async function checkSchedule() {
    let audits = 0;
    const tick = (change: Partial<CommunityEnv>, deps = ports) => communityScheduled(
      { ...installed, ...change }, { ...deps, rewards: { ...deps.rewards, chain: {
        ...pool, confirmedPosition: async profile => {
          audits++;
          return pool.confirmedPosition(profile);
        },
      } } },
    );
    const initial = operator.probes();
    await tick({ QUICKNET_KARAOKE_SOURCE: undefined });
    await tick({}, changed);
    assert.equal(operator.probes(), initial);
    await tick(stale);
    assert.equal(operator.probes(), initial + 1);
    assert.equal(audits, 0);
    await tick({ KARAOKE_OPERATOR: operator.binding({ OPERATOR_ADDRESS: config.postsContract }) });
    assert.equal(operator.probes(), initial + 2);
    assert.equal(audits, 0);
    await tick({});
    assert.equal(operator.probes(), initial + 3);
    assert.equal(audits, 1);
    await denied(stale);
    assert.equal(await programs(), 1);
  }
  async function checkPending(chain: RewardChain, nonce: string) {
    const count = operator.probes();
    let guards = 0;
    await communityScheduled({ ...installed, ...stale }, {
      ...ports, rewards: { ...ports.rewards, chain: {
        ...chain,
        confirmedPosition: async () => assert.fail("unauthorized treasury audit"),
        guard: async (profile, requested, minimum, terms) => {
          assert.equal(requested, nonce);
          guards++;
          return chain.guard(profile, requested, minimum, terms);
        },
      } },
    });
    assert.equal(operator.probes(), count + 1);
    assert.equal(guards, 1);
  }
  return { checkSchedule, checkPending, stale };
}
