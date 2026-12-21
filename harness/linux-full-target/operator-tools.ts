#!/usr/bin/env node
/** Packs the operator commands for someone who has no source checkout. The
 * archive is separate from the server release, whose files do not change. */
import {execFile} from "node:child_process";
import {existsSync} from "node:fs";
import {chmod,mkdir,readFile,realpath,stat,writeFile} from "node:fs/promises";
import {dirname,isAbsolute,join,relative} from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs,promisify} from "node:util";
import {createJSON,hash,privateDirectory} from "../../deploy/linux/backend-state.ts";
import {CommunityError,insist} from "../../packages/community/common.ts";
import {loadActivationArtifacts} from "../megaeth/deploy-community-activation.ts";
import {importedInputs,isShippedSource,packageClosure} from "./build-local-installation.ts";

const run=promisify(execFile),maxBuffer=64*1024**2;
/** Every operator command in the self-hosting guide that is not in the server release. */
export const operatorCommands=["launch-contracts","megaeth/deploy-community-activation","create-install-roles",
 "launch-evidence-capture","launch-journal-values",
 "launch-key-custody","launch-digest","launch-terms","launch-safe-block","launch-registration-export",
 "launch-recognition-check","launch-approval4","launch-deploy","launch-managed-login","managed-machine",
 "managed-install-cli","managed-registration-cli","managed-recognition-signer-cli","recognition-recovery-cli",
 "enrollment-bootstrap","enrollment-origin-cli","operator-signing-helper-cli"].map(name=>"harness/"+name+".ts");
/** Modules that the guide's inline scripts import. */
export const inlineModules=["packages/community/common.ts","packages/community/shared-identity.ts",
 "packages/community/owner-policy.ts","packages/community/web2-directory.ts","packages/dance/contracts.ts",
 "packages/recognition/provider-binding.ts","packages/rewards/quicknet-authority.ts","packages/rewards/validation.ts",
 "packages/rewards/chain.ts","packages/rewards/moss-guard.ts","deploy/linux/backend-state.ts","deploy/linux/installed-records.ts"];
export const contractArtifacts=["LearningResultsV5","DanceVerdictsV2","DanceCapturePolicyV2"]
 .map(name=>`${name}.sol/${name}.json`);
/** Files that commands read by path, so no import names them. */
const isResource=(p:string)=>/^(contracts|apps\/managed-moderation|docs\/self-hosting)\//.test(p) ||
 ["apps/community-wizard/package.json","apps/community-wizard/package-lock.json","docs/create-install-roles.md"].includes(p);
const deploymentPackages=["alchemy","@alchemy.run/cloudflare","@effect/platform-node","effect"];

type Row={source:string;output:string};
export async function operatorToolFiles(root:string,tracked:readonly string[],contracts:string,analysis:string){
 const rows=new Map<string,string>(),listed=new Set(tracked);
 const entries=[...operatorCommands,...inlineModules].map(source=>({source}));
 const {seeds,files}=await importedInputs(root,entries,"export {};\n",analysis);
 for(const path of [...tracked.filter(p=>isShippedSource(p) || isResource(p)),...files]){
  insist(listed.has(path),"operator_tools_untracked_input",409);
  rows.set(path,join(root,path));
 }
 for(const path of contractArtifacts)rows.set("out/"+path,join(contracts,path));
 // An installed package folder may be a link to the folder of the same lock.
 const wizardRoot=join(root,"apps/community-wizard");
 const modules=dirname(await realpath(join(root,"node_modules"))),wizard=dirname(await realpath(join(wizardRoot,"node_modules")));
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
 for(const row of await packageClosure(deployed,wizard,"apps/community-wizard",signal))rows.set(row.output,row.source);
 // The deployment commands compare the installed packages with this npm record.
 const record="node_modules/.package-lock.json";
 rows.set("apps/community-wizard/"+record,join(wizard,record));
 rows.set("bin/node",process.execPath);
 return [...rows].map(([output,source]):Row=>({output,source})).sort((a,b)=>a.output<b.output?-1:1);
}

/** Copy, list and archive the selected files, then check them unpacked. */
export async function packOperatorTools(o:{root:string;head:string;tree:string;tracked:readonly string[];contracts:string;output:string}){
 for(const path of [o.root,o.contracts,o.output])insist(isAbsolute(path),"operator_tools_absolute_path_required");
 insist(!relative(o.root,o.output).match(/^(?!\.\.(\/|$))/),"operator_tools_output_inside_source");
 insist(/^v24\./.test(process.version) && process.platform==="linux" && process.arch==="x64","operator_tools_node_24_required");
 await privateDirectory(dirname(o.output));await mkdir(o.output,{mode:0o700});
 const files=await operatorToolFiles(o.root,o.tracked,o.contracts,join(o.output,"analysis"));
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
 await writeFile(join(staged,"SHA256SUMS"),lines.join("\n")+"\n",{flag:"wx",mode:0o644});
 // The contract command compares each artifact with the shipped Solidity source.
 try{loadActivationArtifacts(staged);}catch{throw new CommunityError("operator_tools_contracts_do_not_match_source",409);}
 const archive=join(o.output,name+".tar.gz");
 await run("/usr/bin/tar",["--format=gnu","--sort=name","--owner=0","--group=0","--numeric-owner","--mtime=@0",
  "--mode=u+rwX,go+rX,go-w","-I","gzip -n","-cf",archive,"-C",o.output,name],{maxBuffer});
 const {stdout}=await run("/usr/bin/sha256sum",[archive]);
 const result={schema:"pirate.operator-tools/1",sourceHead:o.head,sourceTree:o.tree,nodeVersion:process.version,
  files:files.length,listSha256:hash(await readFile(join(staged,"SHA256SUMS"))),archiveSha256:stdout.slice(0,64)};
 await createJSON(o.output,name,result);
 return result;
}

async function main(){
 process.umask(0o022);
 const {values}=parseArgs({options:{head:{type:"string"},tree:{type:"string"},contracts:{type:"string"},output:{type:"string"}}});
 const {head,tree,contracts,output}=values;
 insist(head && tree && contracts && output,"operator_tools_arguments_required");
 const root=await realpath(fileURLToPath(new URL("../../",import.meta.url)));
 const git=async(...args:string[])=>(await run("/usr/bin/git",["--no-optional-locks","-c","core.fsmonitor=false","-C",root,...args],{maxBuffer})).stdout;
 insist(await git("rev-parse","HEAD","HEAD^{tree}")===head+"\n"+tree+"\n" && await git("status","--porcelain","--untracked-files=no")==="",
  "operator_tools_source_changed",409);
 const tracked=(await git("ls-files","--cached","-z")).split("\0").filter(Boolean);
 return packOperatorTools({root,head,tree,tracked,contracts:await realpath(contracts),output});
}
if(import.meta.main)main().then(result=>console.log(JSON.stringify(result))).catch(error=>{
 console.error(JSON.stringify({error:error instanceof CommunityError?error.code:"operator_tools_failed",
  ...(error instanceof CommunityError?{}:{detail:String(error?.message)})}));process.exitCode=1;
});
