import { AbiCoder, Interface, decodeBase64, encodeBase64, getAddress, id, isError, toUtf8Bytes, toUtf8String, type AbstractProvider, type Log, type Result } from 'ethers';

import type { AccountsService } from './accounts';
import { getMeta, setMeta, type SharedSql } from './db';
import { isLocalHost } from './icons';
import { shownNetworks, type NetworkInfo, type NetworksState } from './networks';
import type { Store } from './ports';
import { providerFor } from './rpc';
import { SendError, fees, mapError, type SendPreview, type SendState } from './send';
import type { WalletService } from './session';
import { createLogDiscovery, walletAddresses, type DiscoveryOptions, type TokenDiscoveryService } from './token-discovery';
import { HIDDEN, isRevert, looksLikeAd } from './tokens';
import type { TransportService } from './transport';

/**
 * The NFTs (ERC-721, ERC-1155) of the wallet's public addresses, with no indexer: an indexer learns
 * the addresses. `nftDiscovery` finds them in the networks' own Transfer, TransferSingle and
 * TransferBatch logs to the addresses (as the tokens' discovery, the same window of blocks); an NFT
 * from before the window is added by hand (`add`). The chain says who holds each one (`ownerOf`,
 * `balanceOfBatch`), at each unlock and after a send. Its metadata (`tokenURI`, `uri`) comes through
 * the transport, always through Nox (`fetchBytes`): its URL is the contract's choice, and a server
 * that sees who asks for a just-airdropped NFT learns whose address it is. `ipfs://` goes through
 * an IPFS gateway, `ar://` through arweave.net. A UI shows an image through `nftImages`, never from
 * its URL.
 *
 * A found NFT that the chain or its metadata names as an ad (`looksLikeAd`) is refused, as a found
 * token is; one whose metadata does not come waits for a later scan. In the wallet database: what a
 * wallet holds says much about it. Not here: private NFTs (RAILGUN can shield them).
 */

export type Nft = {
  chainId: number;
  /** Lower case. */
  contract: string;
  /** In decimal. */
  tokenId: string;
  standard: 'erc721' | 'erc1155';
  /** The wallet's address that holds it, lower case: one entry for each address that holds it. */
  owner: string;
  /** How many the address holds: 1 for an ERC-721. */
  balance: string;
  /** The metadata's name; null: it has none. */
  name: string | null;
  /** The contract's `name()`. */
  collection: string | null;
  /** An https or a `data:image` URL (an `ipfs://` one through the gateway). A UI shows it through `nftImages`, never from the URL. */
  image: string | null;
  /** False: the metadata did not come (its server, the network) when it was added; a refresh tries again. */
  metadata: boolean;
};

export type NftsState = {
  phase: 'locked' | 'opening' | 'ready' | 'error';
  /** In the order that they came. */
  nfts: Nft[];
  /** A refresh runs. */
  refreshing: boolean;
  error: string | null;
};

export type NftSendDraft = {
  /** The network's key. */
  network: string;
  /** The HD index of the address that holds it; it pays the gas. */
  from: number;
  to: string;
  contract: string;
  tokenId: string;
  /** How many, for an ERC-1155; an ERC-721 is 1. */
  amount?: string;
};

export type NftsService = Store<NftsState> &
  WalletService & {
    /**
     * Reads an NFT on its chain (its standard, the wallet's addresses that hold it, its metadata) and
     * keeps it, also one that was hidden. Gives its entries.
     */
    add(chainId: number, contract: string, tokenId: string): Promise<Nft[]>;
    /** Takes it off the list; a scan does not bring it back (an `add` does). */
    hide(chainId: number, contract: string, tokenId: string): Promise<void>;
    /** Reads again who holds each NFT of the list, and the metadata that did not come. */
    refresh(): Promise<void>;
    /** A send of an NFT from the address that holds it: `send.send` signs it. Throws a `SendError`. */
    preview(draft: NftSendDraft): Promise<SendPreview>;
    /** For `nftDiscovery`: the NFTs (`contract:id`) of the network on the list or hidden. */
    known(chainId: number): Set<string>;
    /** For `nftDiscovery`: reads a found NFT (`contract:id`), and keeps it if an address holds it. */
    learn(n: NetworkInfo, key: string): Promise<'done' | 'refused' | 'retry'>;
  };

