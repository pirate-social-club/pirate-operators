import {web2RequestTimeoutMs} from "../../packages/community-setup/web2-request-timeout.ts";
import assert from "node:assert/strict";
import {createServer,request as httpRequest,type IncomingMessage,type Server,type ServerResponse} from "node:http";
import {randomBytes,timingSafeEqual} from "node:crypto";
import type {createLocalTargetImplementation,LocalTargetInputs,LocalTargetCreateInputs,LocalTargetFullInputs} from "./local-target-services.ts";
import type {startManagedKeyAgent} from "./managed-key-channel.ts";
import {releaseClearedOperation,type readWholeClearance} from "./independent-clearance.ts";
import {operatorRequestOrigin} from "./operator-forwarding.ts";
import {createJSON} from "./backend-state.ts";
import {
  createPairedOperatorSession,
  defaultPairedOperatorClock,
  type PairedOperatorClock,
} from "./paired-operator-session.ts";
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
export interface PairedOperatorRuntime {
  server:Server;listen(port:number):Promise<void>;close():Promise<void>;
}
export interface PairedOperatorInputs {
  installationId:string;frontPort:number;innerPort:number;pairingSecret:Uint8Array;pairingNonceDirectory:string;
  setup?:"linux"|"linux-web2"|"web2-upgrade"|"web2-names";
  /** True only if this service compared the HOME it received with its signed target and they matched. */
  serviceHomeMatched?:boolean;
  clock?:PairedOperatorClock;
  /** Root's request for a fresh link (web2-owner-link.ts): the SHA-256 of its code. */
  ownerLink?():string;
  /** Setup is over: this service shows its first code nowhere, and only root gets a new one. */
  siteRuns?:boolean;
  assertHeld():Promise<void>;
  /** Run host recovery after the Wizard validates its state, before either listener opens. */
  beforeListen?():Promise<void>;
  createRuntime(authorization:{authorize(request:IncomingMessage,action:"read"|"write"):Promise<void>}):Promise<PairedOperatorRuntime>;
}
/** Startup can fail after the genuine runtime is listening. Its original
 * cleanup capability must survive a failed close; the caller retains custody. */
export class PairedOperatorStartupFailure extends AggregateError {
  readonly close:()=>Promise<void>;
  constructor(errors:unknown[],close:()=>Promise<void>){
    super(errors,"paired_runtime_cleanup_failed");this.close=close;
  }
}
/** These pages come before the Wizard, whose files need a session. So its dark
 * colours and sizes are repeated here, without a file to load. */
const PAGE_STYLE = "<style>" +
  ":root{color-scheme:dark}*{box-sizing:border-box}" +
  "body{margin:0;min-height:100dvh;display:flex;flex-direction:column;background:oklch(.145 0 0);color:oklch(.87 .004 250);font:16px/24px Inter,system-ui,sans-serif}" +
  "header{padding:22px 20px;border-bottom:1px solid oklch(.26 0 0);color:oklch(.65 .01 250);font-size:15px;line-height:20px;font-weight:500}" +
  "main{width:440px;max-width:100%;margin:auto;padding:20px;overflow-wrap:anywhere}" +
  "h1{margin:0 0 8px;font-size:32px;line-height:40px;letter-spacing:-.025em}p{margin:0 0 16px;color:oklch(.65 .01 250)}" +
  "form+p{margin-top:28px;font-size:14px;line-height:20px}code{color:oklch(.87 .004 250)}form{margin-top:28px}label{font-size:14px;line-height:20px;font-weight:500}" +
  "input{display:block;width:100%;height:48px;margin:8px 0 28px;padding:0 12px;border:1px solid oklch(.36 .004 250);border-radius:8px;background:none;color:inherit;font:inherit}" +
  "button,a{display:block;width:fit-content;margin-inline-start:auto;padding:12px 28px;border:0;border-radius:10px;background:oklch(.546 .245 262.881);color:#fff;font:600 16px/24px Inter,system-ui,sans-serif;text-decoration:none;cursor:pointer}" +
  ":focus-visible{outline:2px solid oklch(.7 .15 262.881);outline-offset:2px}</style>";
