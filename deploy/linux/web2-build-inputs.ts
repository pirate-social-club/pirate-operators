/** The list of inputs that a release build writes to build-inputs.json. The
 * build and the upgrade check share this file, because both compute its digest:
 * an input that only one of them knows would make every upgrade fail. The
 * approver's own tool has a separate copy and must follow a change here. */

export interface Web2BuildInputs {
  sourceHead: string;
  sourceTree: string;
  profile?: string;
  backendModules: Array<{ source: string; output: string; sha256: string }>;
  toolchainModules: Array<{
    source: string;
    output: string;
    sha256: string;
    executable?: boolean;
  }>;
  wizardFiles: Array<{ source: string; path: string; sha256: string }>;
  /** The page for an ENS name. Absent in a release without it. */
  listenerFiles?: Array<{ source: string; path: string; sha256: string }>;
  memberFiles?: Array<{ source: string; path: string; sha256: string }>;
  nativeModules: Array<{ source?: string; path?: string; output: string; sha256: string }>;
  node: { path: string; sha256: string };
  native: { path: string; sha256: string };
  schema: { path: string; sha256: string };
  migrations: Array<{ name: string; sha256: string }>;
  web2Schema?: Array<{ name: string; sha256: string }>;
  actorModules: Array<{ source: string; output: string }>;
  licenses: Array<{ path: string; output: string; sha256: string }>;
}

export function normalizeWeb2BuildInputs(doc: Web2BuildInputs): Record<string, unknown> {
  // Normalize ONLY actual per-build absolute path fields from build-local-installation.ts.
  // actorModules.source is repo-relative and significant, so keep it intact.
  return {
    sourceHead: doc.sourceHead,
    sourceTree: doc.sourceTree,
    profile: doc.profile ?? null,
    backendModules: doc.backendModules
      .map((m) => ({ output: m.output, sha256: m.sha256 }))
      .sort((a, b) => a.output.localeCompare(b.output)),
    toolchainModules: doc.toolchainModules
      .map((m) => ({
        output: m.output,
        sha256: m.sha256,
        executable: Boolean(m.executable),
      }))
      .sort((a, b) => a.output.localeCompare(b.output)),
    wizardFiles: doc.wizardFiles
      .map((w) => ({ path: w.path, sha256: w.sha256 }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    // Absent, not empty, so a release without the page keeps its digest.
    ...(doc.listenerFiles !== undefined
      ? {
          listenerFiles: doc.listenerFiles
            .map((l) => ({ path: l.path, sha256: l.sha256 }))
            .sort((a, b) => a.path.localeCompare(b.path)),
        }
      : {}),
    ...(doc.memberFiles !== undefined
      ? {
          memberFiles: doc.memberFiles
            .map(({ path, sha256 }) => ({ path, sha256 }))
            .sort((a, b) => a.path.localeCompare(b.path)),
        }
      : {}),
    nativeModules: doc.nativeModules
      .map((n) => ({ output: n.output, sha256: n.sha256 }))
      .sort((a, b) => a.output.localeCompare(b.output)),
    nodeSha256: doc.node.sha256,
    nativeSha256: doc.native.sha256,
    schemaSha256: doc.schema.sha256,
    migrations: doc.migrations.map((m) => ({ name: m.name, sha256: m.sha256 })),
    web2Schema: (doc.web2Schema ?? []).map((w) => ({
      name: w.name,
      sha256: w.sha256,
    })),
    actorModules: doc.actorModules
      .map((a) => ({ source: a.source, output: a.output }))
      .sort((a, b) => a.output.localeCompare(b.output)),
    licenses: doc.licenses
      .map((l) => ({ output: l.output, sha256: l.sha256 }))
      .sort((a, b) => a.output.localeCompare(b.output)),
  };
}

/** True when the list and the release name exactly the same files of the page
 * with the same digests. A file that nobody listed is not in the build digest.
 * A release without the page has no list at all: an empty one would change the
 * digest. The list comes from a file, so its shape is checked too. */
export function listenerFilesMatch(
  listed: unknown,
  files: Readonly<Record<string, string>>,
  page: "listener" | "member" = "listener",
): boolean {
  const present = Object.keys(files).filter((path) => path.startsWith(page + "/"));
  if (present.length === 0) return listed === undefined;
  if (!Array.isArray(listed) || listed.length !== present.length) return false;
  const rows = new Map<string, string>();
  for (const row of listed as unknown[]) {
    if (row === null || typeof row !== "object") return false;
    const { path, sha256 } = row as { path?: unknown; sha256?: unknown };
    if (typeof path !== "string" || typeof sha256 !== "string") return false;
    rows.set(page + "/" + path, sha256);
  }
  return rows.size === present.length && present.every((path) => rows.get(path) === files[path]);
}
