import { canonical, hashJson, hashText, insist } from '../packages/community/common.ts';

const reviewedApplications = {
  publishing: { digest: '0x3f15a14db2cf0d1b6f58a87137877f1f53831c4be54c4ebd93aede9c4120b83a', name: 'Lat' },
  recognition: { digest: '0x323ddddd1e1adf9e9cc497c51332e19692da2dcbccfbc633377088f8b3618719', name: 'phe' },
  'selected-recognition': { digest: '0xb0ea3da1c2419fea31bd51e774fe0b1d6aabcdec67af28dbbb9e140555298c51', name: 'S5e' },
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
