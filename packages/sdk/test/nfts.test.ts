// `bun test` in packages/sdk: NFTs found in the logs, read on the chain and through a metadata fetch, sent, on a local anvil chain.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { AbiCoder, Interface, JsonRpcProvider, Wallet, encodeBase64, id, parseEther, toUtf8Bytes, zeroPadValue } from 'ethers';

import {
  BUILT_IN_NETWORKS,
  createAccounts,
  createNftDiscovery,
  createNfts,
  createSend,
  nftKeys,
  openWalletDb,
  resolveUri,
  type NetworkInfo,
  type NetworksState,
  type OpenSql,
  type SendState,
  type Sql,
  type Store,
  type TokensState,
} from '../src';
import { getMeta } from '../src/db';
import { NFT1155_CODE, NFT721_CODE } from './nft-contracts';

const ANVIL = Bun.which('anvil');
const PORT = 23_545 + Math.floor(Math.random() * 1000);
const RPC = `http://127.0.0.1:${PORT}`;
let anvil: ReturnType<typeof Bun.spawn> | null = null;
let chain: JsonRpcProvider;

beforeAll(async () => {
  if (!ANVIL) return;
  anvil = Bun.spawn([ANVIL, '--port', String(PORT), '--silent'], { stdout: 'ignore', stderr: 'ignore' });
  chain = new JsonRpcProvider(RPC, 31337, { staticNetwork: true, cacheTimeout: -1 });
  for (let i = 0; ; i++) {
    try {
      await chain.getBlockNumber();
      break;
    } catch (e) {
      if (i > 100) throw e;
      await Bun.sleep(100);
    }
  }
});
afterAll(() => {
  chain?.destroy();
  anvil?.kill();
});

const memorySql = (): OpenSql => {
  const files = new Map<string, Database>();
  return async (name, key) => {
    if (!files.has(`${name}:${key}`)) files.set(`${name}:${key}`, new Database(':memory:'));
    const db = files.get(`${name}:${key}`)!;
    const sql: Sql = {
      exec: async (s) => void db.exec(s),
      run: async (s, p = []) => void db.query(s).run(...(p as never[])),
      all: async (s, p = []) => db.query(s).all(...(p as never[])) as never,
      close: async () => {},
    };
    return sql;
  };
};
const store = <S>(state: S): Store<S> => ({ getState: () => state, subscribe: () => () => {} });
const until = async (check: () => boolean) => {
  for (let i = 0; i < 1000 && !check(); i++) await Bun.sleep(10);
  expect(check()).toBe(true);
};

const LOCAL: NetworkInfo = { ...BUILT_IN_NETWORKS[0]!, key: 'custom-31337', chainId: 31337, name: 'Local', shortName: 'Local', rpcUrls: [RPC], builtIn: false, isTestnet: false };
const networks = store<NetworksState>({ phase: 'ready', networks: [LOCAL], active: LOCAL, showTestnets: true, error: null });
const noSends = store<SendState>({ phase: 'ready', transactions: [], error: null });
const NFT = new Interface([
  'function mint(address to, uint256 id, string u)',
  'function mint(address to, uint256 id, uint256 v)',
  'function mintBatch(address to, uint256[] ids, uint256[] vs)',
  'function safeTransferFrom(address from, address to, uint256 id)',
]);
const GATEWAY = 'https://gw.test/ipfs/';
const json = (o: unknown) => `data:application/json;base64,${encodeBase64(toUtf8Bytes(JSON.stringify(o)))}`;

