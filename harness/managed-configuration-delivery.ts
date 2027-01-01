import { canonical, hashJson, hashText, insist } from '../packages/community/common.ts';

const reviewedApplications = {
  publishing: { digest: '0xd0cf9ac4e4088154f13d2216912f207cd8cd76d87ebab0184227bfcdd8e61e16', name: 'Lat' },
  recognition: { digest: '0xf442a9490f29417c109a5d92c7f5394699918372c022e57775b9af0a989a2b91', name: 'wme' },
  'selected-recognition': { digest: '0xddea3bf6b2122c417eb9d4aa41c798dabc9892d32bbed6ae7d1efd348de425d0', name: 'Ome' },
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
