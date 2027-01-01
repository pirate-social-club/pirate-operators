import assert from "node:assert/strict";
import {build, type Metafile} from "esbuild";

// Started by Python, a child process, or by a variable import. Some consume
// stdin immediately, so discover their imports without executing them.
export const lateEntries = ["local-install-main", "web2-upgrade-host-facts", "web2-upgrade-approval-cli",
 "community-dance-renderer-main", "web2-drawing-key", "web2-reconcile-pin", "web2-launch"]
 .map(name => ({source:"deploy/linux/"+name+".ts"}));

const python = (folder:string, parts:string) => [
 "deploy/linux/"+folder+"-cli.py",
 ...parts.split(" ").map(name=>"deploy/linux/"+folder+"/"+name+".py"),
];

export const runtimeAssets = [
 "package.json", "package-lock.json", "packages/community-names/v4-registry-artifact.json",
 ...python("web2-host-setup","approval attended base choices compose download first_run host local machine names private readiness record release room site space start supervisor units updates writer"),
 ...python("web2-upgrade-host","account base clean download host machine names open owner prepare switch units updates"),
 ...["bee-proxy.mjs","viewer-pieces.mjs","install-writer.py","one_server.py","writer_binding.py"]
   .map(name=>"deploy/bee-writer/"+name),
];
export const releaseNote = "deploy/linux/RELEASE-NOTE.txt";

// The managed receiver runs on the host. Its sender and all other harness
// programs stay on the build or operator machine.
export function assertVpsInput(path:string) {
 assert(!/^(central\/|apps\/managed-moderation\/|harness\/(?!managed-install-host\.ts$)|deploy\/linux\/web2-release-build|services\/(hosted-community-|managed-|shared-recognition|recognition-mailbox))/.test(path),
  "vps_input_refused: "+path);
}

export function checkBundle(graph:Metafile) {
 for(const output of Object.values(graph.outputs))for(const [path,input] of Object.entries(output.inputs))
  if(input.bytesInOutput)assertVpsInput(path);
}

// The application producer records every file esbuild reads, including a
// collector used only by the hosted half of the shared revision route. Check
// actual contributions against an independent build of the exact same bytes.
export async function checkApplication(root:string, bytes:Uint8Array) {
 const result=await build({absWorkingDir:root,entryPoints:["services/linux-community.ts"],bundle:true,
  write:false,platform:"browser",format:"esm",target:"es2024",external:["node:*"],minify:true,
  metafile:true,legalComments:"none",logLevel:"silent"});
 assert(Buffer.from(bytes).equals(result.outputFiles[0]!.contents),"vps_application_bytes_changed");
 checkBundle(result.metafile);
}
