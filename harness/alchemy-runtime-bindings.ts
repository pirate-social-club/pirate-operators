/** Alchemy's WorkerProvider adds these plain values to every Worker that it
 * uploads. They are in no resource of ours and not in Alchemy's own state, but
 * every readback of a deployed Worker holds them. The stage of all our stacks is
 * "managed", and each stack has the name of its prefix. */
export const alchemyRuntimeBindings = (accountId: string, prefix: string, worker = prefix) => ({
  ALCHEMY_CLOUDFLARE_ACCOUNT_ID: accountId,
  ALCHEMY_PHASE: "runtime",
  ALCHEMY_STACK_NAME: prefix,
  ALCHEMY_STAGE: "managed",
  ALCHEMY_WORKER_NAME: worker,
});
