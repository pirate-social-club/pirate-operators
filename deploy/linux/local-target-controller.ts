import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {hostname,platform,arch} from "node:os";
import {readFile,lstat,realpath,readdir,mkdir,mkdtemp,unlink} from "node:fs/promises";
import {join} from "node:path";
import {runOwnedCommand,runCurrentAuthorityCommand} from "./backend-command.ts";
import {privateFile,privateDirectory,syncDirectory,hash,createJSON,processIdentity,sameProcess,type OperationLease} from "./backend-state.ts";
import {assertStartAllowed,createMaintenanceGuard} from "./maintenance-guard.ts";
import {containerStartEnded,type ContainerInstance} from "./container-lifetime.ts";
import {containerProcessEvidence,requireObserverHostFrame,requireLifetimeAbsent} from "./writer-evidence.ts";
import {readPrivateJSON,canonicalDigest,evidenceId} from "./installed-records.ts";
import type {StateWriterConflict} from "../../packages/community-setup/state-writer-conflicts.ts";
import {
  assertContainerMatchesSpecImage,
  classifyDockerStoreMode,
  DOCKER_STORE_CLASSIC,
  readDockerOciImageBinding,
  verifyDaemonImageForSpec,
  type DockerStoreMode,
  type VerifiedDockerImageIdentity,
} from "./docker-image-identity.ts";

export const CONTAINER_STOP_BUDGET_MS = 45_000;
export const CONTAINER_START_BUDGET_MS = 45_000;
/** Limit for one read-only Docker question. It changes nothing, so a start waits
 * for a slow answer instead of beginning again. Saving evidence is not counted. */
export const DOCKER_ANSWER_SECONDS = 180;
/** A question still open after this long is explained in the journal. */
const DOCKER_NOTICE_MS = 15_000;
/** Docker keeps container output without a limit unless each container sets one.
 * These land in HostConfig.LogConfig, which neither the signed configuration
 * digest nor the ownership checks cover, so a container created without them
 * is still accepted until an upgrade replaces it. */
export const CONTAINER_LOG_LIMITS = ["--log-driver=json-file","--log-opt=max-size=50m","--log-opt=max-file=3"] as const;

export interface InstalledContainer {
  key:string;name:string;imageId:string;configurationDigest:string;ingress:boolean;
  user:string;argv:string[];roles:string[];network:string;
  mounts:Array<{source:string;target:string;readOnly:boolean}>;
  ports:Array<{ip:string;host:number;container:number}>;
}
export interface InstalledTarget {
  installationId:string;daemonId:string;docker:string;dockerSha256:string;socket:string;dockerConfig:string;
  stateRoot:string;maintenanceDirectory:string;resourceDirectory:string;outputDirectory:string;cwd:string;
  environment:NodeJS.ProcessEnv;containers:InstalledContainer[];hostWriters:ReadonlyArray<NonNullable<Awaited<ReturnType<typeof processIdentity>>>>;
  allowedReadOnlyRoots:string[];allowedWritableRoots:string[];
}
/** Independent read-only questions, asked side by side. The first failure stops the
 * others, and none is still running when this returns. */
