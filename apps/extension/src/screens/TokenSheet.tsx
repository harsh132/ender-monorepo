/** One token, in a sheet over home: its private and its public part, on each network, the public addresses that have it, and what to do with it. */
import { useEffect, useState } from 'react';
import { short, sumAmounts } from '@ender/design';
import { useStore } from '@ender/react';
import { etaText } from '@ender/sdk';

import { useNav } from '../nav';
import type { Route } from '../nav';
import { Button, Icon, Num, Sheet, SheetTop, Signed, TokenMark, Usd, Veiled, useFail, useHidden } from '../ui';
import { TokenUnits } from './TokenUnits';
import { NetworkIcon } from '../ui/NetworkIcon';
import { hasPrivate, useWallet } from '../wallet';
import { publicAddresses } from '../wallet/addresses';
import { amountOf, assetKey, tokenAt, worthOf } from '../wallet/holdings';
import type { Where } from '../wallet/holdings';
import { ActivityRow, tokensIn } from './rows';
import { AddressMark, BlockedHelp, TokenNote } from './parts';

/** No amount in a cell of the table. */
const none = <span className="zero">–</span>;

/** An amount of a row of the sheet: what the user has, rounded down, with the mark. The headline has all the digits. */
const Part = ({ count }: { count: string }) => <Num value={count} round="down" />;

/**
 * `asset`: the `assetKey` of the token to show, on every network. Null closes the sheet. A token with
 * no price shows its amounts only.
 */
