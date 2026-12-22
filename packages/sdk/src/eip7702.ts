import { concat } from 'ethers';

/** EIP-7702's pieces that the batch and the send share. */

/** Simple7702Account, built against EntryPoint v0.9; read on Ethereum, Arbitrum, Polygon and Sepolia on 2026-11-14, on BNB Smart Chain on 2026-12-22. */
export const SIMPLE_7702_ACCOUNT = '0xa46cc63eBF4Bd77888AA327837d20b23A63a56B5';
/** keccak256 of its runtime code, the same on each of those networks: other code there is not it. */
export const SIMPLE_7702_ACCOUNT_CODE_HASH = '0xc443c078781889c491bf2b29230504c029e910018b6be8ee67f4e36422b9d8cb';
/** EntryPoint v0.9: what the account's `entryPoint()` gives. */
export const ENTRY_POINT_V09 = '0x433709009B8330FDa32311DF1C2AFA402eD8D009';

/** What an address's code says: no code, a delegation to Simple7702Account, another delegation, or a contract. */
export type Delegation = 'none' | 'ours' | 'foreign' | 'contract';

/** The code of an address that delegates to `delegate` (EIP-7702's designator). */
export const designator = (delegate: string): string => concat(['0xef0100', delegate]).toLowerCase();

export const delegationOf = (code: string): Delegation => {
  const c = code.toLowerCase();
  if (c === '0x') return 'none';
  if (c === designator(SIMPLE_7702_ACCOUNT)) return 'ours';
  return c.startsWith('0xef0100') && c.length === 48 ? 'foreign' : 'contract';
};
