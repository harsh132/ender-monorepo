// `bun test` in apps/extension: the NFTs (step 8b): the image rule, the mapping of the SDK's states, the send's review and row, and the mock.
import { expect, test } from 'bun:test';

import { BUILT_IN_NETWORKS } from '@ender/sdk';
import type { AccountsState, NetworkInfo, NetworksState, SendPreview, SendState, TxRecord } from '@ender/sdk';

import { reviewOf, runningOf } from '../src/core/payment';
import { receiversOf, paidTo } from '../src/send';
import { NotYet } from '../src/wallet';
import type { Activity, Wallet } from '../src/wallet';
import { activityOf, nftDraftOf, nftsOf } from '../src/wallet/adapt';
import type { PageNfts } from '../src/wallet/adapt';
import { SITE_NFT, entryKey, nftImageSrc, nftTitle, sentTitle } from '../src/wallet/nfts';

const ME = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
const SITE = '0x1111111111111111111111111111111111111111';
const TO = '0x2222222222222222222222222222222222222222';
const ART = '0x3333333333333333333333333333333333333333';
const LOCAL: NetworkInfo = { ...BUILT_IN_NETWORKS[0]!, key: 'custom-31337', chainId: 31337, name: 'Anvil', shortName: 'Anvil', rpcUrls: [], builtIn: false, isTestnet: false };
const networks: NetworksState = { phase: 'ready', networks: [...BUILT_IN_NETWORKS, LOCAL], active: LOCAL, showTestnets: true, error: null };
const book: AccountsState = { phase: 'ready', accounts: [{ index: 0, address: ME, label: 'Account 1', autoShield: false, createdAt: 1, archived: false }], next: null, error: null };
const SVG = 'data:image/svg+xml;base64,PHN2Zy8+';

test('the image rule: a page shows only a data:image URL that the core made, never a URL of an NFT', () => {
  for (const ok of [SVG, 'data:image/png;base64,iVBORw0KGgo=', 'data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E', 'DATA:IMAGE/GIF;base64,R0lGOD=']) expect(nftImageSrc(ok)).toBe(ok);
  for (const bad of [
    'https://img.nft-a.test/1.png',
    'http://127.0.0.1/1.png',
    'ipfs://QmImage/1.png',
    'ar://abc',
    '//img.nft-a.test/1.png',
    ' data:image/png;base64,AAAA',
    'data:text/html;base64,PHNjcmlwdD4=',
    'data:application/json,{}',
    'data:image/svg+xml',
    'blob:chrome-extension://x/1',
    'javascript:alert(1)',
    'url(https://img.nft-a.test/1.png)',
    '',
    null,
    undefined,
    42,
    { src: SVG },
  ])
    expect(nftImageSrc(bad)).toBeNull();
});

test("the SDK's NFTs as the screens show them: on the networks that show, one entry for each holder, bounded words, no image URL", () => {
  const nft = (x: Partial<PageNfts['nfts'][number]>): PageNfts['nfts'][number] => ({ chainId: 31337, contract: ART, tokenId: '1', standard: 'erc721', owner: ME, balance: '1', name: 'Art #1', collection: 'Art', image: true, metadata: true, ...x });
  const state: PageNfts = {
    phase: 'ready',
    nfts: [
      nft({}),
      nft({ standard: 'erc1155', tokenId: '7', balance: '5', owner: ME, name: null, collection: 'x'.repeat(200) }),
      nft({ standard: 'erc1155', tokenId: '7', balance: '2', owner: TO.toUpperCase().replace('0X', '0x') }),
      // A network that is not in the list: it does not show.
      nft({ chainId: 999, tokenId: '9' }),
      // A core that gave a URL would give nothing that a page can load.
      { ...nft({ tokenId: '10', name: 'y'.repeat(300) }), image: 'https://img.nft-a.test/1.png' as unknown as boolean },
    ],
    refreshing: false,
    error: null,
  };
  const out = nftsOf(state, networks);
  expect(out.loading).toBe(false);
  expect(out.nfts.map((x) => `${x.network} ${x.tokenId} ${x.owner} ${x.count} ${x.image}`)).toEqual([`custom-31337 1 ${ME} 1 true`, `custom-31337 7 ${ME} 5 true`, `custom-31337 7 ${TO} 2 true`, `custom-31337 10 ${ME} 1 false`]);
  expect(out.nfts[1]!.collection!.length).toBe(64);
  expect(out.nfts[3]!.name!.length).toBe(100);
  expect(nftTitle(out.nfts[1]!)).toBe(`${'x'.repeat(64)} #7`);
  expect(nftTitle({ name: null, collection: null, tokenId: '1'.repeat(78) })).toBe('NFT #111111…1111');
  expect(entryKey(out.nfts[1]!)).not.toBe(entryKey(out.nfts[2]!));
  // Before the saved list, an empty list is not yet "none". A refresh does not hold it. A lock gives nothing. A list that did not open says why.
  expect(nftsOf({ phase: 'opening', nfts: [], refreshing: false, error: null }, networks)).toEqual({ nfts: [], loading: true, error: null });
  expect(nftsOf({ ...state, refreshing: true }, networks).loading).toBe(false);
  expect(nftsOf({ ...state, phase: 'locked' }, networks)).toEqual({ nfts: [], loading: true, error: null });
  expect(nftsOf({ phase: 'error', nfts: [], refreshing: false, error: 'The NFT list did not open: no.' }, networks).error).toBe('The NFT list did not open: no.');
});

