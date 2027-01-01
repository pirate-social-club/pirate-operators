#!/usr/bin/env node
/** Packs the operator commands for someone who has no source checkout. The
 * archive is separate from the server release, whose files do not change. */
import {execFile} from "node:child_process";
import {existsSync} from "node:fs";
import {chmod,copyFile,lstat,mkdir,readFile,realpath,rm,stat,writeFile} from "node:fs/promises";
import {dirname,isAbsolute,join,relative} from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs,promisify} from "node:util";
import {createJSON,hash,privateDirectory} from "../../deploy/linux/backend-state.ts";
import {CommunityError,insist,object} from "../../packages/community/common.ts";
import {loadActivationArtifacts} from "../megaeth/deploy-community-activation.ts";
import {importedInputs,packageClosure} from "./build-local-installation.ts";

const run=promisify(execFile),maxBuffer=64*1024**2;
/** The only Node that the archive may carry: the official linux-x64 build of the
 * version that the server release pins. */
export const pinnedNode={version:"v24.18.1",sha256:"f3432a45b03b2da0d270095fdd8813dc34cbea73f5fc8b18c7a384b7cf9b333a"};
/** Every operator command in the self-hosting guide that is not in the server release.
 * `operator-signing-helper-cli` is left out. The operator of a signing site runs it
 * from a source checkout: it needs a retained dependency tree in that person's home
 * folder and the `alchemy` program, and the archive has neither. */
export const operatorCommands=["launch-setup","launch-break","launch-contracts","megaeth/deploy-community-activation","create-install-roles",
 "launch-evidence-capture","launch-journal-values",
 "launch-key-custody","launch-digest","launch-terms","launch-safe-block","launch-registration-export",
 "launch-recognition-check","launch-approval4","launch-deploy","launch-managed-login","managed-machine",
 "managed-install-cli","managed-registration-cli","managed-recognition-signer-cli","recognition-recovery-cli",
 "enrollment-bootstrap","enrollment-origin-cli","community-copy","community-return","workers-update"].map(name=>"harness/"+name+".ts");
/** Commands bundle these three Workers by path on the operator's machine, so no import shows them. */
export const workerEntries=["managed-publishing-worker","shared-recognition-worker","hosted-community-worker"].map(name=>"services/"+name+".ts");
/** Modules that the guide's inline scripts import. */
export const inlineModules=["packages/community/common.ts","packages/community/shared-identity.ts",
 "packages/community/owner-policy.ts","packages/community/web2-directory.ts","packages/dance/contracts.ts",
 "packages/recognition/provider-binding.ts","packages/rewards/quicknet-authority.ts","packages/rewards/validation.ts",
 "packages/rewards/chain.ts","packages/rewards/guard-chain.ts","deploy/linux/backend-state.ts","deploy/linux/installed-records.ts"];
export const contractArtifacts=["LearningResultsV5","DanceVerdictsV2","DanceCapturePolicyV2"]
 .map(name=>`${name}.sol/${name}.json`);
const isOperatorSource=(p:string)=>p.startsWith("packages/") || p.startsWith("services/") ||
 p.startsWith("harness/linux-full-target/") || p.startsWith("deploy/linux/") ||
 /^deploy\/bee-writer\/(bee-proxy\.mjs|viewer-pieces\.mjs|private-live-(peer|service|author)\.ts|install-writer\.py|one_server\.py|writer_binding\.py)$/.test(p) || p.startsWith("apps/community-wizard/server/") ||
 // The operator command pins the code of the hosted Workers.
 p==="harness/managed-configuration-delivery.ts" ||
 /^(package(-lock)?\.json|tsconfig[^/]*\.json)$/.test(p);
/** Files that commands read by path, so no import names them. */
const isResource=(p:string)=>/^(contracts|apps\/managed-moderation|docs\/self-hosting)\//.test(p) ||
 ["apps/community-wizard/package.json","apps/community-wizard/package-lock.json","docs/create-install-roles.md"].includes(p);
const deploymentPackages=["alchemy","@alchemy.run/cloudflare","@effect/platform-node","effect"];

export async function verifiedNode(path:string){
 insist(isAbsolute(path),"operator_tools_absolute_path_required");
 const info=await lstat(path).catch(()=>undefined);
 insist(info?.isFile() && info.mode&0o111,"operator_tools_node_file_required");
 // The digest comes first, so no other program is ever started.
 insist(hash(await readFile(path))===pinnedNode.sha256,"operator_tools_node_digest_mismatch",409);
 insist((await run(path,["-v"],{env:{}})).stdout===pinnedNode.version+"\n","operator_tools_node_version_mismatch",409);
}

