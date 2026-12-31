// The start of a site with every feature, before and after approval 4. It
// takes the policy that setup composed and the configuration that the Wizard
// registered, and uses the functions of the binder, the Wizard and the launcher.
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { web2ActivationProposal } from "../../apps/community-wizard/server/web2-activation-setup.ts";
import { discussionRequest, renderFullNativeConfig } from "../../deploy/linux/full-native-config.ts";
import { hash } from "../../deploy/linux/backend-state.ts";
import { requireLiveGraph } from "../../deploy/linux/web2-live-release.ts";
import { applyWeb2PrivatePracticeToGraph, buildWeb2PrivatePracticeFromPolicy } from "../../deploy/linux/web2-private-practice-release.ts";
import { web2TelegramIsWizardManaged, web2TelegramUsesSpeechService } from "../../deploy/linux/web2-telegram-release.ts";
import { applyWeb2PolicyFeatures, type Web2RuntimeBindingPolicy } from "../../deploy/linux/web2-runtime-binding.ts";
import type { LinuxWeb2Draft } from "../../packages/community-setup/linux-web2-profile.ts";
import type { Web2CommunityConfig } from "../../packages/community/web2-config-manifest.ts";
import type { Web2CommunityDeploymentProfile } from "../../services/community-deployment-profile.ts";

const PRACTICE = ["COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON", "STUDY_PRIVATE_V5_PROFILE", "DANCE_PRIVATE_V2_POLICY_JSON", "REWARDS_PROFILE_JSON"];

/** Ways this can fail:
 * 1. The graph that the binder signs is refused once practice, prizes, the bot and private Live share it.
 * 2. Approval 4 drops a phone origin, or changes more than the revision and the learning contract.
 * 3. Two features claim one binding, service, folder or key, so the site does not start after approval 4.
 * 4. Comments start before the prize profile is there, or never.
 * 5. The primary loses its prepared enrollment or selects a different practice contract.
 */
export async function everyStart(policy: Web2RuntimeBindingPolicy, base: object, config: Web2CommunityConfig,
  enrollment: LinuxWeb2Draft["enrollment"]) {
  const template = policy.privatePracticeTemplate;
  assert(template?.learning?.study && template.learning.karaoke && template.dance && template.rewards &&
    policy.telegram?.enabled && policy.live?.enabled);
  const deployment = { ...base as Web2CommunityDeploymentProfile, schema: "pirate.community-deployment/2" as const,
    name: config.app.label, origin: policy.origin, planId: "a".repeat(64), directoryProfile: enrollment.profile };
  const draft: LinuxWeb2Draft = { schema: "pirate.linux-web2-draft/1", name: config.app.label, origin: policy.origin,
    deployment, enrollment, configuration: config };

  const installed = applyWeb2PolicyFeatures({ ...structuredClone(policy.graph),
    directoryRuntimeBinding: JSON.stringify(deployment),
    applicationBindings: [...policy.graph.applicationBindings, { name: "COMMUNITY_NAME", text: draft.name },
      { name: "PLAN_ID", text: deployment.planId }] }, policy, draft);
  requireLiveGraph(policy, installed);
  assert.equal(installed.recognitionCollector?.expectedLearningRecords, template.learning.contract.toLowerCase());
  const named = (graph: typeof installed, name: string) => graph.applicationBindings.filter(b => b.name === name);
  assert(PRACTICE.every(name => named(installed, name).length === 0));
  const request = discussionRequest(installed);
  assert(request && JSON.parse(request).rewardsAppId === template.rewards.profile.veryAppId);

  const { sidecar, rev2Bytes } = await web2ActivationProposal(draft, {
    learningRecords: template.learning.contract, danceVerdicts: template.dance.source.domain.verifier,
    communityId: config.communityId, directoryAddress: config.directory,
  }, Math.floor(Date.now() / 1000));
  const activated: Web2CommunityConfig = JSON.parse(new TextDecoder().decode(rev2Bytes));
  assert.deepEqual(activated, { ...config, configurationRevision: 2, learningRecords: template.learning.contract });
  assert(config.app.memberOrigins?.length === 2 && sidecar.batch.calls.length === 2);

  const produced = buildWeb2PrivatePracticeFromPolicy(deployment, installed.durableScope, template);
  const { graph } = applyWeb2PrivatePracticeToGraph(installed, produced);
  requireLiveGraph(policy, graph);
  for (const name of PRACTICE) assert.equal(named(graph, name).length, 1, name);
  const roots = Object.values(graph.stateRoots).filter(root => root !== undefined);
  for (const root of roots) assert(!roots.some(other => other !== root && other.startsWith(root + "/")), root);
  assert.equal(new Set(graph.secretBindings.map(b => b.name)).size, graph.secretBindings.length);

  // What the launcher renders for each start. Only the numbers that a real
  // start reads from its own files are invented.
  const boot = "1".repeat(64), launch = { generation: 1, communityId: config.communityId, originalDigest: "2".repeat(64),
    launchDigest: "3".repeat(64), upgradeDigest: null };
  const placement = installed.privatePlayback;
  assert(placement);
  const folder = join(dirname(installed.socket), "boot-every1");
  const render = (value: typeof installed, discussion?: typeof launch) => renderFullNativeConfig(value, "serve", boot,
    join(folder, "web2-original.json"), join(folder, "serve.sock"), true, value === graph || web2TelegramUsesSpeechService(value),
    web2TelegramIsWizardManaged(value), value === graph, undefined, value.stateRoots.configuration!,
    { generation: 1, originalDigest: launch.originalDigest, feedOwner: placement.feedOwner.slice(2), bootLocal: true, author: true },
    discussion);
  assert(!render(installed).includes("NATIVE_DISCUSSION_JSON"));
  assert.throws(() => render(installed, launch), /discussion_policy_changed/);
  const started = render(graph, launch);
  for (const name of ["NATIVE_DISCUSSION_JSON", "NATIVE_LIVE_WRITER_JSON", "DRAWING_SIGNER_PRIVATE_KEY", "TELEGRAM_WIZARD_MANAGED"])
    assert(started.includes(name), name);
  return { graph, activated, configSha256: hash(started) };
}