test("a form's send of an NFT becomes the SDK's draft from the account's HD index; from a site's address, it is not available yet", () => {
  const draft = { to: 'typed', contract: ART, tokenId: '7', amount: '2', name: 'Art', network: 'custom-31337', address: ME };
  expect(nftDraftOf(draft, TO, book)).toEqual({ network: 'custom-31337', from: 0, to: TO, contract: ART, tokenId: '7', amount: '2' });
  expect(() => nftDraftOf({ ...draft, address: SITE }, TO, book)).toThrow(new NotYet(SITE_NFT));
  expect(() => nftDraftOf(draft, TO, null)).toThrow(NotYet);
});

const preview: SendPreview = {
  kind: 'nft',
  network: 'custom-31337',
  chainId: 31337,
  from: 0,
  fromAddress: ME,
  to: TO,
  token: ART,
  symbol: 'Art',
  builtIn: false,
  decimals: 0,
  amount: '2',
  gasLimit: '60000',
  maxFeePerGas: '2000000000',
  maxPriorityFeePerGas: '1000000000',
  gasPrice: null,
  maxFee: '120000000000000',
  call: { to: ART, data: '0xf242432a', value: '0' },
  railgunFee: null,
  spend: null,
  tokenId: '7',
};

test("an NFT's review is the core's preview: how many, the receiver, the account that pays and the most fee; the screens show it while it runs", () => {
  expect(reviewOf('r1', preview, 18)).toEqual({ id: 'r1', kind: 'nft', to: TO, from: ME, amount: '2', fee: '0.00012', railgunFee: null, left: 1 });
  expect(runningOf({ preview, amount: '2' })).toEqual({ draft: { kind: 'nft', to: TO, contract: ART, tokenId: '7', amount: '2', name: 'Art', network: 'custom-31337', address: ME }, approve: null });
});

const record = (x: Partial<TxRecord>): TxRecord => ({
  id: `31337:0x${'a'.repeat(64)}`,
  chainId: 31337,
  hash: `0x${'a'.repeat(64)}`,
  account: ME,
  kind: 'nft',
  status: 'confirmed',
  to: TO,
  token: ART,
  symbol: 'Art',
  decimals: 0,
  amount: '2',
  submittedAt: 5,
  confirmedAt: 6,
  blockNumber: 3,
  tokenId: '7',
  ...x,
});

test('a sent NFT is a row of its own: the NFT and the receiver, how many, no token and no dollar value; the forms never offer its contract', () => {
  const send: SendState = {
    phase: 'ready',
    transactions: [record({}), record({ id: '31337:0xb', hash: '0xb', kind: 'send', token: null, symbol: 'ETH', decimals: 18, amount: '1000', to: '0x4444444444444444444444444444444444444444', tokenId: undefined }), record({ id: '999:0xc', chainId: 999, hash: '0xc' })],
    error: null,
  };
  const rows = activityOf(send, networks, book);
  const nft = rows.find((r) => r.kind === 'nft')!;
  expect(nft).toEqual({
    id: `31337:0x${'a'.repeat(64)}`,
    kind: 'nft',
    side: 'public',
    counterparty: TO,
    nft: { contract: ART, tokenId: '7', name: 'Art' },
    token: null,
    amount: '2',
    usd: null,
    network: 'custom-31337',
    address: ME,
    at: 5,
    hash: `0x${'a'.repeat(64)}`,
    status: 'confirmed',
  });
  // A network that is not in the list: no row.
  expect(rows.length).toBe(2);
  expect(sentTitle(nft.nft!)).toBe('Art #7');
  // The forms offer the receivers of payments only: never the NFT's contract, and not its receiver.
  const offered = receiversOf(rows as Activity[]).map((r) => r.toLowerCase());
  expect(offered).toEqual(['0x4444444444444444444444444444444444444444']);
  expect(offered).not.toContain(ART);
  expect(paidTo(rows, TO).times).toBe(0);
  expect(paidTo(rows, ART).times).toBe(0);
});

// The mock: the same shapes and actions.
const stored = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k) },
});
const { createMockWallet, FAILING_ADDRESS } = await import('../src/wallet/mock');