/** A metadata server through `fetchBytes`: the URLs asked for, and the pages. `down`: all, or the URLs that fail; `gate`: each answer waits for it. */
const server = (pages: Record<string, unknown>) => {
  const asked: string[] = [];
  let down: boolean | ((url: string) => boolean) = false;
  let gate: Promise<void> | null = null;
  return {
    asked,
    setDown: (d: boolean | ((url: string) => boolean)) => void (down = d),
    setGate: (g: Promise<void> | null) => void (gate = g),
    transport: {
      fetchBytes: async (url: string, maxBytes: number) => {
        asked.push(url);
        if (gate) await gate;
        if (typeof down === 'function' ? down(url) : down) throw new Error('Request timed out.');
        expect(maxBytes).toBe(100_000);
        if (!(url in pages)) return { status: 404, type: 'text/plain', bytes: toUtf8Bytes('not found') };
        return { status: 200, type: 'application/json', bytes: toUtf8Bytes(JSON.stringify(pages[url])) };
      },
    },
  };
};

const setup = async () => {
  const deployer = new Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', chain);
  const deploy = async (code: string, arg: string) => (await (await deployer.sendTransaction({ data: code + AbiCoder.defaultAbiCoder().encode(['string'], [arg]).slice(2) })).wait())!.contractAddress!.toLowerCase();
  const words = Wallet.createRandom().mnemonic!.phrase;
  const db = await openWalletDb(memorySql(), words);
  const accounts = createAccounts();
  await accounts.open(db, words);
  const me = accounts.signer(0).address;
  await chain.send('anvil_setBalance', [me, `0x${parseEther('10').toString(16)}`]);
  const tx = async (to: string, data: string) => void (await (await deployer.sendTransaction({ to, data })).wait());
  const mint721 = (c: string, id: bigint, uri: string, to = me) => tx(c, NFT.encodeFunctionData('mint(address,uint256,string)', [to, id, uri]));
  const mint1155 = (c: string, id: bigint, v: bigint) => tx(c, NFT.encodeFunctionData('mint(address,uint256,uint256)', [me, id, v]));
  return { deployer, deploy, words, db, accounts, me, tx, mint721, mint1155 };
};

const it = ANVIL ? test : test.skip;

