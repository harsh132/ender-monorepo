/**
 * A transaction from its start to its result: the eye on its stage, the amount, and the steps. It
 * shows the wallet's `transfers` state, so the user can leave it while the transaction runs, and
 * open it again from home.
 */
import { exactAmount } from '@ender/design';
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import type { Route } from '../nav';
import { Button, Eye, Fact, Icon, Notice, Stages } from '../ui';
import { useWallet } from '../wallet';
import type { Transfer as Asked } from '../wallet';
import { publicAddresses } from '../wallet/addresses';
import { tokenAt } from '../wallet/holdings';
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
  const { tokens } = useStore(wallet.portfolio);
  if (!draft || phase === 'idle') return <Screen name="transfer" title="Transaction">{null}</Screen>;

  // Every address of the wallet has its name, also one that the list does not show.
  const parts = transferParts(draft, labelIn(publicAddresses(accounts, sites)), tokens, approve);
  const running = phase === 'proving' || phase === 'sending' || phase === 'pending';
  // A payment that failed on the chain was sent: its fee can be spent.
  const sent = phase === 'failed' && !!activity;
  // All the digits, from the text. An approve shows its allowance.
  const count = exactAmount(approve ?? draft.amount);
  /** After an approve, the make private or the swap goes on: its next transaction has its own review. */
  const next = phase === 'done' && approve !== null;
  /** Leaves the result. The wallet forgets it. */
  const leave = (then?: Route): void => {
    wallet.transfers.clear();
    nav.home(then);
  };
  const title =
    phase === 'proving' ? 'Making the proof' : phase === 'sending' ? 'Sending' : phase === 'pending' ? 'Waiting for a block' : phase === 'done' ? parts.done : unclear ? 'No clear answer' : 'It did not go through';
  const lead =
    phase === 'proving'
      ? 'The proof hides the details of this transaction. This computer makes it, so it takes some seconds.'
      : phase === 'sending'
        ? 'On its way to the network.'
        : phase === 'pending'
          ? 'The network has it. It is final when it is in a block: this can take seconds or minutes.'
          : phase === 'failed'
            ? sent
              ? 'The amount did not leave your wallet. The network fee can be spent.'
              : unclear
                ? 'The transaction can still arrive. The private balance shows it after its next read. Check it before you send it again.'
                : 'Nothing left your wallet.'
            : next
              ? draft.kind === 'swap'
                ? `Exactly ${count} ${parts.token.symbol} is approved for this swap now. The next transaction has its own review.`
                : approve === '0'
                ? `The old allowance is 0 now. Next, an approve lets RAILGUN move exactly ${exactAmount(draft.amount)} ${parts.token.symbol}.`
                : `RAILGUN can move exactly ${count} ${parts.token.symbol} from this address now. The next transaction makes it private.`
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
        <p className="run-amt" data-len={count.length + parts.token.symbol.length > 9 ? 'l' : 's'}>
          {count} <i>{parts.token.symbol}</i>
        </p>
        {!parts.token.builtIn && (
          <p className="run-where">
            <TokenNote token={parts.token} />
          </p>
        )}
        {/* A swap says what it gave, when the wallet knows it: the real wallet's record has what it sold only. */}
        <p className="run-where">
          {phase === 'done' && activity?.toAmount !== undefined ? `to ${exactAmount(activity.toAmount)} ${tokenAt(tokens, activity.network, activity.toToken ?? null).symbol}` : parts.where}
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
        {phase === 'done' && (
          <div className="card">
            <Fact label="The chain shows">{parts.shows}</Fact>
          </div>
        )}
        {phase === 'failed' && error && <Notice tone="negative">{error}</Notice>}
      </main>
      <div className="actions">
        {running && (
          <>
            <p className="caption center">You can leave this screen. The transaction goes on.</p>
            <Button size="lg" variant="secondary" block onClick={() => nav.home()}>
              Back to the wallet
            </Button>
          </>
        )}
        {next && (
          <>
            {/* The review of the same move gives its next transaction. */}
            <Button size="lg" block onClick={() => leave(againOf(draft))}>
              Go to the next step
            </Button>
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
            {activity && (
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
            <Button size="lg" block onClick={() => leave(againOf(draft))}>
              Try again
            </Button>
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
