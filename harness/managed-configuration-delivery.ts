import { canonical, hashJson, hashText, insist } from '../packages/community/common.ts';

export function preparedDeliveryModule(original: string, kind: 'publishing' | 'recognition', publishing: unknown, recognition: unknown) {
  const identity = kind === 'publishing'
    ? { digest: '0x1bc8fe1397b67b1db73eb1b9e5181f618cf572aefab418121d8f83d56d69eaa4', name: 'Nst' }
    : { digest: '0xe8db8b26b3c48863a8674b11b7443a424ff2ddc533dca8f9b26980018f65d65e', name: 'npe' };
  insist(hashText(original) === identity.digest, 'reviewed_application_bundle_changed');
  const configuration: Record<string,string> = { MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(publishing) };
  if (kind === 'recognition') configuration.RECOGNITION_CONFIGURATION_JSON = canonical(recognition);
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