it('nfts: found in the logs (ERC-721, ERC-1155 single and batch) with their metadata; not an ad, one sent on, one before the window; add and hide', async () => {
  const w = await setup();
  const old = await w.deploy(NFT721_CODE, 'Old Apes');
  await w.mint721(old, 9n, json({ name: 'Old #9' }));
  await chain.send('anvil_mine', ['0x1e']);
  const apes = await w.deploy(NFT721_CODE, 'Test Apes');
  const ad = await w.deploy(NFT721_CODE, 'Visit claim-apes.com');
  const items = await w.deploy(NFT1155_CODE, 'https://meta.test/{id}.json');
  await w.mint721(apes, 1n, json({ name: 'Ape \u200b#1', image: 'ipfs://QmImg/1.png' }));
  await w.mint721(apes, 2n, 'ipfs://QmMeta/2');
  await w.mint721(apes, 3n, json({ name: 'Ape #3' }));
  // #3 goes on to another address: the log says it came, the chain says it is not here.
  const signer = w.accounts.signer(0).connect(chain);
  await (await signer.sendTransaction({ to: apes, data: NFT.encodeFunctionData('safeTransferFrom(address,address,uint256)', [w.me, w.deployer.address, 3n]) })).wait();
  await w.mint721(ad, 1n, json({ name: 'Free' }));
  await w.mint1155(items, 5n, 3n);
  await w.tx(items, NFT.encodeFunctionData('mintBatch', [w.me, [6n, 7n], [1n, 2n]]));
  const hex = (n: number) => n.toString(16).padStart(64, '0');
  const meta = server({
    [`${GATEWAY}QmMeta/2`]: { name: 'Ape #2', image_data: '<svg xmlns="http://www.w3.org/2000/svg"/>' },
    [`https://meta.test/${hex(5)}.json`]: { name: 'Sword', image: 'https://img.test/sword.png' },
    [`https://meta.test/${hex(6)}.json`]: { name: 'Shield', image: 'http://img.test/shield.png' },
    [`https://meta.test/${hex(7)}.json`]: { name: 'Bow', image_url: 'ar://bow' },
  });

  const nfts = createNfts({ networks, accounts: w.accounts, send: noSends, transport: meta.transport, ipfsGateway: GATEWAY });
  await nfts.open(w.db, w.words);
  const discovery = createNftDiscovery({ networks, accounts: w.accounts, nfts, windowBlocks: 20, chunkBlocks: 7, reorgBlocks: 2, learnPerScan: 10 });
  await discovery.open(w.db, w.words);
  await until(() => discovery.getState().phase === 'idle' && nfts.getState().nfts.length === 5);
  const list = () => nfts.getState().nfts.map((x) => [x.contract === apes ? 'apes' : x.contract === items ? 'items' : x.contract, x.tokenId, x.standard, x.balance, x.name, x.collection, x.image, x.metadata]);
  expect(list()).toEqual([
    ['apes', '1', 'erc721', '1', 'Ape #1', 'Test Apes', `${GATEWAY}QmImg/1.png`, true],
    ['apes', '2', 'erc721', '1', 'Ape #2', 'Test Apes', `data:image/svg+xml;base64,${encodeBase64(toUtf8Bytes('<svg xmlns="http://www.w3.org/2000/svg"/>'))}`, true],
    ['items', '5', 'erc1155', '3', 'Sword', null, 'https://img.test/sword.png', true],
    // An http image is not read; an ar:// one goes through arweave.net.
    ['items', '6', 'erc1155', '1', 'Shield', null, null, true],
    ['items', '7', 'erc1155', '2', 'Bow', null, 'https://arweave.net/bow', true],
  ]);
  expect(nfts.getState().nfts.every((x) => x.owner === w.me.toLowerCase())).toBe(true);
  expect(discovery.getState().errors).toEqual({});
  // Only the metadata at an URL went through the transport; no image (a UI asks `nftImages`).
  expect(meta.asked.sort()).toEqual([`${GATEWAY}QmMeta/2`, ...[5, 6, 7].map((n) => `https://meta.test/${hex(n)}.json`)].sort());
  // The ad is refused, with its block.
  expect(JSON.parse((await getMeta(w.db, 'nftDiscovery.refused.31337')) ?? '[]').map((x: { a: string }) => x.a)).toEqual([`${ad}:1`]);
  expect(JSON.parse((await getMeta(w.db, 'nftDiscovery.waiting.31337')) ?? '[]')).toEqual([]);

  // By hand: the old one, from before the window.
  expect((await nfts.add(31337, old, '9')).map((x) => [x.tokenId, x.name, x.collection])).toEqual([['9', 'Old #9', 'Old Apes']]);
  await expect(nfts.add(31337, apes, '3')).rejects.toThrow("None of the wallet's addresses holds that NFT.");
  await expect(nfts.add(31337, w.deployer.address, '1')).rejects.toThrow('is not an ERC-721 or ERC-1155 contract on Local');
  await expect(nfts.add(31337, apes, '1.5')).rejects.toThrow('whole number');

  // Hidden: off the list, and a scan of its blocks again does not bring it back; a new one comes.
  await nfts.hide(31337, apes, '1');
  expect(list().map((x) => `${x[0]} ${x[1]}`)).toEqual(['apes 2', 'items 5', 'items 6', 'items 7', `${old} 9`]);
  await w.mint721(apes, 10n, json({ name: 'Ape #10' }));
  await discovery.scan();
  expect(list().map((x) => `${x[0]} ${x[1]}`)).toEqual(['apes 2', 'items 5', 'items 6', 'items 7', `${old} 9`, 'apes 10']);
  // Kept in the database: the next unlock has the list, without the hidden one.
  await discovery.close();
  await nfts.close();
  await nfts.open(w.db, w.words);
  expect(list().map((x) => `${x[0]} ${x[1]}`)).toEqual(['apes 2', 'items 5', 'items 6', 'items 7', `${old} 9`, 'apes 10']);
  expect(nfts.known(31337).has(`${apes}:1`)).toBe(true);
  // An add brings a hidden one back.
  await nfts.add(31337, apes, '1');
  expect(nfts.known(31337).has(`${apes}:1`)).toBe(true);
  expect(list().at(-1)?.slice(0, 2)).toEqual(['apes', '1']);
  await nfts.close();
}, 30_000);

