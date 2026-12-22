import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { CommunityError, insist } from "../../../packages/community/common.ts";
import { normalizeHandshakeName } from "../../../packages/community-setup/handshake-name.ts";
import { canonicalEnsName } from "./web2-ens-mirror-admission.ts";

/** Optional names the owner entered beside the verified web address, and
 * whether they skipped the step. These are intentions only. Nothing here is
 * signed, checked against DNS or ENS, or read by the host. The file belongs to
 * one verified hostname: another hostname starts empty. */
export interface OptionalNamesView {
  hostname: string;
  skipped: boolean;
  hns: string | null;
  ens: string | null;
}

const SCHEMA = "pirate.web2-optional-names/1";
const FILE = "web2-optional-names.json";

export async function openOptionalNames(directory: string) {
  const path = join(directory, FILE);
  let saved: OptionalNamesView | null = null;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const { schema, ...value } = JSON.parse(await file.readFile("utf8"));
      insist(
        schema === SCHEMA &&
          typeof value.hostname === "string" &&
          typeof value.skipped === "boolean" &&
          [value.hns, value.ens].every((name) => name === null || typeof name === "string"),
        "optional_names_unreadable",
        503,
      );
      saved = value;
    } finally {
      await file.close();
    }
  } catch (error) {
    // Optional names must never stop setup. The owner can enter them again.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      console.error(JSON.stringify({ event: "optional_names_unreadable" }));
  }

  async function persist(next: OptionalNamesView) {
    const temporary = join(directory, `.${FILE}.${randomUUID()}.tmp`);
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify({ schema: SCHEMA, ...next }) + "\n");
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, path);
      const parent = await open(directory, "r");
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    } finally {
      await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }

  function view(hostname: string | null): OptionalNamesView | null {
    if (!hostname) return null;
    return saved?.hostname === hostname ? { ...saved } : { hostname, skipped: false, hns: null, ens: null };
  }

  /** Change only the fields sent, so two tabs cannot undo each other. */
  async function save(hostname: string | null, body: Record<string, unknown>) {
    const current = view(hostname);
    insist(current, "web2_dns_control_required", 409);
    insist(
      Object.keys(body).every((key) => ["hostname", "hns", "ens", "skipped"].includes(key)),
      "optional_names_invalid",
      400,
    );
    // A page opened for an earlier domain must not write to this one.
    insist(body.hostname === current.hostname, "web2_revision_changed", 409);
    const next = { ...current };
    if (body.skipped !== undefined) {
      insist(typeof body.skipped === "boolean", "optional_names_invalid", 400);
      next.skipped = body.skipped;
    }
    if (body.hns !== undefined) {
      const name = typeof body.hns === "string" ? normalizeHandshakeName(body.hns) : null;
      if (body.hns !== null && (!name || name === current.hostname))
        throw new CommunityError("handshake_name_invalid", 400);
      next.hns = name;
    }
    if (body.ens !== undefined) next.ens = body.ens === null ? null : canonicalEnsName(body.ens);
    await persist(next);
    saved = next;
  }

  return { view, save };
}
