/** Preserve the actual opaque installation reference. Durable native scope is
 * a separate explicitly recorded binding; it is never silently hashed here. */
export const installationReference = (value:string) => typeof value==="string" && value.length>0 && value.length<=200 && !/[\x00-\x1f\x7f]/.test(value);