const settled = async (wallet: Wallet) => {
  for (let i = 0; i < 200; i++) {
    const s = wallet.transfers.getState();
    if (s.phase === 'done' || s.phase === 'failed') return s;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('the transaction did not end');
};

test('the mock: NFTs on two networks and two addresses, an add with its refusals, a hide, an image, and a send with its review', async () => {
  stored.clear();
  const wallet = createMockWallet(0);
  await wallet.vault.create('words', 'password');
  const list = () => wallet.nfts.getState().nfts;
  expect(new Set(list().map((x) => x.network)).size).toBe(2);
  expect(new Set(list().map((x) => x.owner)).size).toBe(3);
  expect(list().some((x) => x.standard === 'erc1155' && x.count === '5')).toBe(true);
  expect(list().some((x) => !x.image)).toBe(true);
  // Every image is a data: URL that the mock makes; one with no image gives none.
  for (const x of list()) {
    const src = await wallet.nfts.image(x);
    if (x.image) expect(nftImageSrc(src)).toBe(src);
    else expect(src).toBeNull();
  }
  // The add: the SDK's refusals, and what it read.
  const art = `0x${'12'.repeat(20)}`;
  await expect(wallet.nfts.add('ethereum', '0x12', '1')).rejects.toThrow('That is not a valid contract address.');
  await expect(wallet.nfts.add('ethereum', art, '1.5')).rejects.toThrow('The token ID must be a whole number.');
  await expect(wallet.nfts.add('ethereum', `0x${'0'.repeat(36)}dead`, '1')).rejects.toThrow('is not an ERC-721 or ERC-1155 contract on Ethereum');
  await expect(wallet.nfts.add('ethereum', `0x${'0'.repeat(36)}beef`, '1')).rejects.toThrow("None of the wallet's addresses holds that NFT.");
  const before = list().length;
  const [added] = await wallet.nfts.add('ethereum', art, '0042');
  expect(added).toMatchObject({ network: 'ethereum', contract: art, tokenId: '42', count: '1' });
  expect(list().length).toBe(before + 1);
  // The hide: off the list, and an add brings it back.
  await wallet.nfts.hide(added!);
  expect(list().some((x) => x.contract === art)).toBe(false);
  await wallet.nfts.add('ethereum', art, '42');
  expect(list().some((x) => x.contract === art)).toBe(true);

  // The send of 2 of the 5: the review, then the list has 3, and the activity a row.
  const tickets = list().find((x) => x.count === '5')!;
  const draft = { kind: 'nft' as const, to: TO, contract: tickets.contract, tokenId: tickets.tokenId, amount: '2', name: 'Harbor Tickets', network: tickets.network, address: tickets.owner };
  await expect(wallet.transfers.review({ ...draft, amount: '6' })).rejects.toThrow('The address holds 5 of it.');
  await expect(wallet.transfers.review({ ...draft, to: '0zk1qy8f3mpl0x7vd2c9h4ks6t5wajr8eun3zgq0y2x7lc5v9d4hm6tk8s3pqqqw0fj2ar7ne5zq4yx9lg6cv3dh8mt2ks5pw7fj0ar4ne9zq6yx3lg8cv5dh2mk4x9' })).rejects.toThrow('An NFT cannot go to a private address.');
  const review = await wallet.transfers.review(draft);
  expect(review).toMatchObject({ kind: 'nft', to: TO, from: tickets.owner, amount: '2', left: 1 });
  await wallet.transfers.send(review.id);
  expect(await settled(wallet)).toMatchObject({ phase: 'done', activity: { kind: 'nft', counterparty: TO, amount: '2', usd: null, token: null, nft: { contract: tickets.contract, tokenId: tickets.tokenId } } });
  expect(list().find((x) => x.contract === tickets.contract)?.count).toBe('3');
  wallet.transfers.clear();
  // An ERC-721: it leaves the list.
  const harbor = list().find((x) => x.name === 'Quiet Harbor #12')!;
  await wallet.transfers.send((await wallet.transfers.review({ ...draft, contract: harbor.contract, tokenId: harbor.tokenId, amount: '1', network: harbor.network, address: harbor.owner })).id);
  await settled(wallet);
  expect(list().some((x) => x.contract === harbor.contract && x.tokenId === '12')).toBe(false);
  wallet.transfers.clear();
  // A site's address holds one: not available yet. A refused send changes nothing.
  const pool = list().find((x) => x.name === 'Pool position #4021')!;
  await expect(wallet.transfers.review({ ...draft, contract: pool.contract, tokenId: pool.tokenId, amount: '1', network: pool.network, address: pool.owner })).rejects.toThrow(NotYet);
  await wallet.transfers.send((await wallet.transfers.review({ ...draft, to: FAILING_ADDRESS, amount: '1' })).id);
  expect((await settled(wallet)).phase).toBe('failed');
  expect(list().find((x) => x.contract === tickets.contract)?.count).toBe('3');
});
