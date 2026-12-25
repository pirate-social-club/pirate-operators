let cachedRaw = "";
let cachedAllowed = null;
function allowedOrigins(raw) {
  if (raw !== cachedRaw || cachedAllowed === null) {
    const parsed = JSON.parse(raw);
    cachedAllowed = Array.isArray(parsed) ? new Set(parsed) : null;
    cachedRaw = raw;
  }
  return cachedAllowed;
}
export default {
  async fetch(request,env) {
    const url=new URL(request.url),allowed=allowedOrigins(env.ALLOWED_ORIGINS);
    if(!allowed || !allowed.has(url.origin) || url.protocol!=="https:" || url.username || url.password)
      return Response.json({error:"unconfigured_external_dependency"},{status:503});
    // No redirects to an origin outside this exact owner-approved set.
    return fetch(request,{redirect:"manual"});
  }
};

