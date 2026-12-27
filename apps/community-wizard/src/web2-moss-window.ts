// Adapted protocol invariants from the qualified HTTPS-window/late-callback
// recovery described in docs/self-hosting/web2-operator-signing.md. No runtime
// dependency on old probes, consent policy, login or public operator APIs.
import {hashJson,canonical,insist,object,exact} from "../../../packages/community/common.ts";
import {SUPPORTED_SIGNING_PURPOSES,type SigningPurpose} from "../../../packages/community-setup/operator-signing-preflight.ts";
import {decodeFunctionData,toFunctionSelector,zeroAddress,zeroHash,type Abi,type Address,type Hex,type TypedDataDefinition} from "viem";
import {directoryV3Abi} from "../../../packages/community/generated/directory-v3.ts";
import {danceVerdictsAbi} from "../../../packages/dance-chain/v2/abi.ts";
import {danceCommand,type DancePayload} from "../../../packages/dance-chain/v2/wire.ts";
import type {Web2ActivationBatchData,Web2Wallet} from "../../../deploy/linux/web2-operator-inputs.ts";
export {SUPPORTED_SIGNING_PURPOSES,type SigningPurpose};
export const MOSS_WINDOW_PROTOCOL="pirate.web2-moss-window/1";
export interface MossWindowRequest {
  protocol:typeof MOSS_WINDOW_PROTOCOL;kind:"request";channel:Hex;requestDigest:Hex;
  purpose:SigningPurpose;expectedController:Address|null;network:"testnet";data:unknown;
}
export type MossWindowResponse={protocol:typeof MOSS_WINDOW_PROTOCOL;kind:"response";channel:Hex;requestDigest:Hex;purpose:SigningPurpose;network:"testnet"} &
  ({status:"connected";address:Address}|{status:"signed";address:Address;signature:Hex}|{status:"executed";address:Address;transactionHash:Hex}|{status:"cancelled"}|{status:"error";code:string});
