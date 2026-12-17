// The second full stock preflight, run while the wallet page is held.
//
// The stock command can read the two Wizard provider rows only from a cookie
// file. This run must not export a session, so the stock evaluator runs here
// and its one Wizard read goes through the held browser session. No cookie is
// read, copied or written.
import {
  evaluateProvisioningInputsPreflight,
  type ProvisioningInputsBundle,
  type ProvisioningInputsPreflightReport,
} from "../deploy/linux/web2-provisioning-preflight.ts";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import { OperatorRefusal, SERVICE_HOME, type OperatorSession } from "./wizard-operator-pair-browser.ts";
import type { Ask } from "./wizard-operator-pair-record.ts";

/** Saved with the report only when exactly one held read supplied its Wizard state. */
export const PROVENANCE = "Wizard state read via held browser, not cookie file.";

const STATE = "/api/web2/state";
const PROVIDERS = ["storage_provider", "speech_provider"];
const SECTIONS = ["lifetimes", "signing_helper", "enrollment", "wizard_providers", "rpc", "dns"];

/**
 * Every row must pass. The stock report always lists its named one-use limits
 * as EXEMPT_ONE_USE in the lifetimes section, so only those are also accepted.
 */
export function isFullyGreen(report: ProvisioningInputsPreflightReport): boolean {
  return report.ok === true && report.exitCode === 0 &&
    report.rows.every((row) => row.status === "PASS" ||
      (row.section === "lifetimes" && row.status === "EXEMPT_ONE_USE")) &&
    SECTIONS.every((section) => report.rows.some((row) => row.section === section)) &&
    PROVIDERS.every((check) =>
      report.rows.some((row) => row.section === "wizard_providers" && row.check === check && row.status === "PASS"));
}

/** Reads the bundle and refuses another Wizard before anything is requested. */
export async function readBundle(bundleFile: string, origin: string): Promise<ProvisioningInputsBundle> {
  const bundle = await readPrivateJSON<ProvisioningInputsBundle>(bundleFile)
    .catch((): never => { throw new OperatorRefusal("handoff_unverified"); });
  if (bundle?.wizard?.origin !== origin) throw new OperatorRefusal("bundle_origin_mismatch");
  return bundle;
}

/** Only the held session may answer for a Wizard. Its state is never requested any other way. */
function heldFetch(origin: string, session: Pick<OperatorSession, "readState">, onRead: () => void): typeof fetch {
  return async (resource, init) => {
    const url = new URL(resource instanceof Request ? resource.url : String(resource));
    if (url.origin !== origin && url.pathname !== STATE) return fetch(resource, init);
    if (url.href !== origin + STATE) throw Error("wizard_read_refused");
    const read = await session.readState();
    if (!read.ok) return new Response(null, { status: read.status });
    onRead();
    // Only this header is passed on, unchanged. The others can hold session details.
    const { view, serviceHome } = read.snapshot;
    return Response.json({ view }, { headers: serviceHome === undefined ? {} : { [SERVICE_HOME]: serviceHome } });
  };
}

/** Returns only when the report is green and the operator has recorded both runs. */
export function secondPreflight(options: {
  origin: string;
  /** Private copy of the reviewed stock bundle, without any credential. */
  bundleFile: string;
  ask: Ask;
  evaluate?: typeof evaluateProvisioningInputsPreflight;
}) {
  const { origin, bundleFile, ask, evaluate = evaluateProvisioningInputsPreflight } = options;
  return async (session: OperatorSession): Promise<void> => {
    for (;;) {
      session.check();
      const bundle = await readBundle(bundleFile, origin);
      let heldReads = 0;
      const report = await evaluate(bundle, {
        fetch: heldFetch(origin, session, () => { heldReads += 1; }), onWaitStart: () => {},
      });
      const held = heldReads === 1;
      const green = held && isFullyGreen(report);
      await ask("preflight", { green, ...(held ? { provenance: PROVENANCE } : {}), report }, (answer) => green
        ? answer.firstRecorded === true && answer.secondRecorded === true &&
          answer.evaluatedAtIso === report.evaluatedAtIso
        : answer.again === true, { check: session.check });
      if (green) return;
    }
  };
}
