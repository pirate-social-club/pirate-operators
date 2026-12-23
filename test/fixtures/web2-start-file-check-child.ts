/** Stands in for the service: the same acceptance and check, without a host. */
import { readFileSync } from "node:fs";
import { createInstalledArtifactVerificationScope, verifyWeb2BootstrapRelease } from "../../deploy/linux/installed-release.ts";
import { acceptBootVerification } from "../../deploy/linux/web2-service.ts";

const { record, trust } = JSON.parse(readFileSync(process.argv[2]!, "utf8"));
const scope = createInstalledArtifactVerificationScope();
acceptBootVerification(scope);
await verifyWeb2BootstrapRelease(record, trust, scope);