const pageHtml = (title: string, rest: string, alert = true) =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>${PAGE_STYLE}<header>Community setup</header><main${alert ? ' role="alert"' : ""}><h1>${title}</h1>${rest}</main>`;
const RETURNING_HTML =
  "<p>If you used this page before, your setup is saved. The setup service restarted or your session ended, so you need a new code. Ask the administrator of this server for it.</p>";
const PAIRING_REQUIRED_HTML =
  pageHtml("Pairing code required", '<p>Already connected in another browser? Continue there. Only one browser can be connected at a time, and a private window counts as another one.</p><p>Your community keeps running.</p>' + RETURNING_HTML +
  '<p>If your first code expired before you connected, reopen the private setup file and use the last code. If you started setup in a terminal, type <code>pair</code> there to get a new code. Once the site runs, the administrator runs <code>sudo community-open</code> on the server to get a new link.</p><p><a href="/">Open pairing page</a></p>');
const PAIRING_FORM_HTML =
  '<form method="post" action="/pair"><label>Code <input name="code" type="password" autocomplete="off" required></label><button>Connect</button></form>';
const OPEN_PAIRING_PAGE = '<p><a href="/">Open pairing page</a></p>';
const FROM_SETUP = "If you started setup in a terminal, type <code>pair</code> there.</p>" + OPEN_PAIRING_PAGE;
const FROM_ROOT = "<p>The administrator runs <code>sudo community-open</code> on the server to get a new link.</p>" + OPEN_PAIRING_PAGE;
const refusedCodePages = (siteRuns: boolean) => ({
  wrong: pageHtml("That code didn’t work", "<p>Copy it again.</p>" + PAIRING_FORM_HTML),
  locked: pageHtml("Too many tries",
    siteRuns ? FROM_ROOT : "<p>A new code is in your private setup file in 30 minutes. " + FROM_SETUP),
  expired: pageHtml("Code expired",
    siteRuns ? FROM_ROOT : "<p>The latest code is in your private setup file. " + FROM_SETUP),
});
/** A link can carry the code after #. The code leaves the address first, so a
 * reload never sends a used or wrong one again. */
const PAIRING_LINK_SCRIPT =
  '<script>const code=location.hash.slice(1);if(/^[A-Za-z0-9_-]{43}$/.test(code)){history.replaceState(null,"","/");const form=document.forms[0];form.code.value=code;form.requestSubmit();}</script>';
const PAIRING_PAGE_HTML =
  pageHtml("Enter your setup code", "<p>It’s shown on your server.</p>" + PAIRING_FORM_HTML + RETURNING_HTML, false) + PAIRING_LINK_SCRIPT;
/** For a link that was clicked on another website, such as webmail. The refusal
 * protects the pairing attempts, so the owner has to enter the address. */
const FOREIGN_LINK_HTML =
  pageHtml("Paste the link into the address bar", '<p>This page does not open from a link on another website, such as webmail. Copy the link, open a new tab and paste it into the address bar. The link still works.</p>');
/** Only this proxy may set it. web2-provisioning-preflight.ts reads it. */
const SERVICE_HOME_HEADER = "x-pirate-service-home";

function isBrowserDocumentPairingDenial(
  req: IncomingMessage,
  origin: string,
  hostChecked: boolean,
): boolean {
  if (
    !hostChecked ||
    req.headers["sec-fetch-mode"] !== "navigate" ||
    req.headers["sec-fetch-dest"] !== "document" ||
    !(req.headers.accept ?? "").toLowerCase().includes("text/html")
  ) {
    return false;
  }
  let pathname: string;
  try {
    pathname = new URL(req.url ?? "/", origin).pathname;
  } catch {
    return false;
  }
  return (
    (req.method === "GET" && pathname === "/") ||
    (req.method === "POST" && pathname === "/pair" && req.headers.origin === origin)
  );
}

function writeOperatorDenied(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string,
  hostChecked: boolean,
  refusedHtml: string | null = null,
) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (isBrowserDocumentPairingDenial(req, origin, hostChecked)) {
    res
      .writeHead(403, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "same-origin",
      })
      .end(refusedHtml ?? PAIRING_REQUIRED_HTML);
    return;
  }
  res
    .writeHead(403, { "Content-Type": "application/json" })
    .end('{"error":"operator_authorization_required"}');
}

/** Shared transport only. Both explicit profile owners supply their genuine
 * runtime; the browser cannot replace the target, profile or authentication. */
export async function startPairedOperator(value:PairedOperatorInputs){
  const input={...value,pairingSecret:Buffer.from(value.pairingSecret)};
  assert(input.frontPort!==input.innerPort && input.pairingSecret.length===32);
  assert(input.setup===undefined || input.setup==="linux" || input.setup==="linux-web2" || input.setup==="web2-upgrade" || input.setup==="web2-names");
  const clock=input.clock??defaultPairedOperatorClock,refusedPages=refusedCodePages(input.siteRuns===true);
  let activeRuntime:PairedOperatorRuntime|undefined;
  let activeProxy:ReturnType<typeof createServer>|undefined;
  const sessionState=createPairedOperatorSession(input.pairingSecret,clock);
  input.pairingSecret.fill(0);
  const transient:Buffer[]=[input.pairingSecret];
  try {
  await input.assertHeld();
  const internal=randomBytes(32),pageOrigin="http://localhost:"+input.frontPort;
  transient.push(internal);
  const runtime=await input.createRuntime({async authorize(req:IncomingMessage){
      await input.assertHeld();
      const value=req.headers["x-pirate-private-forwarder"];assert(typeof value==="string" && /^[a-f0-9]{64}$/.test(value) &&
        timingSafeEqual(Buffer.from(value,"hex"),internal),"actual_paired_forwarder_required");
      assert(req.socket.remoteAddress==="127.0.0.1" || req.socket.remoteAddress==="::ffff:127.0.0.1");
    }});
  activeRuntime=runtime;
  if(input.beforeListen){
    await input.assertHeld();
    await input.beforeListen();
    await input.assertHeld();
  }
  await runtime.listen(input.innerPort);
  const proxy=createServer((req,res)=>{
    const origin=operatorRequestOrigin(req,input.frontPort);
    let hostChecked=false,wrongCode=false;void(async()=>{
    await input.assertHeld();
    assert(!sessionState.isClosed() && (req.socket.remoteAddress==="127.0.0.1" || req.socket.remoteAddress==="::ffff:127.0.0.1"));
    assert(origin);
    if(req.headers["sec-fetch-site"]==="cross-site" || req.headers["sec-fetch-site"]==="same-site"){
      assert(req.method==="GET" && isBrowserDocumentPairingDenial(req,origin,true));
      res.writeHead(403,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","Referrer-Policy":"same-origin"}).end(FOREIGN_LINK_HTML);return;
    }
    hostChecked=true;
    // Ordinary same-origin form navigation needs a non-opaque Origin. With
    // no-referrer Chrome sends Origin:null and the exact-origin guard refuses.
    // same-origin still withholds referrers from every cross-origin destination.
    res.setHeader("Cache-Control","no-store");res.setHeader("Referrer-Policy","same-origin");
    // Only says that root's request is there to read. Anybody on this server may
    // say so: without a new request from root, nothing changes.
    if(input.ownerLink && req.method==="POST" && req.url==="/owner-link"){
      req.resume();
      let answer:object|undefined;
      try{
        await input.assertHeld();
        // Nothing may wait between reading the request and taking it.
        const codeSha256=input.ownerLink();
        answer={codeSha256,localhost:true,...sessionState.acceptOwnerLink(codeSha256)};
      }catch{}
      res.writeHead(answer?200:409,{"Content-Type":"application/json"}).end(JSON.stringify(answer??{error:"owner_link_refused"}));return;
    }
    // A link opens "/". The page of a browser that is still paired has a query.
    if(sessionState.canServePairingForm() && (!sessionState.isPaired() || req.url==="/") && req.method==="GET" && new URL(req.url??"/",origin).pathname==="/"){
      res.setHeader("Content-Type","text/html; charset=utf-8");
      res.end(PAIRING_PAGE_HTML);return;
    }
    if(req.method==="POST" && req.url==="/pair"){
      assert(req.headers.origin===origin);
      const {generation}=sessionState.beginPairingAttempt();
      let text="";for await(const b of req){text+=b;if(text.length>512)throw new Error("pairing_body_limit");}
      const encoded=new URLSearchParams(text).get("code")??"";text="";
      await input.assertHeld();
      wrongCode=true;
      const {nonceKey}=sessionState.verifyPairingCandidate(generation,encoded);
      wrongCode=false;
      await createJSON(input.pairingNonceDirectory,nonceKey,{installationId:input.installationId,pairedAt:clock.now()});
      await input.assertHeld();
      const completed=sessionState.completePairing(generation);
      res.setHeader("Set-Cookie",completed.cookieHeader);
      res.writeHead(303,{Location:"/?setup="+(input.setup??"linux"),...completed.headers}).end();return;
    }
    const auth=sessionState.authenticateCookie(req.headers.cookie);
    if(req.method!=="GET" && req.method!=="HEAD")assert(req.headers.origin===origin);
    // The browser cannot select the private origin or internal credential.
    const forward=httpRequest({hostname:"127.0.0.1",port:input.innerPort,path:req.url,method:req.method,
      headers:{...req.headers,host:"127.0.0.1:"+input.innerPort,origin:"http://127.0.0.1:"+input.innerPort,
        "x-pirate-private-forwarder":internal.toString("hex")}},reply=>{
      const headers=sessionState.sessionResponseHeaders(auth.generation);
      if(!headers){
        // Keep the inner operation running to completion, but never leak a late
        // reply back to an expired or replaced browser session.
        reply.resume();
        writeOperatorDenied(req,res,origin,hostChecked);
        return;
      }
      // The Wizard behind this proxy cannot vouch for the service's HOME.
      const upstream={...reply.headers};delete upstream[SERVICE_HOME_HEADER];
      if(input.serviceHomeMatched===true && req.method==="GET" && req.url==="/api/web2/state")headers[SERVICE_HOME_HEADER]="matched";
      res.writeHead(reply.statusCode!,{...upstream,...headers});reply.pipe(res);
    });
    forward.setTimeout(web2RequestTimeoutMs(req.method??"",req.url??""),()=>forward.destroy(new Error("operator_forward_timeout")));
    forward.on("error",()=>res.destroy());
    req.on("error",()=>forward.destroy());req.pipe(forward);
  })().catch(()=>{
    // A code can also have expired, or been the last allowed one, just now.
    const refused=sessionState.pairingRefusal() ?? (wrongCode && sessionState.canServePairingForm() ? "wrong" : null);
    writeOperatorDenied(req,res,origin??pageOrigin,hostChecked,refused && refusedPages[refused]);
  });});
  activeProxy=proxy;await new Promise<void>((resolve,reject)=>{proxy.once("error",reject);proxy.listen(input.frontPort,"127.0.0.1",resolve);});
  sessionState.activateInitialPairing();
  let closeWork:Promise<void>|undefined,closeRequested=false,proxyClosed=false,runtimeClosed=false,beforeClosed=false;
  let beforeClose:(()=>Promise<void>)|undefined;
  return {origin:pageOrigin,
    async reissuePairing(){
      await input.assertHeld();
      return sessionState.reissuePairing();
    },
    pairingRenewal:()=>sessionState.pairingRenewal(),
    /** Unlike reissuePairing, this never clears a browser session. It returns
     * null unless the code expired unused, checked after the lease is confirmed. */
    async renewExpiredPairing(canIssue:()=>boolean){
      await input.assertHeld();
      return sessionState.renewExpiredPairing(canIssue);
    },
    close(beforeRuntimeClose?:()=>Promise<void>){
      if(!closeRequested){closeRequested=true;beforeClose=beforeRuntimeClose;}
      if(closeWork)return closeWork;
      closeWork=(async()=>{
      sessionState.close();proxy.closeAllConnections();
      const errors:unknown[]=[];
      if(!proxyClosed)try{await new Promise<void>((resolve,reject)=>proxy.close(e=>e?reject(e):resolve()));proxyClosed=true;}catch(e){errors.push(e);}
      if(!beforeClosed)try{await beforeClose?.();beforeClosed=true;}catch(e){errors.push(e);}
      if(!runtimeClosed)try{runtime.server.closeAllConnections();await runtime.close();runtimeClosed=true;}catch(e){errors.push(e);}
      for(const bytes of transient)bytes.fill(0);
      if(errors.length)throw new AggregateError(errors,"paired_runtime_custody_retained");
      })().catch(error=>{closeWork=undefined;throw error;});
      return closeWork;
    },
  };
  }catch(error){
    sessionState.close();
    for(const bytes of transient)bytes.fill(0);
    let proxyClosed=!activeProxy,runtimeClosed=!activeRuntime,work:Promise<void>|undefined;
    const close=()=>work??=(async()=>{
      const errors:unknown[]=[];
      if(!proxyClosed)try{
        activeProxy!.closeAllConnections();
        if(activeProxy!.listening)await new Promise<void>((resolve,reject)=>activeProxy!.close(e=>e?reject(e):resolve()));
        proxyClosed=true;
      }catch(e){errors.push(e);}
      if(!runtimeClosed)try{activeRuntime!.server.closeAllConnections();await activeRuntime!.close();runtimeClosed=true;}
      catch(e){errors.push(e);}
      if(errors.length)throw errors.length===1?errors[0]:new AggregateError(errors,"paired_runtime_custody_retained");
    })().catch(error=>{work=undefined;throw error;});
    try{await close();}catch(cleanup){throw new PairedOperatorStartupFailure([error,cleanup],close);}
    throw error;
  }
}

export async function bootstrapLocalTarget(input:LocalTargetBootstrapInputs) {
  assert(input.frontPort!==input.innerPort && input.pairingSecret.length===32);
  // The installed Web2 service uses only startPairedOperator from this file. It
  // must not load this other profile, some hundred files, at every start.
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
