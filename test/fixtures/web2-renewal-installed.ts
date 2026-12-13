// Synthetic calldata and a disposable registrar. No RPC or broadcast.
import { keccak256, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hashText } from "../../packages/community/common.ts";
import { planDocument } from "../../packages/community/hosted-enrollment.ts";
import { parseWeb2ProfileDocument } from "../../packages/community/web2-directory.ts";
import { prepareWeb2Registration } from "../../packages/community/web2-registration-chain.ts";
import type { renewalFixture } from "./web2-publishing-renewal.ts";
import { h } from "./web2-directory.ts";

type Fixture = Awaited<ReturnType<typeof renewalFixture>>;
export async function installFirstRegistration(
  f: Fixture,
  wrongSigner = false,
): Promise<Fixture> {
  const { draft, service, host } = f;
  const key = privateKeyToAccount(generatePrivateKey());
  const registrar = key.address.toLowerCase() as Hex;
  const plan = prepareWeb2Registration(
    parseWeb2ProfileDocument(draft.enrollment.profile),
    draft.configuration,
    draft.enrollment.configurationUri,
    registrar,
    1n,
  );
  const enrollmentId = hashText("hosted-enrollment:" + plan.commitment);
  const rawTransaction = await (
    wrongSigner ? f.controller : key
  ).signTransaction({
    type: "eip1559",
    to: plan.profile.directory,
    data: plan.data,
    chainId: plan.profile.chainId,
    nonce: 0,
    gas: 1n,
    maxFeePerGas: 1n,
    maxPriorityFeePerGas: 1n,
    value: 0n,
  });
  const transactionHash = keccak256(rawTransaction);
  draft.enrollment.enrollmentId = enrollmentId;
  draft.enrollment.operations[0].transactionHash = transactionHash;
  const scope = { ...f.scope, enrollmentId };
  return {
    ...f,
    transactionHash,
    scope,
    chain: { ...f.chain, registrar },
    config(...args) {
      const config = f.config(...args);
      config.registrations = [
        service.sign({
          ...config.registrations[0].body,
          scope,
          registrationOriginal: {
            plan: planDocument(plan),
            rawTransaction,
            transactionHash,
          },
        }),
      ];
      return config;
    },
    installed(config) {
      const { body } = f.installed(config);
      return host.sign({
        ...body,
        publisherPolicy: { ...(body.publisherPolicy as object), registrar },
        managedProfileHash: h("b"),
        managedProfileGeneration: 1,
      });
    },
  };
}
