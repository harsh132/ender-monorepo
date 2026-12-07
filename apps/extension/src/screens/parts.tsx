/** The parts that the screens of the open wallet share: the frame, a copy button, and what a transaction says of itself. */
import { useEffect, useState } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { short } from '@ender/design';
import type { ChainFacts, IconName } from '@ender/design';

import { useNav } from '../nav';
import { Button, Disclosure, Help, Icon, IconButton, Notice, Sigil } from '../ui';
import { useWallet } from '../wallet';
import type { Place, Site, TokenInfo, Transfer, TransferState } from '../wallet';
import type { PublicAddress } from '../wallet/addresses';
import { tokenAt } from '../wallet/holdings';
import { nftImageSrc, sentTitle } from '../wallet/nfts';

/**
 * A button that copies `text`. It says "Copied" for a short time. The browser can refuse the
 * clipboard, for example to a page that does not have the focus: the button then says so.
 */
export const CopyButton = ({ text, children, ...button }: { text: string; children: string } & Pick<ComponentProps<typeof Button>, 'variant' | 'size' | 'block' | 'disabled'>) => {
  const [state, setState] = useState<'idle' | 'copied' | 'refused'>('idle');
  useEffect(() => {
    if (state !== 'copied') return;
    const timer = setTimeout(() => setState('idle'), 1600);
    return () => clearTimeout(timer);
  }, [state]);
  const copy = (): void =>
    void navigator.clipboard.writeText(text).then(
      () => setState('copied'),
      () => setState('refused'),
    );
  return (
    <>
      {state === 'refused' && <Notice tone="negative">The browser did not allow the copy.</Notice>}
      <Button {...button} icon={state === 'copied' ? 'check' : 'copy'} onClick={copy}>
        {state === 'copied' ? 'Copied' : children}
      </Button>
    </>
  );
};

/**
 * The way to copy the recovery phrase. It is closed until the user opens it, so the warning comes
 * before the button, and a user who writes the words on paper never sees either.
 */
export const CopyPhrase = ({ phrase }: { phrase: string }) => (
  <Disclosure title="Copy to the clipboard">
    <Notice>Not recommended. Other programs on this computer can read the clipboard.</Notice>
    <CopyButton text={phrase} variant="secondary" block>
      Copy the recovery phrase
    </CopyButton>
  </Disclosure>
);

/** A screen above home: a bar with the way back and the title, the content, and the actions at the bottom. */
export const Screen = ({ name, title, onBack, footer, children }: { name: string; title: string; onBack?: () => void; footer?: ReactNode; children: ReactNode }) => {
  const nav = useNav();
  return (
    <>
      <header className="bar">
        <IconButton icon="back" label="Back" onClick={onBack ?? nav.back} />
        <h1>{title}</h1>
      </header>
      <main className="scroll" data-screen={name}>
        {children}
      </main>
      {footer && <div className="actions">{footer}</div>}
    </>
  );
};

/**
 * The mark of a token that is not built in, with its contract cut short, so that the user can tell
 * it from a built-in token with the same symbol. Nothing for a built-in token.
 */
export const TokenNote = ({ token }: { token: TokenInfo }) =>
  token.builtIn ? null : (
    <span className="unlisted">
      <span role="img" aria-label="Not a built-in token" title="Not a built-in token: you added it, or the wallet found it">
        <Icon name="scan" size={13} />
      </span>
      {/* The native currency of a network that the user added has no contract. */}
      {token.address && <span className="mono">{short(token.address)}</span>}
    </span>
  );

/**
 * The picture of a site in a list: its icon, else the sigil of its address. The icon is a
 * `data:image/…` URL that the wallet made (`wallet.sites.icon`), in an `<img>`: the page loads
 * nothing from the site. It is the site's own choice, as its name: a fake site can copy a known
 * site's icon, so the question of a site does not show it.
 */
export const SiteMark = ({ site, size = 40 }: { site: Pick<Site, 'origin' | 'address' | 'connected'>; size?: number }) => {
  const wallet = useWallet();
  // The icon with its site: a row that gets another site never shows the icon of the first one.
  const [got, setGot] = useState<{ origin: string; src: string | null } | null>(null);
  useEffect(() => {
    let live = true;
    void wallet.sites.icon(site.origin).then((src) => live && setGot({ origin: site.origin, src }));
    return () => {
      live = false;
    };
    // Again at a connect: the site's page can name another icon then, and a screen of the dock stays in the page.
  }, [site.origin, site.connected]);
  const shown = got?.origin === site.origin ? nftImageSrc(got.src) : null;
  if (!shown) return <Sigil seed={site.address} size={size} />;
  return (
    <span className="disc site-icon" style={{ width: size, height: size }} data-site-icon>
      <img src={shown} alt="" draggable={false} />
    </span>
  );
};

