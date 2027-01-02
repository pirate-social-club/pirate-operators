/** Host-side re-export of the shared public network profile in packages/community
 * so installer and central share one single source of truth without importing central/*. */
export {
  WEB2_NETWORKS,
  selectedWeb2Network,
  web2NetworkByChainId,
  type Web2NetworkStage,
  type EnabledWeb2Network,
} from "../../packages/community/web2-network-profile.ts";