export const IPFS_GATEWAY = 'https://ipfs.io/ipfs/';
const ARWEAVE = 'https://arweave.net/';
/** A metadata document larger than this is not read. */
const META_BYTES = 100_000;
/** `meta`: the NFTs that the user hid, `chainId:contract:id`. */
const HIDDEN_KEY = 'nfts.hidden';

const NFT = new Interface([
  'function supportsInterface(bytes4) view returns (bool)',
  'function name() view returns (string)',
  'function ownerOf(uint256) view returns (address)',
  'function tokenURI(uint256) view returns (string)',
  'function uri(uint256) view returns (string)',
  'function balanceOfBatch(address[], uint256[]) view returns (uint256[])',
  'function safeTransferFrom(address from, address to, uint256 id)',
  'function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)',
]);
/** ERC-165 interface IDs. */
const ERC721 = '0x80ac58cd';
const ERC1155 = '0xd9b67a26';
const TRANSFER = id('Transfer(address,address,uint256)');
const SINGLE = id('TransferSingle(address,address,address,uint256,uint256)');
const BATCH = id('TransferBatch(address,address,address,uint256[],uint256[])');
const CODER = AbiCoder.defaultAbiCoder();

type Standard = Nft['standard'];
type Holding = { owner: string; balance: bigint };
type Meta = { name: string | null; image: string | null };
const NONE: Meta = { name: null, image: null };

/** What a log names: `contract:id`, for the logs of the discovery's filters. */
export const nftKeys = (l: Log): string[] => {
  const c = l.address.toLowerCase();
  try {
    // An ERC-20's Transfer has 3 topics: not an NFT.
    if (l.topics[0] === TRANSFER) return l.topics.length === 4 ? [`${c}:${BigInt(l.topics[3]!)}`] : [];
    if (l.topics[0] === SINGLE) return [`${c}:${CODER.decode(['uint256', 'uint256'], l.data)[0]}`];
    if (l.topics[0] === BATCH) return [...new Set((CODER.decode(['uint256[]', 'uint256[]'], l.data)[0] as bigint[]).map((x) => `${c}:${x}`))];
  } catch {
    // Data that does not decode: a contract that only looks like one.
  }
  return [];
};

/**
 * The URL that the wallet reads for a metadata or an image URI: `ipfs://` and `ar://` through their
 * gateways, an https one as it is, a `data:` one as it is. Null: none that it reads (http, a host on
 * the device's network, another scheme).
 */
export const resolveUri = (uri: string, gateway = IPFS_GATEWAY): string | null => {
  const u = uri.trim();
  if (/^data:/i.test(u)) return u;
  const ipfs = /^ipfs:\/\/(?:ipfs\/)?(.+)$/i.exec(u);
  if (ipfs) return gateway + ipfs[1];
  const ar = /^ar:\/\/(.+)$/i.exec(u);
  if (ar) return ARWEAVE + ar[1];
  try {
    const url = new URL(u);
    return url.protocol === 'https:' && !isLocalHost(url.hostname) ? url.href : null;
  } catch {
    return null;
  }
};

/** Text with no hidden characters (they can make a name show as another's), at most `max` long; null when nothing is left. */
const clean = (t: unknown, max: number): string | null => (typeof t === 'string' ? t.replace(HIDDEN, '').trim().slice(0, max) || null : null);

/** A `data:` URL's text (base64, or percent-encoded); null when it cannot be read. */
const dataText = (url: string): string | null => {
  const comma = url.indexOf(',');
  if (comma < 0) return null;
  const body = url.slice(comma + 1);
  try {
    if (/;base64$/i.test(url.slice(0, comma))) return toUtf8String(decodeBase64(body));
  } catch {
    return null;
  }
  try {
    return decodeURIComponent(body);
  } catch {
    return body;
  }
};

/** A view call's result; null when the contract reverts or gives nothing that decodes (no such function, no code). */
const read = async (p: AbstractProvider, to: string, fn: string, args: unknown[]): Promise<Result | null> => {
  try {
    return NFT.decodeFunctionResult(fn, await p.call({ to, data: NFT.encodeFunctionData(fn, args) }));
  } catch (e) {
    if (isRevert(e) || isError(e, 'BAD_DATA')) return null;
    throw e;
  }
};

