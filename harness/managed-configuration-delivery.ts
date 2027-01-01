import { canonical, hashJson, hashText, insist } from '../packages/community/common.ts';

const reviewedApplications = {
  publishing: { digest: '0x4a7614b2631f843464551d6a8f2397e7a73a636c57bc6838b7bfab3a9b14e7f8', name: 'Xat' },
  recognition: { digest: '0x261a0e117ba9d241419e83bd3aa68049836797b006b89a220fc0196c0ebb5415', name: '_5e' },
  'selected-recognition': { digest: '0x92cd172966545fa43f43bb61fb1b3cf7de0774e13fd2aa59a80d7922c2be148f', name: 'P5e' },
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