const wizardFolder="apps/community-wizard";
/** Install the locked packages into a new folder. The archive takes packages only
 * from here, so a change in the checkout's own node_modules cannot reach it. */
export async function installLocked(o:{root:string;tracked:readonly string[];target:string;node:string;npm:string}){
 insist(isAbsolute(o.npm),"operator_tools_absolute_path_required");
 try{await mkdir(o.target,{mode:0o700});}
 catch{throw new CommunityError("operator_tools_install_folder_exists",409);}
 const modules=join(o.target,"source"),wizard=join(modules,wizardFolder),home=join(o.target,"home");
 const inputs=[...["","apps/community-wizard/"].flatMap(folder=>[folder+"package.json",folder+"package-lock.json"]),
  // The Wizard lock names these archives by path.
  ...o.tracked.filter(path=>/^apps\/web\/vendor\/[^/]+\.tgz$/.test(path))];
 await mkdir(home);
 for(const path of inputs){
  insist(o.tracked.includes(path),"operator_tools_untracked_input",409);
  await mkdir(dirname(join(modules,path)),{recursive:true});await copyFile(join(o.root,path),join(modules,path));
 }
 // The builder's npm settings and cache and the packages' install scripts take no part.
 // npm compares every download with the integrity hash in the lock.
 const env={PATH:dirname(o.node)+":/usr/bin:/bin",HOME:home,npm_config_userconfig:join(home,"user"),npm_config_globalconfig:join(home,"global"),
  npm_config_cache:join(home,"cache"),npm_config_update_notifier:"false"};
 for(const folder of [modules,wizard]){
  try{await run(o.node,[o.npm,"ci","--ignore-scripts","--no-audit","--no-fund"],{cwd:folder,env,maxBuffer});}
  catch(error){
   console.error(String((error as {stderr?:string}).stderr||error).trim().split("\n").slice(-8).join("\n"));
   throw new CommunityError("operator_tools_locked_install_failed",503);
  }
  const packages=async(path:string)=>object(object(JSON.parse(await readFile(join(folder,path),"utf8"))).packages);
  const locked=await packages("package-lock.json"),installed=await packages("node_modules/.package-lock.json");
  insist(Object.keys(installed).length>0 && Object.entries(installed).every(([path,row])=>{
   const a=object(row),b=object(locked[path]??{});
   return a.version===b.version && a.resolved===b.resolved && a.integrity===b.integrity;
  }),"operator_tools_install_differs_from_lock",409);
 }
 return {modules,wizard};
}

type Row={source:string;output:string};
/** `modules` and `wizard` are the folders whose node_modules hold the packages. */
export async function operatorToolFiles(root:string,tracked:readonly string[],contracts:string,analysis:string,
 {modules,wizard,node}:{modules:string;wizard:string;node:string}){
 const rows=new Map<string,string>(),listed=new Set(tracked);
 const entries=[...operatorCommands,...workerEntries,...inlineModules].map(source=>({source}));
 const {seeds,files}=await importedInputs(root,entries,"export {};\n",analysis);
 for(const path of [...tracked.filter(p=>isOperatorSource(p) || isResource(p)),...files]){
  insist(listed.has(path),"operator_tools_untracked_input",409);
  rows.set(path,join(root,path));
 }
 for(const path of contractArtifacts)rows.set("out/"+path,join(contracts,path));
 const wizardRoot=join(root,wizardFolder);
 const signal=new AbortController().signal;
 // Like Node, a Wizard module uses the Wizard's own package before the root one.
 // The inline scripts import viem.
 const wanted=[{name:"viem",from:modules}],deployed=deploymentPackages.map(name=>({name,from:wizard}));
 for(const {name,from} of seeds){
  const inWizard=(from===wizardRoot || from.startsWith(wizardRoot+"/")) && existsSync(join(wizard,"node_modules",name,"package.json"));
  if(inWizard)deployed.push({name,from:join(wizard,relative(wizardRoot,from))});
  else wanted.push({name,from:join(modules,relative(root,from))});
 }
 for(const row of await packageClosure(wanted,modules,"root",signal))rows.set(row.output.slice(5),row.source);
 for(const row of await packageClosure(deployed,wizard,wizardFolder,signal))rows.set(row.output,row.source);
 // The deployment commands compare the installed packages with this npm record.
 const record="node_modules/.package-lock.json";
 rows.set(wizardFolder+"/"+record,join(wizard,record));
 rows.set("bin/node",node);
 return [...rows].map(([output,source]):Row=>({output,source})).sort((a,b)=>a.output<b.output?-1:1);
}

