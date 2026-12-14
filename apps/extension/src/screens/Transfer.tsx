/**
 * A transaction from its start to its result: the eye on its stage, the amount, and the steps. It
 * shows the wallet's `transfers` state, so the user can leave it while the transaction runs, and
 * open it again from home.
 */
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import type { Route } from '../nav';
import { Button, Eye, Icon, Notice, Num, Signed, Stages } from '../ui';
import { PRIVATE, useWallet } from '../wallet';
import type { Transfer as Asked } from '../wallet';
import { publicAddresses } from '../wallet/addresses';
import { tokenAt } from '../wallet/holdings';
import { lengthOf } from './form';
import { Screen, TokenNote, labelIn, stagesOf, transferParts } from './parts';

/**
 * The form of a transaction again, with what the user asked for. An NFT's send that did not go
 * through: its form, with the same receiver; the NFT is still at its address. One that went has no "again".
 */
const againOf = (t: Asked): Route =>
  t.kind === 'send' ? { name: 'send', again: t } : t.kind === 'move' ? { name: 'move', to: t.to, again: t } : t.kind === 'nft' ? { name: 'send-nft', again: t } : { name: 'swap', again: t };

export const Transfer = () => {
  const wallet = useWallet();
  const nav = useNav();
  const { draft, phase, progress, error, unclear, activity, approve } = useStore(wallet.transfers);
  const { accounts } = useStore(wallet.accounts);
  const { sites } = useStore(wallet.sites);
  // Its token by name also on a network that no longer shows: the user can still follow what they started.
  const { allTokens: tokens, holdings } = useStore(wallet.portfolio);
  const { networks } = useStore(wallet.networks);
  if (!draft || phase === 'idle') return <Screen name="transfer" title="Transaction">{null}</Screen>;

  // Every address of the wallet has its name, also one that the list does not show.
  const parts = transferParts(draft, labelIn(publicAddresses(accounts, sites)), tokens, approve);
  const running = phase === 'proving' || phase === 'sending' || phase === 'pending';
  // A payment that failed on the chain was sent: its fee can be spent.
  const sent = phase === 'failed' && !!activity;
  // An approve shows its allowance.
  const count = approve ?? draft.amount;
  /** After an approve, the make private or the swap goes on: its next transaction has its own review. */
  const next = phase === 'done' && approve !== null;
  /**
   * Its form again only on a network that shows, and only when the wallet has what it paid with, on
   * that network, in that place: else the form takes the same amount of another network's token
   * with the same symbol (test networks off, or a balance that is not read yet).
   */
  const shown = !draft.network || networks.some((n) => n.key === draft.network);
  const paidWith =
    draft.kind === 'nft'
      ? null
      : {
          token: draft.kind === 'swap' ? draft.from : draft.token,
          owner: (draft.kind === 'send' ? draft.from === 'private' : draft.kind === 'move' ? draft.to === 'public' : draft.side === 'private') ? PRIVATE : (draft.address ?? '').toLowerCase(),
        };
  const held = !paidWith || holdings.some((h) => h.network === draft.network && h.token === paidWith.token && h.owner.toLowerCase() === paidWith.owner);
  const hidden = (
    <p className="caption center">{shown ? 'You can try again when the balance that paid shows.' : 'To go on, turn on "Enable test networks" in Settings.'}</p>
  );
  /** Leaves the result. The wallet forgets it. */
  const leave = (then?: Route): void => {
    wallet.transfers.clear();
    nav.home(then);
  };
  const title =
    phase === 'proving' ? 'Making the proof' : phase === 'sending' ? 'Sending' : phase === 'pending' ? 'Waiting for a block' : phase === 'done' ? parts.done : unclear ? 'No clear answer' : 'It did not go through';
  const lead =
    phase === 'proving'
      ? 'The proof hides the details. It takes some seconds.'
      : phase === 'sending'
        ? null
        : phase === 'pending'
          ? 'Final in a block: seconds or minutes.'
          : phase === 'failed'
            ? sent
              ? 'The amount did not leave your wallet. The network fee can be spent.'
              : unclear
                ? 'It can still arrive. Check the private balance before you send it again.'
                : 'Nothing left your wallet.'
            : next
              ? // The amount above is the allowance. The next step has its own review.
                draft.kind === 'swap'
                ? 'Next: the swap, with its own review.'
                : approve === '0'
                  ? 'The old allowance is 0. Next: the approve.'
                  : 'Next: the make private, with its own review.'
              : null;

  return (
    <>
      {/* The same element in every phase: a screen reader says each change, the result too. */}
      <p className="sr" role="status">
        {phase === 'failed' ? `${title}. ${error ?? ''}` : title}
      </p>
      <main className="run" data-screen={`${draft.kind}-${running ? 'running' : phase}`} data-phase={phase}>
        <div className="stage-bg" aria-hidden="true" />
        <div className="run-eye">
          {/* The proof hides the details: the eye shuts as the proof is made, and opens at the result. A public transaction hides nothing. */}
          <Eye size={128} shut={phase === 'proving' ? (progress ?? 0) : phase === 'sending' && parts.proof} />
          <i className="floor" aria-hidden="true" />
        </div>
        <p className="run-amt" data-len={lengthOf(count) + parts.token.symbol.length > 9 ? 'l' : 's'}>
          <Signed value={count} /> <i>{parts.token.symbol}</i>
        </p>
        {!parts.token.builtIn && (
          <p className="run-where">
            <TokenNote token={parts.token} />
          </p>
        )}
        {/* A swap says what it gave, when the wallet knows it: the real wallet's record has what it sold only. */}
        <p className="run-where">
          {phase === 'done' && activity?.toAmount !== undefined ? (
            <>
              to <Num value={activity.toAmount} round="down" /> {tokenAt(tokens, activity.network, activity.toToken ?? null).symbol}
            </>
          ) : (
            parts.where
          )}
        </p>
        {/* A new element at each phase: its text comes in again. */}
        <div key={phase} className="run-text">
          <h1>
            {phase === 'done' && <Icon name="check" size={20} />}
            {title}
          </h1>
          {lead && <p>{lead}</p>}
        </div>
        {running && <Stages {...stagesOf({ phase, progress }, parts.proof)} />}
        {phase === 'failed' && error && <Notice tone="negative">{error}</Notice>}
      </main>
      <div className="actions">
        {running && (
          <>
            {/* On the web the core is this tab: it stops when the tab closes. */}
            <p className="caption center">{__WEB__ ? 'You can go back to the wallet. Keep this tab open until it is sent.' : 'You can leave: it goes on.'}</p>
            <Button size="lg" variant="secondary" block onClick={() => nav.home()}>
              Back to the wallet
            </Button>
          </>
        )}
        {next && (
          <>
            {/* The review of the same move gives its next transaction. */}
            {shown && held ? (
              <Button size="lg" block onClick={() => leave(againOf(draft))}>
                Go to the next step
              </Button>
            ) : (
              hidden
            )}
            <Button size="lg" variant="secondary" block onClick={() => leave()}>
              Later
            </Button>
          </>
        )}
        {phase === 'done' && !next && (
          <>
            <Button size="lg" block onClick={() => leave()}>
              Done
            </Button>
            {/* The activity lists the networks that show only. */}
            {activity && shown && (
              <Button
                size="lg"
                variant="secondary"
                block
                onClick={() => {
                  leave();
                  nav.open({ activity: activity.id });
                }}
              >
                See the details
              </Button>
            )}
          </>
        )}
        {/* With no clear answer, the transaction can still arrive: no second one at once. */}
        {phase === 'failed' && !unclear && (
          <>
            {shown && held ? (
              <Button size="lg" block onClick={() => leave(againOf(draft))}>
                Try again
              </Button>
            ) : (
              hidden
            )}
            <Button size="lg" variant="secondary" block onClick={() => leave()}>
              Close
            </Button>
          </>
        )}
        {phase === 'failed' && unclear && (
          <Button size="lg" block onClick={() => leave()}>
            Close
          </Button>
        )}
      </div>
    </>
  );
};
