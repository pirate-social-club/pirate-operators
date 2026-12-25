// Once this workerd process's immutable BOOT_ID passes BootAdmission,
// readiness never transitions back to uninitialized. Caching avoids a
// serialized Durable Object SQLite read on every HTTP request.
let admitted=false;
export default {
 async fetch(request,env){
  if(!admitted){
   const initialized=await env.STARTUP.fetch("http://private/ready");
   await initialized.body?.cancel().catch(()=>{});
   if(initialized.status!==200)return new Response(null,{status:503});
   admitted=true;
  }
  const path=new URL(request.url).pathname;
  if(path.startsWith("/_operator/readback/")){
   const key=request.headers.get("X-Pirate-Readback-Key");
   if(!key || !/^[a-f0-9]{64}$/.test(key) || env.READBACK_KEY.length!==64)return new Response(null,{status:404});
   const encoder=new TextEncoder(),a=new Uint8Array(await crypto.subtle.digest("SHA-256",encoder.encode(key))),
     b=new Uint8Array(await crypto.subtle.digest("SHA-256",encoder.encode(env.READBACK_KEY)));
   let mismatch=0;for(let i=0;i<a.length;i++)mismatch|=a[i]^b[i];
   if(mismatch!==0)return new Response(null,{status:404});
   return env.OBSERVER.fetch(request);
  }
  return env.APPLICATION.fetch(request);
 }
};

