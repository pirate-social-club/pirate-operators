// Real-time latency tests must not compete with another file or a repeat on the same machine.
export const SOLO_FILES = new Set(["test/community-live-slow-chain.test.ts"]);
