import { open, rename } from "node:fs/promises";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import {
  canonical,
  CommunityError,
  exact,
  hashJson,
  insist,
  integer,
  object,
  text,
} from "../../../packages/community/common.ts";
import { schema } from "../../../packages/community/manifest-core.ts";
import { sharedBytes32 } from "../../../packages/community/shared-identity.ts";
import {
  encodeIpnsContenthash,
  normalizeEnsName,
  parseEnsIpnsAssignment,
  parseEnsVerificationRequest,
  type EnsIpnsAssignment,
  type EnsVerificationRequest,
} from "../../../packages/community/ens-ipns.ts";
import {
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../../../deploy/linux/installed-records.ts";

export {
  decodeIpnsContenthash,
  encodeIpnsContenthash,
  normalizeEnsName,
  parseEnsIpnsAssignment,
  parseEnsVerificationRequest,
} from "../../../packages/community/ens-ipns.ts";
export type { EnsIpnsAssignment, EnsVerificationRequest } from "../../../packages/community/ens-ipns.ts";

interface EnsSelection {
  name: string;
  inputName: string;
  normalizedName: string;
  node: Hex;
}
interface EnsJournal {
  schema: "pirate.web2-ens-original/1";
  revision: number;
  selection: EnsSelection | null;
  assignmentDigest: Hex | null;
  verificationRequest: EnsVerificationRequest | null;
}
export interface EnsView {
  selection: EnsSelection | null;
  assignmentDigest: Hex;
  assignedOrigin: string;
  ipnsName: string;
  expectedContenthash: Hex;
  verificationRequest: EnsVerificationRequest | null;
  state: "unselected" | "selected" | "bound";
}

export function validateEnsAssignmentReceipt(
  value: unknown,
  trust: TrustAnchor,
  expected: { hostInstallationId: string; assignedOrigin: string },
) {
  let verified: unknown;
  try {
    verified = verifyRecord(value as SignedRecord<EnsIpnsAssignment>, trust);
  } catch {
    throw new CommunityError("web2_ens_assignment_invalid", 503);
  }
  const assignment = parseEnsIpnsAssignment(verified);
  insist(assignment.installationId === expected.hostInstallationId, "web2_ens_assignment_foreign", 503);
  insist(assignment.origin === expected.assignedOrigin, "web2_ens_assignment_origin_mismatch", 503);
  const record = object(value);
  exact(record, ["schema", "keyId", "body", "signature"]);
  insist(record.schema === "pirate.local-signed-record/1" && record.keyId === trust.keyId, "web2_ens_assignment_invalid", 503);
  insist(canonical(record.body) === canonical(assignment), "web2_ens_assignment_invalid", 503);
  return {
    assignment,
    receipt: record as unknown as SignedRecord<EnsIpnsAssignment>,
    digest: hashJson(record),
    contenthash: encodeIpnsContenthash(assignment.ipnsName),
  };
}

function parseSelection(value: unknown): EnsSelection {
  const selection = object(value);
  exact(selection, ["name", "inputName", "normalizedName", "node"]);
  const normalized = normalizeEnsName(selection.normalizedName);
  const node = sharedBytes32(selection.node);
  insist(
    normalized.normalizedName === selection.normalizedName && node === normalized.node,
    "web2_ens_original_invalid",
    503,
  );
  return {
    name: text(selection.name, 128),
    inputName: text(selection.inputName, 512),
    normalizedName: normalized.normalizedName,
    node,
  };
}

export async function createWeb2EnsSetup(input: {
  directory: string;
  receipt: unknown;
  trust: TrustAnchor;
  hostInstallationId: string;
  assignedOrigin: string;
}) {
  const validated = validateEnsAssignmentReceipt(input.receipt, input.trust, {
    hostInstallationId: input.hostInstallationId,
    assignedOrigin: input.assignedOrigin,
  });
  const path = join(input.directory, "web2-ens-original.json");
  const tmp = join(input.directory, "web2-ens-original.json.tmp");
  async function persist(state: EnsJournal) {
    const file = await open(tmp, "w", 0o600);
    try {
      await file.writeFile(JSON.stringify(state) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmp, path);
    const dir = await open(input.directory, "r");
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  }
  let state: EnsJournal;
  try {
    const file = await open(path, "r");
    try {
      const value = JSON.parse(await file.readFile("utf8"));
      const journal = schema(value, "pirate.web2-ens-original/1", [
        "revision", "selection", "assignmentDigest", "verificationRequest",
      ]);
      state = {
        schema: "pirate.web2-ens-original/1",
        revision: integer(journal.revision, 0, 2 ** 31 - 1),
        selection: journal.selection === null ? null : parseSelection(journal.selection),
        assignmentDigest: journal.assignmentDigest === null ? null : sharedBytes32(journal.assignmentDigest),
        verificationRequest: journal.verificationRequest === null ? null : parseEnsVerificationRequest(journal.verificationRequest),
      };
      insist(
        (state.assignmentDigest === null) === (state.selection === null) &&
          (state.verificationRequest === null ||
            (state.selection !== null && state.assignmentDigest === state.verificationRequest.assignmentDigest &&
              state.selection.normalizedName === state.verificationRequest.ensName &&
              state.selection.node === state.verificationRequest.node)),
        "web2_ens_original_invalid",
        503,
      );
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    state = { schema: "pirate.web2-ens-original/1", revision: 0, selection: null, assignmentDigest: null, verificationRequest: null };
    await persist(state);
  }
  insist(state.assignmentDigest === null || state.assignmentDigest === validated.digest, "web2_original_changed", 503);

  function snapshot(): EnsView {
    return {
      selection: state.selection ? { ...state.selection } : null,
      assignmentDigest: validated.digest,
      assignedOrigin: validated.assignment.origin,
      ipnsName: validated.assignment.ipnsName,
      expectedContenthash: validated.contenthash,
      verificationRequest: state.verificationRequest ? JSON.parse(JSON.stringify(state.verificationRequest)) : null,
      state: state.verificationRequest ? "bound" : state.selection ? "selected" : "unselected",
    };
  }
  async function select(body: { name?: unknown; ensName?: unknown }) {
    const name = text(body.name, 128).trim();
    insist(name.length > 0, "community_name_required", 400);
    const inputName = text(body.ensName, 512).trim();
    const normalized = normalizeEnsName(inputName);
    const selection: EnsSelection = { name, inputName, normalizedName: normalized.normalizedName, node: normalized.node };
    if (state.verificationRequest) {
      insist(
        state.selection?.name === selection.name && state.selection.inputName === selection.inputName &&
          state.selection.normalizedName === selection.normalizedName && state.selection.node === selection.node,
        "web2_original_selection_changed",
        409,
      );
      return snapshot();
    }
    const next: EnsJournal = { ...state, revision: state.revision + 1, selection, assignmentDigest: validated.digest };
    await persist(next);
    state = next;
    return snapshot();
  }
  async function bindVerificationRequest(binding: {
    hostInstallationId: string;
    installationId: Hex;
    communityId: Hex;
    controller: Address;
    commitment: Hex;
  }): Promise<EnsVerificationRequest> {
    insist(state.selection, "web2_ens_selection_required", 409);
    const request = parseEnsVerificationRequest({
      schema: "pirate.web2-ens-verification-request/1",
      ensName: state.selection.normalizedName,
      node: state.selection.node,
      assignmentDigest: validated.digest,
      assignment: validated.receipt,
      hostInstallationId: binding.hostInstallationId,
      installationId: binding.installationId,
      communityId: binding.communityId,
      controller: binding.controller,
      origin: validated.assignment.origin,
      ipnsName: validated.assignment.ipnsName,
      expectedContenthash: validated.contenthash,
      commitment: binding.commitment,
    });
    if (state.verificationRequest) {
      insist(canonical(state.verificationRequest) === canonical(request), "web2_original_selection_changed", 409);
      return state.verificationRequest;
    }
    const next: EnsJournal = { ...state, revision: state.revision + 1, verificationRequest: request };
    await persist(next);
    state = next;
    return request;
  }
  return { snapshot, select, bindVerificationRequest };
}
export type Web2EnsSetup = Awaited<ReturnType<typeof createWeb2EnsSetup>>;
