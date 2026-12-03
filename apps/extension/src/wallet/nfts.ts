/**
 * The rules of an NFT that every screen uses: its image, its title, its key. Pure, so that tests can
 * prove them.
 */
import type { Activity, Nft, NftId } from './index';

/**
 * The only image that a page shows of an NFT: a `data:image/…` URL that the wallet made, with no
 * request. An NFT's image URL is the contract's choice: a page that loaded it would tell that server
 * the computer's IP address, and when the user looks. Every other value (an http, https, `ipfs:` or
 * `ar:` URL, a blob, a `data:` URL of another type, not a text) gives null: the placeholder. A screen
 * puts the result only in an `<img>`, where an SVG runs no script and loads nothing.
 */
export const nftImageSrc = (src: unknown): string | null => (typeof src === 'string' && /^data:image\/[a-z0-9.+-]+(;[a-z0-9.+=-]+)*,/i.test(src) ? src : null);

/** The NFT on every address that holds it: the key of its image, and of its routes. */
export const nftKey = (n: NftId): string => `${n.network} ${n.contract} ${n.tokenId}`;

/** One entry: the NFT on the address that holds it. The sheet and the send form name it so. */
export const entryKey = (n: NftId & Pick<Nft, 'owner'>): string => `${nftKey(n)} ${n.owner}`;

/** A token ID on a line: a long one cut short. A sheet shows it whole. */
export const shortId = (id: string): string => (id.length > 12 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id);

/** What a screen calls an NFT: its name, else its collection and its ID. */
export const nftTitle = (n: Pick<Nft, 'name' | 'collection' | 'tokenId'>): string => n.name ?? `${n.collection ?? 'NFT'} #${shortId(n.tokenId)}`;

/** What a row of the activity calls a sent NFT: the name that the wallet had at the send, and its ID. */
export const sentTitle = (nft: NonNullable<Activity['nft']>): string => `${nft.name} #${shortId(nft.tokenId)}`;

/** The SDK sends an NFT from an account only: a site's address has no HD index that the book gives. */
export const SITE_NFT = 'Sends of an NFT from the address of a site are not available yet.';
/** An NFT goes to a public address only. */
export const PRIVATE_NFT = 'An NFT cannot go to a private address. Give a 0x address or a name.';
