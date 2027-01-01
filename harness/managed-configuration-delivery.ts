import { canonical, hashJson, hashText, insist } from '../packages/community/common.ts';

const reviewedApplications = {
  publishing: { digest: '0xd0cf9ac4e4088154f13d2216912f207cd8cd76d87ebab0184227bfcdd8e61e16', name: 'Lat' },
  recognition: { digest: '0x3cc43469089c1e9a7c07bee0d209beea97703dbb7e583464d9d4ab837f41e195', name: 'vme' },
  'selected-recognition': { digest: '0x7c5b3770639d65b5656739fee59db69d2e5803a6d0d05eb0e96b731c1972864a', name: 'Dme' },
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
