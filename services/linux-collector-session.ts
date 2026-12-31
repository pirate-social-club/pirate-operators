import { insist } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { CollectorSend } from "../packages/recognition/collector-channel.ts";
import { collectorSelector } from "../packages/recognition/collector-selection.ts";
import type { CollectorCheck, CollectorPorts } from "./collector-operations.ts";
import { settledCollectorCatalog, type CommunityEnv } from "./community-application.ts";
import type { CollectorAdmission } from "./linux-collector-peer.ts";
import { linuxCollectorChoice, type SiteInstallation } from "./linux-collector-choice.ts";
import { linuxRecognitionConfirmation, linuxSiteConfirmation } from "./linux-recognition-confirmation.ts";
import { collectorRevisionSend } from "./recognition-revision-route.ts";

type Run = Awaited<ReturnType<CollectorAdmission>>["run"];
type Session = Parameters<Run>[0];

// Headers unblock the existing consumer. Keep the original entry alive
// through EOF or the first cancel, even if the consumer abandons its wait.
function enteredSend(session: Session, send: CollectorSend): CollectorSend {
  return request => {
    const headers = Promise.withResolvers<Response>();
    const signal = AbortSignal.any([session.signal, request.signal]);
    function check() {
      signal.throwIfAborted();
      session.check();
    }
    void session.enter(async () => {
      check();
      let response: Response;
      try { response = await send(request); }
      catch (error) { check(); throw error; }
      if (!response.body) {
        check();
        headers.resolve(response);
        return;
      }
      // Reconstructing a Response would erase redirected. Preserve the
      // refusal at headers and own its discard before the caller can race it.
      if (response.redirected) {
        try { check(); headers.resolve(response); }
        catch (error) { headers.reject(error); }
        await response.body.cancel().catch(() => {});
        return;
      }

      const reader = response.body.getReader();
      const finished = Promise.withResolvers<void>();
      let ended = false;
      function cancel() {
        if (ended) return;
        ended = true;
        void reader.cancel().catch(() => {}).then(() => finished.resolve());
      }
      signal.addEventListener("abort", cancel, { once: true });
      try {
        check();
        headers.resolve(new Response(new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              check();
              const part = await reader.read();
              check();
              if (ended) return;
              if (!part.done) return controller.enqueue(part.value);
              controller.close();
              ended = true;
              finished.resolve();
            } catch (error) {
              cancel();
              throw error;
            }
          },
          cancel,
        }, { highWaterMark: 0 }), response));
      } catch (error) {
        cancel();
        headers.reject(error);
      }
      await finished.promise;
      signal.removeEventListener("abort", cancel);
      reader.releaseLock();
    }).catch(headers.reject);
    return headers.promise;
  };
}

function enteredCatalog(session: Session, catalog: CollectorPorts): CollectorPorts {
  function fence(claim: CollectorCheck) {
    // Opening refusal observations are keyed by the original signal.
    return Object.assign(() => { claim(); session.check(); }, { signal: claim.signal });
  }
  function call<T>(work: () => Promise<T>, check: CollectorCheck = session.check) {
    return session.enter(async () => {
      check();
      try { return await work(); }
      finally { check(); }
    });
  }
  return {
    ...catalog,
    currentConfiguration(claim) {
      insist(claim?.signal, "collector_check_required", 503);
      const check = fence(claim);
      return call(() => catalog.currentConfiguration(check), check);
    },
    authorizeRecognition(id, hash, claim) {
      insist(claim, "collector_check_required", 503);
      const check = fence(claim);
      return call(() => catalog.authorizeRecognition(id, hash, check), check);
    },
    currentAccount: (...args) => call(() => catalog.currentAccount(...args)),
    ownerAuthorization: () => call(() => catalog.ownerAuthorization()),
    publisher: {
      ...catalog.publisher,
      signTypedData: data => call(() => catalog.publisher.signTypedData(data)),
    },
    collectorClient: catalog.collectorClient &&
      ((client, claim) => catalog.collectorClient!(client, fence(claim))),
    transport: catalog.transport && enteredSend(session, catalog.transport),
  };
}

/** Only the run method of an independently admitted local grant. Keep
 * disconnected until nested catalog and dispatch lifetimes are observable. */
export function linuxCollectorSession(input: {
  activatedEnv: CommunityEnv;
  target: CommunityConfig;
  configurationSha256: string;
  selection: Parameters<typeof collectorSelector>[0];
  pinnedSend: CollectorSend;
}): Run {
  return async session => {
    session.check();
    const { activatedEnv, target, configurationSha256, selection, pinnedSend } = input;
    const slot = collectorSelector(selection)(target)?.body;
    insist(slot, "collector_selection_required", 409);
    insist(slot.configurationSha256 === configurationSha256, "collector_selection_stale", 409);
    return serve(session, activatedEnv, target, configurationSha256, collectorRevisionSend(slot, pinnedSend),
      options => linuxRecognitionConfirmation({ ...options, selection }));
  };
}

/** In-process only. A fresh grant must supply the pins for this boot. */
export function linuxSiteCollectorSession({ pinnedSend, dispatched, ...installation }: SiteInstallation & {
  pinnedSend: CollectorSend;
  dispatched?: Map<string, number>;
}): Run {
  return async session => {
    session.check();
    const { activatedEnv, target, selection } = await session.enter(() => linuxCollectorChoice(installation));
    session.check();
    return serve(session, activatedEnv, target, selection.configurationSha256, pinnedSend, linuxSiteConfirmation, dispatched);
  };
}

async function serve(session: Session, env: CommunityEnv, target: CommunityConfig, configurationSha256: string,
  send: CollectorSend, confirm: typeof linuxSiteConfirmation, dispatched?: Map<string, number>) {
  const catalog = settledCollectorCatalog(env, target, configurationSha256, session.enter);
  const refused = Promise.withResolvers<never>();
  const owner = confirm({
    onRefusal: refused.reject, configurationSha256,
    ports: { ...enteredCatalog(session, catalog), dispatched },
    send: enteredSend(session, send),
  });
  // A refusal starts the peer's drain deadline even if a later stop
  // interrupts confirmation. Keep the full owner lifetime in that drain.
  const lifetime = session.enter(async () => {
    try { await owner.start(session.signal); }
    finally { await owner.stop(); }
  });
  await Promise.race([lifetime, refused.promise]);
}