/** The picture of one of the wallet's public addresses: the icon of its site when it is a site's, else its sigil. */
export const AddressMark = ({ entry, size }: { entry: Pick<PublicAddress, 'address' | 'site'>; size?: number }) => (entry.site ? <SiteMark site={entry.site} size={size} /> : <Sigil seed={entry.address} size={size} />);

/** What blocked private funds are, behind a "?" (or `label`): the same words on home and in a token's sheet. */
export const BlockedHelp = ({ label }: { label?: string }) => (
  <Help label={label} name="What blocked funds are">
    Proof of innocence refused these funds. The private balance cannot spend them. They can only go back to the public address that made them private. Ender cannot do that yet.
  </Help>
);

/**
 * The mark of a public amount whose last read failed: the amount is the last one read. `reason` says
 * why, in words for the user; the sheet of the address shows it as text too.
 */
export const OldMark = ({ reason }: { reason: string }) => (
  <span className="old" role="img" aria-label={`An old amount. ${reason}`} title={reason}>
    <Icon name="sync" size={13} />
  </span>
);

/** What the chain shows of an approve before a make private. */
export const APPROVE_SHOWS: ChainFacts = { shows: ['Your address', 'Token', 'How much RAILGUN may move'], hides: [] };
/** What the chain shows of an NFT's send. */
export const NFT_SHOWS: ChainFacts = { shows: ['Your address', 'Receiver', 'NFT', 'Contract'], hides: [] };
/** What the chain shows of an approve before a public swap. */
export const APPROVE_SWAP_SHOWS: ChainFacts = { shows: ['Your address', 'Token', 'How much Permit2 or Uniswap may move'], hides: [] };

/**
 * What a transaction says of itself, on its own screen and on home while it runs. `labelOf` gives
 * the name of an address that is the wallet's own, or the address cut short. `approve`: the
 * transaction is the approve before a make private (`TransferState.approve`).
 */
export const transferParts = (
  t: Transfer & Required<Place>,
  labelOf: (address: string) => string,
  tokens: TokenInfo[],
  approve: string | null = null,
): { name: string; done: string; icon: IconName; token: TokenInfo; where: string; proof: boolean } => {
  const token = (address: string | null): TokenInfo => tokenAt(tokens, t.network, address);
  if (approve !== null && t.kind === 'move') return { name: 'Approve', done: 'Approved', icon: 'shield', token: token(t.token), where: `for a make private from ${labelOf(t.address)}`, proof: false };
  if (approve !== null && t.kind === 'swap') return { name: 'Approve', done: 'Approved', icon: 'swap', token: token(t.from), where: `for a swap in ${labelOf(t.address)}`, proof: false };
  switch (t.kind) {
    case 'send':
      // A name stands for a public address.
      return { name: 'Send', done: 'Sent', icon: 'send', token: token(t.token), where: `to ${labelOf(t.to)}`, proof: t.from === 'private' };
    case 'move':
      return t.to === 'private'
        ? { name: 'Make private', done: 'Now private', icon: 'shield', token: token(t.token), where: `from ${labelOf(t.address)}`, proof: false }
        : { name: 'Make public', done: 'Now public', icon: 'show', token: token(t.token), where: `to ${labelOf(t.address)}`, proof: true };
    case 'swap':
      return { name: 'Swap', done: 'Swapped', icon: 'swap', token: token(t.from), where: `to ${token(t.to).symbol}`, proof: t.side === 'private' };
    // An NFT has no token: its unit is "NFT", with no mark of a token that is not built in.
    case 'nft':
      return {
        name: 'Send',
        done: 'Sent',
        icon: 'send',
        token: { network: t.network, address: t.contract, symbol: t.amount === '1' ? 'NFT' : 'NFTs', name: t.name, decimals: 0, builtIn: true, price: null },
        where: `${sentTitle(t)} to ${labelOf(t.to)}`,
        proof: false,
      };
  }
};

/** The steps of a transaction that runs, for `Stages`. Only a private one has a proof. `pending`: the network has it, and the step is its block. */
export const stagesOf = ({ phase, progress }: Pick<TransferState, 'phase' | 'progress'>, proof: boolean): { steps: readonly string[]; at: number; note?: string } => ({
  steps: proof ? ['Proof', 'Network', 'Confirmed'] : ['Network', 'Confirmed'],
  at: (proof ? 1 : 0) - (phase === 'proving' ? 1 : 0) + (phase === 'pending' ? 1 : 0),
  note: phase === 'proving' ? `${Math.round((progress ?? 0) * 100)}%` : undefined,
});

/** The name of an address for a line of text: the label of one of the wallet's own, or the address cut short. */
export const labelIn =
  (own: { address: string; label: string }[]) =>
  (address: string): string =>
    own.find((a) => a.address.toLowerCase() === address.toLowerCase())?.label ?? short(address);