const hex32=(v:unknown):v is Hex=>typeof v==="string"&&/^0x[0-9a-f]{64}(?![\s\S])/.test(v);
const nonZeroHex32=(v:unknown):v is Hex=>hex32(v)&&v!==zeroHash;
const account=(v:unknown):v is Address=>typeof v==="string"&&/^0x[0-9a-f]{40}(?![\s\S])/.test(v)&&!/^0x0+$/.test(v);
export const MAX_SAFE_SECONDS=9_007_199_254_740n;
export const CONFIGURE_HOSTED_COMMUNITY_SELECTOR=toFunctionSelector(
  "configureHostedCommunity(bytes32,uint64,(address,address,address,address,bytes32,string),bytes32)",
).toLowerCase() as Hex;
export const DANCE_CONFIGURE_OWNER_SELECTOR=toFunctionSelector(
  "configureOwner(bytes32,bytes32,(uint64,uint64,address,address,address,address,uint64,uint64))",
).toLowerCase() as Hex;
export const signingWire=(value:unknown):unknown=>JSON.parse(JSON.stringify(value,(_k,v)=>typeof v==="bigint"?String(v):v));
export function loopbackSigningOpener(value:string) {
  const url=new URL(value);
  insist(url.origin===value&&url.protocol==="http:"&&url.hostname==="127.0.0.1"&&/^[1-9][0-9]{0,4}$/.test(url.port)&&Number(url.port)<=65535,"web2_wallet_opener_invalid");
  return url.origin;
}
export function mossSigningOrigin(value:string) {
  const url=new URL(value);
  insist(url.origin===value&&url.protocol==="https:"&&!url.username&&!url.password,"web2_wallet_signing_origin_invalid");
  return url.origin;
}
const enrollmentFields="enrollmentId:bytes32,inviteId:bytes32,allowanceId:bytes32,communityKey:bytes32,installationId:bytes32,controller:address,publisher:address,origin:string,configurationUri:string,registrationCommitment:bytes32,policyHash:bytes32,noticeSha256:bytes32,expiresAt:uint64";
const ownerFields="schema:string,communityId:bytes32,ownerWallet:address,policyVersion:string,policySha256:bytes32,validFrom:uint64,expiresAt:uint64";
const installationFields="enrollmentId:bytes32,communityId:bytes32,installationId:bytes32,generation:uint64,planId:string,durableScope:bytes32,releaseArtifactDigest:bytes32,releaseSourceDigest:bytes32,targetDigest:bytes32,hostFingerprint:string";
export function mossSigningPurpose(data:unknown,expected:Address):Exclude<SigningPurpose,"connect"|"community-activation"> {
  const d=object(data);exact(d,["domain","primaryType","types","message"]);
  const domain=object(d.domain),types=object(d.types),message=object(d.message);
  exact(domain,["name","version","chainId","verifyingContract"]);
  insist(domain.chainId===6343&&account(domain.verifyingContract),"web2_wallet_request_invalid");
  // The installation window also handles a new observation of the same
  // installation. Its typed data has a separate domain and exact field order.
  if (d.primaryType === "PrimaryRecheck") {
    const fields = ["origin:string", "communityId:bytes32", "installationId:bytes32", "enrollmentId:bytes32",
      "hostFingerprint:bytes32", "previousSequence:uint64", "nonce:bytes32", "validUntil:uint64"]
      .map(field => { const [name, type] = field.split(":"); return { name, type }; });
    exact(types, ["PrimaryRecheck"]);
    exact(message, fields.map(field => field.name!));
    const positive = (v: unknown) => typeof v === "string" && /^[1-9][0-9]{0,15}$/.test(v) && Number.isSafeInteger(Number(v));
    const labels = typeof message.origin === "string" && message.origin.startsWith("https://")
      ? message.origin.slice(8).split(".") : [];
    insist(domain.name === "Pirate Handshake Primary" && domain.version === "1" &&
      canonical(types.PrimaryRecheck) === canonical(fields) &&
      labels.length === 2 && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
      labels[1] !== "localhost" && /[a-z]/.test(labels[1]!) &&
      typeof message.origin === "string" && new URL(message.origin).origin === message.origin &&
      [message.communityId, message.installationId, message.enrollmentId, message.hostFingerprint, message.nonce].every(nonZeroHex32) &&
      positive(message.previousSequence) && positive(message.validUntil), "web2_wallet_request_invalid");
    return "installation-plan";
  }
  const enrollment=d.primaryType==="HostedEnrollment",installation=d.primaryType==="InstallationPlan",owner=d.primaryType==="OwnerPublishingAuthorization";
  insist((enrollment&&domain.name==="Pirate Hosted Enrollment"&&domain.version==="1") ||
    (installation&&domain.name==="Pirate Web2 Installation Plan"&&domain.version==="1") ||
    (owner&&domain.name==="Pirate Owner Publishing Authorization"&&domain.version==="2"),"web2_wallet_signing_purpose_invalid");
  exact(types,[String(d.primaryType)]);
  const fields=(enrollment?enrollmentFields:installation?installationFields:ownerFields).split(",").map(field=>{const [name,type]=field.split(":");return {name,type};});
  insist(canonical(types[String(d.primaryType)])===canonical(fields),"web2_wallet_request_invalid");
  exact(message,fields.map(f=>f.name!));
  insist(enrollment ? message.controller===expected : installation ? true : message.schema==="pirate.owner-publishing-authorization/2","web2_wallet_request_invalid");
  return enrollment ? "enrollment" : installation ? "installation-plan" : "owner-authorization";
}
/** Strictly validates the exact two-call atomic MegaETH 6343 activation batch:
 * call 0 = CommunityDirectoryV3.configureHostedCommunity (rev 1 -> 2),
 * call 1 = DanceVerdictsV2.configureOwner (rev 2, epoch 0 -> 1, controller as owner).
 * Refuses any other selector, extra calls, non-zero value, or mismatched parameters. */