it('nfts: metadata that does not come: a found NFT waits for it; one added by hand shows, and a refresh reads it', async () => {
  const w = await setup();
  const apes = await w.deploy(NFT721_CODE, 'Slow Apes');
  await w.mint721(apes, 1n, 'https://meta.test/1');
  await w.mint721(apes, 2n, 'https://meta.test/2');
  const meta = server({ 'https://meta.test/1': { name: 'Slow #1' }, 'https://meta.test/2': { name: 'Slow #2' } });
  meta.setDown(true);
  const nfts = createNfts({ networks, accounts: w.accounts, send: noSends, transport: meta.transport });
  await nfts.open(w.db, w.words);
  const discovery = createNftDiscovery({ networks, accounts: w.accounts, nfts, windowBlocks: 20, reorgBlocks: 2 });
  await discovery.open(w.db, w.words);
  await until(() => discovery.getState().phase === 'idle' && meta.asked.length >= 2);
  await discovery.scan();
  expect(nfts.getState().nfts).toEqual([]);
  // Both wait; each one that failed went to the end of the list.
  expect(JSON.parse((await getMeta(w.db, 'nftDiscovery.waiting.31337')) ?? '[]').map((x: { a: string }) => x.a).sort()).toEqual([`${apes}:1`, `${apes}:2`]);

  // By hand while the server is down: it shows with no metadata.
  const [added] = await nfts.add(31337, apes, '2');
  expect([added!.name, added!.metadata, added!.collection]).toEqual([null, false, 'Slow Apes']);
  meta.setDown(false);
  await nfts.refresh();
  expect(nfts.getState().nfts.map((x) => [x.tokenId, x.name, x.metadata])).toEqual([['2', 'Slow #2', true]]);
  // The next scan learns the one that waited.
  await discovery.scan();
  expect(nfts.getState().nfts.map((x) => [x.tokenId, x.name])).toEqual([['2', 'Slow #2'], ['1', 'Slow #1']]);
  expect(JSON.parse((await getMeta(w.db, 'nftDiscovery.waiting.31337')) ?? '[]')).toEqual([]);
  await discovery.close();
  await nfts.close();
}, 30_000);

