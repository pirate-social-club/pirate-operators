import { type Address, type Hex } from "viem";
import {
  type DanceDomain,
  type DanceSourcePin,
} from "../packages/dance-chain/v2/wire.ts";

export interface DancePublicationSelectionV2 {
  version: 2;
  domain: DanceDomain;
  pin: DanceSourcePin;
  sourceHash: Hex;
}

export interface DancePublicationSourceV2 extends DancePublicationSelectionV2 {
  capturePolicy: Address;
  capturePolicyRuntimeHash: Hex;
}
