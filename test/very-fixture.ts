import { CONTEXT_ID, FROM, TO, scopeSignal } from "../packages/rewards/very-proof.ts";

// Deliberately invalid cryptography: only an injected fake verifier accepts it.
export function proofFixture(
  scope: string,
  binding: string,
  subject = "12345",
) {
  return JSON.stringify({
    proof: {
      pi_a: ["1", "2", "1"],
      pi_b: [
        ["1", "2"],
        ["3", "4"],
        ["1", "0"],
      ],
      pi_c: ["1", "2", "1"],
      protocol: "groth16",
      curve: "bn128",
    },
    publicSignals: [
      "3",
      CONTEXT_ID,
      subject,
      scopeSignal(scope),
      binding,
      FROM,
      "1",
      "0",
      FROM,
      TO,
    ],
  });
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
