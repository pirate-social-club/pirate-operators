/** Docker socket access for the Web2 control service only. Provisioning reads
 * the group that owns the configured socket. Service start opens that socket
 * once. Neither changes the host or sends anything to Docker. */
import assert from "node:assert/strict";
import { lstat, realpath } from "node:fs/promises";
import { connect } from "node:net";
import { CommunityError } from "../../packages/community/common.ts";

export const WEB2_DOCKER_SOCKET_ACCESS_DENIED = "web2_docker_socket_access_denied";
/** Fixed text, so no configured value reaches the journal. */
export const WEB2_DOCKER_SOCKET_ACCESS_DENIED_STATUS =
  WEB2_DOCKER_SOCKET_ACCESS_DENIED +
  ": this process cannot open its configured Docker socket. " +
  "For the systemd unit, set SupplementaryGroups= to the socket's group in a drop-in for this unit only, then restart it. " +
  "For a foreground start, follow the pairing section of the provisioning README.";

/** A unit file accepts only a numeric, non-root group here. 2^32-1 is the
 * kernel's "no group" value. */
export function assertDockerSocketGid(gid: unknown): number {
  assert(
    typeof gid === "number" && Number.isSafeInteger(gid) && gid > 0 && gid < 0xffff_ffff,
    "web2_provision_docker_socket_group_refused",
  );
  return gid;
}

/** Read the group that owns the configured socket. Refuse a group that could
 * not open it, because granting that group would have no effect. */
export async function readDockerSocketGid(socket: string): Promise<number> {
  let canonicalPath: string, info: Awaited<ReturnType<typeof lstat>>;
  try {
    canonicalPath = await realpath(socket);
    info = await lstat(socket);
  } catch {
    throw new Error("web2_provision_docker_socket_unavailable");
  }
  assert(canonicalPath === socket && info.isSocket(), "web2_provision_docker_socket_invalid");
  assert((Number(info.mode) & 0o060) === 0o060, "web2_provision_docker_socket_group_refused");
  return assertDockerSocketGid(Number(info.gid));
}

function openOnce(socket: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    const client = connect({ path: socket });
    const done = (outcome: string) => {
      clearTimeout(timer);
      client.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => done("ETIMEDOUT"), timeoutMs);
    client.once("connect", () => done("OPEN"));
    client.on("error", (error: NodeJS.ErrnoException) => done(error.code ?? "UNKNOWN"));
  });
}

/** One bounded connect by the running service. Only a permission refusal stops
 * startup here. A missing selection or a stopped Docker daemon keeps its
 * existing handling, because the Docker controller checks both itself. */
export async function assertWeb2DockerSocketAccess(socket: unknown, timeoutMs = 2_000): Promise<void> {
  if (typeof socket !== "string") return;
  let outcome: string;
  try {
    const canonicalPath = await realpath(socket);
    const info = await lstat(socket);
    assert(canonicalPath === socket && info.isSocket(), "web2_docker_socket_invalid");
    outcome = await openOnce(socket, timeoutMs);
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error;
    outcome = (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
  }
  if (outcome === "EACCES" || outcome === "EPERM")
    throw new CommunityError(WEB2_DOCKER_SOCKET_ACCESS_DENIED, 503);
}