/** Copy, list and archive the selected files, then check them unpacked. */
export async function packOperatorTools(o:{root:string;head:string;tree:string;tracked:readonly string[];contracts:string;output:string;
 node:string;npm:string}){
 for(const path of [o.root,o.contracts,o.output])insist(isAbsolute(path),"operator_tools_absolute_path_required");
 insist(!relative(o.root,o.output).match(/^(?!\.\.(\/|$))/),"operator_tools_output_inside_source");
 insist(/^v24\./.test(process.version) && process.platform==="linux" && process.arch==="x64","operator_tools_node_24_required");
 await verifiedNode(o.node);
 await privateDirectory(dirname(o.output));await mkdir(o.output,{mode:0o700});
 const {root,tracked,node,npm}=o,install=join(o.output,"install");
 const packages=await installLocked({root,tracked,target:install,node,npm});
 const files=await operatorToolFiles(root,tracked,o.contracts,join(o.output,"analysis"),{...packages,node});
 const name="operator-tools",staged=join(o.output,name),lines:string[]=[];
 await mkdir(staged,{mode:0o755});
 for(const folder of new Set(files.map(row=>dirname(join(staged,row.output)))))await mkdir(folder,{recursive:true,mode:0o755});
 // Tens of thousands of small files: copy a bounded number at a time.
 for(let at=0;at<files.length;at+=32)lines.push(...await Promise.all(files.slice(at,at+32).map(async({source,output})=>{
  insist(!/[\n\\]/.test(output),"operator_tools_file_name_refused");
  const target=join(staged,output),body=await readFile(source);
  await writeFile(target,body,{flag:"wx"});await chmod(target,(await stat(source)).mode&0o111?0o755:0o644);
  return hash(body)+"  "+output;
 })));
 // The copy, not only the file that was checked before the install.
 insist(lines.includes(pinnedNode.sha256+"  bin/node"),"operator_tools_node_digest_mismatch",409);
 await rm(install,{recursive:true});
 await writeFile(join(staged,"SHA256SUMS"),lines.join("\n")+"\n",{flag:"wx",mode:0o644});
 // The contract command compares each artifact with the shipped Solidity source.
 try{loadActivationArtifacts(staged);}catch{throw new CommunityError("operator_tools_contracts_do_not_match_source",409);}
 const archive=join(o.output,name+".tar.gz");
 await run("/usr/bin/tar",["--format=gnu","--sort=name","--owner=0","--group=0","--numeric-owner","--mtime=@0",
  "--mode=u+rwX,go+rX,go-w","-I","gzip -n","-cf",archive,"-C",o.output,name],{maxBuffer});
 const {stdout}=await run("/usr/bin/sha256sum",[archive]);
 const result={schema:"pirate.operator-tools/1",sourceHead:o.head,sourceTree:o.tree,nodeVersion:pinnedNode.version,nodeSha256:pinnedNode.sha256,
  files:files.length,listSha256:hash(await readFile(join(staged,"SHA256SUMS"))),archiveSha256:stdout.slice(0,64)};
 await createJSON(o.output,name,result);
 return result;
}

async function main(){
 process.umask(0o022);
 const {values}=parseArgs({options:{head:{type:"string"},tree:{type:"string"},contracts:{type:"string"},output:{type:"string"},
  node:{type:"string"},npm:{type:"string"}}});
 const {head,tree,contracts,output,node,npm}=values;
 insist(head && tree && contracts && output && node && npm,"operator_tools_arguments_required");
 const root=await realpath(fileURLToPath(new URL("../../",import.meta.url)));
 const git=async(...args:string[])=>(await run("/usr/bin/git",["--no-optional-locks","-c","core.fsmonitor=false","-C",root,...args],{maxBuffer})).stdout;
 insist(await git("rev-parse","HEAD","HEAD^{tree}")===head+"\n"+tree+"\n" && await git("status","--porcelain","--untracked-files=no")==="",
  "operator_tools_source_changed",409);
 const tracked=(await git("ls-files","--cached","-z")).split("\0").filter(Boolean);
 return packOperatorTools({root,head,tree,tracked,contracts:await realpath(contracts),output,node,npm});
}
if(import.meta.main)main().then(result=>console.log(JSON.stringify(result))).catch(error=>{
 console.error(JSON.stringify({error:error instanceof CommunityError?error.code:"operator_tools_failed",
  ...(error instanceof CommunityError?{}:{detail:String(error?.message)})}));process.exitCode=1;
});