export const TokenSheet = ({ asset, onClose }: { asset: string | null; onClose: () => void }) => {
  const wallet = useWallet();
  const nav = useNav();
  const { tokens, holdings, pending, blocked } = useStore(wallet.portfolio);
  const { networks } = useStore(wallet.networks);
  const { accounts } = useStore(wallet.accounts);
  const { sites } = useStore(wallet.sites);
  const fail = useFail();
  const hidden = useHidden();
  const activity = useStore(wallet.activity);
  // The removal asks first: the question replaces the actions.
  const [removing, setRemoving] = useState<'ask' | 'busy' | null>(null);
  useEffect(() => setRemoving(null), [asset]);
  const token = tokens.find((t) => assetKey(t) === asset);
  if (!token || !asset) return <Sheet title="" open={false} onClose={onClose} children={null} />;

  const count = (where: Where = {}): string => amountOf(holdings, tokens, { ...where, asset });
  const worth = (where: Where = {}): number => worthOf(holdings, tokens, { ...where, asset });
  const priced = token.price !== null;
  const privately = count({ side: 'private' });
  const publicly = count({ side: 'public' });
  const recent = activity.filter((entry) => {
    if (entry.kind === 'nft') return false;
    const pair = tokensIn(entry, tokens);
    return assetKey(pair.token) === asset || (pair.to && assetKey(pair.to) === asset);
  }).slice(0, 2);
  // Private funds that RAILGUN still holds: apart from what the user can spend, with when they can clear.
  const held = pending.filter((p) => assetKey(tokenAt(tokens, p.network, p.token)) === asset);
  const heldEta = held.reduce<number | null>((t, p) => (p.readyAt === null ? t : Math.max(t ?? 0, p.readyAt)), null);
  // Private funds that proof of innocence refused: apart too, and they never clear.
  const refused = blocked.filter((b) => assetKey(tokenAt(tokens, b.network, b.token)) === asset);
  const holders = publicAddresses(accounts, sites)
    .map((a) => ({ ...a, has: count({ owner: a.address }) }))
    .filter((a) => a.has !== '0');
  /** The sheet goes away before the screen comes. */
  const go = (route: Route): void => {
    onClose();
    nav.go(route);
  };
  // A user's network has no private balance and no swap: only the token's parts on a built-in network can go there.
  const onPrivateNetwork = (where: Where): boolean => networks.some((n) => hasPrivate(networks, n.key) && count({ ...where, network: n.key }) !== '0');
  const swappable = token.builtIn || hasPrivate(networks, token.network);
  // Only a token that is not built in can leave the list. A private balance that holds it brings it back at the next unlock: the sheet does not offer that.
  const removable = !token.builtIn && token.address !== null;
  const heldPrivately = privately !== '0' || held.length > 0 || refused.length > 0;
  const remove = (): void => {
    if (!token.address) return;
    setRemoving('busy');
    wallet.portfolio.removeToken(token.network, token.address).then(
      () => {
        setRemoving(null);
        onClose();
      },
      (e: unknown) => {
        setRemoving('ask');
        fail(e);
      },
    );
  };

  return (
    <Sheet
      title={token.name}
      open
      onClose={onClose}
      head={
        <SheetTop
          leading={<TokenMark symbol={token.symbol} builtIn={token.builtIn} size={44} />}
          title={token.name}
          meta={
            <>
              {/* The headline: exact, as the large amount of a review. A list rounds it; this sheet does not. */}
              <Veiled unit={token.symbol}>
                <Signed value={count()} />
              </Veiled>
              {!token.builtIn && (
                <>
                  {' · '}
                  <TokenNote token={token} />
                </>
              )}
            </>
          }
          value={
            priced ? (
              <Veiled>
                <Usd value={worth()} round="down" />
              </Veiled>
            ) : undefined
          }
          onClose={onClose}
        />
      }
    >
      <div className="part" data-sheet="token">
        <div className="asset-summary">
          <h2>Your balance</h2>
          {token.price !== null && <span>1 {token.symbol} = <Usd value={token.price} /></span>}
        </div>
        {!hidden && count() !== '0' && (
          <div className="split-balance" aria-hidden="true">
            <i style={{ flex: Number(privately) }} />
            <i style={{ flex: Number(publicly) }} />
          </div>
        )}
        <div className="kvrow">
          <span className="k private">
            <Icon name="shield" size={15} />
            Private
          </span>
          {privately !== '0' ? (
            <>
              <span className="q">
                <Veiled unit={token.symbol}>
                  <Part count={privately} />
                </Veiled>
              </span>
              {priced && (
                <span className="usd">
                  <Veiled>
                    <Usd value={worth({ side: 'private' })} round="down" />
                  </Veiled>
                </span>
              )}
            </>
          ) : (
            <span className="zero">None</span>
          )}
        </div>
        {held.length > 0 && (
          <div className="kvrow" data-pending>
            <span className="k">
              <Icon name="shield" size={15} />
              Not spendable yet
            </span>
            <span className="q">
              <Veiled unit={token.symbol}>
                <Part count={sumAmounts(held.map((p) => p.amount))} />
              </Veiled>
            </span>
            <span className="usd">{etaText(heldEta, Date.now()) ?? 'Waits for proof of innocence'}</span>
          </div>
        )}
        {refused.length > 0 && (
          <div className="kvrow" data-blocked>
            <span className="k">
              <Icon name="shield" size={15} />
              Blocked
            </span>
            <span className="q">
              <Veiled unit={token.symbol}>
                <Part count={sumAmounts(refused.map((b) => b.amount))} />
              </Veiled>
            </span>
            <span className="usd">
              <BlockedHelp label="Why?" />
            </span>
          </div>
        )}
        <div className="kvrow">
          <span className="k">
            <Icon name="globe" size={15} />
            Public
          </span>
          {publicly !== '0' ? (
            <>
              <span className="q">
                <Veiled unit={token.symbol}>
                  <Part count={publicly} />
                </Veiled>
              </span>
              {priced && (
                <span className="usd">
                  <Veiled>
                    <Usd value={worth({ side: 'public' })} round="down" />
                  </Veiled>
                </span>
              )}
            </>
          ) : (
            <span className="zero">None</span>
          )}
        </div>
      </div>
      {recent.length > 0 && !removing && (
        <section className="asset-activity">
          <h2>Recent activity</h2>
          {recent.map((entry) => (
            <ActivityRow key={entry.id} activity={entry} onClick={() => {
              onClose();
              nav.open({ activity: entry.id });
            }} />
          ))}
        </section>
      )}
      {/* On one network only, the table repeats the two lines above. */}
      {networks.filter((n) => count({ network: n.key }) !== '0').length > 1 && (
        <div className="part">
          <table className="nets">
            <thead>
              <tr>
                <th scope="col">Network</th>
                <th scope="col">Private</th>
                <th scope="col">Public</th>
              </tr>
            </thead>
            <tbody>
              {networks
                .filter((n) => count({ network: n.key }) !== '0')
                .map((n) => {
                  const [here, there] = [count({ network: n.key, side: 'private' }), count({ network: n.key, side: 'public' })];
                  return (
                    <tr key={n.key}>
                      <th scope="row">
                        <span>
                          <NetworkIcon network={n} size={16} />
                          {n.shortName}
                        </span>
                      </th>
                      <td>
                        {here !== '0' ? (
                          <Veiled>
                            <Part count={here} />
                          </Veiled>
                        ) : (
                          none
                        )}
                      </td>
                      <td>
                        {there !== '0' ? (
                          <Veiled>
                            <Part count={there} />
                          </Veiled>
                        ) : (
                          none
                        )}
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>
      )}
      {holders.length > 0 && (
        <div className="part">
          <div className="part-title">Public addresses that have it</div>
          {holders.map((a) => (
            <div key={a.address} className="arow">
              <AddressMark entry={a} size={32} />
              <span className="row-main">
                <span className="row-title">{a.label}</span>
                <span className="row-meta mono">{short(a.address)}</span>
              </span>
              <span className="q">
                <Veiled unit={token.symbol}>
                  <Part count={a.has} />
                </Veiled>
              </span>
            </div>
          ))}
        </div>
      )}
      {token.address && !removing && (
        <TokenUnits key={asset} choices={tokens.filter((t) => t.address && assetKey(t) === asset)} onSaved={onClose} />
      )}
      {removing ? (
        <div className="part stack" data-part="remove">
          <p className="caption">The funds stay on the chain. To see them again, add the token by its contract.</p>
          <div className="sheet-acts">
            <Button variant="secondary" disabled={removing === 'busy'} onClick={() => setRemoving(null)}>
              Keep it
            </Button>
            <Button variant="danger" busy={removing === 'busy'} onClick={remove}>
              Remove it
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="sheet-acts">
            <Button variant="secondary" icon="send" onClick={() => go({ name: 'send', token: asset })}>
              Send
            </Button>
            {swappable && (
              <Button variant="secondary" icon="swap" onClick={() => go({ name: 'swap', from: asset })}>
                Swap
              </Button>
            )}
            {onPrivateNetwork({ side: 'public' }) && (
              <Button icon="shield" onClick={() => go({ name: 'move', to: 'private', token: asset })}>
                Make private
              </Button>
            )}
          </div>
          {removable && (
            <div className="part" data-part="remove">
              {heldPrivately ? (
                <p className="caption">Your private balance holds this token, so it stays in the list.</p>
              ) : (
                <button type="button" className="link" onClick={() => setRemoving('ask')}>
                  Remove it from the list
                </button>
              )}
            </div>
          )}
        </>
      )}
    </Sheet>
  );
};