const standardOf = async (p: AbstractProvider, contract: string): Promise<Standard | null> => {
  const [a, b] = await Promise.all([read(p, contract, 'supportsInterface', [ERC721]), read(p, contract, 'supportsInterface', [ERC1155])]);
  return a?.[0] === true ? 'erc721' : b?.[0] === true ? 'erc1155' : null;
};

/** The addresses that hold it, of `addresses`. Null: the contract does not answer as its standard says. */
const holdingsOf = async (p: AbstractProvider, contract: string, standard: Standard, tokenId: bigint, addresses: string[]): Promise<Holding[] | null> => {
  if (standard === 'erc721') {
    // No owner (it reverts): burned, or not minted.
    const r = await read(p, contract, 'ownerOf', [tokenId]);
    const owner = r ? String(r[0]).toLowerCase() : null;
    return owner && addresses.includes(owner) ? [{ owner, balance: 1n }] : [];
  }
  const r = await read(p, contract, 'balanceOfBatch', [addresses, addresses.map(() => tokenId)]);
  if (!r) return null;
  const list = r[0] as bigint[];
  return addresses.map((owner, i) => ({ owner, balance: list[i] ?? 0n })).filter((h) => h.balance > 0n);
};

/** The metadata URI; an ERC-1155's `{id}` is the ID in 64 hex digits. Null: none. */
const uriOf = async (p: AbstractProvider, contract: string, standard: Standard, tokenId: bigint): Promise<string | null> => {
  const r = await read(p, contract, standard === 'erc721' ? 'tokenURI' : 'uri', [tokenId]);
  const u = r ? String(r[0]).trim() : '';
  if (!u) return null;
  return standard === 'erc1155' ? u.replace(/\{id\}/gi, tokenId.toString(16).padStart(64, '0')) : u;
};

const key = (x: { chainId: number; contract: string; tokenId: string }): string => `${x.chainId}:${x.contract}:${x.tokenId}`;

