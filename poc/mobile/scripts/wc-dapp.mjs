// A dapp's WalletConnect client, for the phone's WalletConnect check (docs/operations.md).
//   WC_PROJECT_ID=<id> bun scripts/wc-dapp.mjs <file for the URI>
// It writes the pairing URI to the file (and prints it), waits for the session, asks for a
// personal_sign of "hello" on Sepolia, prints the address that the signature recovers to, and ends.
// With CALLS=1 and CALLS_TO=<address>,<address>: in place of the signature, it waits for Sepolia ETH
// at the session's address (it prints FUND <address>), sends 1 and 2 wei to those addresses with
// wallet_sendCalls (EIP-5792), and prints the status that wallet_getCallsStatus gives when it ends.
import { writeFileSync } from 'node:fs';

import { SignClient } from '@walletconnect/sign-client';
import { JsonRpcProvider, verifyMessage } from 'ethers';

const [out] = process.argv.slice(2);
const projectId = process.env.WC_PROJECT_ID;
if (!projectId || !out) throw new Error('WC_PROJECT_ID=<id> bun scripts/wc-dapp.mjs <file for the URI>');

const m = new Map();
const storage = { getKeys: async () => [...m.keys()], getEntries: async () => [...m.entries()], getItem: async (k) => m.get(k), setItem: async (k, v) => void m.set(k, v), removeItem: async (k) => void m.delete(k) };
const dapp = await SignClient.init({ projectId, metadata: { name: 'WC Example', description: 'The phone check', url: 'https://wc.example.org', icons: [] }, storage });
const { uri, approval } = await dapp.connect({
  optionalNamespaces: { eip155: { chains: ['eip155:11155111'], methods: ['personal_sign', 'eth_sendTransaction', 'wallet_sendCalls', 'wallet_getCallsStatus'], events: ['chainChanged', 'accountsChanged'] } },
});
writeFileSync(out, uri);
console.log(`URI ${uri}`);
const session = await approval();
const address = session.namespaces.eip155.accounts[0].split(':')[2];
console.log(`SESSION ${session.topic} ${session.namespaces.eip155.accounts.join(',')} ${session.namespaces.eip155.methods.join(',')}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (process.env.CALLS === '1') {
  const to = (process.env.CALLS_TO ?? '').split(',').filter(Boolean);
  if (to.length !== 2) throw new Error('CALLS_TO=<address>,<address>');
  const rpc = new JsonRpcProvider(process.env.SEPOLIA_RPC ?? 'https://ethereum-sepolia-rpc.publicnode.com', 11155111, { staticNetwork: true });
  console.log(`FUND ${address}`);
  while ((await rpc.getBalance(address)) < 100_000_000_000_000n) await sleep(3_000);
  const request = (method, params) => dapp.request({ topic: session.topic, chainId: 'eip155:11155111', request: { method, params } });
  const { id } = await request('wallet_sendCalls', [{ version: '2.0.0', chainId: '0xaa36a7', from: address, atomicRequired: true, calls: to.map((t, i) => ({ to: t, value: `0x${(i + 1).toString(16)}` })) }]);
  console.log(`CALLS ${id}`);
  let status = null;
  for (let i = 0; i < 60 && (status?.status ?? 100) === 100; i++) {
    status = await request('wallet_getCallsStatus', [id]);
    if (status.status === 100) await sleep(3_000);
  }
  console.log(`STATUS ${status?.status} ${status?.receipts?.[0]?.transactionHash ?? ''}`);
  if (status?.status !== 200) {
    console.log('FAIL: the calls did not end with status 200');
    process.exitCode = 1;
  }
  await dapp.disconnect({ topic: session.topic, reason: { code: 6000, message: 'check done' } }).catch(() => {});
  await dapp.core.relayer.transportClose().catch(() => {});
  process.exit(process.exitCode ?? 0);
}
const signature = await dapp.request({ topic: session.topic, chainId: 'eip155:11155111', request: { method: 'personal_sign', params: ['0x68656c6c6f', address] } });
const signer = verifyMessage('hello', signature).toLowerCase();
console.log(`SIGNED ${signature} recovers to ${signer} (session ${address})`);
if (signer !== address.toLowerCase()) {
  console.log("FAIL: the signature is not from the session's address");
  process.exitCode = 1;
}
await dapp.disconnect({ topic: session.topic, reason: { code: 6000, message: 'check done' } }).catch(() => {});
await dapp.core.relayer.transportClose().catch(() => {});
process.exit(process.exitCode ?? 0);