it('nfts: send an ERC-721 and part of an ERC-1155; the list follows the confirmed sends; refusals', async () => {
  const w = await setup();
  const apes = await w.deploy(NFT721_CODE, 'Send Apes');
  const items = await w.deploy(NFT1155_CODE, json({ name: 'Item' }));
  await w.mint721(apes, 1n, json({ name: 'Ape #1' }));
  await w.mint1155(items, 5n, 3n);
  const tokens = store<TokensState>({ phase: 'ready', tokens: [], error: null });
  const send = createSend({ networks, accounts: w.accounts, tokens, pollMs: 20 });
  await send.open(w.db, w.words);
  const nfts = createNfts({ networks, accounts: w.accounts, send, transport: server({}).transport });
  await nfts.open(w.db, w.words);
  await nfts.add(31337, apes, '1');
  await nfts.add(31337, items, '5');
  const to = Wallet.createRandom().address;
  const draft = { network: LOCAL.key, from: 0, to, contract: apes, tokenId: '1' };

  // Refusals: to the holder, more than it holds, a contract that cannot take an NFT, one it does not hold.
  await expect(nfts.preview({ ...draft, to: w.me })).rejects.toThrow('That is the address that holds it.');
  await expect(nfts.preview({ ...draft, contract: items, tokenId: '5', amount: '4' })).rejects.toThrow('The address holds 3 of it.');
  await expect(nfts.preview({ ...draft, contract: items, tokenId: '5', amount: '0' })).rejects.toThrow('more than zero');
  await expect(nfts.preview({ ...draft, to: items })).rejects.toThrow('This transfer fails.');
  await expect(nfts.preview({ ...draft, tokenId: '2' })).rejects.toThrow('That address does not hold that NFT.');

  const p = await nfts.preview(draft);
  expect([p.kind, p.token, p.tokenId, p.amount, p.decimals, p.symbol, p.call?.to.toLowerCase(), p.call?.value]).toEqual(['nft', apes, '1', '1', 0, 'Send Apes', apes, '0']);
  const hash = await send.send(p);
  await until(() => send.getState().transactions.some((t) => t.hash === hash && t.status === 'confirmed'));
  // The confirmed send refreshes the list: the ERC-721 is gone.
  await until(() => !nfts.getState().nfts.some((x) => x.contract === apes));
  expect(await chain.call({ to: apes, data: new Interface(['function ownerOf(uint256)']).encodeFunctionData('ownerOf', [1n]) })).toBe(zeroPadValue(to.toLowerCase(), 32));

  const q = await nfts.preview({ ...draft, contract: items, tokenId: '5', amount: '2' });
  expect([q.kind, q.amount, q.symbol]).toEqual(['nft', '2', 'Item']);
  const hash2 = await send.send(q);
  await until(() => nfts.getState().nfts.some((x) => x.contract === items && x.balance === '1'));
  // The record keeps the ID, also after a lock.
  await send.close();
  await send.open(w.db, w.words);
  expect(send.getState().transactions.map((t) => [t.hash, t.kind, t.token, t.tokenId, t.amount, t.status])).toEqual([
    [hash2, 'nft', items, '5', '2', 'confirmed'],
    [hash, 'nft', apes, '1', '1', 'confirmed'],
  ]);
  await nfts.close();
  await send.close();
}, 30_000);

test('nfts: URIs, and the keys of the logs', () => {
  expect(resolveUri('ipfs://QmX/1.json')).toBe('https://ipfs.io/ipfs/QmX/1.json');
  expect(resolveUri('ipfs://ipfs/QmX/1.json', 'https://gw/ipfs/')).toBe('https://gw/ipfs/QmX/1.json');
  expect(resolveUri('ar://abc')).toBe('https://arweave.net/abc');
  expect(resolveUri(' https://x.test/1 ')).toBe('https://x.test/1');
  for (const no of ['http://x.test/1', 'https://127.0.0.1/1', 'https://192.168.1.2/a', 'https://localhost/a', 'file:///etc/passwd', 'javascript:alert(1)', 'Qm123', '']) expect(resolveUri(no)).toBe(null);
  expect(resolveUri('data:application/json,{}')).toBe('data:application/json,{}');

  const c = '0x00000000000000000000000000000000000000aa';
  const to = zeroPadValue('0x00000000000000000000000000000000000000bb', 32);
  const log = (topics: string[], data = '0x') => ({ address: c, topics, data }) as never;
  const coder = AbiCoder.defaultAbiCoder();
  expect(nftKeys(log([id('Transfer(address,address,uint256)'), to, to, zeroPadValue('0x07', 32)]))).toEqual([`${c}:7`]);
  // An ERC-20's Transfer (3 topics) is not an NFT.
  expect(nftKeys(log([id('Transfer(address,address,uint256)'), to, to], coder.encode(['uint256'], [7n])))).toEqual([]);
  expect(nftKeys(log([id('TransferSingle(address,address,address,uint256,uint256)'), to, to, to], coder.encode(['uint256', 'uint256'], [5n, 3n])))).toEqual([`${c}:5`]);
  expect(nftKeys(log([id('TransferBatch(address,address,address,uint256[],uint256[])'), to, to, to], coder.encode(['uint256[]', 'uint256[]'], [[6n, 7n, 6n], [1n, 2n, 1n]])))).toEqual([`${c}:6`, `${c}:7`]);
  // Data that does not decode.
  expect(nftKeys(log([id('TransferSingle(address,address,address,uint256,uint256)'), to, to, to], '0x01')).length).toBe(0);
});