export function checkedCommunityActivationBatch(
  data:unknown,
  expectedController:Address,
):Web2ActivationBatchData {
  insist(account(expectedController),"web2_wallet_request_invalid");
  const d=object(data);
  exact(d,["schema","chainId","communityId","calls"]);
  insist(
    d.schema==="pirate.web2-community-activation-batch/1"&&
      d.chainId===6343&&
      nonZeroHex32(d.communityId)&&
      Array.isArray(d.calls)&&
      d.calls.length===2,
    "web2_wallet_request_invalid",
  );
  const checkedCalls=d.calls.map((entry)=>{
    const c=object(entry);
    exact(c,["address","data","value"]);
    insist(
      account(c.address)&&
        c.value==="0"&&
        typeof c.data==="string"&&
        /^0x(?:[0-9a-f]{2}){5,}(?![\s\S])/.test(c.data),
      "web2_wallet_request_invalid",
    );
    return {address:c.address,data:c.data as Hex,value:"0" as const};
  });
  const [call0,call1]=checkedCalls as [
    {address:Address;data:Hex;value:"0"},
    {address:Address;data:Hex;value:"0"},
  ];
  insist(
    call0.address!==call1.address&&
      call0.data.slice(0,10)===CONFIGURE_HOSTED_COMMUNITY_SELECTOR&&
      call1.data.slice(0,10)===DANCE_CONFIGURE_OWNER_SELECTOR,
    "web2_wallet_activation_selector_invalid",
  );
  let decoded0:{functionName:string;args?:readonly unknown[]};
  let decoded1:{functionName:string;args?:readonly unknown[]};
  try {
    decoded0=decodeFunctionData({abi:directoryV3Abi as unknown as Abi,data:call0.data});
    decoded1=decodeFunctionData({abi:danceVerdictsAbi as unknown as Abi,data:call1.data});
  } catch {
    insist(false,"web2_wallet_request_invalid");
  }
  insist(
    decoded0.functionName==="configureHostedCommunity"&&
      Array.isArray(decoded0.args)&&
      decoded0.args.length===4&&
      decoded1.functionName==="configureOwner"&&
      Array.isArray(decoded1.args)&&
      decoded1.args.length===3,
    "web2_wallet_activation_selector_invalid",
  );
  const [dirCommunityId,expectedRevision,dirConfig,originSha256]=decoded0.args as [
    Hex,
    bigint,
    {
      controller:Address;
      publisher:Address;
      operatorPayments:Address;
      learningRecords:Address;
      sha256Digest:Hex;
      uri:string;
    },
    Hex,
  ];
  insist(
    dirCommunityId.toLowerCase()===d.communityId&&
      expectedRevision===1n&&
      dirConfig.controller.toLowerCase()===expectedController&&
      dirConfig.publisher.toLowerCase()!==zeroAddress&&
      dirConfig.learningRecords.toLowerCase()!==zeroAddress&&
      dirConfig.sha256Digest.toLowerCase()!==zeroHash&&
      typeof dirConfig.uri==="string"&&
      dirConfig.uri.startsWith("ipfs://")&&
      originSha256.toLowerCase()!==zeroHash,
    "web2_wallet_request_invalid",
  );
  const [commandId,commandHash,ownerPayload]=decoded1.args as [
    Hex,
    Hex,
    DancePayload<"configureOwner">,
  ];
  insist(
    commandId.toLowerCase()!==zeroHash&&
      commandHash.toLowerCase()!==zeroHash&&
      ownerPayload.expectedOwnerEpoch===0n&&
      ownerPayload.expectedConfigurationRevision===2n&&
      ownerPayload.expectedController.toLowerCase()===expectedController&&
      ownerPayload.expectedPublisher.toLowerCase()===dirConfig.publisher.toLowerCase()&&
      ownerPayload.expectedLearningRecords.toLowerCase()===dirConfig.learningRecords.toLowerCase()&&
      ownerPayload.ownerWallet.toLowerCase()===expectedController&&
      ownerPayload.validFromSeconds>0n&&
      ownerPayload.expiresAtSeconds>ownerPayload.validFromSeconds&&
      ownerPayload.expiresAtSeconds<=MAX_SAFE_SECONDS,
    "web2_wallet_request_invalid",
  );
  const recomputed=danceCommand(
    {chainId:6343n,verifier:call1.address,communityId:d.communityId},
    "configureOwner",
    expectedController,
    commandId,
    ownerPayload,
  );
  insist(
    recomputed.hash.toLowerCase()===commandHash.toLowerCase()&&
      recomputed.data.toLowerCase()===call1.data.toLowerCase(),
    "web2_wallet_request_invalid",
  );
  return {
    schema:"pirate.web2-community-activation-batch/1",
    chainId:6343,
    communityId:d.communityId,
    calls:[call0,call1],
  };
}
export function checkedMossWindowRequest(value:unknown,openerOrigin:string,signingOrigin:string):MossWindowRequest {
  const r=object(value);exact(r,["protocol","kind","channel","requestDigest","purpose","expectedController","network","data"]);
  insist(r.protocol===MOSS_WINDOW_PROTOCOL&&r.kind==="request"&&hex32(r.channel)&&hex32(r.requestDigest)&&r.network==="testnet","web2_wallet_request_invalid");
  insist(JSON.stringify(signingWire(r)).length<=196608,"web2_wallet_request_invalid");
  if(r.purpose==="connect") {
    // Data asks MOSS to sign out first. An older helper refuses it and still connects without it.
    if(r.data!==null){const d=object(r.data);exact(d,["disconnect"]);insist(d.disconnect===true,"web2_wallet_request_invalid");}
    insist(r.expectedController===null&&r.requestDigest===hashJson({purpose:"connect",network:"testnet",channel:r.channel,openerOrigin,signingOrigin,...(r.data===null?{}:{disconnect:true})}),"web2_wallet_request_invalid");
  } else if(r.purpose==="community-activation") {
    insist(
      account(r.expectedController)&&
        hashJson(signingWire(r.data))===r.requestDigest,
      "web2_wallet_request_invalid",
    );
    checkedCommunityActivationBatch(r.data,r.expectedController);
  } else {
    insist(account(r.expectedController)&&mossSigningPurpose(r.data,r.expectedController)===r.purpose&&hashJson(signingWire(r.data))===r.requestDigest,"web2_wallet_request_invalid");
  }
  return structuredClone(r) as unknown as MossWindowRequest;
}
/** Each call opens its owned top-level window synchronously, before any await.
 * Config comes exclusively from the authenticated host/setup snapshot. */
