// Made-up prices and records for the planned username stories.
import type { HandshakeConnectRecord } from "./handshake-model.ts";

export const PRICES = ["Free", "5", "5", "25", "25", "50", "100", "500"];
export const RECORDS: readonly HandshakeConnectRecord[] = [
  { type: "TXT", value: "verify=8c4a1f5be20d4c7796d0a1b2c3d46ef2" },
  { type: "GLUE4", value: "ns1.lights. 203.0.113.7" },
  { type: "DS", value: "41712 13 2 5d2190ab34cd56ef78a90b1c2d3e4f5061728394a5b6c7d8e9f00112233fdcc8" },
];
