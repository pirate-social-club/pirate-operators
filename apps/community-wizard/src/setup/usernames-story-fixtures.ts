// Made-up prices and records for the planned username stories.
import type { HandshakeConnectRecord } from "./handshake-model.ts";
import type { SetupNamePrice } from "./usernames-pages.tsx";

export const PRICES: readonly SetupNamePrice[] = [
  { first: "0" }, { first: "5" }, { first: "5" }, { first: "25" }, { first: "25" },
  { first: "50", after: "100" }, { first: "100", after: "200" }, { first: "500", after: "1,000" },
];
export const RECORDS: readonly HandshakeConnectRecord[] = [
  { type: "TXT", value: "names-v5=chain:4326;registry:0x5b1e7c9a4d3f20816e7b5a9c0d2f4e6831a7c5b9;controller:0x41d70e5cb29f3681a7d4c05e92fb163870c9b08e;holder:hs1qqypqxpq9qcrsszg2pvxq6rs0zqg3yyc50gg5vw;nonce:8c4a1f5be20d4c7796d0a1b2c3d46ef2" },
  { type: "GLUE4", value: "ns1.lights. 203.0.113.7" },
  { type: "DS", value: "41712 13 2 5d2190ab34cd56ef78a90b1c2d3e4f5061728394a5b6c7d8e9f00112233fdcc8" },
];