async function together<T extends readonly unknown[]>(signal:AbortSignal,
  tasks:readonly [...{[K in keyof T]:(signal:AbortSignal)=>Promise<T[K]>}]):Promise<T> {
  const failed=new AbortController(),either=AbortSignal.any([signal,failed.signal]);
  let first:{error:unknown}|undefined;
  const results=await Promise.all(tasks.map(async task=>{
    try{return await task(either);}catch(error){first??={error};failed.abort(error);return undefined;}
  }));
  if(first)throw (first as {error:unknown}).error;
  return results as unknown as T;
}
export async function createLocalController(config:InstalledTarget,lease:OperationLease,
  waits:{answerSeconds:number;noticeMs:number;notice:(line:string)=>void}={answerSeconds:DOCKER_ANSWER_SECONDS,
    noticeMs:DOCKER_NOTICE_MS,notice:line=>{process.stderr.write(line+"\n");}}) {
  assert(config.installationId===lease.installationId && config.containers.length>0);
  await privateDirectory(config.stateRoot);await privateDirectory(config.resourceDirectory);await privateDirectory(config.outputDirectory);
  await lease.assertHeld();
  const commandOutputDirectory=await mkdtemp(join(config.outputDirectory,"controller-"));
  await privateDirectory(commandOutputDirectory);await syncDirectory(config.outputDirectory);
  await lease.record("controller-evidence-directory",{directory:commandOutputDirectory,outputRoot:config.outputDirectory});
  await privateDirectory(config.dockerConfig);assert.deepEqual(await readdir(config.dockerConfig),[]);
  assert.equal(await realpath(config.socket),config.socket);
  const socket=await lstat(config.socket);assert(socket.isSocket(),"local_docker_socket_required");
  assert(config.environment.HOME && !("DOCKER_HOST" in config.environment) && !("DOCKER_CONTEXT" in config.environment));
  let sequence=0,closed=false,lastDaemonInfo:unknown=null;
  async function command(args:string[],signal:AbortSignal,limit?:number,assertCurrent?:()=>Promise<unknown>) {
    const readOnly=args[0]==="info" || args[0]==="inspect" || args[0]==="events" && args.includes("--until") ||
      args[0]==="network" && args[1]==="inspect" || args[0]==="container" && args[1]==="ls";
    const mutation=args[0]==="container" && ["create","start","stop","rm"].includes(args[1]!);
    assert(readOnly || mutation && typeof assertCurrent==="function","actual_current_effect_authority_required");
    assert(!closed && !signal.aborted);
    const name="target-"+String(++sequence).padStart(6,"0");
    await lease.assertHeld();
    requireObserverHostFrame(lease.holder,await processIdentity(process.pid));
    const current=await lstat(config.socket);assert(current.dev===socket.dev && current.ino===socket.ino && current.isSocket(),"daemon_socket_changed");
    const seconds=limit??(readOnly?waits.answerSeconds:45);
    const question=`"docker ${args.slice(0,["container","network"].includes(args[0]!)?2:1).join(" ")}"`;
    const inSeconds=(ms:number)=>Math.round(ms/1000)+" s";
    let explained=false;
    const progress={everyMs:waits.noticeMs,
      waiting(what:"answer"|"disk",elapsedMs:number) {
        explained=true;
        waits.notice(what==="answer"?`Waiting for Docker to answer ${question}, ${inSeconds(elapsedMs)} so far. The limit is ${seconds} s.`:
          `Waiting for the disk while checking or saving records for ${question}, ${inSeconds(elapsedMs)} so far.`);
      },
      ended(facts:{code:number|null;timedOut:boolean;cancelled:boolean;custodyUncertain:boolean},answerMs:number) {
        if(facts.timedOut)waits.notice(`Docker did not answer ${question} within ${seconds} s. Stopping here.`);
        else if(facts.cancelled)waits.notice(`${question} was cancelled before Docker answered.`);
        else if(facts.code!==0)waits.notice(`${question} ${facts.code===null?"was ended by a signal":"failed with exit code "+facts.code}. Stopping here.`);
        else if(facts.custodyUncertain)waits.notice(`${question} left a process behind. Stopping here.`);
        else if(explained)waits.notice(`Docker answered ${question} after ${inSeconds(answerMs)}. Continuing.`);
      }};
    const input={lease,progress,executable:config.docker,executableSha256:config.dockerSha256,
      argv:["--host","unix://"+config.socket,"--config",config.dockerConfig,...args],
      outputDirectory:commandOutputDirectory,cwd:config.cwd,environment:config.environment,
      signal,name,seconds,
      ...(readOnly?{completedMetadataChild:true as const}:{})};
    const result=mutation?await runCurrentAuthorityCommand(input,assertCurrent!):await runOwnedCommand(input);
    const file=await privateFile(result.stdoutPath,16*1024**2);
    try{return {text:await file.readFile("utf8"),facts:result.facts};}finally{await file.close();}
  }
  async function daemon(signal:AbortSignal) {
    const value=JSON.parse((await command(["info","--format","{{json .}}"],signal)).text);
    assert(value.ID===config.daemonId && value.Name===hostname(),"actual_daemon_changed");
    lastDaemonInfo=value;return value;
  }
  async function askEngineAndIds(signal:AbortSignal):Promise<{engine:any;ids:string[]}> {
    const [engine,listed]=await together<[any,Awaited<ReturnType<typeof command>>]>(signal,[daemon,
      either=>command(["container","ls","--all","--quiet","--no-trunc"],either)]);
    const ids=listed.text.trim().split(/\s+/).filter(Boolean);
    assert(ids.length<=10000 && ids.every(x=>/^[a-f0-9]{64}$/.test(x)));
    return {engine,ids};
  }
  async function inspectRows(ids:string[],signal:AbortSignal):Promise<any[]> {
    if(!ids.length)return [];
    // Foreign containers are inspected only for identity and mount conflicts.
    // Their environment/configuration can contain unrelated service secrets.
    const selected=config.containers.map(x=>`(eq .Name ${JSON.stringify("/"+x.name)})`).join(" ");
    const format=`{"Id":{{json .Id}},"Name":{{json .Name}},"Mounts":{{json .Mounts}}`+
      `{{if or ${selected}}},"Image":{{json .Image}},"Config":{{json .Config}},"HostConfig":{{json .HostConfig}},"State":{{json .State}}{{end}}}`;
    const rows=(await command(["inspect","--type","container","--format",format,...ids],signal)).text.trim().split("\n").map(line=>JSON.parse(line));
    assert(rows.length===ids.length && new Set(rows.map(x=>x.Id)).size===ids.length && rows.every(x=>ids.includes(x.Id)));return rows;
  }
  async function all(signal:AbortSignal):Promise<any[]> {
    return inspectRows((await askEngineAndIds(signal)).ids,signal);
  }
  // Only a bind or volume mount reaches host files. Docker reports a tmpfs with
  // an empty source, which matches nothing. The whole disk matches every root.
  const writesTo=(m:any,root:string)=>m.RW && (m.Type==="bind" || m.Type==="volume") && m.Source!=="" &&
    (m.Source==="/" || m.Source===root || m.Source.startsWith(root+"/") || root.startsWith(m.Source+"/"));
  async function resolveStoreMode(signal:AbortSignal):Promise<DockerStoreMode> {
    if(lastDaemonInfo===null)await daemon(signal);
    return classifyDockerStoreMode(lastDaemonInfo);
  }
  async function resolveSpecImage(spec:InstalledContainer,signal:AbortSignal):Promise<VerifiedDockerImageIdentity> {
    assert(/^sha256:[a-f0-9]{64}$/.test(spec.imageId));
    const storeMode=await resolveStoreMode(signal);
    if(storeMode===DOCKER_STORE_CLASSIC) {
      return {storeMode,canonicalImageId:spec.imageId,daemonImageId:spec.imageId,binding:null};
    }
    const binding=await readDockerOciImageBinding(config.resourceDirectory,spec.imageId);
    assert(binding!==null,"containerd_image_binding_required");
    const imgRows=JSON.parse((await command(["inspect","--type","image",binding.manifestDigest],signal)).text);
    assert(Array.isArray(imgRows) && imgRows.length===1,"containerd_daemon_image_missing");
    return verifyDaemonImageForSpec({
      storeMode,canonicalImageId:spec.imageId,binding,daemonImage:imgRows[0],
      expectedLaunch:{user:spec.user,argv:spec.argv},
    });
  }
  async function owned(spec:InstalledContainer,rows:any[],signal:AbortSignal,image?:VerifiedDockerImageIdentity) {
    const found=rows.filter(x=>x.Name==="/"+spec.name);assert(found.length<=1,"ambiguous_container_name");
    if(!found.length)return null;
    const row=found[0];
    const identity=image ?? await resolveSpecImage(spec,signal);
    assert(row.Config.Labels["io.pirate.installation"]===config.installationId &&
      row.Config.Labels["io.pirate.resource"]===spec.key,"container_identity_or_config_conflict");
    assertContainerMatchesSpecImage(row,identity,spec.configurationDigest,"container_identity_or_config_conflict");
    assert(row.HostConfig.Privileged===false && row.HostConfig.ReadonlyRootfs===true && row.HostConfig.PidMode!=="host" &&
      row.HostConfig.RestartPolicy.Name==="no" && row.HostConfig.CapDrop.includes("ALL"),"container_privilege_or_restart_policy_changed");
    assert.deepEqual(row.Mounts.map((m:any)=>({source:m.Source,target:m.Destination,readOnly:!m.RW})).sort((a:any,b:any)=>a.target<b.target?-1:1),
      [...spec.mounts].sort((a,b)=>a.target<b.target?-1:1),"container_state_mounts_changed");
    const recorded=await readPrivateJSON<{id:string;key:string}>(join(config.resourceDirectory,evidenceId(spec.key)+".json"));
    assert(recorded.id===row.Id && recorded.key===spec.key,"original_resource_binding_changed");return row;
  }
  async function inspectStateRootWriters(signal:AbortSignal) {
    const rows=await all(signal),roots=config.containers.flatMap(x=>x.mounts.filter(m=>!m.readOnly).map(m=>m.source));
    return rows
      .filter(row=>row.Mounts.some((m:any)=>roots.some(r=>writesTo(m,r))))
      .map(row=>({id:String(row.Id),name:String(row.Name)}));
  }
  // The rule that inspectWithEngine refuses on, reported with names so that the
  // owner can be told before an approval. This refuses and changes nothing.
  async function inspectStateWriterConflicts(signal:AbortSignal):Promise<StateWriterConflict[]> {
    const rows=await all(signal),roots=config.containers.flatMap(x=>x.mounts.filter(m=>!m.readOnly).map(m=>m.source));
    return rows
      .filter(row=>!config.containers.some(x=>row.Name==="/"+x.name))
      .map(row=>({id:String(row.Id),name:String(row.Name).replace(/^\//,""),
        paths:[...new Set<string>(row.Mounts.filter((m:any)=>roots.some(r=>writesTo(m,r))).map((m:any)=>String(m.Source)))].sort()}))
      .filter(row=>row.paths.length>0);
  }
  async function inspectWithEngine(signal:AbortSignal) {
    const {engine,ids}=await askEngineAndIds(signal),roots=config.containers.flatMap(x=>x.mounts.filter(m=>!m.readOnly).map(m=>m.source));
    await resolveStoreMode(signal);
    // Without any container there is no image to compare one with.
    const [rows,images]=await together<[any[],VerifiedDockerImageIdentity[]]>(signal,[either=>inspectRows(ids,either),
      either=>ids.length?together(either,config.containers.map(spec=>(each:AbortSignal)=>resolveSpecImage(spec,each))):Promise.resolve([])]);
    for(const row of rows) {
      const touches=row.Mounts.some((m:any)=>roots.some(r=>writesTo(m,r)));
      assert(!touches || config.containers.some(x=>row.Name==="/"+x.name),"unregistered_state_writer");
    }
    const resources=[];
    for(const [index,spec] of config.containers.entries()) resources.push({spec,actual:await owned(spec,rows,signal,images[index])});
    const machine=(await readFile("/etc/machine-id","utf8")).trim();assert(/^[a-f0-9]{32}$/.test(machine));
    const fingerprint=canonicalDigest({machineId:machine,daemonId:config.daemonId,installationId:config.installationId,stateRoot:config.stateRoot});
    return {engine,result:{fingerprint,resources,platform:platform(),architecture:arch()}};
  }
  type Inspected=Awaited<ReturnType<typeof inspectWithEngine>>["result"];
  /** What this controller itself answered, and nothing a caller made up. */
  const answers=new WeakSet<object>();
  /** An authority check has just asked Docker the same questions. Use what it
   * returned instead of asking again with nothing in between. */
  const orInspect=async(checked:unknown,signal:AbortSignal):Promise<Inspected>=>
    typeof checked==="object" && checked!==null && answers.has(checked)?checked as Inspected:inspect(signal);
  async function inspect(signal:AbortSignal) {
    return (await inspectWithEngine(signal)).result;
  }
  return {
    /** Whether exactly this start of a container is over. A container that Docker
     * no longer lists in any state runs nothing and never returns: ids are not
     * given twice. An updater removes one like that. No answer proves nothing. */
    async startEnded(started:ContainerInstance,signal:AbortSignal):Promise<boolean> {
      // Any other text would be missing from every list.
      assert(/^[a-f0-9]{64}$/.test(started.id),"container_id_invalid");
      const {ids}=await askEngineAndIds(signal);
      if(!ids.includes(started.id))return true;
      const {resources}=await inspect(signal);
      return containerStartEnded(started,resources.find(row=>row.spec.key===started.key)?.actual);
    },
    /** False once Docker listens on another socket file than at the beginning. */
    async socketUnchanged() {
      const now=await lstat(config.socket);return now.dev===socket.dev && now.ino===socket.ino;
    },
    config,command,inspect,inspectStateRootWriters,inspectStateWriterConflicts,
    async inspectHost(signal:AbortSignal) {
      const {engine,result}=await inspectWithEngine(signal),operatingSystem=await readFile("/etc/os-release","utf8");
      // Distribution branding is evidence, not an application capability. The
      // selected daemon, native binaries, permissions, mounts and actual host
      // journey remain independently checked; this is not universal support.
      const supported=result.platform==="linux" && result.architecture==="x64" && engine.OSType==="linux" &&
        ["x86_64","amd64"].includes(engine.Architecture);
      const answer={...result,operatingSystem,runtime:{dockerVersion:engine.ServerVersion,kernelVersion:engine.KernelVersion,
        storageDriver:engine.Driver,cgroupVersion:engine.CgroupVersion},supported,
        corrections:supported?[]:["The selected runtime requires a Linux amd64 host and Linux amd64 Docker daemon."]};
      answers.add(answer);return answer;
    },
    async create(signal:AbortSignal,assertCurrent:()=>Promise<unknown>) {
      assert(typeof assertCurrent==="function","actual_current_effect_authority_required");
      const checked=await assertCurrent();assert(!signal.aborted,"native_effect_cancelled");
      await assertStartAllowed(config.maintenanceDirectory);
      const before=await orInspect(checked,signal);assert(before.resources.every(x=>x.actual===null),"fresh_create_refuses_adoption");
      for(const spec of config.containers) {
        await lease.assertHeld();await assertStartAllowed(config.maintenanceDirectory);
        assert(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(spec.name) && /^sha256:[a-f0-9]{64}$/.test(spec.imageId));
        assert(/^[0-9]+:[0-9]+$/.test(spec.user) && spec.user.split(":").every(x=>Number(x)>0) && spec.argv.length>0 && spec.roles.length>0);
        assert(/^[a-f0-9]{64}$/.test(spec.network),"explicit_private_bridge_network_id_required");
        const network=JSON.parse((await command(["network","inspect",spec.network],signal)).text)[0];
        assert(network.Id===spec.network && network.Driver==="bridge" && network.Scope==="local","actual_local_bridge_required");
        for(const mount of spec.mounts){assert(mount.source.startsWith("/") && !mount.source.includes(",") && mount.target.startsWith("/") && !mount.target.includes(","));
          assert(!["/proc","/sys","/dev"].some(x=>mount.target===x || mount.target.startsWith(x+"/")),"protected_system_mount_refused");
          const allowed=mount.readOnly?config.allowedReadOnlyRoots:config.allowedWritableRoots;
          assert(allowed.some(x=>mount.source===x || mount.source.startsWith(x+"/")),"unapproved_mount_root");
          assert.equal(await realpath(mount.source),mount.source);
        }
        const identity=await resolveSpecImage(spec,signal);
        const args=["container","create","--pull=never","--name",spec.name,"--hostname",spec.name,"--read-only","--cap-drop=ALL",
          "--security-opt=no-new-privileges","--restart=no",...CONTAINER_LOG_LIMITS,"--user",spec.user,"--network",spec.network,
          "--label","io.pirate.installation="+config.installationId,"--label","io.pirate.resource="+spec.key];
        for(const m of spec.mounts)args.push("--mount","type=bind,src="+m.source+",dst="+m.target+(m.readOnly?",readonly":""));
        for(const p of spec.ports){assert(/^[0-9.]+$/.test(p.ip) && p.host>0 && p.host<=65535 && p.container>0 && p.container<=65535);args.push("--publish",p.ip+":"+p.host+":"+p.container);}
        args.push("--entrypoint",spec.argv[0]!,identity.daemonImageId,...spec.argv.slice(1));
        await lease.record("container-create-intent",{resourceKey:spec.key,name:spec.name,configurationDigest:spec.configurationDigest});
        // Any lost reply retains intent and named resource; never silently rerun.
        const result=await command(args,signal,90,assertCurrent),id=result.text.trim();assert(/^[a-f0-9]{64}$/.test(id));
        const actual=JSON.parse((await command(["inspect","--type","container",id],signal)).text)[0];
        assert(actual && actual.Id===id,"created_container_mismatch");
        assertContainerMatchesSpecImage(actual,identity,spec.configurationDigest,"created_container_mismatch");
        await createJSON(config.resourceDirectory,evidenceId(spec.key),{id,key:spec.key,name:spec.name,
          installationId:config.installationId,configurationDigest:spec.configurationDigest,operationId:lease.operationId});
      }
      return inspect(signal);
    },
    /** `checked` is an authority check that the caller has just made. Every
     * container start still makes its own right before it. */
    async start(signal:AbortSignal,assertCurrent:()=>Promise<unknown>,checked?:unknown) {
      assert(typeof assertCurrent==="function","actual_current_effect_authority_required");
      checked??=await assertCurrent();assert(!signal.aborted,"native_effect_cancelled");
      const snapshot=await orInspect(checked,signal);
      let started=false;
      for(const row of [...snapshot.resources].sort((a,b)=>Number(a.spec.ingress)-Number(b.spec.ingress))) {
        assert(row.actual,"missing_original_resource");await assertStartAllowed(config.maintenanceDirectory);
        assert(!row.actual.State.Paused && !row.actual.State.Restarting && !row.actual.State.Dead);
        if(!row.actual.State.Running){started=true;await command(["container","start",row.actual.Id],signal,45,assertCurrent);}
      }
      const after=started?await inspect(signal):snapshot;assert(after.resources.every(x=>x.actual?.State.Running),"required_service_not_running");
      return after;
    },
    /** Whether somebody asked Docker to stop this container since it last started.
     * A crash, a kill for memory or a restart of Docker leaves no such event. */
    async stoppedByHand(actual:any,signal:AbortSignal):Promise<boolean> {
      // To the millisecond: a whole second would leave out a stop within this one.
      // It has passed once Docker reads it, so Docker does not wait for more.
      const now=Date.now(),started=String(actual.State.StartedAt);
      const since=Date.parse(started)<now?started:((now-60_000)/1000).toFixed(3); // The clock may have been set back.
      return (await command(["events","--since",since,"--until",(now/1000).toFixed(3),"--filter","type=container",
        "--filter","container="+actual.Id,"--filter","event=stop","--format","{{json .Action}}"],signal)).text.trim()!=="";
    },
    async stopForRestart(signal:AbortSignal,assertCurrent:()=>Promise<unknown>) {
      assert(typeof assertCurrent==="function","actual_current_effect_authority_required");
      const checked=await assertCurrent();assert(!signal.aborted,"native_effect_cancelled");
      await assertStartAllowed(config.maintenanceDirectory);
      const before=await orInspect(checked,signal),stopped:Array<{key:string;id:string}>=[];
      for(const row of [...before.resources].sort((a,b)=>Number(b.spec.ingress)-Number(a.spec.ingress))) {
        assert(row.actual,"missing_original_resource");
        await assertStartAllowed(config.maintenanceDirectory);
        assert(!row.actual.State.Paused && !row.actual.State.Restarting && !row.actual.State.Dead,"web2_publishing_activation_state_ambiguous");
        if(row.actual.State.Running) {
          const observer=requireObserverHostFrame(lease.holder,await processIdentity(process.pid));
          const evidence=containerProcessEvidence(observer,row.actual.Id,row.actual.State.Pid,await processIdentity(row.actual.State.Pid));
          await lease.record("controller-writer-observed",evidence);
          await command(["container","stop","--time","30",row.actual.Id],signal,Math.ceil(CONTAINER_STOP_BUDGET_MS/1000),assertCurrent);
          stopped.push({key:row.spec.key,id:row.actual.Id});
        }
      }
      const after=await inspect(signal);
      assert(after.resources.every(x=>x.actual && !x.actual.State.Running && x.actual.State.Pid===0 && !x.actual.State.Paused && !x.actual.State.Restarting && !x.actual.State.Dead),"writers_not_cleanly_stopped");
      await lease.record("controller-restart-stop-completed",{installationId:config.installationId,stopped});
      return after;
    },
    /** With `acceptKilled`, a container that had to be killed also counts as
     * stopped. Only for a caller that then checks the databases it left. */
    async stop(signal:AbortSignal,assertCurrent:()=>Promise<void>,options?:{acceptKilled?:boolean}) {
      assert(typeof assertCurrent==="function","actual_current_effect_authority_required");
      await assertCurrent();assert(!signal.aborted,"native_effect_cancelled");
      const maintenance=await createMaintenanceGuard(config.maintenanceDirectory,lease);await maintenance.enterMaintenance();
      const before=await inspect(signal),processes=[];
      for(const row of [...before.resources].sort((a,b)=>Number(b.spec.ingress)-Number(a.spec.ingress))) {
        assert(row.actual,"missing_original_resource");
        if(row.actual.State.Running) {
          const observer=requireObserverHostFrame(lease.holder,await processIdentity(process.pid));
          const evidence=containerProcessEvidence(observer,row.actual.Id,row.actual.State.Pid,await processIdentity(row.actual.State.Pid));
          processes.push(evidence.containerProcess);await lease.record("controller-writer-observed",evidence);
          await command(["container","stop","--time","30",row.actual.Id],signal,45,assertCurrent);
        }
      }
      const scans=[];
      for(let n=0;n<2;n++){
        await maintenance.assertMaintenanceHeld();const state=await inspect(signal);
        assert(state.resources.every(x=>x.actual && !x.actual.State.Running && x.actual.State.Pid===0 &&
          !x.actual.State.Paused && !x.actual.State.Restarting && !x.actual.State.Dead &&
          (options?.acceptKilled===true || x.actual.State.ExitCode===0)),"writers_not_cleanly_stopped");
        scans.push({resources:state.resources.map(x=>({key:x.spec.key,id:x.actual.Id,state:x.actual.State})),
          lifetimes:await Promise.all([...processes,...config.hostWriters].map(async p=>requireLifetimeAbsent(p,await processIdentity(p.hostPid))))});
      }
      const receipt=await lease.record("whole-installed-writer-barrier",{scans,installationId:config.installationId});
      return {receipt,scans,maintenance};
    },
    async retireStopped(signal:AbortSignal,assertCurrent:()=>Promise<void>) {
      assert(typeof assertCurrent==="function","actual_current_effect_authority_required");
      await assertCurrent();assert(!signal.aborted,"native_effect_cancelled");
      // The upgrade has backed up and checked the databases by now, so how the
      // container ended no longer matters.
      // Maintenance guard MUST be held before retiring stopped containers so no
      // concurrent start can race container removal. Durable state roots are untouched.
      const guardFile=await privateFile(join(config.maintenanceDirectory,"maintenance-guard.json"),65536);
      await guardFile.close();
      const rows=await all(signal),retired:Array<{key:string;id:string}>=[];
      for(const spec of config.containers) {
        const resourcePath=join(config.resourceDirectory,evidenceId(spec.key)+".json");
        const found=rows.filter(x=>x.Name==="/"+spec.name);
        assert(found.length<=1,"ambiguous_container_name");
        if(!found.length) {
          await unlink(resourcePath).catch((err)=>{if((err as NodeJS.ErrnoException).code!=="ENOENT")throw err;});
          await syncDirectory(config.resourceDirectory);
          continue;
        }
        const actual=await owned(spec,rows,signal);
        // Docker calls a container dead when its removal was cut. It can never
        // start again, and a second removal finishes the first.
        assert(actual && !actual.State.Running && actual.State.Pid===0 &&
          !actual.State.Paused && !actual.State.Restarting,"writers_not_cleanly_stopped");
        await lease.record("container-retire-intent",{resourceKey:spec.key,name:spec.name,id:actual.Id});
        await command(["container","rm",actual.Id],signal,45,assertCurrent);
        await unlink(resourcePath).catch((err)=>{if((err as NodeJS.ErrnoException).code!=="ENOENT")throw err;});
        await syncDirectory(config.resourceDirectory);
        retired.push({key:spec.key,id:actual.Id});
      }
      const after=await inspect(signal);
      assert(after.resources.every(x=>x.actual===null),"retired_container_still_present");
      await lease.record("controller-retire-stopped-completed",{installationId:config.installationId,retired});
      return {retired};
    },
    /** Restore-only stop barrier: authenticates owned containers via owned(),
     * stops any running container under maintenance-guard.json, and accepts
     * already-exited / OOM / non-zero containers as long as they are neither
     * running, restarting, nor paused and Pid === 0. */
    async stopForRestore(signal:AbortSignal,assertCurrent:()=>Promise<void>) {
      assert(typeof assertCurrent==="function","actual_current_effect_authority_required");
      await assertCurrent();assert(!signal.aborted,"native_effect_cancelled");
      const maintenance=await createMaintenanceGuard(config.maintenanceDirectory,lease);await maintenance.enterMaintenance();
      const beforeRows=await all(signal),processes=[];
      const beforeResources:Array<{spec:InstalledContainer;actual:any}>=[];
      for(const spec of config.containers) beforeResources.push({spec,actual:await owned(spec,beforeRows,signal)});
      for(const row of [...beforeResources].sort((a,b)=>Number(b.spec.ingress)-Number(a.spec.ingress))) {
        if(!row.actual) continue;
        assert(!row.actual.State.Paused && !row.actual.State.Restarting,"writers_not_cleanly_stopped");
        if(row.actual.State.Running) {
          const observer=requireObserverHostFrame(lease.holder,await processIdentity(process.pid));
          const evidence=containerProcessEvidence(observer,row.actual.Id,row.actual.State.Pid,await processIdentity(row.actual.State.Pid));
          processes.push(evidence.containerProcess);await lease.record("controller-writer-observed",evidence);
          try {
            await command(["container","stop","--time","30",row.actual.Id],signal,45,assertCurrent);
          } catch(err) {
            // If the container crashed/exited right as stop ran, re-verify in scans below.
            const recheckRows=await all(signal);
            const rechecked=await owned(row.spec,recheckRows,signal);
            if(!rechecked || rechecked.State.Running || rechecked.State.Restarting || rechecked.State.Pid!==0) throw err;
          }
        }
      }
      const scans=[];
      let observed:Array<{
        key:string;name:string;id:string|null;status:string|null;
        exitCode:number|null;pid:number;oomKilled:boolean;
        startedAt:string|null;finishedAt:string|null;
      }>=[];
      for(let n=0;n<2;n++){
        await maintenance.assertMaintenanceHeld();
        const rows=await all(signal);
        const resources:Array<{spec:InstalledContainer;actual:any}>=[];
        for(const spec of config.containers) resources.push({spec,actual:await owned(spec,rows,signal)});
        assert(resources.every(x=>x.actual===null || (!x.actual.State.Running && !x.actual.State.Restarting && !x.actual.State.Paused && x.actual.State.Pid===0)),"writers_not_cleanly_stopped");
        observed=resources.map(x=>x.actual?{
          key:x.spec.key,
          name:x.spec.name,
          id:String(x.actual.Id),
          status:typeof x.actual.State.Status==="string"?x.actual.State.Status:null,
          exitCode:typeof x.actual.State.ExitCode==="number"?x.actual.State.ExitCode:null,
          pid:Number(x.actual.State.Pid??0),
          oomKilled:Boolean(x.actual.State.OOMKilled),
          startedAt:typeof x.actual.State.StartedAt==="string"?x.actual.State.StartedAt:null,
          finishedAt:typeof x.actual.State.FinishedAt==="string"?x.actual.State.FinishedAt:null,
        }:{
          key:x.spec.key,name:x.spec.name,id:null,status:null,exitCode:null,pid:0,oomKilled:false,startedAt:null,finishedAt:null,
        });
        scans.push({resources:resources.map(x=>({key:x.spec.key,id:x.actual?.Id??null,state:x.actual?.State??null})),
          lifetimes:await Promise.all([...processes,...config.hostWriters].map(async p=>requireLifetimeAbsent(p,await processIdentity(p.hostPid))))});
      }
      const receipt=await lease.record("whole-installed-writer-barrier-restore",{scans,installationId:config.installationId});
      return {receipt,scans,maintenance,observed};
    },
    /** Restore-only retirement of stopped/crashed/OOM successor containers.
     * Always reconciles and unlinks matching controller resource records even
     * if Docker removal already completed before a prior crash or lost reply. */
    async retireStoppedForRestore(signal:AbortSignal,assertCurrent:()=>Promise<void>) {
      assert(typeof assertCurrent==="function","actual_current_effect_authority_required");
      await assertCurrent();assert(!signal.aborted,"native_effect_cancelled");
      const guardFile=await privateFile(join(config.maintenanceDirectory,"maintenance-guard.json"),65536);
      await guardFile.close();
      const rows=await all(signal),retired:Array<{key:string;id:string|null;unlinkedRecordOnly?:boolean}>=[];
      for(const spec of config.containers) {
        const resourcePath=join(config.resourceDirectory,evidenceId(spec.key)+".json");
        const found=rows.filter(x=>x.Name==="/"+spec.name);
        assert(found.length<=1,"ambiguous_container_name");
        if(!found.length) {
          let recorded:{name?:string;key?:string;id?:string}|null=null;
          try { recorded=await readPrivateJSON<{name?:string;key?:string;id?:string}>(resourcePath); }
          catch(err){ if((err as NodeJS.ErrnoException).code!=="ENOENT")throw err; }
          if(recorded && recorded.name===spec.name && recorded.key===spec.key) {
            await unlink(resourcePath).catch((err)=>{if((err as NodeJS.ErrnoException).code!=="ENOENT")throw err;});
            await syncDirectory(config.resourceDirectory);
            retired.push({key:spec.key,id:recorded.id??null,unlinkedRecordOnly:true});
          }
          continue;
        }
        const actual=await owned(spec,rows,signal);
        assert(actual && !actual.State.Running && !actual.State.Restarting && !actual.State.Paused && actual.State.Pid===0,"writers_not_cleanly_stopped");
        await lease.record("container-retire-restore-intent",{resourceKey:spec.key,name:spec.name,id:actual.Id,exitCode:actual.State.ExitCode});
        try {
          await command(["container","rm",actual.Id],signal,45,assertCurrent);
        } catch(rmErr) {
          // Handle lost acknowledgement / disappearance after Docker removal idempotently.
          const postRows=await all(signal);
          const stillPresent=postRows.some(x=>x.Id===actual.Id || x.Name==="/"+spec.name);
          if(stillPresent) throw rmErr;
        }
        await unlink(resourcePath).catch((err)=>{if((err as NodeJS.ErrnoException).code!=="ENOENT")throw err;});
        await syncDirectory(config.resourceDirectory);
        retired.push({key:spec.key,id:actual.Id});
      }
      const afterRows=await all(signal);
      for(const spec of config.containers) {
        assert(!afterRows.some(x=>x.Name==="/"+spec.name),"retired_container_still_present");
      }
      await lease.record("controller-retire-stopped-for-restore-completed",{installationId:config.installationId,retired});
      return {retired};
    },
    async preflightSuccessorForUpgrade(signal:AbortSignal,assertCurrent:()=>Promise<void>) {
      assert(typeof assertCurrent==="function","actual_current_effect_authority_required");
      await assertCurrent();assert(!signal.aborted,"native_effect_cancelled");
      await daemon(signal);
      const verified:Array<{key:string;imageId:string;configurationDigest:string}>=[];
      for(const spec of config.containers) {
        await lease.assertHeld();assert(!signal.aborted,"native_effect_cancelled");
        assert(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(spec.name) && /^sha256:[a-f0-9]{64}$/.test(spec.imageId));
        assert(/^[0-9]+:[0-9]+$/.test(spec.user) && spec.user.split(":").every(x=>Number(x)>0) && spec.argv.length>0 && spec.roles.length>0);
        assert(/^[a-f0-9]{64}$/.test(spec.network),"explicit_private_bridge_network_id_required");
        const network=JSON.parse((await command(["network","inspect",spec.network],signal)).text)[0];
        assert(network.Id===spec.network && network.Driver==="bridge" && network.Scope==="local","actual_local_bridge_required");
        for(const mount of spec.mounts){assert(mount.source.startsWith("/") && !mount.source.includes(",") && mount.target.startsWith("/") && !mount.target.includes(","));
          assert(!["/proc","/sys","/dev"].some(x=>mount.target===x || mount.target.startsWith(x+"/")),"protected_system_mount_refused");
          const allowed=mount.readOnly?config.allowedReadOnlyRoots:config.allowedWritableRoots;
          assert(allowed.some(x=>mount.source===x || mount.source.startsWith(x+"/")),"unapproved_mount_root");
          assert.equal(await realpath(mount.source),mount.source);
        }
        // Verify packaged successor image exists locally on the daemon before stopping gen-1.
        const identity=await resolveSpecImage(spec,signal);
        if(identity.storeMode===DOCKER_STORE_CLASSIC) {
          const imgRows=JSON.parse((await command(["inspect","--type","image",identity.daemonImageId],signal)).text);
          assert(Array.isArray(imgRows) && imgRows.length===1,"successor_image_missing_on_daemon");
          verifyDaemonImageForSpec({storeMode:identity.storeMode,canonicalImageId:spec.imageId,binding:null,daemonImage:imgRows[0]});
        }
        // Verify daemon-effective container Config matches the signed configurationDigest
        // via a zero-mount, non-starting probe container removed immediately in finally.
        const probeName=`${spec.name.slice(0,72)}-pf-${randomBytes(6).toString("hex")}`;
        const args=["container","create","--pull=never","--name",probeName,"--hostname",spec.name,"--read-only","--cap-drop=ALL",
          "--security-opt=no-new-privileges","--restart=no",...CONTAINER_LOG_LIMITS,"--user",spec.user,"--network",spec.network,
          "--label","io.pirate.installation="+config.installationId,"--label","io.pirate.resource="+spec.key];
        for(const p of spec.ports){assert(/^[0-9.]+$/.test(p.ip) && p.host>0 && p.host<=65535 && p.container>0 && p.container<=65535);args.push("--publish",p.ip+":"+p.host+":"+p.container);}
        args.push("--entrypoint",spec.argv[0]!,identity.daemonImageId,...spec.argv.slice(1));
        const probeId=(await command(args,signal,45,assertCurrent)).text.trim();
        assert(/^[a-f0-9]{64}$/.test(probeId),"successor_preflight_probe_invalid");
        try {
          const probe=JSON.parse((await command(["inspect","--type","container",probeId],signal)).text)[0];
          assert(probe && probe.Id===probeId,"successor_daemon_config_digest_mismatch");
          assertContainerMatchesSpecImage(probe,identity,spec.configurationDigest,"successor_daemon_config_digest_mismatch");
          verified.push({key:spec.key,imageId:spec.imageId,configurationDigest:spec.configurationDigest});
        } finally {
          await command(["container","rm",probeId],AbortSignal.timeout(45_000),45,assertCurrent).catch(()=>{});
        }
      }
      await lease.record("controller-successor-preflight-verified",{installationId:config.installationId,verified});
      return {verified};
    },
    /** Strictly read-only inspection of successor containers for rollback safety.
     * Matches containers by name and installation/resource labels directly via
     * all(signal) without requiring a persisted resource evidence file (which may
     * be absent after a lost docker create reply). Zero side effects. */
    async inspectRollbackSafety(signal:AbortSignal) {
      assert(!signal.aborted,"native_effect_cancelled");
      const rows=await all(signal);
      return config.containers.map(spec=>{
        const found=rows.filter(x=>x.Name==="/"+spec.name);
        assert(found.length<=1,"ambiguous_container_name");
        if(!found.length) return {spec,actual:null as any};
        const row=found[0];
        assert(row.Config.Labels["io.pirate.installation"]===config.installationId &&
          row.Config.Labels["io.pirate.resource"]===spec.key,"container_identity_or_config_conflict");
        return {spec,actual:row};
      });
    },
    async removeUnstartedOrStoppedForRollback(signal:AbortSignal,assertCurrent:()=>Promise<void>,onBeforeEffect?:()=>Promise<void>) {
      assert(typeof assertCurrent==="function","actual_current_effect_authority_required");
      await assertCurrent();assert(!signal.aborted,"native_effect_cancelled");
      const rows=await all(signal),removed:Array<{key:string;id:string}>=[];
      const toRemove:Array<{spec:(typeof config.containers)[number];row:any;resourcePath:string}>=[];
      const staleEvidence:Array<{spec:(typeof config.containers)[number];resourcePath:string}>=[];
      // Pass 1: validate EVERY container read-only before applying any removal or unlink,
      // so a started successor container produces a zero-effect refusal.
      for(const spec of config.containers) {
        const resourcePath=join(config.resourceDirectory,evidenceId(spec.key)+".json");
        const found=rows.filter(x=>x.Name==="/"+spec.name);
        assert(found.length<=1,"ambiguous_container_name");
        if(!found.length) {
          try {
            const recorded=await readPrivateJSON<{name?:string;key?:string}>(resourcePath);
            if(recorded.name===spec.name) staleEvidence.push({spec,resourcePath});
          } catch(err){ if((err as NodeJS.ErrnoException).code!=="ENOENT")throw err; }
          continue;
        }
        const row=found[0];
        assert(row.Config.Labels["io.pirate.installation"]===config.installationId &&
          row.Config.Labels["io.pirate.resource"]===spec.key,"container_identity_or_config_conflict");
        assert((row.State.Status==="created" || row.State.Dead) && !row.State.Running && row.State.Pid===0 &&
          (!row.State.StartedAt || row.State.StartedAt.startsWith("0001-01-01")),
          "rollback_successor_already_started");
        toRemove.push({spec,row,resourcePath});
      }
      if((toRemove.length>0 || staleEvidence.length>0) && onBeforeEffect) await onBeforeEffect();
      for(const {resourcePath} of staleEvidence) {
        await unlink(resourcePath).catch((err)=>{if((err as NodeJS.ErrnoException).code!=="ENOENT")throw err;});
        await syncDirectory(config.resourceDirectory);
      }
      for(const {spec,row,resourcePath} of toRemove) {
        await lease.record("container-rollback-remove-intent",{resourceKey:spec.key,name:spec.name,id:row.Id});
        await command(["container","rm",row.Id],signal,45,assertCurrent);
        await unlink(resourcePath).catch((err)=>{if((err as NodeJS.ErrnoException).code!=="ENOENT")throw err;});
        await syncDirectory(config.resourceDirectory);
        removed.push({key:spec.key,id:row.Id});
      }
      return {removed};
    },
    async reconcileCreatedForUpgrade(signal:AbortSignal,assertCurrent:()=>Promise<void>,options?:{allowStopped?:boolean}) {
      assert(typeof assertCurrent==="function","actual_current_effect_authority_required");
      await assertCurrent();assert(!signal.aborted,"native_effect_cancelled");
      await assertStartAllowed(config.maintenanceDirectory);
      const rows=await all(signal),roots=config.containers.flatMap(x=>x.mounts.filter(m=>!m.readOnly).map(m=>m.source));
      await resolveStoreMode(signal);
      let anyAlreadyStarted=false;
      for(const row of rows) {
        const touches=row.Mounts.some((m:any)=>roots.some(r=>writesTo(m,r)));
        assert(!touches || config.containers.some(x=>row.Name==="/"+x.name),"unregistered_state_writer");
      }
      for(const spec of config.containers) {
        await lease.assertHeld();await assertStartAllowed(config.maintenanceDirectory);
        const identity=await resolveSpecImage(spec,signal);
        const found=rows.filter(x=>x.Name==="/"+spec.name);
        assert(found.length<=1,"ambiguous_container_name");
        if(found[0]?.State.Dead) {
          const [row]=found.splice(0);
          assert(row.Config.Labels["io.pirate.installation"]===config.installationId &&
            row.Config.Labels["io.pirate.resource"]===spec.key && !row.State.Running && row.State.Pid===0,"container_identity_or_config_conflict");
          if(row.State.StartedAt && !row.State.StartedAt.startsWith("0001-01-01"))anyAlreadyStarted=true;
          await lease.record("container-finish-removal-intent",{resourceKey:spec.key,name:spec.name,id:row.Id});
          await command(["container","rm",row.Id],signal,45,assertCurrent);
        }
        if(found.length===1) {
          const row=found[0];
          assert(row.Config.Labels["io.pirate.installation"]===config.installationId &&
            row.Config.Labels["io.pirate.resource"]===spec.key,"container_identity_or_config_conflict");
          assertContainerMatchesSpecImage(row,identity,spec.configurationDigest,"container_identity_or_config_conflict");
          if(identity.storeMode!==DOCKER_STORE_CLASSIC) {
            const fullRow=JSON.parse((await command(["inspect","--type","container",row.Id],signal)).text)[0];
            assert(fullRow && fullRow.Id===row.Id,"container_identity_or_config_conflict");
            assertContainerMatchesSpecImage(fullRow,identity,spec.configurationDigest,"container_identity_or_config_conflict");
          }
          assert(row.HostConfig.Privileged===false && row.HostConfig.ReadonlyRootfs===true && row.HostConfig.PidMode!=="host" &&
            row.HostConfig.RestartPolicy.Name==="no" && row.HostConfig.CapDrop.includes("ALL"),"container_privilege_or_restart_policy_changed");
          assert.deepEqual(row.Mounts.map((m:any)=>({source:m.Source,target:m.Destination,readOnly:!m.RW})).sort((a:any,b:any)=>a.target<b.target?-1:1),
            [...spec.mounts].sort((a,b)=>a.target<b.target?-1:1),"container_state_mounts_changed");
          const validState=row.State.Status==="created" || (options?.allowStopped===true && (row.State.Status==="exited" || row.State.Running===true));
          assert(validState && !row.State.Paused && !row.State.Restarting && !row.State.Dead,
            "reconcile_created_state_invalid");
          if(row.State.Status!=="created" || row.State.Running===true ||
            (typeof row.State.StartedAt==="string" && row.State.StartedAt.length>0 && !row.State.StartedAt.startsWith("0001-01-01"))) {
            anyAlreadyStarted=true;
          }
          const resourcePath=join(config.resourceDirectory,evidenceId(spec.key)+".json");
          let existing: {id:string;key:string} | null = null;
          try { existing=await readPrivateJSON<{id:string;key:string}>(resourcePath); }
          catch(err){ if((err as NodeJS.ErrnoException).code!=="ENOENT")throw err; }
          if(existing) {
            assert(existing.id===row.Id && existing.key===spec.key,"original_resource_binding_changed");
          } else {
            // Its configuration digest covers neither. Another binding could open the internal port to everyone.
            const ports:Record<string,{HostIp:string;HostPort:string}[]>={};
            for(const p of spec.ports)(ports[p.container+"/tcp"]??=[]).push({HostIp:p.ip,HostPort:String(p.host)});
            assert(row.HostConfig.NetworkMode===spec.network && canonicalDigest(row.HostConfig.PortBindings ?? {})===canonicalDigest(ports),
              "container_network_or_ports_changed");
            await createJSON(config.resourceDirectory,evidenceId(spec.key),{id:row.Id,key:spec.key,name:spec.name,
              installationId:config.installationId,configurationDigest:spec.configurationDigest,operationId:lease.operationId});
          }
          continue;
        }
        // Create missing container spec one at a time so partial multi-container creates recover cleanly.
        // A cut right after `docker rm` leaves the record of the container that is gone.
        await unlink(join(config.resourceDirectory,evidenceId(spec.key)+".json"))
          .catch((err)=>{if((err as NodeJS.ErrnoException).code!=="ENOENT")throw err;});
        await syncDirectory(config.resourceDirectory);
        assert(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(spec.name) && /^sha256:[a-f0-9]{64}$/.test(spec.imageId));
        assert(/^[0-9]+:[0-9]+$/.test(spec.user) && spec.user.split(":").every(x=>Number(x)>0) && spec.argv.length>0 && spec.roles.length>0);
        assert(/^[a-f0-9]{64}$/.test(spec.network),"explicit_private_bridge_network_id_required");
        const network=JSON.parse((await command(["network","inspect",spec.network],signal)).text)[0];
        assert(network.Id===spec.network && network.Driver==="bridge" && network.Scope==="local","actual_local_bridge_required");
        for(const mount of spec.mounts){assert(mount.source.startsWith("/") && !mount.source.includes(",") && mount.target.startsWith("/") && !mount.target.includes(","));
          assert(!["/proc","/sys","/dev"].some(x=>mount.target===x || mount.target.startsWith(x+"/")),"protected_system_mount_refused");
          const allowed=mount.readOnly?config.allowedReadOnlyRoots:config.allowedWritableRoots;
          assert(allowed.some(x=>mount.source===x || mount.source.startsWith(x+"/")),"unapproved_mount_root");
          assert.equal(await realpath(mount.source),mount.source);
        }
        const args=["container","create","--pull=never","--name",spec.name,"--hostname",spec.name,"--read-only","--cap-drop=ALL",
          "--security-opt=no-new-privileges","--restart=no",...CONTAINER_LOG_LIMITS,"--user",spec.user,"--network",spec.network,
          "--label","io.pirate.installation="+config.installationId,"--label","io.pirate.resource="+spec.key];
        for(const m of spec.mounts)args.push("--mount","type=bind,src="+m.source+",dst="+m.target+(m.readOnly?",readonly":""));
        for(const p of spec.ports){assert(/^[0-9.]+$/.test(p.ip) && p.host>0 && p.host<=65535 && p.container>0 && p.container<=65535);args.push("--publish",p.ip+":"+p.host+":"+p.container);}
        args.push("--entrypoint",spec.argv[0]!,identity.daemonImageId,...spec.argv.slice(1));
        await lease.record("container-create-intent",{resourceKey:spec.key,name:spec.name,configurationDigest:spec.configurationDigest});
        const result=await command(args,signal,90,assertCurrent),id=result.text.trim();assert(/^[a-f0-9]{64}$/.test(id));
        const actual=JSON.parse((await command(["inspect","--type","container",id],signal)).text)[0];
        assert(actual && actual.Id===id,"created_container_mismatch");
        assertContainerMatchesSpecImage(actual,identity,spec.configurationDigest,"created_container_mismatch");
        await createJSON(config.resourceDirectory,evidenceId(spec.key),{id,key:spec.key,name:spec.name,
          installationId:config.installationId,configurationDigest:spec.configurationDigest,operationId:lease.operationId});
      }
      return { ...(await inspect(signal)), anyAlreadyStarted };
    },
    async dispose(){closed=true;} // No resource deletion, signal, lease/fence release.
  };
}