it('nfts: a hide while a refresh or a scan reads the NFT wins', async () => {
  const w = await setup();
  const apes = await w.deploy(NFT721_CODE, 'Race Apes');
  await w.mint721(apes, 1n, 'https://meta.test/1');
  const meta = server({ 'https://meta.test/1': { name: 'Race #1' }, 'https://meta.test/2': { name: 'Race #2' } });
  meta.setDown(true);
  const nfts = createNfts({ networks, accounts: w.accounts, send: noSends, transport: meta.transport });
  await nfts.open(w.db, w.words);
  await nfts.add(31337, apes, '1');
  expect(nfts.getState().nfts.map((x) => x.metadata)).toEqual([false]);
  // A refresh reads its metadata again; the user hides it while the read waits.
  meta.setDown(false);
  let release!: () => void;
  meta.setGate(new Promise<void>((ok) => (release = ok)));
  const before = meta.asked.length;
  const refreshing = nfts.refresh();
  await until(() => meta.asked.length > before);
  await nfts.hide(31337, apes, '1');
  release();
  await refreshing;
  expect(nfts.getState().nfts).toEqual([]);
  await nfts.close();
  await nfts.open(w.db, w.words);
  expect(nfts.getState().nfts).toEqual([]);

  // A scan learns a new one; the user hides it while its metadata read waits.
  await w.mint721(apes, 2n, 'https://meta.test/2');
  meta.setGate(new Promise<void>((ok) => (release = ok)));
  const discovery = createNftDiscovery({ networks, accounts: w.accounts, nfts, windowBlocks: 50, reorgBlocks: 2 });
  await discovery.open(w.db, w.words);
  await until(() => meta.asked.includes('https://meta.test/2'));
  await nfts.hide(31337, apes, '2');
  release();
  await discovery.scan();
  expect(nfts.getState().nfts).toEqual([]);
  expect([nfts.known(31337).has(`${apes}:1`), nfts.known(31337).has(`${apes}:2`)]).toEqual([true, true]);
  await discovery.close();
  await nfts.close();
}, 30_000);

it('nfts: metadata that keeps failing does not hold up the rest, in this unlock or the next', async () => {
  const w = await setup();
  const apes = await w.deploy(NFT721_CODE, 'Many Apes');
  const ids = [1, 2, 3, 4, 5, 6];
  for (const i of ids) await w.mint721(apes, BigInt(i), `https://meta.test/${i}`);
  const meta = server(Object.fromEntries(ids.map((i) => [`https://meta.test/${i}`, { name: `Many #${i}` }])));
  meta.setDown(true);
  const nfts = createNfts({ networks, accounts: w.accounts, send: noSends, transport: meta.transport });
  await nfts.open(w.db, w.words);
  // Added by hand while the servers are down: each one failed once, #6 last.
  for (const i of ids) await nfts.add(31337, apes, String(i));
  const named = () => nfts.getState().nfts.map((x) => x.name);
  expect(named()).toEqual([null, null, null, null, null, null]);
  // #1 to #5 stay down; #6 comes back. A refresh reads 5: the oldest failures, #1 to #5, which fail again.
  meta.setDown((url) => !url.endsWith('/6'));
  const before = meta.asked.length;
  await nfts.refresh();
  expect(meta.asked.slice(before).sort()).toEqual([1, 2, 3, 4, 5].map((i) => `https://meta.test/${i}`));
  expect(named()).toEqual([null, null, null, null, null, null]);
  // The next unlock goes on from there: #6 is now the oldest failure.
  await nfts.close();
  await nfts.open(w.db, w.words);
  await until(() => nfts.getState().nfts.some((x) => x.name === 'Many #6'));
  expect(nfts.getState().nfts.map((x) => [x.tokenId, x.metadata])).toEqual(ids.map((i) => [String(i), i === 6]));
  await nfts.close();
}, 30_000);

