/** snarkjs ships no types. The engine hands its `groth16` to RAILGUN's prover, as `SnarkJSGroth16`. */
declare module 'snarkjs' {
  export const groth16: { fullProve: (...args: unknown[]) => Promise<unknown>; verify: (...args: unknown[]) => Promise<boolean> };
}
