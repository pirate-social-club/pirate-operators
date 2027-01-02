import { canonical, hashJson, hashText, insist } from '../packages/community/common.ts';

const reviewedApplications = {
  publishing: { digest: '0x193cdf18af2151d238e9a5c3a26cfb47f78de9a023d27ae15312aa6bad88db56', name: 'Qat' },
  recognition: { digest: '0xa5672a3243e008d09b39235427a0caae84022998672aeacc93b14f3057ce05ca', name: 'w5e' },
  'selected-recognition': { digest: '0xeff66287c4afbafc10a7e35e2fe636fd85759ce67ab86131380cec01defbff65', name: 'O5e' },
} as const;

export function preparedDeliveryModule(original: string, kind: keyof typeof reviewedApplications, publishing: unknown, recognition: unknown) {
  insist(typeof kind === 'string' && Object.hasOwn(reviewedApplications, kind), 'reviewed_application_bundle_changed');
  const identity = reviewedApplications[kind];
  insist(hashText(original) === identity.digest, 'reviewed_application_bundle_changed');
  const configuration: Record<string,string> = { MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(publishing) };
  if (kind === 'recognition' || kind === 'selected-recognition') configuration.RECOGNITION_CONFIGURATION_JSON = canonical(recognition);
  const digest = hashJson(configuration);
  // The original ES module remains intact, including all named exports.
  const suffix = `
;{
  const selected = Object.freeze(${JSON.stringify(configuration)});
  const bound = new WeakMap();
  function environment(env) {
    if (env.MANAGED_CONFIGURATION_DIGEST !== ${JSON.stringify(digest)}) throw new Error("managed_configuration_delivery_mismatch");
    let result = bound.get(env);
    if (result) return result;
    result = Object.create(Object.getPrototypeOf(env), Object.getOwnPropertyDescriptors(env));
    for (const [key, value] of Object.entries(selected)) {
      if (key in env) throw new Error("ambiguous_managed_configuration_delivery");
      Object.defineProperty(result, key, {value, enumerable:true});
    }
    bound.set(env, result);
    return result;
  }
  const application = ${identity.name};
  for (const event of ["fetch", "scheduled", "queue"]) {
    const originalHandler = application[event];
    if (typeof originalHandler !== "function") throw new Error("managed_application_handler_changed");
    application[event] = function(message, env, ...context) {
      return originalHandler.call(this, message, environment(env), ...context);
    };
  }
}
`;
  return { text: original + suffix, digest };
}
