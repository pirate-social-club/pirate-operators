import {refusalOf, refused} from "./key-service-refusal.ts";
import {verifyAttendedRole, type AttendedGate} from "./web2-attended-import.ts";
import {CommunityError} from "../../packages/community/common.ts";
import {
  executeFirstGrantOperation,
  FIRST_GRANT_DELIVERY_IPC_LIMIT_BYTES,
  validateFirstGrantClientDeliveryResult,
  validateFirstGrantClientOfferResult,
  validateFirstGrantDeliveryInput,
  validateFirstGrantOfferInput,
  validateFirstGrantTransportConfig,
  type FirstGrantDeliveryInput,
  type FirstGrantDeliveryResult,
  type FirstGrantOfferInput,
  type FirstGrantOfferResult,
  type FirstGrantTransportConfig,
} from "./web2-grant-transport.ts";
import {keccak256, type Hex} from "viem";
import {verifyWeb2PlanForSigning, type RegisteredPlanPolicy} from "./web2-plan-signing.ts";
import assert from "node:assert/strict";
import {createHmac, randomBytes, timingSafeEqual} from "node:crypto";
import {connect, createServer, type Socket} from "node:net";
import {lstat, chmod, readdir, unlink} from "node:fs/promises";
import {setTimeout as pause} from "node:timers/promises";
import {dirname, join} from "node:path";
import {privateFile, privateDirectory, createJSON, hash, writePrivateFileOnce, type OperationLease} from "./backend-state.ts";
import {canonicalDigest, canonicalPublicKeyIdentity, readPrivateJSON, signRecord, verifyRecord, type SignedRecord, type TrustAnchor} from "./installed-records.ts";
import {canonicalProfile} from "./profile-canonical.ts";
import {verifyWeb2BootstrapRelease} from "./installed-release.ts";
import {web2PublishingActivationBody} from "../../packages/community/web2-publishing-activation.ts";
import {web2PrivatePracticeActivationBody} from "../../packages/community/web2-private-practice-activation.ts";
import type {Web2RuntimeBindingPolicy} from "./web2-runtime-binding.ts";
import type {NativeGraph} from "./full-native-config.ts";
import {requireMaintenanceGraph,speechRaiseKeys,validateMaintenanceGraph} from "./web2-maintenance-transition.ts";
import { assertNoDirectLiveGraphBindings, requireLiveGraph, verifyLiveSigningPolicy } from "./web2-live-release.ts";

/** Per-exchange time limit shared by the managed key client and agent.
 * Full-release and application-release signing re-verify the installed release
 * inventory inside one exchange, which can exceed 5 s on warm or cold cache. */
export const MANAGED_KEY_CHANNEL_TIMEOUT_MS = 60_000;
/** A stopping agent lets requests in progress finish for this long. Then it
 * aborts them and waits for a write that has already begun. The sum stays well
 * under the 90 seconds after which systemd kills the unit. */
export const MANAGED_KEY_AGENT_STOP_MS = { finish: 30_000, abort: 10_000 } as const;
/** The used- file of a request number is kept this much longer than the number
 * is valid, so a clock that is set back by less brings no number back. */
const USED_NUMBER_KEPT_MS = 24*60*60_000, USED_NUMBER_SWEEP_MS = 60*60_000;
/** How long a caller that has sent nothing yet waits for the key service, for
 * example while its unit restarts. Speech callers give up after 20 seconds. */
export const KEY_SERVICE_WAIT_MS = 10_000;
/** The key service is away or closed the connection. It gave no key. */
export const keyServiceAway=(error:unknown)=>
  ["ENOENT","ECONNREFUSED","ECONNRESET","EPIPE"].includes(String((error as NodeJS.ErrnoException)?.code)) ||
  ["key_channel_incomplete","key_agent_changed"].includes((error as Error)?.message);
/** Repeat `attempt` for a short time while the key service is away. `began`
 * says whether the attempt had its key: what follows is never repeated. While
 * `patient` says no, the attempt is made once and not repeated. */
