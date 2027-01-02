import {createWeb2Wallet} from "./web2-wallet.ts";
import { checkedSigningRequest } from "./web2-primary-signing.ts";
import {MOSS_WINDOW_PROTOCOL,loopbackSigningOpener,mossSigningOrigin,type MossWindowRequest,type MossWindowResponse} from "./web2-moss-window.ts";
import type {SiteLoginRequestData} from "./web2-site-login.ts";
import type {Web2ActivationBatchData} from "../../../deploy/linux/web2-operator-inputs.ts";
const status=document.querySelector<HTMLElement>("#status")!,cancel=document.querySelector<HTMLButtonElement>("#cancel")!;
let openerOrigin:string,signingOrigin:string,opener:Window|null,request:MossWindowRequest|null=null,finished=false;
function unavailable(){finished=true;status.textContent="This signing window is unavailable. Return to the original paired Wizard and retry.";cancel.disabled=true;}
try {
  const url=new URL(window.location.href);
  if(window.top!==window.self||url.hash||[...url.searchParams.keys()].join(",")!=="openerOrigin")throw Error("invalid window");
  openerOrigin=loopbackSigningOpener(url.searchParams.get("openerOrigin")!);signingOrigin=mossSigningOrigin(url.origin);opener=window.opener;
  if(!opener||opener.closed)throw Error("missing opener");
  const reply=(result:({status:"connected";address:`0x${string}`}|{status:"signed";address:`0x${string}`;signature:`0x${string}`;issuedAt?:number;expiresAt?:number}|{status:"executed";address:`0x${string}`;transactionHash:`0x${string}`}|{status:"cancelled"}|{status:"error";code:string}))=>{
    if(finished||!request)return;finished=true;cancel.disabled=true;
    const response:MossWindowResponse={protocol:MOSS_WINDOW_PROTOCOL,kind:"response",channel:request.channel,requestDigest:request.requestDigest,purpose:request.purpose,network:"testnet",...result};
    opener!.postMessage(response,openerOrigin);
    status.textContent=request.purpose==="site-login"?"Result returned to the local installer. You may close this window.":"Result returned to the paired Wizard. You may close this window.";
  };
  // Bound only the initial opener handshake; once the request arrives, wait for the operator decision or window close.
  const SIGNING_REQUEST_TIMEOUT_MS = 10_000;
  const requestTimer=setTimeout(()=>{if(!request)unavailable();},SIGNING_REQUEST_TIMEOUT_MS);
  // The initiating Wizard action already opened this owned HTTPS window.
  // Start the normal native MOSS flow once its exact bound request arrives;
  // no intermediate Pirate consent or synthetic user-activation step.
  const run=async(captured:MossWindowRequest)=>{
    const wallet=createWeb2Wallet();
    try {
      if(captured.purpose==="connect") {
        const before=captured.data===null?await wallet.connect():await wallet.connectAnother!();
        if(finished)return;
        const after=await wallet.connect();
        if(before.address!==after.address||before.network!=="testnet"||after.network!=="testnet")throw Error("web2_wallet_account_changed");
        reply({status:"connected",address:after.address});
      } else if(captured.purpose==="community-activation") {
        const result=await wallet.sendActivationBatch!({
          expectedController:captured.expectedController!,
          requestDigest:captured.requestDigest,
          data:captured.data as Web2ActivationBatchData,
        });
        if(result.status==="success")reply({status:"executed",transactionHash:result.transactionHash,address:captured.expectedController!});
        else reply(result);
      } else if(captured.purpose==="site-login") {
        const result=await wallet.signSiteLogin({
          channel:captured.channel,
          openerOrigin,
          signingOrigin,
          expectedController:captured.expectedController,
          requestDigest:captured.requestDigest,
          data:captured.data as SiteLoginRequestData,
        });
        if(result.status==="success") {
          reply({
            status:"signed",
            address:result.address,
            signature:result.signature,
            issuedAt:result.issuedAt,
            expiresAt:result.expiresAt,
          });
        } else reply(result);
      } else {
        const result=await wallet.signTypedData({expectedController:captured.expectedController!,requestDigest:captured.requestDigest,data:captured.data as Parameters<typeof wallet.signTypedData>[0]["data"]});
        if(result.status==="success")reply({status:"signed",signature:result.signature,address:captured.expectedController!});
        else reply(result);
      }
    } catch(error){reply({status:"error",code:error instanceof Error&&/^web2_wallet_[a-z_]{1,80}$/.test(error.message)?error.message:"web2_wallet_unavailable"});}
    finally{clearTimeout(requestTimer);}
  };
  window.addEventListener("message",event=>{
    if(finished||request||event.source!==opener||event.origin!==openerOrigin)return;
    try {
      request=checkedSigningRequest(event.data,openerOrigin,signingOrigin);
      clearTimeout(requestTimer);
      if(request.purpose==="site-login") {
        const site=request.data as SiteLoginRequestData;
        status.textContent=site.action==="logout"?`Confirm sign-out for ${site.origin} in MOSS…`:`Confirm sign-in for ${site.origin} in MOSS…`;
      } else {
        status.textContent=request.purpose==="connect"?"Opening MOSS…":"Confirm in MOSS…";
      }
      cancel.disabled=false;
      void run(structuredClone(request));
    } catch {unavailable();}
  });
  cancel.onclick=()=>{clearTimeout(requestTimer);reply({status:"cancelled"});};
  opener.postMessage({protocol:MOSS_WINDOW_PROTOCOL,kind:"ready"},openerOrigin);
} catch {unavailable();}
