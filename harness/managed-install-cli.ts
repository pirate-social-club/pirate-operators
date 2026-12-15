import { parseArgs } from "node:util";
import { hashJson, insist, CommunityError } from "../packages/community/common.ts";
import { managedDigest } from "../packages/release/managed-publishing-admission.ts";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import { managedWeb2ServicesPackage, writeManagedWeb2ServicesPackage } from "./managed-package.ts";
import { ownedManagedPackageDependencies } from "./managed-install-dependencies.ts";
import { runInstallation, type InstallConfig } from "./managed-install.ts";
import { deliver, type Recipient } from "./managed-install-host.ts";
import { cloud } from "./managed-install-cloud.ts";

async function main() {
  const {values: args} = parseArgs({ options: {
    action: {type: "string"}, config: {type: "string"}, commitment: {type: "string"},
    signer: {type: "string"}, packet: {type: "string"}, "seal-digest": {type: "string"},
  }});
  const {action, config} = args;
  insist(action && config, "install_arguments_required");
  const commitment = args.commitment === undefined ? undefined : managedDigest(args.commitment);
  if (action === "package") {
    const input = await readPrivateJSON<{directory: string; inputs: Parameters<typeof managedWeb2ServicesPackage>[0]}>(config);
    insist(!input.inputs.operatorSigning, "install_signing_stack_separate");
    const pkg = await managedWeb2ServicesPackage(input.inputs, await ownedManagedPackageDependencies());
    await writeManagedWeb2ServicesPackage(input.directory, pkg);
    return {action, profileHash: pkg.profileHash, registrationDigest: hashJson(pkg.profile.publishing.registrations[0]),
      bindingDigest: hashJson(pkg.profile.recognition.body.binding)};
  }
  if (action === "deliver") {
    const target = await readPrivateJSON<Recipient>(config);
    insist(args.packet && hashJson(target) === commitment, "install_receiver_changed", 409);
    return deliver(target, args.packet, managedDigest(args["seal-digest"]));
  }
  const input = await readPrivateJSON<InstallConfig>(config);
  return runInstallation(action, input, commitment, cloud(input, action), args.signer);
}

process.umask(0o077);
main().then(result => process.stdout.write(JSON.stringify(result) + "\n")).catch(error => {
  const code = error instanceof CommunityError && /^[a-z0-9_]{1,80}$/.test(error.code)
    ? error.code : "install_unconfirmed";
  process.stderr.write(JSON.stringify({error: code}) + "\n");
  process.exitCode = 1;
});