export async function waitForKeyService<T>(attempt:()=>Promise<T>,began:()=>boolean,patient=()=>true):Promise<T> {
  const until=performance.now()+KEY_SERVICE_WAIT_MS;
  for(let wait=100;;wait=Math.min(2*wait,1_000)) {
    try {return await attempt();}
    catch(error) {
      if(began() || !patient() || !keyServiceAway(error) || performance.now()+wait>until)throw error;
    }
    await pause(wait);
  }
}
export interface ManagedKeyChannelClock {
  now?: () => number;
  setTimeout?: (callback: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}
const mac=(key:Uint8Array,body:unknown)=>createHmac("sha256",key).update(JSON.stringify(body)).digest("hex");
function authentic(a:string,b:string) { return /^[0-9a-f]{64}$/.test(a) && timingSafeEqual(Buffer.from(a,"hex"),Buffer.from(b,"hex")); }
async function exchange(socket:Socket, request?:unknown, clock?:ManagedKeyChannelClock, maxBytes=65536):Promise<any> {
  const schedule=clock?.setTimeout??((cb:()=>void,ms:number)=>setTimeout(cb,ms));
  const cancel=clock?.clearTimeout??((handle:unknown)=>clearTimeout(handle as ReturnType<typeof setTimeout>));
  return await new Promise((resolve,reject)=>{
    const chunks:Buffer[]=[];let size=0,done=false;
    const stop=(error?:Error)=>{if(done)return;done=true;cancel(timer);if(error){socket.destroy();reject(error);} };
    const timer=schedule(()=>stop(new Error("key_channel_timeout")),MANAGED_KEY_CHANNEL_TIMEOUT_MS);
    socket.on("error",e=>stop(e));socket.on("data",(b:Buffer)=>{
      size+=b.length;if(size>maxBytes){stop(new Error("key_channel_limit"));return;} chunks.push(b);
      if(b.includes(10)) {
        try { const all=Buffer.concat(chunks);assert(all[all.length-1]===10 && all.indexOf(10)===all.length-1);
          const value=JSON.parse(all.toString("utf8"));stop();resolve(value);
        } catch {stop(new Error("key_channel_protocol"));}
        finally { for(const chunk of chunks)chunk.fill(0); }
      }
    });
    socket.on("end",()=>{if(!done)stop(new Error("key_channel_incomplete"));});
    if(request!==undefined)socket.once("connect",()=>socket.write(JSON.stringify(request)+"\n"));
  });
}
export type Web2SigningPurpose="full-release"|"application-release"|"host-admission"|"install-plan"|"publishing-activation"|"private-practice-activation";
export interface Web2ReleaseSigningAdmission {
  purpose:"full-release"|"application-release";generation:number;
  /** Owner-admitted signed bootstrap record whose artifact inventory is
   * verified before signing; release digests are not trusted from the request. */
  bootstrapFile:string;durableScope:string;
}
export interface Web2HostAdmissionSigningAdmission {
  purpose:"host-admission";generation:number;
  hostFingerprint:string;releaseArtifactDigest:string;targetDigest:string;
}
export interface Web2InstallPlanSigningAdmission {
  purpose:"install-plan";generation:number;durableScope:string;
  registeredPlan?: RegisteredPlanPolicy;
  hostFingerprint:string;releaseArtifactDigest:string;releaseSourceDigest:string;targetDigest:string;
}
export interface Web2ActivationSigningAdmission {
  purpose:"publishing-activation";generation:number;
  /** Fixed owner-admitted signed install-plan original. The activation body is
   * derived from that authenticated record rather than mutable caller scope. */
  installPlanFile:string;
}
export interface Web2PrivatePracticeActivationSigningAdmission {
  purpose:"private-practice-activation";generation:number;
  /** Fixed owner-admitted signed install-plan original. */
  installPlanFile:string;
  /** Optional signed Web2RuntimeBindingPolicy file pinning privatePracticeTemplate. */
  bindingPolicyFile?:string;
}
export type Web2SigningAdmission=Web2ReleaseSigningAdmission|Web2HostAdmissionSigningAdmission|Web2InstallPlanSigningAdmission|Web2ActivationSigningAdmission|Web2PrivatePracticeActivationSigningAdmission;
const handoffName=(kind:"intent"|"signed"|"transaction",digest:string)=>{
  assert(/^[a-f0-9]{64}$/.test(digest),"web2_signing_handoff_digest_invalid");
  return `web2-${kind}-${digest}.json`;
};
async function retainCanonical(directory:string,kind:"intent"|"signed"|"transaction",body:unknown,
  /** Throws if the record may no longer be published. */ proceed?:()=>void) {
  await privateDirectory(directory);
  const digest=kind==="transaction" ? keccak256(body as Hex).slice(2) : canonicalDigest(body),bytes=Buffer.from(canonicalProfile(body)+"\n");
  assert(bytes.length<=16*1024**2,"web2_signing_handoff_limit");
  const path=join(directory,handoffName(kind,digest));
  try {
    const existing=await privateFile(path,16*1024**2);
    try {assert((await existing.readFile()).equals(bytes),"web2_signing_handoff_changed");}
    finally{await existing.close();}
  } catch(error) {
    if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;
    proceed?.();
    try {await writePrivateFileOnce(path,bytes,proceed);}
    catch(writeError) {
      if((writeError as NodeJS.ErrnoException).code!=="EEXIST")throw writeError;
      const existingAfter=await privateFile(path,16*1024**2);
      try {assert((await existingAfter.readFile()).equals(bytes),"web2_signing_handoff_changed");}
      finally{await existingAfter.close();}
    }
  }
  return {digest,byteLength:bytes.length};
}
async function readCanonical(directory:string,kind:"intent"|"signed",digest:string,byteLength:number) {
  const file=await privateFile(join(directory,handoffName(kind,digest)),16*1024**2);
  try {
    const bytes=await file.readFile();
    assert(bytes.length===byteLength && bytes.length<=16*1024**2,"web2_signing_handoff_changed");
    const body=JSON.parse(bytes.toString("utf8"));
    assert(canonicalDigest(body)===digest && Buffer.from(canonicalProfile(body)+"\n").equals(bytes),"web2_signing_handoff_changed");
    return body;
  } finally{await file.close();}
}
function exactKeys(value:Record<string,unknown>,keys:string[]) {
  assert.deepEqual(Object.keys(value).sort(),[...keys].sort(),"web2_record_signing_denied");
}
const ATTACHMENT_SCHEMA="pirate.managed-key-attachment/1";
/** Custody of one socket instance. ctime separates a new socket that happens
 * to reuse the inode number of the one it replaced. */
async function socketIdentity(path:string) {
  const s=await lstat(path,{bigint:true});
  assert(s.isSocket() && s.uid===BigInt(process.getuid!()) && !(s.mode&0o077n),"key_agent_changed");
  return `${s.dev}:${s.ino}:${s.ctimeNs}`;
}
async function socketParentIdentity(path:string) {
  const parent=dirname(path);await privateDirectory(parent);
  const s=await lstat(parent,{bigint:true});return `${s.dev}:${s.ino}`;
}
export async function createManagedKeyClient(input:{socket:string; installationId:string; authenticationKey:Uint8Array; lease:OperationLease;web2SigningDirectory?:string;clock?:ManagedKeyChannelClock;
  /** Follow a restarted agent onto its new socket. The new socket must pass the
   * same custody checks in the same private directory, and its agent must prove
   * the authentication key, installation and this issuer before any request is
   * sent to it. Absent keeps the client on its first socket only. */
  reattach?:{trust:TrustAnchor}}) {
  assert(input.authenticationKey.byteLength===32);
  const now=input.clock?.now??Date.now;
  const key=Buffer.from(input.authenticationKey);const expected=await lstat(input.socket);
  assert(expected.isSocket() && expected.uid===process.getuid!() && !(expected.mode&0o077));
  const reattach=input.reattach && {issuerDigest:canonicalPublicKeyIdentity(input.reattach.trust),
    parent:await socketParentIdentity(input.socket)};
  let attached=reattach && await socketIdentity(input.socket);
  let attaching:Promise<void>|undefined;
  let disposed=false;
  /** Adopt the current socket only after its agent authenticates. A failure
   * leaves the previous identity, so the next call has to prove it again. */
  async function attach(pin:NonNullable<typeof reattach>) {
    const candidate=await socketIdentity(input.socket);
    if(candidate===attached)return;
    assert(await socketParentIdentity(input.socket)===pin.parent,"key_agent_changed");
    const value=await send("attach","agent",1);
    assert(canonicalDigest(value)===canonicalDigest({schema:ATTACHMENT_SCHEMA,
      installationId:input.installationId,issuerDigest:pin.issuerDigest}),"key_agent_changed");
    await input.lease.assertHeld();
    assert(await socketIdentity(input.socket)===candidate &&
      await socketParentIdentity(input.socket)===pin.parent,"key_agent_changed");
    attached=candidate;
  }
  async function call(
    action:"key"|"attest-import"|"sign-profile"|"sign-web2-record"|"first-grant-offer"|"first-grant-deliver",
    ref:string,generation:number,body?:unknown,maxResponseBytes?:number
  ) {
    assert(!disposed);await input.lease.assertHeld();
    if(reattach) {
      // Concurrent callers share one proof.
      await (attaching??=attach(reattach).finally(()=>{attaching=undefined;}));
      assert(!disposed);
    } else {
      const current=await lstat(input.socket);assert(current.dev===expected.dev && current.ino===expected.ino,"key_agent_changed");
    }
    return send(action,ref,generation,body,maxResponseBytes);
  }
  async function send(
    action:"attach"|"key"|"attest-import"|"sign-profile"|"sign-web2-record"|"first-grant-offer"|"first-grant-deliver",
    ref:string,generation:number,body?:unknown,maxResponseBytes?:number
  ) {
    const request={installationId:input.installationId,action,ref,generation,body:body??null,
      nonce:randomBytes(24).toString("hex"),expiresAt:now()+MANAGED_KEY_CHANNEL_TIMEOUT_MS};
    const socket=connect(input.socket);
    try {
      const response=await exchange(socket,{request,mac:mac(key,request)},input.clock,maxResponseBytes);
      assert(response.requestNonce===request.nonce && response.installationId===input.installationId &&
        response.expiresAt>=now() && response.expiresAt<=request.expiresAt &&
        authentic(response.mac,mac(key,{requestNonce:response.requestNonce,installationId:response.installationId,
          expiresAt:response.expiresAt,value:response.value,refused:response.refused})),"key_agent_authentication_failed");
      if(response.refused!==undefined)throw refused(response.refused);
      return response.value;
    } finally {socket.destroy();}
  }
  async function withSecret<T>(ref:string,generation:number,action:(key:Uint8Array)=>Promise<T>) {
      const encoded=await call("key",ref,generation);assert(typeof encoded==="string");
      const bytes=Buffer.from(encoded,"base64url");
      try {assert(bytes.length>0 && bytes.length<=8192 && bytes.toString("base64url")===encoded);return await action(bytes);}
      finally {bytes.fill(0);}
  }
  return {
    withSecret,
    attestImport:(approval:Hex):Promise<string>=>call("attest-import","service-auth",1,approval),
    async firstGrantOffer(offerInput:FirstGrantOfferInput):Promise<FirstGrantOfferResult> {
      const validated=validateFirstGrantOfferInput(offerInput);
      const value=await call("first-grant-offer","service-auth",1,validated);
      await input.lease.assertHeld();
      return validateFirstGrantClientOfferResult(value);
    },
    async firstGrantDeliver(deliveryInput:FirstGrantDeliveryInput):Promise<FirstGrantDeliveryResult> {
      const validated=validateFirstGrantDeliveryInput(deliveryInput);
      const value=await call("first-grant-deliver","service-auth",1,validated,FIRST_GRANT_DELIVERY_IPC_LIMIT_BYTES);
      await input.lease.assertHeld();
      return validateFirstGrantClientDeliveryResult(value,validated.commitment);
    },
    async withKey<T>(ref:string,generation:number,action:(key:Uint8Array)=>Promise<T>) {
      return withSecret(ref,generation,async key=>{assert(key.length===32);return action(key);});
    },
    signProfile:(body:unknown,generation:number)=>call("sign-profile","profile",generation,body),
    async signWeb2Record(inputBody:{purpose:Web2SigningPurpose;body:unknown;generation:number;registrationWitness?:Hex}) {
      assert(input.web2SigningDirectory,"web2_signing_handoff_unavailable");
      if(inputBody.registrationWitness !== undefined) {
        assert(inputBody.purpose === "install-plan" && inputBody.registrationWitness.length <= 65532);
        await retainCanonical(input.web2SigningDirectory,"transaction",inputBody.registrationWitness);
      }
      const intent=await retainCanonical(input.web2SigningDirectory,"intent",inputBody.body);
      const envelope={schema:"pirate.web2-signing-envelope/1" as const,purpose:inputBody.purpose,generation:inputBody.generation,
        candidateDigest:intent.digest,byteLength:intent.byteLength};
      const value=await call("sign-web2-record","host-issuer",inputBody.generation,envelope) as Record<string,unknown>;
      assert(value.schema==="pirate.web2-signed-envelope/1" && value.purpose===inputBody.purpose &&
        value.generation===inputBody.generation && value.candidateDigest===intent.digest &&
        typeof value.recordDigest==="string" && typeof value.recordByteLength==="number","web2_signed_handoff_changed");
      const signed=await readCanonical(input.web2SigningDirectory,"signed",value.recordDigest,value.recordByteLength);
      assert(canonicalDigest((signed as {body?:unknown}).body)===intent.digest,"web2_signed_handoff_changed");
      return signed;
    },
    dispose(){if(!disposed){disposed=true;key.fill(0);}}
  };
}
/** An actual private local agent. Inputs are installed by the authenticated
 * bootstrap owner outside every backup root. No environment/key lookup. */
export async function startManagedKeyAgent(input:{
  socket:string;directory:string;installationId:string;authenticationKey:Uint8Array;lease:OperationLease;
  keys:ReadonlyArray<{ref:string;generation:number;path:string;bytes:number;attended?:AttendedGate}>;signingKeyFile:string;trust:TrustAnchor;
  permittedProfileDigests:ReadonlySet<string>;
  /** Independent installed admission for Web2 issuer records. Absent refuses
   * every Web2 record; admission never lives in mutable backend JSON. */
  web2Signing?:{directory:string;admissions:readonly Web2SigningAdmission[];bootstrapDigest?:string;beforeSign?:(generation:number,body:Record<string,unknown>)=>Promise<void>};
  /** Optional narrowly scoped first-grant transport for generation-1 attended
   * installations before import completes. Absent keeps the path closed. */
  firstGrant?:FirstGrantTransportConfig;
  capturedRoots:string[];
  clock?:ManagedKeyChannelClock;
}) {
  const now=input.clock?.now??Date.now;
  await privateDirectory(input.directory);assert(input.socket.startsWith(input.directory+"/") && input.authenticationKey.byteLength===32);
  for(const path of [input.directory,input.signingKeyFile,...input.keys.map(x=>x.path)])assert(input.capturedRoots.every(r=>path!==r && !path.startsWith(r+"/") && !r.startsWith(path+"/")),"managed_key_material_inside_cohort");
  let firstGrant:
    | {
        evidenceRecord:FirstGrantTransportConfig["evidence"];
        timeoutMs:number;
        send:FirstGrantTransportConfig["send"];
        verifySafeSettlement:FirstGrantTransportConfig["verifySafeSettlement"];
        beforeRequest:FirstGrantTransportConfig["beforeRequest"];
      }
    | undefined;
  if(input.firstGrant!==undefined) {
    const serviceAuth=input.keys.find(x=>x.ref==="service-auth" && x.generation===1);
    if(!serviceAuth || serviceAuth.bytes!==43 || !serviceAuth.attended)
      throw new CommunityError("first_grant_bootstrap_invalid",409);
    const validated=await validateFirstGrantTransportConfig(input.firstGrant,input.trust,{
      installationId:input.installationId,attended:serviceAuth.attended,now,
    });
    firstGrant={
      evidenceRecord:validated.evidenceRecord,
      timeoutMs:validated.timeoutMs,
      send:input.firstGrant.send,
      verifySafeSettlement:input.firstGrant.verifySafeSettlement,
      beforeRequest:input.firstGrant.beforeRequest,
    };
  }
  const web2=input.web2Signing;
  if(web2){
    await privateDirectory(web2.directory);
    assert(web2.directory!==input.directory && !web2.directory.startsWith(input.directory+"/") && !input.directory.startsWith(web2.directory+"/"),"web2_signing_handoff_location_invalid");
    const seen=new Set<string>();
    for(const admission of web2.admissions){
      assert(Number.isSafeInteger(admission.generation)&&admission.generation>0,"web2_record_admission_invalid");
      const key=admission.purpose+":"+admission.generation;assert(!seen.has(key),"web2_record_admission_duplicate");seen.add(key);
      if(admission.purpose==="full-release"||admission.purpose==="application-release"){
        assert(admission.bootstrapFile.startsWith("/")&&/^[a-f0-9]{64}$/.test(admission.durableScope),"web2_record_admission_invalid");
      } else if(admission.purpose==="host-admission"){
        assert(/^0x[0-9a-f]{64}$/.test(admission.releaseArtifactDigest)&&/^[a-f0-9]{64}$/.test(admission.targetDigest)&&admission.hostFingerprint.length>0,"web2_record_admission_invalid");
      } else if(admission.purpose==="install-plan"){
        assert(/^[a-f0-9]{64}$/.test(admission.durableScope)&&/^0x[0-9a-f]{64}$/.test(admission.releaseArtifactDigest)&&
          /^0x[0-9a-f]{64}$/.test(admission.releaseSourceDigest)&&/^[a-f0-9]{64}$/.test(admission.targetDigest)&&admission.hostFingerprint.length>0,"web2_record_admission_invalid");
        if(admission.registeredPlan){
          const rpKeys=Object.hasOwn(admission.registeredPlan,"bindingPolicyFile")
            ? ["currentAdmissionFile","boundRuntimeFile","registrationAuthority","bindingPolicyFile"]
            : ["currentAdmissionFile","boundRuntimeFile","registrationAuthority"];
          exactKeys({...admission.registeredPlan},rpKeys);
          exactKeys({...admission.registeredPlan.registrationAuthority},["registrar","registrarRevision","maxSafeBlockAgeSeconds"]);
          const {currentAdmissionFile,boundRuntimeFile,bindingPolicyFile}=admission.registeredPlan;
          assert(currentAdmissionFile.startsWith("/") && boundRuntimeFile.startsWith("/") &&
            (!bindingPolicyFile || bindingPolicyFile.startsWith("/")),"web2_record_admission_invalid");
        }
      } else if(admission.purpose==="publishing-activation"){
        assert(admission.installPlanFile.startsWith("/"),"web2_record_admission_invalid");
      } else {
        if(admission.purpose!=="private-practice-activation")assert.fail("web2_record_admission_invalid");
        assert(admission.installPlanFile.startsWith("/")&&(!admission.bindingPolicyFile||admission.bindingPolicyFile.startsWith("/")),"web2_record_admission_invalid");
      }
    }
  }
  const key=Buffer.from(input.authenticationKey);
  /** Used request numbers and when each request expires. */
  const nonces=new Map<string,number>();
  const stop=new AbortController(),connections=new Set<Socket>(),arriving=new Set<Socket>(),requests=new Set<Promise<void>>();
  let closing=false;
  /** Checked right before each key read, signature, write and answer. */
  const proceed=()=>assert(!stop.signal.aborted,"key_agent_stopped");
  const server=createServer(socket=>{
    if(closing){socket.destroy();return;}
    connections.add(socket);arriving.add(socket);
    socket.once("close",()=>{connections.delete(socket);arriving.delete(socket);});
    void exchange(socket,undefined,input.clock).then(packet=>{
      arriving.delete(socket);assert(!closing,"key_agent_stopped");
      const request:Promise<void>=serve(socket,packet).catch(()=>{socket.destroy();}).finally(()=>{requests.delete(request);});
      requests.add(request);
    }).catch(()=>socket.destroy());
  });
  let nextSweep=0;
  /** Delete the files of numbers that expired long ago. It never refuses a request. */
  async function sweepUsedNumbers() {
    const before=now()-MANAGED_KEY_CHANNEL_TIMEOUT_MS-USED_NUMBER_KEPT_MS;
    for(const name of await readdir(input.directory)) {
      if(closing)return;
      if(!/^used-[0-9a-f]{64}\.json$/.test(name))continue;
      const path=join(input.directory,name);
      // The file is written when its request arrives.
      if((await lstat(path)).mtimeMs<before)await unlink(path);
    }
  }
  async function serve(socket:Socket,packet:any) {
    await input.lease.assertHeld();const r=packet.request,at=now();
    assert(authentic(packet.mac,mac(key,r)) && r.installationId===input.installationId &&
      r.expiresAt>=at && r.expiresAt<=at+MANAGED_KEY_CHANNEL_TIMEOUT_MS && /^[a-f0-9]{48}$/.test(r.nonce) &&
      !nonces.has(r.nonce),"key_agent_request_denied");
    // An expired number is refused by its time above, and by its used- file if
    // the clock is set back by less than a day. So only numbers that are still valid count.
    for(const [nonce,expiresAt] of nonces)if(expiresAt<at)nonces.delete(nonce);
    assert(nonces.size<10000,"key_agent_session_limit");nonces.set(r.nonce,r.expiresAt);proceed();
    await createJSON(input.directory,"used-"+hash(r.nonce),{installationId:r.installationId,nonce:r.nonce,expiresAt:r.expiresAt});
    let value:unknown,refusal:ReturnType<typeof refusalOf>;
    try {value=await answer(r);}
    catch(error) {
      refusal=refusalOf(error);
      // Never the message itself: only a code of our own, or the kind of a system error.
      const code=refusal?.code??(/^[A-Z][A-Z0-9_]{1,31}$/.test(String((error as NodeJS.ErrnoException)?.code)) ? (error as NodeJS.ErrnoException).code : "unknown");
      process.stderr.write(JSON.stringify({level:"error",event:"key_service_refused",action:r.action,ref:r.ref,code})+"\n");
      // A stopping agent closes the connection, so that the caller waits for the next one.
      proceed();await input.lease.assertHeld();
      if(!refusal)throw error;
    }
    const response={requestNonce:r.nonce,installationId:input.installationId,expiresAt:r.expiresAt,value,refused:refusal};
    proceed();socket.end(JSON.stringify({...response,mac:mac(key,response)})+"\n");
    if(now()>=nextSweep) {
      nextSweep=now()+USED_NUMBER_SWEEP_MS;
      const sweep:Promise<void>=sweepUsedNumbers().catch(()=>{}).finally(()=>{requests.delete(sweep);});
      requests.add(sweep);
    }
  }
  /** What an authenticated request gets. */
  async function answer(r:any):Promise<unknown> {
    let value:unknown;
    if(r.action==="attach") {
      // Identity only. This reads no key file and signs nothing.
      assert(r.ref==="agent" && r.generation===1 && r.body===null,"key_agent_request_denied");
      value={schema:ATTACHMENT_SCHEMA,installationId:input.installationId,issuerDigest:canonicalPublicKeyIdentity(input.trust)};
    } else if(r.action==="key"||r.action==="attest-import") {
      const selected=input.keys.find(x=>x.ref===r.ref && x.generation===r.generation);assert(selected,"key_ref_denied");
      assert(Number.isSafeInteger(selected.bytes) && selected.bytes>0 && selected.bytes<=8192);
      if(r.action==="attest-import") {
        assert(selected.attended&&r.ref==="service-auth"&&r.generation===1&&typeof r.body==="string"&&
          /^0x[0-9a-f]{64}$/.test(r.body),"key_ref_denied");
      }
      proceed();const file=await privateFile(selected.path,8192);
      const bytes=await file.readFile().finally(()=>file.close());
      try {
        assert(bytes.length===selected.bytes);
        if(r.action==="attest-import") {
          value=await verifyAttendedRole(selected.attended!,input.installationId,bytes,r.body);
        } else {
          if(selected.attended)await verifyAttendedRole(selected.attended,input.installationId,bytes);
          value=bytes.toString("base64url");
        }
        await input.lease.assertHeld();
      } finally {bytes.fill(0);}
    } else if(r.action==="sign-profile") {
      assert(r.ref==="profile" && r.body.installationId===input.installationId &&
        r.body.generation===r.generation && input.permittedProfileDigests.has(canonicalDigest(r.body.profile)),"profile_signing_denied");
      proceed();const file=await privateFile(input.signingKeyFile,8192);const bytes=await file.readFile();await file.close();
      try {proceed();value=signRecord(r.body,input.trust,bytes);} finally {bytes.fill(0);}
    } else if(r.action==="first-grant-offer"||r.action==="first-grant-deliver") {
      if(!firstGrant)throw new CommunityError("first_grant_transport_unavailable",503);
      assert(r.ref==="service-auth" && r.generation===1,"key_ref_denied");
      const selected=input.keys.find(x=>x.ref==="service-auth" && x.generation===1);
      assert(selected && selected.bytes===43 && selected.attended,"key_ref_denied");
      value=await executeFirstGrantOperation({
        operation:r.action==="first-grant-offer"?"offer":"deliver",
        rawBody:r.body,
        evidenceRecord:firstGrant.evidenceRecord,
        send:firstGrant.send,
        verifySafeSettlement:firstGrant.verifySafeSettlement,
        beforeRequest:firstGrant.beforeRequest,
        timeoutMs:firstGrant.timeoutMs,
        trust:input.trust,
        installationId:input.installationId,
        attended:selected.attended,
        lease:input.lease,
        proceed,
        stopSignal:stop.signal,
        clock:input.clock,
        readSecret:async use=>{
          proceed();await input.lease.assertHeld();
          const file=await privateFile(selected.path,8192);
          const bytes=await file.readFile().finally(()=>file.close());
          try {
            assert(bytes.length===43,"first_grant_credential_changed");
            return await use(bytes);
          } finally {bytes.fill(0);}
        },
      });
    } else {
      assert(r.action==="sign-web2-record" && r.ref==="host-issuer" && web2,"web2_record_signing_denied");
      const envelope=r.body as Record<string,unknown>;
      exactKeys(envelope,["schema","purpose","generation","candidateDigest","byteLength"]);
      assert(envelope.schema==="pirate.web2-signing-envelope/1" && envelope.generation===r.generation &&
        typeof envelope.purpose==="string" && typeof envelope.candidateDigest==="string" && typeof envelope.byteLength==="number","web2_record_signing_denied");
      const matches=web2.admissions.filter(x=>x.purpose===envelope.purpose && x.generation===envelope.generation);
      assert(matches.length===1,"web2_record_signing_denied");
      const admission=matches[0]!;
      const body=await readCanonical(web2.directory,"intent",envelope.candidateDigest,envelope.byteLength) as Record<string,unknown>;
      const graph=body.graph as Record<string,unknown>|undefined;
      const generated=body.generation===envelope.generation;
      if(envelope.purpose==="full-release"||envelope.purpose==="application-release"){
        assert(admission.purpose===envelope.purpose && body.schema==="pirate.complete-linux-web2-release/1" &&
          graph?.installationId===input.installationId && graph.durableScope===admission.durableScope,"web2_record_signing_denied");
        const bootstrapRecord=await readPrivateJSON<SignedRecord<any>>(admission.bootstrapFile,16*1024**2),
          bootstrap=await verifyWeb2BootstrapRelease(bootstrapRecord,input.trust,undefined,stop.signal);
        if(web2.bootstrapDigest)assert(canonicalDigest(bootstrapRecord)===web2.bootstrapDigest,"web2_agent_bootstrap_changed");
        if(envelope.purpose==="full-release"){
          exactKeys(body,["schema","sourceHead","sourceTree","root","sourceRoot","execution","files","sourceHashes","requiredRoles","graph","artifactDigest","sourceDigest","imageId"]);
          for(const key of ["sourceHead","sourceTree","root","sourceRoot","execution","files","sourceHashes","artifactDigest","sourceDigest","imageId"] as const)
            assert(canonicalDigest(body[key])===canonicalDigest(bootstrap[key]),"web2_record_signing_denied");
          assert(canonicalDigest(body.requiredRoles)===canonicalDigest((graph as {requiredRoles?:unknown}).requiredRoles),"web2_record_signing_denied");
          const plan=web2.admissions.find((a):a is Web2InstallPlanSigningAdmission=>
            a.purpose==="install-plan" && a.generation===admission.generation);
          const policyFile=plan?.registeredPlan?.bindingPolicyFile;
          let policy: Web2RuntimeBindingPolicy | undefined;
          if(policyFile){
            policy=verifyRecord(await readPrivateJSON<SignedRecord<Web2RuntimeBindingPolicy>>(policyFile,16*1024**2),input.trust);
            assert(policy.schema==="pirate.web2-runtime-binding-policy/1" && policy.generation===admission.generation &&
              policy.installationId===input.installationId,"web2_record_signing_denied");
            requireMaintenanceGraph(policy,body.graph as NativeGraph);
            await verifyLiveSigningPolicy(policy,input.trust);
            requireLiveGraph(policy,body.graph as NativeGraph);
          }else{
            assert(!Object.hasOwn(graph!,"maintenancePredecessorConfiguration"),"web2_maintenance_policy_required");
            assert(!speechRaiseKeys.some(key=>Object.hasOwn(graph!,key)),"web2_speech_units_policy_required");
            validateMaintenanceGraph(body.graph as NativeGraph);
            assertNoDirectLiveGraphBindings(body.graph as NativeGraph);
          }
          const {requireWeb2CollectorGraph}=await import("./web2-runtime-binding.ts");
          requireWeb2CollectorGraph(policy,body.graph as NativeGraph,plan,bootstrap);
        } else {
          const plan=web2.admissions.find((a):a is Web2InstallPlanSigningAdmission=>
            a.purpose==="install-plan" && a.generation===admission.generation);
          const policyFile=plan?.registeredPlan?.bindingPolicyFile;
          let approvedServiceCredentialSha256: string | undefined;
          if(policyFile){
            const policy=verifyRecord(await readPrivateJSON<SignedRecord<Web2RuntimeBindingPolicy>>(policyFile,16*1024**2),input.trust);
            assert(policy.schema==="pirate.web2-runtime-binding-policy/1" && policy.generation===admission.generation &&
              policy.installationId===input.installationId,"web2_record_signing_denied");
            const credBindings=(policy.graph.applicationBindings??[]).filter((b):b is {name:string;text:string}=>
              b.name==="SERVICE_CREDENTIAL_SHA256" && "text" in b && typeof b.text==="string");
            assert(credBindings.length<=1,"web2_record_signing_denied");
            if(credBindings.length===1){
              const value=credBindings[0]!.text;
              assert(/^0x[0-9a-f]{64}$/.test(value) && !/^0x0+$/.test(value),"web2_record_signing_denied");
              approvedServiceCredentialSha256=value;
            }
          }
          exactKeys(body,[
            "schema","artifactDigest","sourceDigest","graph",
            ...(Object.hasOwn(body,"publishingAttachmentDigest")?["publishingAttachmentDigest"]:[]),
            ...(approvedServiceCredentialSha256!==undefined?["serviceCredentialSha256"]:[]),
          ]);
          if(approvedServiceCredentialSha256!==undefined){
            assert(
              typeof body.serviceCredentialSha256==="string" &&
                /^0x[0-9a-f]{64}$/.test(body.serviceCredentialSha256) &&
                !/^0x0+$/.test(body.serviceCredentialSha256) &&
                body.serviceCredentialSha256===approvedServiceCredentialSha256,
              "web2_record_signing_denied",
            );
          }
          exactKeys(graph!,["installationId","durableScope","directoryRuntimeBinding"]);
          assert(body.artifactDigest===bootstrap.artifactDigest && body.sourceDigest===bootstrap.sourceDigest,"web2_record_signing_denied");
        }
      } else {
        assert(generated && body.installationId===input.installationId,"web2_record_signing_denied");
        if(envelope.purpose==="host-admission") {
          assert(admission.purpose==="host-admission" && body.schema==="pirate.linux-web2-host-admission/1","web2_record_signing_denied");
          exactKeys(body,["schema","installationId","directoryInstallationId","communityId","generation","issuedAt","expiresAt","hostFingerprint","releaseArtifactDigest","targetDigest","draftDigest","revokedPlanIds"]);
          assert(body.hostFingerprint===admission.hostFingerprint && body.releaseArtifactDigest===admission.releaseArtifactDigest &&
            body.targetDigest===admission.targetDigest,"web2_record_signing_denied");
        } else if(envelope.purpose==="install-plan") {
          assert(admission.purpose==="install-plan" && body.schema==="pirate.linux-web2-install-plan/1","web2_record_signing_denied");
          exactKeys(body,["schema","planId","installationId","durableScope","generation","draft","releaseArtifactDigest","releaseSourceDigest","targetDigest","hostFingerprint","enrollment","registrationAuthority",...(Object.hasOwn(body,"publishingAttachmentDigest")?["publishingAttachmentDigest"]:[])]);
          assert(body.durableScope===admission.durableScope && body.hostFingerprint===admission.hostFingerprint &&
            body.releaseArtifactDigest===admission.releaseArtifactDigest && body.releaseSourceDigest===admission.releaseSourceDigest &&
            body.targetDigest===admission.targetDigest,"web2_record_signing_denied");
          await verifyWeb2PlanForSigning(body,admission,input.trust,web2.directory);
        } else if(envelope.purpose==="publishing-activation") {
          if(admission.purpose!=="publishing-activation")assert.fail("web2_record_signing_denied");
          assert(body.schema==="pirate.web2-publishing-activation/1","web2_record_signing_denied");
          exactKeys(body,["schema","installationId","generation","planId","draftDigest","attachmentDigest","attachment",
            ...(Object.hasOwn(body,"managedProfileHash")?["managedProfileHash"]:[]),
            ...(Object.hasOwn(body,"managedProfileGeneration")?["managedProfileGeneration"]:[])]);
          const planRecord=await readPrivateJSON<SignedRecord<any>>(admission.installPlanFile,16*1024**2),
            plan=verifyRecord(planRecord,input.trust);
          web2PublishingActivationBody(body as Parameters<typeof web2PublishingActivationBody>[0],plan);
        } else {
          if(envelope.purpose!=="private-practice-activation" || admission.purpose!=="private-practice-activation")assert.fail("web2_record_signing_denied");
          assert(body.schema==="pirate.web2-private-practice-activation/1","web2_record_signing_denied");
          const planRecord=await readPrivateJSON<SignedRecord<any>>(admission.installPlanFile,16*1024**2),
            plan=verifyRecord(planRecord,input.trust);
          let expectedTemplate:Web2RuntimeBindingPolicy["privatePracticeTemplate"];
          if(admission.bindingPolicyFile){
            const policyRecord=await readPrivateJSON<SignedRecord<Web2RuntimeBindingPolicy>>(admission.bindingPolicyFile,16*1024**2),
              policy=verifyRecord(policyRecord,input.trust);
            assert(policy.schema==="pirate.web2-runtime-binding-policy/1"&&policy.installationId===input.installationId&&policy.privatePracticeTemplate,"web2_record_signing_denied");
            expectedTemplate=policy.privatePracticeTemplate;
          }
          web2PrivatePracticeActivationBody(body,plan,expectedTemplate);
        }
      }
      proceed();const file=await privateFile(input.signingKeyFile,8192);const bytes=await file.readFile();await file.close();
      let signed:unknown;
      try {
        await web2.beforeSign?.(admission.generation,body);
        proceed();signed=signRecord(body,input.trust,bytes);
      } finally {bytes.fill(0);}
      const retained=await retainCanonical(web2.directory,"signed",signed,proceed);
      value={schema:"pirate.web2-signed-envelope/1",purpose:envelope.purpose,generation:envelope.generation,
        candidateDigest:envelope.candidateDigest,recordDigest:retained.digest,recordByteLength:retained.byteLength};
    }
    return value;
  }
  await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(input.socket,resolve);});
  await chmod(input.socket,0o600);const identity=await lstat(input.socket);
  async function endsWithin(work:Promise<void>,ms:number) {
    let timer:unknown;
    const late=new Promise<false>(resolve=>{timer=(input.clock?.setTimeout??((cb:()=>void,n:number)=>setTimeout(cb,n)))(()=>resolve(false),ms);});
    try{return await Promise.race([work.then(()=>true as const),late]);}
    finally{(input.clock?.clearTimeout??((handle:unknown)=>clearTimeout(handle as ReturnType<typeof setTimeout>)))(timer);}
  }
  let serverClosed:Promise<void>|undefined;
  /** Resolves only when no request is running. A caller may release custody
   * then, and must keep it if this fails. */
  return {async close(){
    closing=true;
    serverClosed??=new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
    for(const socket of arriving)socket.destroy(new Error("key_agent_stopped"));
    const ended=Promise.all([...requests,serverClosed]).then(()=>{});ended.catch(()=>{});
    if(!await endsWithin(ended,MANAGED_KEY_AGENT_STOP_MS.finish)) {
      stop.abort(new Error("key_agent_stopped"));
      for(const socket of connections)socket.destroy();
      if(!await endsWithin(ended,MANAGED_KEY_AGENT_STOP_MS.abort)) {
        key.fill(0);throw new Error("key_agent_stop_incomplete");
      }
    }
    key.fill(0);
    try {const actual=await lstat(input.socket);assert(actual.dev===identity.dev && actual.ino===identity.ino,"key_socket_custody_changed");}
    catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
    // Socket retention and operation custody remain for the independent owner.
  }};
}
