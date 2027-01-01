// Root tests with a job of their own, which the shards leave out.
// Nothing of these runs on the offline machines of the shards, drafts and lanes.
export const NOT_OFFLINE_AS_ROOT = new Set([
  "test/linux-image-runtime-ca.test.ts", // Docker; image-runtime-ca in ci.yml
  "test/web2-upgrade-real-docker.test.ts", // Docker; real-docker-upgrade in local.yml
  "test/web2-host-setup-release.test.ts", // an ordinary account; fresh-setup in local.yml
]);
// These run there in part. fresh-setup in local.yml runs them whole.
export const OWN_JOB_FILES = new Set([
  ...NOT_OFFLINE_AS_ROOT,
  "test/web2-release-receiver-errors.test.ts",
  "test/web2-system-updates.test.ts",
]);