export const createNfts = ({
  networks,
  accounts,
  send,
  transport,
  ipfsGateway = IPFS_GATEWAY,
  metadataPerRefresh = 5,
}: {
  networks: Store<NetworksState>;
  accounts: Pick<AccountsService, 'getState' | 'signer'>;
  /** The sends: a confirmed NFT send refreshes the list. */
  send: Store<SendState>;
  transport: Pick<TransportService, 'fetchBytes'>;
  /** Where `ipfs://` URIs are read: a gateway URL that ends in `/ipfs/`. */
  ipfsGateway?: string;
  /** Metadata documents that one refresh reads again, at most. */
  metadataPerRefresh?: number;
}): NftsService => {
  let state: NftsState = { phase: 'locked', nfts: [], refreshing: false, error: null };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<NftsState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };

  /**
   * `refreshed`: the refresh of this unlock ran; `confirmed`: the NFT sends seen confirmed; `sendSeen`:
   * the send list was read once; `testnets`: the testnet setting at the last look (a change to on
   * reads the testnets' NFTs). By NFT (`chainId:contract:id`): `rev`, its writes and hides so far (a
   * read that a newer write or a hide passed is not written); `tried`, when its metadata last failed
   * (0: never; in the database as a negative `fetched_at`).
   */
  type Session = {
    db: SharedSql;
    hidden: Set<string>;
    refreshed: boolean;
    confirmed: Set<string>;
    sendSeen: boolean;
    testnets: boolean | null;
    offs: Array<() => void>;
    rev: Map<string, number>;
    tried: Map<string, number>;
  };
  let session: Session | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  let refreshing: Promise<void> | null = null;
  let again = false;

  /** Runs a change on the database that is open now, after the changes before it. */
  const change = <T>(s: Session, job: () => Promise<T>): Promise<T> => {
    const done = queue.then(() => {
      if (session !== s || state.phase !== 'ready') throw new Error('The NFT list is not open.');
      return job();
    });
    queue = done.catch(() => {});
    return done;
  };

  /**
   * The metadata at `uri`; null when it did not come (the network, its server: try again later). A
   * document that is not JSON, or has no name or image that the wallet reads, gives nulls.
   */
  const metadataAt = async (uri: string): Promise<Meta | null> => {
    const url = resolveUri(uri, ipfsGateway);
    if (!url) return NONE;
    let text: string | null;
    if (url.startsWith('data:')) text = url.length <= META_BYTES * 2 ? dataText(url) : null;
    else {
      try {
        const res = await transport.fetchBytes(url, META_BYTES);
        if (res.status < 200 || res.status > 299) return null;
        text = toUtf8String(res.bytes);
      } catch {
        return null;
      }
    }
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(text ?? '') as Record<string, unknown>;
      if (!j || typeof j !== 'object') return NONE;
    } catch {
      return NONE;
    }
    const raw = typeof j.image === 'string' ? j.image : typeof j.image_url === 'string' ? j.image_url : null;
    let image = raw ? resolveUri(raw, ipfsGateway) : null;
    if (image?.startsWith('data:') && !/^data:image\/[a-z0-9.+-]+[;,]/i.test(image)) image = null;
    // An image in the document itself (on-chain NFTs): SVG text.
    if (!image && typeof j.image_data === 'string' && /^\s*<svg[\s>]/i.test(j.image_data)) image = `data:image/svg+xml;base64,${encodeBase64(toUtf8Bytes(j.image_data))}`;
    return { name: clean(j.name, 100), image };
  };

  /** Reads an NFT on its chain: null when the contract is no ERC-721 or ERC-1155. The metadata only when an address holds it (null: it did not come). */
  const readNft = async (n: NetworkInfo, contract: string, tokenId: bigint) => {
    const p = providerFor(n);
    try {
      const standard = await standardOf(p, contract);
      if (!standard) return null;
      const [holdings, collection, uri] = await Promise.all([
        holdingsOf(p, contract, standard, tokenId, walletAddresses(accounts)),
        read(p, contract, 'name', []).then((r) => (r ? clean(r[0], 64) : null)),
        uriOf(p, contract, standard, tokenId),
      ]);
      if (!holdings) return null;
      const meta = holdings.length && uri ? await metadataAt(uri) : NONE;
      return { standard, holdings, collection, meta };
    } finally {
      p.destroy();
    }
  };

  /**
   * Writes who holds the NFT now (none: it goes); `meta` null keeps the rows' metadata, or marks it as
   * not come for a new row. In the queue. `rev`: the NFT's revision when the read started; a write or a
   * hide since then, or a hide before it, drops this one (none: the user's `add`, which always writes).
   * `tried`: its metadata failed now.
   */
  const save = async (
    s: Session,
    x: { chainId: number; contract: string; tokenId: string; standard: Standard; collection: string | null },
    holdings: Holding[],
    meta: Meta | null,
    o: { rev?: number; tried?: number } = {},
  ): Promise<void> => {
    const k = key(x);
    if (o.rev !== undefined && ((s.rev.get(k) ?? 0) !== o.rev || s.hidden.has(k))) return;
    const old = state.nfts.filter((y) => key(y) === key(x));
    const kept = meta ?? (old[0]?.metadata ? { name: old[0].name, image: old[0].image } : null);
    const rows: Nft[] = holdings.map((h) => ({
      chainId: x.chainId,
      contract: x.contract,
      tokenId: x.tokenId,
      standard: x.standard,
      owner: h.owner,
      balance: h.balance.toString(),
      name: kept ? kept.name : (old[0]?.name ?? null),
      collection: x.collection,
      image: kept ? kept.image : (old[0]?.image ?? null),
      metadata: kept !== null,
    }));
    const tried = o.tried ?? s.tried.get(k) ?? 0;
    await s.db.transaction(async (tx) => {
      const owners = holdings.map((h) => h.owner);
      await tx.run(
        `DELETE FROM nfts WHERE chain_id = ? AND contract = ? AND token_id = ?${owners.length ? ` AND wallet_address NOT IN (${owners.map(() => '?').join(', ')})` : ''}`,
        [x.chainId, x.contract, x.tokenId, ...owners],
      );
      // An upsert: the row keeps its place (rowid) in the list.
      for (const r of rows) {
        await tx.run(
          `INSERT INTO nfts (chain_id, contract, token_id, wallet_address, standard, name, image_url, collection, balance, fetched_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (chain_id, contract, token_id, wallet_address) DO UPDATE SET
             standard = excluded.standard, name = excluded.name, image_url = excluded.image_url,
             collection = excluded.collection, balance = excluded.balance, fetched_at = excluded.fetched_at`,
          [r.chainId, r.contract, r.tokenId, r.owner, r.standard, r.name, r.image, r.collection, r.balance, r.metadata ? Date.now() : tried ? -tried : 0],
        );
      }
    });
    // After the write: a write that failed passes no read by (the queue keeps others out while it runs).
    s.rev.set(k, (s.rev.get(k) ?? 0) + 1);
    if (rows[0]?.metadata) s.tried.delete(k);
    else s.tried.set(k, tried);
    if (session !== s) return;
    // At the place of its first entry; a new one at the end.
    const before = state.nfts;
    const at = before.findIndex((y) => key(y) === key(x));
    const others = before.filter((y) => key(y) !== key(x));
    const i = at < 0 ? others.length : before.slice(0, at).filter((y) => key(y) !== key(x)).length;
    set({ nfts: [...others.slice(0, i), ...rows, ...others.slice(i)] });
  };

  /** A metadata retry that failed before the metadata (on the chain): its turn goes to the end. */
  const triedNow = (s: Session, x: Nft): Promise<void> =>
    change(s, async () => {
      const now = Date.now();
      await s.db.run('UPDATE nfts SET fetched_at = ? WHERE chain_id = ? AND contract = ? AND token_id = ? AND fetched_at <= 0', [-now, x.chainId, x.contract, x.tokenId]);
      if (!state.nfts.some((y) => key(y) === key(x) && y.metadata)) s.tried.set(key(x), now);
    }).catch(() => {});

  const refreshAll = async (s: Session): Promise<void> => {
    set({ refreshing: true });
    const groups = new Map<string, Nft>();
    for (const x of state.nfts) if (!groups.has(key(x))) groups.set(key(x), x);
    const list = [...groups.values()];
    // A hidden testnet is not read: its NFTs stay as they were until it shows again.
    const shown = shownNetworks(networks.getState());
    const listed = (x: Nft) => shown.some((m) => m.chainId === x.chainId);
    // The metadata to read again: the oldest tries first (never tried: first of all), of the networks
    // in the list, so that a server or an RPC that is always down does not hold up the rest, in this
    // unlock or the next. A try that fails on the chain counts too.
    const retry = new Set(
      list
        .filter((x) => !x.metadata && listed(x))
        .sort((a, b) => (s.tried.get(key(a)) ?? 0) - (s.tried.get(key(b)) ?? 0))
        .slice(0, metadataPerRefresh)
        .map(key),
    );
    // ponytail: 5 at a time, every NFT at each refresh; read only the ones that show if a long list is slow.
    for (let i = 0; i < list.length; i += 5) {
      if (session !== s) return;
      await Promise.all(
        list.slice(i, i + 5).map(async (x) => {
          // Each time: the user can turn test networks off while the refresh runs.
          const n = shownNetworks(networks.getState()).find((m) => m.chainId === x.chainId);
          if (!n) return;
          const p = providerFor(n);
          const rev = s.rev.get(key(x)) ?? 0;
          try {
            const holdings = await holdingsOf(p, x.contract, x.standard, BigInt(x.tokenId), walletAddresses(accounts));
            // A contract that stopped answering as an NFT: its entries stay as they were.
            if (!holdings) {
              if (retry.has(key(x))) await triedNow(s, x);
              return;
            }
            let meta: Meta | null = null;
            let tried: number | undefined;
            // Turned off during the read: no metadata read.
            const stillShown = shownNetworks(networks.getState()).some((m) => m.chainId === x.chainId);
            if (holdings.length && retry.has(key(x)) && stillShown) {
              const uri = await uriOf(p, x.contract, x.standard, BigInt(x.tokenId));
              meta = uri ? await metadataAt(uri) : NONE;
              if (!meta) tried = Date.now();
            }
            await change(s, () => save(s, x, holdings, meta, { rev, tried }));
          } catch {
            // The network: the entries stay, and the next refresh asks again.
            if (retry.has(key(x))) await triedNow(s, x);
          } finally {
            p.destroy();
          }
        }),
      );
    }
  };

  const refresh = (): Promise<void> => {
    const s = session;
    if (!s) return Promise.reject(new Error('Unlock the wallet first.'));
    if (refreshing) {
      again = true;
      return refreshing;
    }
    refreshing = (async () => {
      try {
        do {
          again = false;
          await refreshAll(s);
        } while (again && session === s);
      } finally {
        refreshing = null;
        if (session === s) set({ refreshing: false });
      }
    })();
    return refreshing;
  };

  /** Once the networks are read: a refresh. Later, at each NFT send that confirms. */
  const follow = (s: Session) => () => {
    if (session !== s || state.phase !== 'ready') return;
    let go = false;
    const nets = networks.getState();
    if (!s.refreshed && nets.phase === 'ready') {
      s.refreshed = true;
      go = true;
    }
    if (nets.phase === 'ready') {
      // Test networks on again: their NFTs were not read while they were off.
      if (s.testnets === false && nets.showTestnets) go = true;
      s.testnets = nets.showTestnets;
    }
    if (send.getState().phase === 'ready') {
      const fresh = send.getState().transactions.filter((t) => t.kind === 'nft' && t.status === 'confirmed' && !s.confirmed.has(t.id));
      for (const t of fresh) s.confirmed.add(t.id);
      // The ones confirmed before this unlock are not news.
      if (s.sendSeen && fresh.length) go = true;
      s.sendSeen = true;
    }
    if (go) void refresh().catch(() => {});
  };

  const saveHidden = (tx: Parameters<typeof setMeta>[0], hidden: Set<string>) => setMeta(tx, HIDDEN_KEY, JSON.stringify([...hidden]));

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: (db) => {
      const s: Session = { db, hidden: new Set(), refreshed: false, confirmed: new Set(), sendSeen: false, testnets: null, offs: [], rev: new Map(), tried: new Map() };
      session = s;
      set({ phase: 'opening', nfts: [], refreshing: false, error: null });
      const done = queue.then(async () => {
        if (session !== s) return;
        try {
          const rows = await db.all<{
            chain_id: number;
            contract: string;
            token_id: string;
            wallet_address: string;
            standard: Standard;
            name: string | null;
            image_url: string | null;
            collection: string | null;
            balance: string;
            fetched_at: number;
          }>('SELECT chain_id, contract, token_id, wallet_address, standard, name, image_url, collection, balance, fetched_at FROM nfts ORDER BY rowid');
          let hidden: unknown = [];
          try {
            hidden = JSON.parse((await getMeta(db, HIDDEN_KEY)) ?? '[]');
          } catch {
            // Not a list: none hidden.
          }
          if (session !== s) return;
          s.hidden = new Set(Array.isArray(hidden) ? hidden.filter((h): h is string => typeof h === 'string') : []);
          for (const r of rows) if (r.fetched_at <= 0) s.tried.set(`${r.chain_id}:${r.contract}:${r.token_id}`, -r.fetched_at);
          set({
            phase: 'ready',
            nfts: rows.map((r) => ({
              chainId: r.chain_id,
              contract: r.contract,
              tokenId: r.token_id,
              standard: r.standard,
              owner: r.wallet_address,
              balance: r.balance,
              name: r.name,
              collection: r.collection,
              image: r.image_url,
              metadata: r.fetched_at > 0,
            })),
          });
          s.offs = [networks.subscribe(follow(s)), send.subscribe(follow(s))];
          follow(s)();
        } catch (e) {
          if (session === s) set({ phase: 'error', error: `The NFT list did not open: ${e instanceof Error ? e.message : String(e)}` });
        }
      });
      queue = done;
      return done;
    },
    close: () => {
      for (const off of session?.offs ?? []) off();
      session = null;
      again = false;
      set({ phase: 'locked', nfts: [], refreshing: false, error: null });
      return Promise.all([queue, refreshing?.catch(() => {})]).then(() => {});
    },

    known: (chainId) => {
      const out = new Set<string>();
      for (const x of state.nfts) if (x.chainId === chainId) out.add(`${x.contract}:${x.tokenId}`);
      for (const h of session?.hidden ?? []) if (h.startsWith(`${chainId}:`)) out.add(h.slice(String(chainId).length + 1));
      return out;
    },

    learn: async (n, k) => {
      const s = session;
      if (!s || state.phase !== 'ready') return 'retry';
      const [contract, idText] = k.split(':');
      if (s.hidden.has(`${n.chainId}:${k}`)) return 'done';
      const rev = s.rev.get(`${n.chainId}:${k}`) ?? 0;
      let r: Awaited<ReturnType<typeof readNft>>;
      try {
        r = await readNft(n, contract!, BigInt(idText!));
      } catch {
        return 'retry';
      }
      if (!r) return 'refused';
      const { standard, holdings, collection, meta } = r;
      // Not held now (sent on, or a log that lied): nothing to keep.
      if (!holdings.length) return 'done';
      // Its name is checked with the metadata: it waits for it.
      if (!meta) return 'retry';
      // A found NFT (no one chose it) whose name is an ad: the scam airdrop's way to a user's eyes.
      if (looksLikeAd(`${collection ?? ''} ${meta.name ?? ''}`)) return 'refused';
      try {
        await change(s, () => save(s, { chainId: n.chainId, contract: contract!, tokenId: idText!, standard, collection }, holdings, meta, { rev }));
        return 'done';
      } catch {
        return 'retry';
      }
    },

    add: async (chainId, input, idInput) => {
      const s = session;
      if (!s || state.phase !== 'ready') throw new Error('Unlock the wallet first.');
      const n = networks.getState().networks.find((m) => m.chainId === chainId);
      if (!n) throw new Error('That network is not in the list.');
      let contract: string;
      try {
        contract = getAddress(input.trim()).toLowerCase();
      } catch {
        throw new Error('That is not a valid contract address.');
      }
      const t = idInput.trim();
      if (!/^\d+$/.test(t) || BigInt(t) >= 2n ** 256n) throw new Error('The token ID must be a whole number.');
      const tokenId = BigInt(t).toString();
      let r: Awaited<ReturnType<typeof readNft>>;
      try {
        r = await readNft(n, contract, BigInt(tokenId));
      } catch {
        throw new Error('The network did not answer. Try again.');
      }
      if (!r) throw new Error(`That address is not an ERC-721 or ERC-1155 contract on ${n.shortName}.`);
      const { standard, holdings, collection, meta } = r;
      if (!holdings.length) throw new Error("None of the wallet's addresses holds that NFT.");
      const x = { chainId, contract, tokenId, standard, collection };
      await change(s, async () => {
        await save(s, x, holdings, meta, meta ? {} : { tried: Date.now() });
        const hidden = new Set(s.hidden);
        if (hidden.delete(key(x))) {
          await saveHidden(s.db, hidden);
          s.hidden = hidden;
        }
      });
      return state.nfts.filter((y) => key(y) === key(x));
    },

    hide: (chainId, input, tokenId) => {
      const s = session;
      if (!s) return Promise.reject(new Error('Unlock the wallet first.'));
      return change(s, async () => {
        const x = { chainId, contract: input.trim().toLowerCase(), tokenId: tokenId.trim() };
        const hidden = new Set(s.hidden).add(key(x));
        await s.db.transaction(async (tx) => {
          await tx.run('DELETE FROM nfts WHERE chain_id = ? AND contract = ? AND token_id = ?', [x.chainId, x.contract, x.tokenId]);
          await saveHidden(tx, hidden);
        });
        // After the write: a read that started before the hide is not written; a hide that failed changes nothing.
        s.rev.set(key(x), (s.rev.get(key(x)) ?? 0) + 1);
        s.hidden = hidden;
        if (session === s) set({ nfts: state.nfts.filter((y) => key(y) !== key(x)) });
      });
    },

    refresh,

    preview: async (d) => {
      if (networks.getState().phase !== 'ready') throw new SendError('The network list is not open yet.', 'invalid');
      if (state.phase !== 'ready') throw new SendError('The NFT list is not open yet.', 'invalid');
      const n = networks.getState().networks.find((m) => m.key === d.network);
      if (!n) throw new SendError('That network is not in the list.', 'invalid');
      let to: string;
      try {
        to = getAddress(d.to.trim());
      } catch {
        throw new SendError('That is not a valid address.', 'invalid');
      }
      const fromAddress = accounts.signer(d.from).address;
      if (to === fromAddress) throw new SendError('That is the address that holds it. Give another address.', 'invalid');
      const contract = d.contract.trim().toLowerCase();
      const nft = state.nfts.find((x) => x.chainId === n.chainId && x.contract === contract && x.tokenId === d.tokenId.trim() && x.owner === fromAddress.toLowerCase());
      if (!nft) throw new SendError('That address does not hold that NFT.', 'invalid');
      let amount = 1n;
      if (nft.standard === 'erc1155') {
        const t = (d.amount ?? '1').trim();
        if (!/^\d+$/.test(t) || BigInt(t) === 0n) throw new SendError('Enter a whole number, more than zero.', 'invalid');
        amount = BigInt(t);
        if (amount > BigInt(nft.balance)) throw new SendError(`The address holds ${nft.balance} of it.`, 'insufficient-funds');
      }
      // The safe transfers: a receiver that is a contract must take NFTs, or the estimate fails (an NFT sent to a contract that cannot move it is lost).
      const data =
        nft.standard === 'erc721'
          ? NFT.encodeFunctionData('safeTransferFrom(address,address,uint256)', [fromAddress, to, BigInt(nft.tokenId)])
          : NFT.encodeFunctionData('safeTransferFrom(address,address,uint256,uint256,bytes)', [fromAddress, to, BigInt(nft.tokenId), amount, '0x']);
      const provider = providerFor(n);
      try {
        const [{ maxFeePerGas, maxPriorityFeePerGas, gasPrice }, estimate, balance] = await Promise.all([
          fees(provider),
          provider.estimateGas({ from: fromAddress, to: contract, data }),
          provider.getBalance(fromAddress),
        ]);
        // 20% more, as a payment's: too low a limit fails and still costs the fee.
        const gasLimit = (estimate * 120n) / 100n;
        const maxFee = gasLimit * (maxFeePerGas ?? gasPrice!);
        if (balance < maxFee) throw new SendError(`There is not enough ${n.nativeCurrency.symbol} to pay the network fee.`, 'insufficient-funds');
        return {
          kind: 'nft',
          network: n.key,
          chainId: n.chainId,
          from: d.from,
          fromAddress: fromAddress.toLowerCase(),
          to,
          token: contract,
          symbol: (nft.collection ?? nft.name ?? 'NFT').slice(0, 32),
          builtIn: false,
          decimals: 0,
          amount: amount.toString(),
          gasLimit: gasLimit.toString(),
          maxFeePerGas: maxFeePerGas?.toString() ?? null,
          maxPriorityFeePerGas: maxPriorityFeePerGas?.toString() ?? null,
          gasPrice: gasPrice?.toString() ?? null,
          maxFee: maxFee.toString(),
          call: { to: getAddress(contract), data, value: '0' },
          railgunFee: null,
          spend: null,
          tokenId: nft.tokenId,
        };
      } catch (e) {
        throw mapError(e);
      } finally {
        provider.destroy();
      }
    },
  };
};

/** The NFTs that came to the addresses: ERC-721 Transfer (4 topics) and ERC-1155 TransferSingle and TransferBatch logs. */
export const createNftDiscovery = ({
  networks,
  accounts,
  nfts,
  ...options
}: DiscoveryOptions & {
  networks: Store<NetworksState>;
  accounts: Pick<AccountsService, 'getState' | 'signer'>;
  nfts: Pick<NftsService, 'getState' | 'subscribe' | 'known' | 'learn'>;
}): TokenDiscoveryService =>
  createLogDiscovery({
    networks,
    accounts,
    ...options,
    spec: {
      name: 'nftDiscovery',
      // The receiver is the third topic of a Transfer, the fourth of an ERC-1155 event (after its operator).
      // ponytail: the tokens' discovery asks for the same Transfer logs; one query for both if the RPC calls count.
      filters: (to) => [
        [TRANSFER, null, to],
        [[SINGLE, BATCH], null, null, to],
      ],
      keys: nftKeys,
      known: (chainId) => nfts.known(chainId),
      learn: (n, k) => nfts.learn(n, k),
      ready: () => nfts.getState().phase === 'ready',
      subscribe: (l) => nfts.subscribe(l),
    },
  });
