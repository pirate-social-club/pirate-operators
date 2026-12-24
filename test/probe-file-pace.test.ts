// UNRUN. Real filesystem/signatures; inert release bytes are inventory fixtures,
// never executed or counted as an actual built-image/application acceptance.
import test from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync,createHash} from "node:crypto";
import {mkdtemp,mkdir,writeFile,readFile,chmod,readdir,rm,symlink,unlink} from "node:fs/promises";
import {join,dirname} from "node:path";
import {canonicalDigest,signRecord} from "../deploy/linux/installed-records.ts";
import {verifyInstalledRelease,installedExecutionPaths,type FullRelease} from "../deploy/linux/installed-release.ts";
import {assertCreateRuntimeSelection,createBootDirectory} from "../deploy/linux/local-installation.ts";
import {linuxCreateRuntimeProfileFrom} from "../deploy/linux/create-runtime-profile.ts";

import {execFileSync} from "node:child_process";
import {copyFile,stat} from "node:fs/promises";
import {availableParallelism} from "node:os";
import {verifyInstalledRelease as before} from "../deploy/linux/installed-release-before.ts";
async function fill(root:string,files:Record<string,string>){
  const from=[process.execPath,...execFileSync("find",["node_modules","apps/web/node_modules","apps/community-wizard/node_modules","-type","f"],
    {encoding:"utf8",maxBuffer:1<<28}).trim().split("\n")];
  from.sort((a,b)=>Number(b.endsWith("/bin/workerd"))-Number(a.endsWith("/bin/workerd")));
  const chosen=from.slice(0,29091-Object.keys(files).length);let bytes=0,next=0;
  assert.equal(chosen.length+Object.keys(files).length,29091,"not enough files");
  await Promise.all(Array.from({length:16},async()=>{for(;;){const n=next++;if(n>=chosen.length)return;
    const path="tree/"+(n===from.indexOf(process.execPath)?"node":chosen[n]!),to=join(root,path);
    await mkdir(dirname(to),{recursive:true});await copyFile(chosen[n]!,to);await chmod(to,0o444);
    bytes+=(await stat(to)).size;files[path]=sha(await readFile(to));}}));
  console.log(`TREE files 29091, MB ${Math.round(bytes/1e6)}, cores ${availableParallelism()}`);
}
const sha=(bytes:Uint8Array|string)=>createHash("sha256").update(bytes).digest("hex");
const selection=(root:string)=>({schema:"pirate.linux-create-runtime/1",installationId:"fixture-installation",
  backendConfigurationFile:join(root,"source/backend.ts"),wizardDirectory:"/var/lib/fixture/wizard",
  pairingNonceDirectory:"/var/lib/fixture/pairing",frontPort:9811,innerPort:9812});
