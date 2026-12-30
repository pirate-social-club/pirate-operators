export default {
 async fetch(request,env){
  const initialized=await env.STARTUP.fetch("http://private/ready");
  if(initialized.status!==200)return new Response(null,{status:503});
  const url=new URL(request.url),path=url.pathname;
  if(path.startsWith("/_operator/readback/")){
   const key=request.headers.get("X-Pirate-Readback-Key");
   if(!key || !/^[a-f0-9]{64}$/.test(key) || env.READBACK_KEY.length!==64)return new Response(null,{status:404});
   const encoder=new TextEncoder(),a=new Uint8Array(await crypto.subtle.digest("SHA-256",encoder.encode(key))),
     b=new Uint8Array(await crypto.subtle.digest("SHA-256",encoder.encode(env.READBACK_KEY)));
   let mismatch=0;for(let i=0;i<a.length;i++)mismatch|=a[i]^b[i];
   if(mismatch!==0)return new Response(null,{status:404});
   if(path==="/_operator/readback/startup/loaded")return loadedRead(request,url,initialized,env.STARTUP);
   return env.OBSERVER.fetch(request);
  }
  return env.APPLICATION.fetch(request);
 }
};

async function boundedBody(response,limit){
 const reader=response.body.getReader();
 let body="";
 for(;;){
  const part=await reader.read();
  if(part.done)return body;
  if(body.length+part.value.length>limit){void reader.cancel().catch(()=>{});throw Error();}
  body+=String.fromCharCode(...part.value);
 }
}

// The caller supplies a fresh challenge and independently checks the expected
// boot and digest. This echo conveys no ownership or collector admission.
async function loadedRead(request,url,initialized,startup){
 const challenge=request.headers.get("X-Pirate-Loaded-Challenge");
 if(request.method!=="GET" || request.body || url.protocol!=="https:" || url.href!==url.origin+url.pathname ||
    !challenge || !/^[0-9a-f]{64}$/.test(challenge))return new Response(null,{status:404});
 for(const [name] of request.headers){
  if(!["host","connection","accept-encoding","x-pirate-readback-key","x-pirate-loaded-challenge"].includes(name))
   return new Response(null,{status:404});
 }
 try{
  const ready=JSON.parse(await boundedBody(initialized,4096));
  if(ready.initialized!==true || typeof ready.bootId!=="string" || !/^[0-9a-f]{64}$/.test(ready.bootId))throw Error();
  const reply=await startup.fetch("http://private/loaded",{redirect:"manual",signal:AbortSignal.timeout(5000)});
  if(reply.status!==200 || reply.headers.get("content-type")!=="application/json" ||
     reply.headers.get("cache-control")!=="no-store")throw Error();
  const body=await boundedBody(reply,153);
  const {bootId,digest}=JSON.parse(body);
  if(bootId!==ready.bootId || typeof digest!=="string" || !/^[0-9a-f]{64}$/.test(digest) ||
     body!==JSON.stringify({bootId,digest}))throw Error();
  return Response.json({challenge,bootId,digest},{headers:{"cache-control":"no-store"}});
 }catch{return new Response(null,{status:503,headers:{"cache-control":"no-store"}});}
}