export function createWeb2MossWindow(config: {
  signingOrigin: string;
  timeoutMs?: number;
  publishing?: { beforeNavigation(): Promise<void>; checkCurrent(): void };
}):Web2Wallet {
  // Keep this local. An extra module export changes the pinned publishing
  // Worker that imports loopbackSigningOpener. Match moss-signing-window.ts.
  const MOSS_WINDOW_TIMEOUT_MS = 30 * 60_000;
  const signingOrigin=mossSigningOrigin(config.signingOrigin),openerOrigin=loopbackSigningOpener(window.location.origin),timeout=config.timeoutMs??MOSS_WINDOW_TIMEOUT_MS;
  insist(Number.isInteger(timeout)&&timeout>=100&&timeout<=MOSS_WINDOW_TIMEOUT_MS,"web2_wallet_timeout_invalid");
  function request(
    input:
      | {kind:"typed";data:TypedDataDefinition;expectedController:Address;requestDigest:Hex}
      | {kind:"activation-batch";data:Web2ActivationBatchData;expectedController:Address;requestDigest:Hex}
      | null,
  ):Promise<MossWindowResponse> {
    const channel=("0x"+Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,"0")).join("")) as Hex;
    const purpose:SigningPurpose=!input
      ? "connect"
      : input.kind==="activation-batch"
        ? "community-activation"
        : mossSigningPurpose(signingWire(input.data),input.expectedController);
    const prepared=checkedMossWindowRequest({protocol:MOSS_WINDOW_PROTOCOL,kind:"request",channel,purpose,network:"testnet",expectedController:input?.expectedController??null,
      data:input?signingWire(input.data):null,requestDigest:input?.requestDigest??hashJson({purpose:"connect",network:"testnet",channel,openerOrigin,signingOrigin})},openerOrigin,signingOrigin);
    let popup:Window|null=null,settled=false,sent=false,finish!:(value:MossWindowResponse)=>void;
    const base={protocol:MOSS_WINDOW_PROTOCOL as typeof MOSS_WINDOW_PROTOCOL,kind:"response" as const,channel,purpose,network:"testnet" as const,requestDigest:prepared.requestDigest};
    const review = config.publishing;
    insist(!review || purpose === "owner-authorization", "web2_wallet_request_invalid");
    let rejectReview!: (error: unknown) => void;
    const result = new Promise<MossWindowResponse>((resolve, reject) => {
      const dispose = () => {
        if (settled) return false;
        settled = true;
        window.removeEventListener("message", receive);
        window.removeEventListener("pagehide", cancelled);
        clearTimeout(deadline);
        clearInterval(closed);
        popup?.close();
        return true;
      };
      finish = value => { if (dispose()) resolve(value); };
      // Keep the original HTTP error so an ended pairing takes priority.
      rejectReview = error => { if (dispose()) reject(error); };
    });
    function cancelled() { finish({ ...base, status: "cancelled" }); }
    function current() {
      if (settled) return false;
      try { review?.checkCurrent(); }
      catch (error) { rejectReview(error); return false; }
      if (popup?.closed) { cancelled(); return false; }
      return true;
    }
    const fail=(code:string)=>finish({...base,status:"error",code});
    function receive(event:MessageEvent) {
      if(event.source!==popup||event.origin!==signingOrigin||!current())return;
      const v=event.data;
      if(v?.protocol!==MOSS_WINDOW_PROTOCOL)return;
      if(v.kind==="ready") {if(!sent){sent=true;popup!.postMessage(prepared,signingOrigin);}return;}
      if(!sent||v.kind!=="response"||v.channel!==channel)return; // old/late channels cannot complete a new call
      if(v.requestDigest!==prepared.requestDigest||v.purpose!==purpose||v.network!=="testnet")return fail("web2_wallet_window_protocol_changed");
      if(v.status==="cancelled")return finish({...base,status:"cancelled"});
      if(v.status==="error")return fail(typeof v.code==="string"&&/^web2_wallet_[a-z_]{1,80}$/.test(v.code)?v.code:"web2_wallet_unavailable");
      if(purpose==="connect"&&v.status==="connected"&&account(v.address))return finish({...base,status:"connected",address:v.address});
      if(purpose==="community-activation"&&v.status==="executed"&&v.address===prepared.expectedController&&account(v.address)&&nonZeroHex32(v.transactionHash))
        return finish({...base,status:"executed",address:v.address,transactionHash:v.transactionHash});
      if(purpose!=="connect"&&purpose!=="community-activation"&&v.status==="signed"&&v.address===prepared.expectedController&&account(v.address)&&typeof v.signature==="string"&&/^0x(?:[a-fA-F0-9]{2}){1,16384}(?![\s\S])/.test(v.signature))
        return finish({...base,status:"signed",address:v.address,signature:v.signature});
      fail("web2_wallet_window_protocol_changed");
    }
    const url = signingOrigin + "/operator-signing?openerOrigin=" + encodeURIComponent(openerOrigin);
    const deadline = setTimeout(() => fail("web2_wallet_window_timeout"), timeout);
    const closed = setInterval(current, 100);
    window.addEventListener("pagehide", cancelled);
    try {
      popup = window.open(review ? "about:blank" : url, "_blank", "popup,width=520,height=760");
      if (!popup) fail("web2_wallet_popup_blocked_retry");
      else if (!review) window.addEventListener("message", receive);
      else {
        // Keep user activation on the click, but expose no request or signing
        // URL until the paired read authenticates the displayed preparation.
        const reserved = popup, original = reserved.document;
        void review.beforeNavigation().then(() => {
          if (!current()) return;
          if (reserved.document !== original || reserved.opener !== window || reserved.location.href !== "about:blank")
            return cancelled();
          window.addEventListener("message", receive);
          reserved.location.replace(url);
        }).catch(rejectReview);
      }
    } catch { fail("web2_wallet_popup_blocked_retry"); }
    return result;
  }
  return {
    connect(){return request(null).then(r=>{if(r.status!=="connected")throw Error(r.status==="cancelled"?"web2_wallet_window_cancelled":r.status==="error"?r.code:"web2_wallet_window_protocol_changed");return {address:r.address,network:"testnet"};});},
    signTypedData(input){
      try{return request({kind:"typed",...structuredClone(input)}).then(r=>r.status==="signed"?{status:"success" as const,signature:r.signature}:r.status==="cancelled"?{status:"cancelled" as const}:{status:"error" as const,code:r.status==="error"?r.code:"web2_wallet_window_protocol_changed"});}
      catch {return Promise.resolve({status:"error",code:"web2_wallet_request_invalid"});}
    },
    sendActivationBatch(input){
      try{return request({kind:"activation-batch",...structuredClone(input)}).then(r=>r.status==="executed"?{status:"success" as const,transactionHash:r.transactionHash}:r.status==="cancelled"?{status:"cancelled" as const}:{status:"error" as const,code:r.status==="error"?r.code:"web2_wallet_window_protocol_changed"});}
      catch {return Promise.resolve({status:"error",code:"web2_wallet_request_invalid"});}
    },
  };
}
