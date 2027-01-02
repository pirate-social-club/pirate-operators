import { insist } from "../../packages/community/common.ts";
import { hash } from "./backend-state.ts";
import type { Web2BootstrapRelease } from "./installed-release.ts";

// These existing contracts declare what the VPS requires. They say nothing
// about which deployment a provider currently runs.
const service = {
  schema: "pirate.vps-service-interface/1",
  publishing: "pirate-managed-web2/1",
  recognition: "pirate.recognition-collector/1",
} as const;

export const serviceInterfaceFile = "service-interface.json";
export const serviceInterfaceBytes = JSON.stringify(service) + "\n";

export function requireServiceContinuity(prior: Web2BootstrapRelease, target: Web2BootstrapRelease) {
  // The installed signature and the checked release archive bind the bytes.
  // Two unknown versions must not qualify each other.
  const expected = hash(serviceInterfaceBytes);
  for (const release of [prior, target]) {
    insist(Object.hasOwn(release.files, serviceInterfaceFile), "web2_prepare_service_interface_missing", 409);
    insist(release.files[serviceInterfaceFile] === expected, "web2_prepare_service_interface_unsupported", 409);
  }
}
