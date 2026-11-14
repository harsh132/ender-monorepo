// A JSON-RPC proxy for the fork e2e's upstream: logs, blocks and receipts from a fast RPC, state from
// an RPC that keeps old state. A free RPC of Arbitrum or Polygon keeps recent state only, so a fork's
// block soon becomes too old for it; and the free RPCs that keep old state answer `eth_getLogs`
// slowly, while RAILGUN's scan asks for many.
//   bun scripts/split-rpc.mjs <port> <fast url> <old-state url>
// Then: ARBITRUM_RPC=http://127.0.0.1:<port> NETWORK=arbitrum bun scripts/e2e-private.mjs
const [port, fast, archive] = process.argv.slice(2);
if (!port || !fast || !archive) throw new Error('bun scripts/split-rpc.mjs <port> <fast url> <old-state url>');
const FAST = new Set(['eth_getLogs', 'eth_getBlockByNumber', 'eth_getBlockByHash', 'eth_blockNumber', 'eth_chainId', 'net_version', 'eth_getTransactionReceipt', 'eth_getTransactionByHash', 'eth_getBlockReceipts']);
const counts = { fast: 0, archive: 0 };

const one = async (call) => {
  const url = FAST.has(call.method) ? fast : archive;
  counts[url === fast ? 'fast' : 'archive'] += 1;
  for (let i = 0; ; i++) {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(call) });
    // A free RPC's rate limit: wait and ask again, a few times.
    if (res.status === 429 && i < 5) {
      await Bun.sleep(1000 * (i + 1));
      continue;
    }
    return res.json();
  }
};

Bun.serve({
  port: Number(port),
  idleTimeout: 255,
  fetch: async (req) => {
    const body = await req.json();
    return Response.json(Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body));
  },
});
setInterval(() => console.log(new Date().toISOString().slice(11, 19), JSON.stringify(counts)), 30_000);
console.log(`split rpc on ${port}: fast ${fast}, old state ${archive}`);