async function modes(root:string,mode:number){
  await chmod(root,mode);
  for(const row of await readdir(root,{withFileTypes:true}))if(row.isDirectory())await modes(join(root,row.name),mode);
}
async function releaseFixture(){
  const temporary=process.env.TMPDIR;assert(temporary,"Root supplies private non-checkout TMPDIR");
  const root=await mkdtemp(join(temporary,"installed-inventory-")),files:Record<string,string>={},sourceHashes:Record<string,string>={};
  const put=async(path:string,body:string,mode=0o444)=>{
    await mkdir(dirname(join(root,path)),{recursive:true,mode:0o700});
    await writeFile(join(root,path),body,{flag:"wx",mode});files[path]=sha(body);
  };
  for(const path of ["application.mjs","queue.mjs","maintenance.mjs","database.worker.js","bucket.worker.js",
    "object-entry.worker.js","shared.worker.js","zod.worker.js","assets.worker.mjs","asset-index.json","egress-policy.worker.mjs",
    "deny.worker.mjs","full-gateway.worker.mjs","full-startup.worker.mjs","selected-handler-observer.worker.mjs",
    "maintenance.bootstrap.mjs","cold-reconcile.worker.mjs","full-launch.mjs","workerd.capnp","workerd","migration-plan.json","wizard/index.html"])
    await put(path,"INERT INVENTORY FIXTURE: "+path+"\n");
  for(const path of ["backend.ts","deploy/linux/local-install-main.ts","deploy/linux/local-installation.ts",
    "deploy/linux/local-target-services.ts","deploy/linux/shared-v2-result-producer.ts",
    "services/community-application.ts","services/linux-community.ts"]){
    const body="// INERT AUTHORED INVENTORY FIXTURE: "+path+"\n";
    await put("source/"+path,body,path==="backend.ts"?0o400:0o444);sourceHashes[path]=sha(body);
  }
  const sourcePackage='{"type":"module"}\n';await put("source/package.json",sourcePackage);sourceHashes["package.json"]=sha(sourcePackage);
  await put("toolchain/node","INERT NODE INVENTORY FIXTURE\n",0o555);
  await put("toolchain/node_modules/tsx/package.json",'{"name":"tsx","version":"4.20.6"}\n');
  await put("toolchain/node_modules/tsx/dist/loader.mjs","// INERT LOADER INVENTORY FIXTURE\n");
  await fill(root,files);
  const scope="a".repeat(64),release:FullRelease={schema:"pirate.complete-linux-release/1",sourceHead:"1".repeat(40),sourceTree:"2".repeat(40),
    root,sourceRoot:join(root,"source"),files,sourceHashes,requiredRoles:["application","database","objects","jobs","scheduler","assets"],
    execution:{node:"toolchain/node",nodeSha256:files["toolchain/node"]!,nodeVersion:"v24.18.1",
      loader:"toolchain/node_modules/tsx/dist/loader.mjs",tsxVersion:"4.20.6",backend:"source/backend.ts"},
    artifactDigest:"0x"+canonicalDigest(files),sourceDigest:"0x"+canonicalDigest(sourceHashes),imageId:"sha256:"+"3".repeat(64),
    graph:{installationId:"fixture-installation",durableScope:scope,releaseRoot:root,schemaPath:join(root,"workerd.capnp"),
      stateRoots:Object.fromEntries(["database","objects","jobs","scheduler","configuration","readiness"].map(k=>[k,"/var/lib/fixture/"+k])),
      socket:"/run/fixture/control.sock",applicationBindings:[],actors:[],requiredRoles:["application","database","objects","jobs","scheduler","assets"],
      queueConfiguration:{scope},maintenanceConfiguration:{scope},directoryRuntimeBinding:'{"fixture":"not authority"}',allowedOrigins:[],
      secretBindings:[],listenAddress:"127.0.0.1:9999",tls:{keyFile:"/run/fixture/tls.key",certificateFile:"/run/fixture/tls.crt"},
      migrationPlanFile:join(root,"migration-plan.json"),probePlanFile:"/run/fixture/probe.json",readbackKeyFile:"/run/fixture/readback.key"}};
  const keys=generateKeyPairSync("ed25519"),trust={keyId:"public-test-issuer",spki:keys.publicKey.export({format:"der",type:"spki"}).toString("base64")},
    key=keys.privateKey.export({format:"der",type:"pkcs8"});
  const record=signRecord(release,trust,key);key.fill(0);await modes(root,0o555);
  return {root,release,record,trust,async close(){await modes(root,0o700);await rm(root,{recursive:true});}};
}

test("pace",{timeout:600000},async()=>{
  const f=await releaseFixture();
  const say=(label:string,wall:number,cpu:number)=>console.log(`FILES ${label}: ${Math.round(wall)} ms, processor ${Math.round(cpu)} ms`);
  const empty=()=>execFileSync("sh",["-c","sync; echo 3 > /proc/sys/vm/drop_caches"]);
  const run=async(label:string,verify:typeof before)=>{
    const cpu=process.cpuUsage(),t=performance.now();await verify(f.record,f.trust);
    const used=process.cpuUsage(cpu);say(label,performance.now()-t,(used.user+used.system)/1000);
  };
  try{
    await run("first, not counted",before);
    for(let n=0;n<3;n++){await run("warm before",before);await run("warm after",verifyInstalledRelease);}
    for(let n=0;n<2;n++){empty();await run("cold before",before);empty();await run("cold after",verifyInstalledRelease);}
    empty();const t=performance.now();
    execFileSync("sh",["-c",`find ${f.root} -type f -print0 | xargs -0 -P8 -n64 cat > /dev/null`]);
    say("cold, only reading",performance.now()-t,0);
  }finally{await f.close();}
});
