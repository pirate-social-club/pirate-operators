import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { build } from "esbuild";
import { sha256, type Hex } from "viem";
import { privateDirectory } from "../deploy/linux/backend-state.ts";
import { readPrivateText } from "../deploy/linux/installed-records.ts";
import { canonical, hashText, insist, object } from "../packages/community/common.ts";
import { primaryMigration } from "../packages/community/hosted-enrollment-store.ts";
import { hostedCommunityConfiguration } from "../services/hosted-community-runtime.ts";
import { managedDependencyModules, verifyManagedDependencies } from "./community-dependencies.ts";
import { ownedManagedPackageDependencies } from "./managed-install-dependencies.ts";
import { managedFreshStackIdentity, type hostedCommunityPackage, type ManagedPackageDependencyInput } from "./managed-package.ts";

export type StockPackage = Awaited<ReturnType<typeof hostedCommunityPackage>>["profile"];

// Alchemy creates its default profile directory even with no saved provider
// documents. Admit that empty tree only, never cached credentials or links.
async function emptyAlchemyProfile(directory: string) {
  const profiles = join(directory, "profiles"), current = join(profiles, "default");
  try {
    for (const path of [profiles, current]) {
      await privateDirectory(path);
      if (((await lstat(path)).mode & 0o7777) !== 0o700) return false;
    }
    const entries = await readdir(profiles);
    return entries.length === 1 && entries[0] === "default" && (await readdir(current)).length === 0;
  } catch {
    return false;
  }
}

// Require the operator's reviewed, already installed stock package. Never
// adopt another stack or run an entrypoint supplied by a previous deployment.
export async function verifyStockPackage(directory: string, digest: Hex, rebuild: boolean, dependencies?: ManagedPackageDependencyInput) {
  await privateDirectory(directory);
  const file = async (name: string) => {
    const path = join(directory, name);
    insist(await realpath(path) === path, "stock_source_path_changed");
    return readFile(path);
  };
  const raw = await readPrivateText(join(directory, "managed-web2-package.json"), 2 ** 21);
  insist(hashText(raw) === digest, "stock_package_changed");
  const pkg = JSON.parse(raw) as StockPackage;
  const identity = managedFreshStackIdentity(pkg.identity);
  const config = hostedCommunityConfiguration(pkg.configuration);
  insist(raw === canonical(pkg) && pkg.schema === "pirate.hosted-community-package/1" &&
    pkg.packageProfile === "hosted-enrollment" && identity.packageProfile === pkg.packageProfile &&
    identity.prefix === pkg.prefix && !Object.hasOwn(pkg, "operatorSigning") &&
    canonical(config) === canonical(pkg.configuration) && pkg.compatibilityDate === "2026-08-06",
    "stock_profile_changed");
  const selection = object(pkg.dependencies.selection);
  // The pinned package names its dependency source. A retained package keeps
  // its original check. Every other package must equal a fresh reading of the
  // committed-lock install, so neither source can stand in for the other.
  const retained = !dependencies && selection.kind === "historical-retained";
  const locked = retained ? undefined : dependencies ?? await ownedManagedPackageDependencies();
  const modules = locked?.modules ?? managedDependencyModules;
  insist(selection.modules === modules && await realpath(join(directory, "node_modules")) === await realpath(modules) &&
    pkg.dependencies.verifier === selection.kind && (!locked || canonical(selection) === canonical(locked.provenance)),
    "stock_dependencies_changed");
  if (dependencies) await dependencies.verify();
  else if (retained) await verifyManagedDependencies();
  const allowed = ["worker", "migrations", "package.json", "managed-web2-package.json",
    "node_modules", "alchemy.run.ts", "protected-data.ts", "encrypted-state.ts", ".alchemy"];
  const files = await readdir(directory);
  if (files.includes("profiles")) {
    insist(await emptyAlchemyProfile(directory), "stock_package_files_changed");
    allowed.push("profiles");
  }
  insist(files.every(name => allowed.includes(name)) &&
    String(await file("package.json")) === '{"private":true,"type":"module"}\n', "stock_package_files_changed");
  for (const name of ["alchemy.run.ts", "protected-data.ts", "encrypted-state.ts"]) {
    const expected = await readFile(join("apps/managed-moderation", name));
    insist((await file(name)).equals(expected), "stock_stack_changed");
  }
  const [migration] = config.schemaContext.migrations;
  if (config.primary) insist((await file("migrations/" + primaryMigration.name)).equals(Buffer.from(primaryMigration.sql)),
    "stock_migration_changed");
  const sql = await file("migrations/0001_hosted_enrollment.sql");
  insist(sql.equals(await readFile("packages/community/schema/hosted-enrollment.sql")) &&
    sha256(sql).slice(2) === migration!.hash && (await readdir(join(directory, "migrations"))).length === config.schemaContext.migrations.length,
    "stock_migration_changed");
  const worker = await file("worker/worker.mjs");
  insist(sha256(worker) === pkg.bundleSha256 && (await readdir(join(directory, "worker"))).length === 1,
    "stock_bundle_changed");
  if (rebuild) {
    // Same build as hostedCommunityPackage. Comparing the bytes rules out
    // admission of a staging wrapper with otherwise identical bindings.
    const bundle = await build({ entryPoints: ["services/hosted-community-worker.ts"], bundle: true, write: false,
      platform: "browser", format: "esm", target: "es2024", external: ["node:*"], minify: true,
      metafile: true, logLevel: "silent", legalComments: "none" });
    insist(worker.equals(bundle.outputFiles[0]!.contents), "stock_worker_required");
  }
  return pkg;
}
