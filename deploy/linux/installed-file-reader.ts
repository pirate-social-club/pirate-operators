import {availableParallelism} from "node:os";
import {Worker} from "node:worker_threads";

/** What one file was when it was read. The caller compares all of it. */
export interface InstalledFileReading {
  state:string;regular:boolean;writable:boolean;realPath:string;sha256:string;
}
/** Runs in a thread of its own, one for each processor core. It is plain
 * JavaScript in a string so that it needs no loader and reads no release file
 * before that file is checked. The state is read before the contents. */
const READER=`
const {parentPort}=require("node:worker_threads"),{createHash}=require("node:crypto");
const {closeSync,lstatSync,openSync,readSync,realpathSync}=require("node:fs");
const buffer=Buffer.allocUnsafeSlow(1024*1024);
function read(path){
  const s=lstatSync(path,{bigint:true}),regular=s.isFile(),reading={
    state:[s.dev,s.ino,s.size,s.mode,s.nlink,s.mtimeNs,s.ctimeNs].join(":"),
    regular,writable:(s.mode&0o222n)!==0n,realPath:realpathSync.native(path),sha256:""};
  // Only a regular file is opened. Anything else could block, and is refused.
  if(!regular)return reading;
  const hash=createHash("sha256"),file=openSync(path,"r");
  try{
    for(;;){
      const bytes=readSync(file,buffer,0,buffer.byteLength,null);
      if(bytes===0)break;
      hash.update(buffer.subarray(0,bytes));
    }
  }finally{closeSync(file);}
  reading.sha256=hash.digest("hex");
  return reading;
}
parentPort.on("message",paths=>{
  try{parentPort.postMessage({readings:paths.map(read)});}
  catch(error){parentPort.postMessage({refused:{message:error.message,code:error.code}});}
});
`;
const PIECE=64;
/** Reads and hashes every path on all cores and hands each reading to `accept`.
 * The first refusal or failed read ends it. No thread is left when it returns
 * or throws, and the memory for reading goes with them. */
export async function readInstalledFiles(paths:readonly string[],
  accept:(index:number,reading:InstalledFileReading)=>void,signal?:AbortSignal) {
  signal?.throwIfAborted();
  let next=0;
  const count=Math.min(8,availableParallelism(),Math.ceil(paths.length/PIECE));
  // No option, preload or environment of this process reaches the threads.
  const workers=Array.from({length:count},()=>new Worker(READER,{eval:true,execArgv:[],env:{}}));
  const work=(worker:Worker)=>new Promise<void>((resolve,reject)=>{
    let first=0;
    const send=()=>{
      if(next>=paths.length){resolve();return;}
      first=next;next=Math.min(paths.length,next+PIECE);
      worker.postMessage(paths.slice(first,next));
    };
    worker.on("error",reject);
    worker.on("exit",()=>reject(new Error("installed_file_reader_ended")));
    worker.on("message",(answer:{readings:InstalledFileReading[]}|{refused:{message:string;code?:string}})=>{
      try{
        if("refused" in answer)throw Object.assign(new Error(answer.refused.message),{code:answer.refused.code});
        answer.readings.forEach((reading,index)=>accept(first+index,reading));
        send();
      }catch(error){reject(error);}
    });
    send();
  });
  let abort=()=>{};
  const aborted=new Promise<never>((_,reject)=>{
    abort=()=>reject(signal!.reason);
    signal?.addEventListener("abort",abort,{once:true});
  });
  try{await Promise.race([Promise.all(workers.map(work)),aborted]);}
  finally{
    signal?.removeEventListener("abort",abort);
    await Promise.all(workers.map(worker=>worker.terminate()));
  }
}