it('nfts: a hide whose write fails changes nothing: a scan that reads the NFT still keeps it', async () => {
  const w = await setup();
  const apes = await w.deploy(NFT721_CODE, 'Flaky Apes');
  await w.mint721(apes, 1n, 'https://meta.test/1');
  // Past the blocks that a scan reads again: only the first scan sees the mint.
  await chain.send('anvil_mine', ['0x5']);
  const meta = server({ 'https://meta.test/1': { name: 'Flaky #1' } });
  let release!: () => void;
  meta.setGate(new Promise<void>((ok) => (release = ok)));
  // The database: its next transaction fails once.
  let failNext = false;
  const db = {
    ...w.db,
    transaction: (body: Parameters<typeof w.db.transaction>[0]) => {
      if (!failNext) return w.db.transaction(body);
      failNext = false;
      return Promise.reject(new Error('disk I/O error'));
    },
  };
  const nfts = createNfts({ networks, accounts: w.accounts, send: noSends, transport: meta.transport });
  await nfts.open(db, w.words);
  const discovery = createNftDiscovery({ networks, accounts: w.accounts, nfts, windowBlocks: 50, reorgBlocks: 2 });
  await discovery.open(db, w.words);
  await until(() => meta.asked.includes('https://meta.test/1'));
  failNext = true;
  await expect(nfts.hide(31337, apes, '1')).rejects.toThrow('disk I/O error');
  release();
  await until(() => discovery.getState().phase === 'idle');
  expect(nfts.getState().nfts.map((x) => [x.tokenId, x.name])).toEqual([['1', 'Flaky #1']]);
  expect(nfts.known(31337).has(`${apes}:1`)).toBe(true);
  await discovery.close();
  await nfts.close();
}, 30_000);

it('nfts: metadata retries skip a network that left the list, and a read that fails on the chain counts as a try', async () => {
  const w = await setup();
  const apes = await w.deploy(NFT721_CODE, 'Far Apes');
  const ids = [1, 2, 3, 4, 5];
  for (const i of ids) await w.mint721(apes, BigInt(i), `https://meta.test/${i}`);
  const meta = server(Object.fromEntries(ids.map((i) => [`https://meta.test/${i}`, { name: `Far #${i}` }])));
  meta.setDown(true);
  // Two more networks on this chain: one leaves the list, the other's RPC stops answering.
  const GONE: NetworkInfo = { ...LOCAL, key: 'custom-999', chainId: 999 };
  const DEAD: NetworkInfo = { ...LOCAL, key: 'custom-998', chainId: 998 };
  let shown = [LOCAL, GONE, DEAD];
  const nets: Store<NetworksState> = { getState: () => ({ phase: 'ready', networks: shown, active: LOCAL, showTestnets: true, error: null }), subscribe: () => () => {} };
  const nfts = createNfts({ networks: nets, accounts: w.accounts, send: noSends, transport: meta.transport, metadataPerRefresh: 2 });
  await nfts.open(w.db, w.words);
  // Added while the servers are down, the oldest failures first: #1 and #2 on GONE, #3 and #4 on DEAD, #5 here.
  for (const [chainId, i] of [[999, 1], [999, 2], [998, 3], [998, 4], [31337, 5]] as const) await nfts.add(chainId, apes, String(i));
  shown = [LOCAL, { ...DEAD, rpcUrls: ['http://127.0.0.1:1'] }];
  meta.setDown(false);
  const before = meta.asked.length;
  // Two retries a refresh: not GONE's (no network); DEAD's, which fail on the chain. #5 waits.
  await nfts.refresh();
  expect(meta.asked.length).toBe(before);
  await nfts.refresh();
  expect(nfts.getState().nfts.find((x) => x.chainId === 31337)?.name).toBe('Far #5');
  await nfts.close();
}, 30_000);
