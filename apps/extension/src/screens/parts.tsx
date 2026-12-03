/** The parts that the screens of the open wallet share: the frame, a copy button, and what a transaction says of itself. */
import { useEffect, useState } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { addressKind, chainShowsMove, chainShowsSend, chainShowsSwap, short } from '@ender/design';
import type { IconName } from '@ender/design';

import { useNav } from '../nav';
import { Button, Disclosure, Icon, IconButton, Notice } from '../ui';
import type { Place, TokenInfo, Transfer, TransferState } from '../wallet';
import { tokenAt } from '../wallet/holdings';
import { sentTitle } from '../wallet/nfts';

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
 * The mark of a public amount whose last read failed: the amount is the last one read. `reason` says
 * why, in words for the user; the sheet of the address shows it as text too.
 */
export const OldMark = ({ reason }: { reason: string }) => (
  <span className="old" role="img" aria-label={`An old amount. ${reason}`} title={reason}>
    <Icon name="sync" size={13} />
  </span>
);

/** What the chain shows of an approve before a make private. */
export const APPROVE_SHOWS = 'Your address, the token, and how much of it RAILGUN may move.';
/** What the chain shows of an NFT's send. */
export const NFT_SHOWS = 'Your address, the receiver, the NFT, and its contract.';
/** What the chain shows of an approve before a public swap. */
export const APPROVE_SWAP_SHOWS = 'Your address, the token, and how much of it Permit2 or Uniswap may move.';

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
): { name: string; done: string; icon: IconName; token: TokenInfo; where: string; proof: boolean; shows: string } => {
  const token = (address: string | null): TokenInfo => tokenAt(tokens, t.network, address);
  if (approve !== null && t.kind === 'move') return { name: 'Approve', done: 'Approved', icon: 'shield', token: token(t.token), where: `for a make private from ${labelOf(t.address)}`, proof: false, shows: APPROVE_SHOWS };
  if (approve !== null && t.kind === 'swap') return { name: 'Approve', done: 'Approved', icon: 'swap', token: token(t.from), where: `for a swap in ${labelOf(t.address)}`, proof: false, shows: APPROVE_SWAP_SHOWS };
  switch (t.kind) {
    case 'send':
      // A name stands for a public address.
      return { name: 'Send', done: 'Sent', icon: 'send', token: token(t.token), where: `to ${labelOf(t.to)}`, proof: t.from === 'private', shows: chainShowsSend(t.from, addressKind(t.to) ?? 'public') };
    case 'move':
      return t.to === 'private'
        ? { name: 'Make private', done: 'Now private', icon: 'shield', token: token(t.token), where: `from ${labelOf(t.address)}`, proof: false, shows: chainShowsMove(t.to) }
        : { name: 'Make public', done: 'Now public', icon: 'show', token: token(t.token), where: `to ${labelOf(t.address)}`, proof: true, shows: chainShowsMove(t.to) };
    case 'swap':
      return { name: 'Swap', done: 'Swapped', icon: 'swap', token: token(t.from), where: `to ${token(t.to).symbol}`, proof: t.side === 'private', shows: chainShowsSwap(t.side) };
    // An NFT has no token: its unit is "NFT", with no mark of a token that is not built in.
    case 'nft':
      return {
        name: 'Send',
        done: 'Sent',
        icon: 'send',
        token: { network: t.network, address: t.contract, symbol: t.amount === '1' ? 'NFT' : 'NFTs', name: t.name, decimals: 0, builtIn: true, price: null },
        where: `${sentTitle(t)} to ${labelOf(t.to)}`,
        proof: false,
        shows: NFT_SHOWS,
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
