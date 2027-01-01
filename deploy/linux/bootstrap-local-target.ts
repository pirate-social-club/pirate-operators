import assert from "node:assert/strict";
import type {createLocalTargetImplementation,LocalTargetInputs,LocalTargetCreateInputs,LocalTargetFullInputs} from "./local-target-services.ts";
import type {startManagedKeyAgent} from "./managed-key-channel.ts";
import {releaseClearedOperation,type readWholeClearance} from "./independent-clearance.ts";
import {startPairedOperator} from "./paired-operator.ts";
/** Ordinary browser -> authenticated loopback proxy -> existing W6 journal
 * runtime. No new wizard HTTP API, bypass of its CSRF/journal or public bind. */
export interface LocalTargetBootstrapInputs {
  backend:LocalTargetInputs;wizardDirectory:string;wizardDist:string;frontPort:number;innerPort:number;
  pairingSecret:Uint8Array;pairingNonceDirectory:string;
  bootstrapClearance:Parameters<typeof readWholeClearance>[0];
  keyAgent:Omit<Parameters<typeof startManagedKeyAgent>[0],"installationId"|"authenticationKey"|"lease"|"capturedRoots">;
}
export type LocalTargetCreateBootstrapInputs = Omit<LocalTargetBootstrapInputs,"backend"> & {backend:LocalTargetCreateInputs};
export type LocalTargetFullBootstrapInputs = Omit<LocalTargetBootstrapInputs,"backend"> & {backend:LocalTargetFullInputs};
export type LocalTargetBootstrapResult = Awaited<ReturnType<typeof bootstrapLocalTarget>>;
export async function bootstrapLocalTarget(input:LocalTargetBootstrapInputs) {
  assert(input.frontPort!==input.innerPort && input.pairingSecret.length===32);
  const [{createLinuxWizardRuntime},{createLocalTargetImplementation},{startManagedKeyAgent}]=await Promise.all([
    import("../../apps/community-wizard/server/linux-runtime.ts"),import("./local-target-services.ts"),import("./managed-key-channel.ts")]);
  const agent=await startManagedKeyAgent({...input.keyAgent,installationId:input.backend.installationId,
    authenticationKey:input.backend.keyChannel.authenticationKey,lease:input.backend.bootstrapLease,capturedRoots:[...Object.values(input.backend.snapshotRoots),input.backend.operationsDirectory,input.backend.resultsDirectory,
      input.backend.observationDirectory,input.backend.plansDirectory,input.backend.profileRecordsDirectory,
      ...(input.backend.runtimeProfile === "full-v2" ? [input.backend.inspectionDirectory] : []),input.backend.bootstrapLease.directory,input.wizardDirectory]});
  let implementation:Awaited<ReturnType<typeof createLocalTargetImplementation>>|undefined;
  try{
    implementation=await createLocalTargetImplementation(input.backend);
    const actual=implementation;
    const paired=await startPairedOperator({installationId:input.backend.installationId,frontPort:input.frontPort,innerPort:input.innerPort,
      pairingSecret:input.pairingSecret,pairingNonceDirectory:input.pairingNonceDirectory,
      assertHeld:()=>input.backend.bootstrapLease.assertHeld(),
      createRuntime:authorization=>createLinuxWizardRuntime({directory:input.wizardDirectory,dist:input.wizardDist,
        backend:actual.complete,naming:input.backend.namespace,authorization,
        custody:{assertHeld:()=>input.backend.bootstrapLease.assertHeld(),release:async()=>{await releaseClearedOperation(input.bootstrapClearance);}}}),
    });
    return {origin:paired.origin,implementation:actual,async close(){
      const errors:unknown[]=[];
      try{await paired.close(async()=>{await actual.close();});}catch(e){errors.push(e);}
      try{await agent.close();}catch(e){errors.push(e);}
      if(errors.length){await input.backend.bootstrapLease.record("bootstrap-close-custody-retained",{errors:errors.map(e=>e instanceof Error?e.name:"unknown")});throw errors[0];}
    }};
  }catch(error){
    const cleanupErrors:string[]=[];
    try{await implementation?.close();}catch(e){cleanupErrors.push(e instanceof Error?e.name:"unknown");}
    try{await agent.close();}catch(e){cleanupErrors.push(e instanceof Error?e.name:"unknown");}
    if(cleanupErrors.length)await input.backend.bootstrapLease.record("bootstrap-cleanup-failed",{cleanupErrors});
    throw error;
  }
}
