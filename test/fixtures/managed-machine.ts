import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { hashJson, hashText } from "../../packages/community/common.ts";
import { managedWeb2ServicesPackage, writeManagedWeb2ServicesPackage } from "../../harness/managed-package.ts";
import { managedServicesFixture } from "./managed-first-song-services.ts";
import { ownedManagedPackageDependencies } from "./managed-package-dependencies.ts";
import {
  LAUNCH1_ADMISSION_MIGRATION_NAME,
  LAUNCH1_RECOGNITION_MIGRATION_NAME,
  LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
} from "./alchemy-d1-migrations.ts";

export async function managedMachineFixture(t: TestContext) {
  const fixture = await managedServicesFixture({ deferredOriginal: true });
  t.after(() => fixture.close());
  const dir = await mkdtemp(join(tmpdir(), "managed-machine-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { publishing, recognition, trust } = fixture.packageInputs();
  const prefix = "pirate-machine-test";
  const pkg = await managedWeb2ServicesPackage({
    prefix, planId: hashText("machine-test"), publishing, recognition, trust,
    admissionMigrationName: LAUNCH1_ADMISSION_MIGRATION_NAME,
    admissionWindowRotationMigrationName: LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
    recognitionMigrationName: LAUNCH1_RECOGNITION_MIGRATION_NAME,
  }, await ownedManagedPackageDependencies());
  const packageDir = await writeManagedWeb2ServicesPackage(join(dir, "pkg"), pkg);
  const accountId = "a".repeat(32), cloudTokenId = "b".repeat(32);
  const bindingDigest = hashJson(recognition.body.binding);
  const profileHash = pkg.profileHash;
  const config = join(dir, "config.json");
  const input = { accountId, cloudTokenId, bootstrapTokenId: "d".repeat(32), packageDir, profileHash, custody: { bindingDigest } };
  await writeFile(config, JSON.stringify(input), { mode: 0o600 });
  const commitment = hashJson(input);
  const projectId = "12345678-1234-1234-1234-123456789012";
  const signer = join(dir, "fixture-signer");
  await writeFile(signer, "fixture", { mode: 0o600 });
  const target = { accountId, prefix, profileHash, packageDir, bindingDigest };
  return { config, commitment, projectId, cloudTokenId, signer, target };
}
