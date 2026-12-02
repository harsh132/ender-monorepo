/** One token, in a sheet over home: its private and its public part, on each network, the public addresses that have it, and what to do with it. */
import { amount, short, usd } from '@ender/design';
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import type { Route } from '../nav';
import { Button, Icon, Sheet, SheetTop, Sigil, TokenMark, Veiled } from '../ui';
import { useWallet } from '../wallet';
import { publicAddresses } from '../wallet/addresses';
import { amountOf, worthOf } from '../wallet/holdings';
import type { Where } from '../wallet/holdings';

/** No amount in a cell of the table. */
const none = <span className="zero">–</span>;

/** `symbol`: the token to show. Null closes the sheet. */
export const TokenSheet = ({ symbol, onClose }: { symbol: string | null; onClose: () => void }) => {
  const wallet = useWallet();
  const nav = useNav();
  const { tokens, holdings } = useStore(wallet.portfolio);
  const { networks } = useStore(wallet.networks);
  const { accounts } = useStore(wallet.accounts);
  const { sites } = useStore(wallet.sites);
  const token = tokens.find((t) => t.symbol === symbol);
  if (!token) return <Sheet title="" open={false} onClose={onClose} children={null} />;

  const count = (where: Where = {}): number => amountOf(holdings, { ...where, token: token.symbol });
  const worth = (where: Where = {}): number => worthOf(holdings, tokens, { ...where, token: token.symbol });
  const privately = count({ side: 'private' });
  const publicly = count({ side: 'public' });
  const holders = publicAddresses(accounts, sites)
    .map((a) => ({ ...a, has: count({ owner: a.address }) }))
    .filter((a) => a.has > 0);
  /** The sheet goes away before the screen comes. */
  const go = (route: Route): void => {
    onClose();
    nav.go(route);
  };

  return (
    <Sheet
      title={token.name}
      open
      onClose={onClose}
      head={<SheetTop leading={<TokenMark symbol={token.symbol} size={44} />} title={token.name} meta={<Veiled unit={token.symbol}>{amount(count())}</Veiled>} value={<Veiled>{usd(worth())}</Veiled>} onClose={onClose} />}
    >
      <div className="part" data-sheet="token">
        <div className="kvrow">
          <span className="k private">
            <Icon name="shield" size={15} />
            Private
          </span>
          {privately ? (
            <>
              <span className="q">
                <Veiled unit={token.symbol}>{amount(privately)}</Veiled>
              </span>
              <span className="usd">
                <Veiled>{usd(worth({ side: 'private' }))}</Veiled>
              </span>
            </>
          ) : (
            <span className="zero">None</span>
          )}
        </div>
        <div className="kvrow">
          <span className="k">
            <Icon name="globe" size={15} />
            Public
          </span>
          {publicly ? (
            <>
              <span className="q">
                <Veiled unit={token.symbol}>{amount(publicly)}</Veiled>
              </span>
              <span className="usd">
                <Veiled>{usd(worth({ side: 'public' }))}</Veiled>
              </span>
            </>
          ) : (
            <span className="zero">None</span>
          )}
        </div>
      </div>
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
              .filter((n) => count({ network: n.key }) > 0)
              .map((n) => {
                const [here, there] = [count({ network: n.key, side: 'private' }), count({ network: n.key, side: 'public' })];
                return (
                  <tr key={n.key}>
                    <th scope="row">
                      <span>
                        <i className="net-dot" style={{ background: n.color }} />
                        {n.shortName}
                      </span>
                    </th>
                    <td>{here ? <Veiled>{amount(here)}</Veiled> : none}</td>
                    <td>{there ? <Veiled>{amount(there)}</Veiled> : none}</td>
                  </tr>
                );
              })}
          </tbody>
        </table>
      </div>
      {holders.length > 0 && (
        <div className="part">
          <div className="part-title">Public addresses that have it</div>
          {holders.map((a) => (
            <div key={a.address} className="arow">
              <Sigil seed={a.address} size={32} />
              <span className="row-main">
                <span className="row-title">{a.label}</span>
                <span className="row-meta mono">{short(a.address)}</span>
              </span>
              <span className="q">
                <Veiled unit={token.symbol}>{amount(a.has)}</Veiled>
              </span>
            </div>
          ))}
        </div>
      )}
      <div className="sheet-acts">
        <Button variant="secondary" icon="send" onClick={() => go({ name: 'send', token: token.symbol })}>
          Send
        </Button>
        <Button variant="secondary" icon="swap" onClick={() => go({ name: 'swap', from: token.symbol })}>
          Swap
        </Button>
        {publicly > 0 && (
          <Button icon="shield" onClick={() => go({ name: 'move', to: 'private', token: token.symbol })}>
            Make private
          </Button>
        )}
      </div>
    </Sheet>
  );
};
