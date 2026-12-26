/** The details of one activity, in a sheet over the view that it was opened from. Home has the list. */
import { addressKind, clock, chainShowsMove, chainShowsReceive, chainShowsSend, chainShowsSwap, short } from '@ender/design';
import { useStore } from '@ender/react';

import { Caution, Disc, Fact, Num, OnChain, Sheet, SheetTop, Sigil, Signed, Usd, Veiled } from '../ui';
import { useWallet } from '../wallet';
import type { Activity } from '../wallet';
import { publicAddresses } from '../wallet/addresses';
import { ReviewLine } from './form';
import { sentTitle } from '../wallet/nfts';
import { APPROVE_SHOWS, APPROVE_SWAP_SHOWS, CopyButton, NFT_SHOWS, TokenNote } from './parts';
import { claimed, dayOf, describe, iconOf, statusOf, tokensIn } from './rows';
import { dappName } from '../registry';
import { siteName } from './SiteRequest';

const KIND: Record<Activity['kind'], string> = { send: 'Sent', receive: 'Received', swap: 'Swap', shield: 'Made private', unshield: 'Made public', approve: 'Approve', site: 'Sent for a site', nft: 'NFT sent' };

/** `id`: the activity to show. Null closes the sheet. */
export const ActivitySheet = ({ id, onClose }: { id: string | null; onClose: () => void }) => {
  const wallet = useWallet();
  const item = useStore(wallet.activity).find((a) => a.id === id);
  const { networks } = useStore(wallet.networks);
  const { tokens } = useStore(wallet.portfolio);
  const { accounts } = useStore(wallet.accounts);
  const { sites } = useStore(wallet.sites);
  if (!item) return <Sheet title="" open={false} onClose={onClose} children={null} />;

  const d = describe(item, tokens);
  const { token, to: got } = tokensIn(item, tokens);
  /** An address of the wallet has its name. Another address is cut short. */
  const named = (address: string) => publicAddresses(accounts, sites).find((a) => a.address.toLowerCase() === address.toLowerCase())?.label ?? <span className="mono">{short(address)}</span>;
  // What the review said before the transaction. A payment whose receiver the wallet no longer knows has no such line.
  const to = item.counterparty ? addressKind(item.counterparty) : null;
  // The sender's address and text of a private payment are what the sender wrote: they show apart, as that.
  const claim = claimed(item);
  const shows = {
    swap: chainShowsSwap(item.side),
    receive: chainShowsReceive(item.side),
    // With no public address, the history alone gave it: the wallet has no record of who made it private.
    shield: item.address ? chainShowsMove('private') : chainShowsReceive('shield'),
    unshield: chainShowsMove('public'),
    approve: item.approves === 'swap' ? APPROVE_SWAP_SHOWS : APPROVE_SHOWS,
    send: to ? chainShowsSend(item.side, to) : null,
    site: null,
    nft: NFT_SHOWS,
  }[item.kind];
  const nft = item.nft;

  return (
    <Sheet
      title={KIND[item.kind]}
      open
      onClose={onClose}
      head={
        <SheetTop
          leading={item.counterparty && !claim ? <Sigil seed={item.counterparty} size={44} /> : <Disc icon={iconOf(item)} size={44} />}
          title={KIND[item.kind]}
          // The day only: the line is short, next to the value. The time is in the list below.
          meta={dayOf(item)}
          // With no dollar value at that time, the value is the token amount: by the display rule
          // with its mark, as on each sheet. The lines below have all the digits.
          value={
            // An NFT has no price: how many.
            nft ? (
              <Veiled>
                −<Num value={item.amount} /> {item.amount === '1' ? 'NFT' : 'NFTs'}
              </Veiled>
            ) : (
              <Veiled>
                {d.incoming ? '+' : item.kind === 'send' || (item.kind === 'site' && Number(item.amount) > 0) ? '−' : ''}
                {item.usd === null ? (
                  <>
                    <Num value={item.amount} /> {token.symbol}
                  </>
                ) : (
                  <Usd value={item.usd} />
                )}
              </Veiled>
            )
          }
          onClose={onClose}
        />
      }
    >
      {/* `data-status`: a confirmed transaction has no "Status" line, and the checks read its state here. */}
      <div className="part" data-sheet="activity" data-status={item.status}>
        {/* Only the exception: a confirmed transaction is the usual case. */}
        {item.status !== 'confirmed' && <ReviewLine label="Status">{statusOf(item)}</ReviewLine>}
        <ReviewLine label="Time">{item.at === null ? 'Not known' : `${new Date(item.at).toLocaleDateString('en-US', { dateStyle: 'medium' })} · ${clock(item.at)}`}</ReviewLine>
        {/* The title of a move names both balances already. */}
        {item.kind !== 'shield' && item.kind !== 'unshield' && <ReviewLine label="Balance">{item.side === 'private' ? 'Private' : 'Public'}</ReviewLine>}
        {/* The public address of the wallet that paid or received. */}
        {item.address && <ReviewLine label="Address">{named(item.address)}</ReviewLine>}
        {/* A site's transaction: the site that asked, and where it went. Its receiver is never offered as one. */}
        {item.site && (
          <>
            <ReviewLine label="Site">{item.site.origin ? [dappName(item.site.origin), siteName(item.site.origin)].filter(Boolean).join(' · ') : 'Not in the sites list'}</ReviewLine>
            <ReviewLine label="To">
              {item.site.calls ? 'Its calls, through the address itself' : item.site.to ? <span className="mono">{short(item.site.to)}</span> : 'A new contract'}
            </ReviewLine>
          </>
        )}
        {item.counterparty && !claim && <ReviewLine label={item.kind === 'receive' ? 'From' : 'To'}>{named(item.counterparty)}</ReviewLine>}
        {/* A sent NFT: what the wallet called it, its ID and its contract whole. The contract is no receiver. */}
        {nft && (
          <>
            <ReviewLine label="NFT">{sentTitle(nft)}</ReviewLine>
            <ReviewLine label="How many">
              <Veiled>
                <Signed value={item.amount} />
              </Veiled>
            </ReviewLine>
            <div className="kvrow">
              <span className="k">Token ID</span>
              <span className="q mono wrap">{nft.tokenId}</span>
            </div>
            <div className="kvrow">
              <span className="k">Contract</span>
              <span className="q mono wrap">{nft.contract}</span>
            </div>
          </>
        )}
        {/* All the digits, from the text. */}
        {!nft && (
          <ReviewLine label={item.kind === 'swap' ? 'Paid' : item.kind === 'approve' ? (item.approves === 'swap' ? 'Allowance' : 'RAILGUN may move') : 'Amount'}>
            <Veiled unit={token.symbol}>
              <Signed value={item.amount} />
            </Veiled>
          </ReviewLine>
        )}
        {!token.builtIn && !nft && (
          <ReviewLine label="Token">
            <TokenNote token={token} />
          </ReviewLine>
        )}
        {/* What a swap gave, when the wallet knows it. The SDK's record has what it sold only. */}
        {got && (
          <ReviewLine label={item.toAmount !== undefined ? 'Got' : 'Bought'}>
            {item.toAmount !== undefined ? (
              <Veiled unit={got.symbol}>
                <Signed value={item.toAmount} />
              </Veiled>
            ) : (
              got.symbol
            )}
          </ReviewLine>
        )}
        {item.nfts && <ReviewLine label="NFTs">Moved too, not shown here</ReviewLine>}
        <ReviewLine label="Network">{networks.find((n) => n.key === item.network)?.name ?? item.network}</ReviewLine>
        <ReviewLine label="Transaction">{item.hash ? <span className="mono">{short(item.hash)}</span> : 'Not known yet'}</ReviewLine>
      </div>
      {claim && (item.counterparty || item.memo) && (
        // React writes the text as text: no link and no markup.
        <div className="part" data-claim>
          {item.counterparty && (
            <Fact label="The sender says that it is">
              <span className="mono">{short(item.counterparty)}</span>
            </Fact>
          )}
          {item.memo && (
            <Fact label="The sender's text">
              <span className="memo">{item.memo}</span>
            </Fact>
          )}
          <Caution help="Anyone can write any address or text: the wallet cannot check it.">The sender wrote this. It is not checked.</Caution>
        </div>
      )}
      {shows && (
        <div className="part">
          <OnChain facts={shows} />
        </div>
      )}
      {item.hash && (
        <div className="sheet-pad">
          <CopyButton text={item.hash} variant="secondary" block>
            Copy the transaction hash
          </CopyButton>
        </div>
      )}
    </Sheet>
  );
};
