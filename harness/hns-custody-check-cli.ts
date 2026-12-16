// Thin read-only CLI for non-export HNS DNSSEC custody challenge derivation,
// retain/replace proof verification, and post-UPDATE diff verification over
// public JSON files.
import { readFile } from "node:fs/promises";
import {
  deriveCustodyChallengeDnskey,
  verifyCommittedUpdateDiff,
  verifyNonExportCustodyProof,
  type CommittedUpdateDiffInput,
  type CustodyChallengeInput,
  type HsdResource,
  type VerifyCustodyProofInput,
} from "../packages/community-names/hns-custody-verifier.ts";

export type CustodyCliMode = "marker" | "verify-retain" | "verify-replace" | "verify-after";

const VALID_MODES = new Set<CustodyCliMode>([
  "marker",
  "verify-retain",
  "verify-replace",
  "verify-after",
]);

interface ParsedCliArgs {
  mode?: string;
  input?: string;
  root?: string;
  issuedAt?: string;
  nonce?: string;
  before?: string;
  candidate?: string;
  after?: string;
  siblingBefore?: string;
  siblingAfter?: string;
}

function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    const value = argv[i + 1];
    if (!flag.startsWith("--")) {
      throw new Error(`unexpected positional argument: ${flag}`);
    }
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`missing value for ${flag}`);
    }
    i += 1;
    switch (flag) {
      case "--mode":
        parsed.mode = value;
        break;
      case "--input":
        parsed.input = value;
        break;
      case "--root":
        parsed.root = value;
        break;
      case "--issued-at":
        parsed.issuedAt = value;
        break;
      case "--nonce":
        parsed.nonce = value;
        break;
      case "--before":
        parsed.before = value;
        break;
      case "--candidate":
        parsed.candidate = value;
        break;
      case "--after":
        parsed.after = value;
        break;
      case "--sibling-before":
        parsed.siblingBefore = value;
        break;
      case "--sibling-after":
        parsed.siblingAfter = value;
        break;
      default:
        throw new Error(`unknown option: ${flag}`);
    }
  }
  return parsed;
}

async function readJsonFile<T>(filePath: string): Promise<T> {
  const raw = await readFile(filePath, "utf8");
  return JSON.parse(raw) as T;
}

export async function runCustodyCheckCli(
  argv: readonly string[],
): Promise<{ exitCode: number; output: unknown }> {
  let args: ParsedCliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    return {
      exitCode: 2,
      output: {
        ok: false,
        error: error instanceof Error ? error.message : "invalid_arguments",
      },
    };
  }

  if (!args.mode || !VALID_MODES.has(args.mode as CustodyCliMode)) {
    return {
      exitCode: 2,
      output: {
        ok: false,
        error: "mode must be one of: marker, verify-retain, verify-replace, verify-after",
      },
    };
  }

  const mode = args.mode as CustodyCliMode;

  try {
    if (mode === "marker") {
      let input: CustodyChallengeInput;
      if (args.input) {
        input = await readJsonFile<CustodyChallengeInput>(args.input);
      } else {
        if (!args.root || !args.issuedAt || !args.nonce) {
          return {
            exitCode: 2,
            output: {
              ok: false,
              error: "marker mode requires --input <json> or --root, --issued-at, and --nonce",
            },
          };
        }
        const issuedAtSeconds = Number(args.issuedAt);
        input = {
          root: args.root,
          issuedAtSeconds,
          nonceHex: args.nonce,
        };
      }
      const marker = deriveCustodyChallengeDnskey(input);
      return { exitCode: 0, output: { ok: true, mode, marker } };
    }

    if (mode === "verify-retain" || mode === "verify-replace") {
      if (!args.input) {
        return {
          exitCode: 2,
          output: { ok: false, error: `${mode} mode requires --input <json>` },
        };
      }
      const payload = await readJsonFile<Omit<VerifyCustodyProofInput, "mode">>(args.input);
      const result = verifyNonExportCustodyProof({
        ...payload,
        mode: mode === "verify-retain" ? "retain" : "replace",
      });
      return { exitCode: result.ok ? 0 : 1, output: result };
    }

    // verify-after
    let diffInput: CommittedUpdateDiffInput;
    if (args.input) {
      diffInput = await readJsonFile<CommittedUpdateDiffInput>(args.input);
    } else if (
      args.before &&
      args.candidate &&
      args.after &&
      args.siblingBefore &&
      args.siblingAfter
    ) {
      const [before, candidate, after, siblingBefore, siblingAfter] = await Promise.all([
        readJsonFile<HsdResource>(args.before),
        readJsonFile<HsdResource>(args.candidate),
        readJsonFile<HsdResource>(args.after),
        readJsonFile<HsdResource>(args.siblingBefore),
        readJsonFile<HsdResource>(args.siblingAfter),
      ]);
      diffInput = { before, candidate, after, siblingBefore, siblingAfter };
    } else {
      return {
        exitCode: 2,
        output: {
          ok: false,
          error:
            "verify-after mode requires --input <json> or --before, --candidate, --after, --sibling-before, and --sibling-after",
        },
      };
    }

    const result = verifyCommittedUpdateDiff(diffInput);
    return { exitCode: result.ok ? 0 : 1, output: result };
  } catch (error) {
    return {
      exitCode: 2,
      output: {
        ok: false,
        error: error instanceof Error ? error.message : "cli_execution_failed",
      },
    };
  }
}

if (import.meta.main) {
  const { exitCode, output } = await runCustodyCheckCli(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  process.exitCode = exitCode;
}
