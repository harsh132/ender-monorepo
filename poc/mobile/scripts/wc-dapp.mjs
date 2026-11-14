// A dapp's WalletConnect client, for the phone's WalletConnect check (docs/operations.md).
//   WC_PROJECT_ID=<id> bun scripts/wc-dapp.mjs <file for the URI>
// It writes the pairing URI to the file (and prints it), waits for the session, asks for a
// personal_sign of "hello" on Sepolia, prints the address that the signature recovers to, and ends.
import { writeFileSync } from 'node:fs';

import { SignClient } from '@walletconnect/sign-client';
import { verifyMessage } from 'ethers';

const [out] = process.argv.slice(2);
const projectId = process.env.WC_PROJECT_ID;
if (!projectId || !out) throw new Error('WC_PROJECT_ID=<id> bun scripts/wc-dapp.mjs <file for the URI>');

const m = new Map();
const storage = { getKeys: async () => [...m.keys()], getEntries: async () => [...m.entries()], getItem: async (k) => m.get(k), setItem: async (k, v) => void m.set(k, v), removeItem: async (k) => void m.delete(k) };
const dapp = await SignClient.init({ projectId, metadata: { name: 'WC Example', description: 'The phone check', url: 'https://wc.example.org', icons: [] }, storage });
const { uri, approval } = await dapp.connect({
  optionalNamespaces: { eip155: { chains: ['eip155:11155111'], methods: ['personal_sign', 'eth_sendTransaction'], events: ['chainChanged', 'accountsChanged'] } },
});
writeFileSync(out, uri);
console.log(`URI ${uri}`);
const session = await approval();
const address = session.namespaces.eip155.accounts[0].split(':')[2];
console.log(`SESSION ${session.topic} ${session.namespaces.eip155.accounts.join(',')}`);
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
