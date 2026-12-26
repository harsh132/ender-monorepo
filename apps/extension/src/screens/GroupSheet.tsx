/**
 * A group of the registry, in a sheet over home: how much of the asset the wallet has in all its
 * versions, and each version. A version opens its own sheet, which has the actions: a payment
 * always names one token.
 */
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import { Num, Row, Sheet, SheetTop, Signed, TokenMark, Veiled } from '../ui';
import { groupAt } from '../registry';
import { useWallet } from '../wallet';
import { amountOf, assetsIn, holdingsOf, notCounted, unpriced, worthText } from '../wallet/holdings';
import { HoldingKind, Sides } from './parts';

/** `id`: the group to show. Null closes the sheet. */
export const GroupSheet = ({ id, onClose }: { id: string | null; onClose: () => void }) => {
  const wallet = useWallet();
  const nav = useNav();
  const { tokens, holdings } = useStore(wallet.portfolio);
  const { networks } = useStore(wallet.networks);
  const group = id === null ? undefined : groupAt(id);
  if (!group) return <Sheet title="" open={false} onClose={onClose} children={null} />;

  const where = { group: group.id };
  const worth = worthText(holdings, tokens, where);
  const missing = notCounted(unpriced(holdings, tokens, where));
  return (
    <Sheet
      title={group.name}
      open
      onClose={onClose}
      head={
        <SheetTop
          leading={<TokenMark token={{ symbol: group.symbol, listed: group }} size={44} />}
          title={group.name}
          meta={
            <Veiled unit={group.symbol}>
              <Signed value={amountOf(holdings, tokens, where)} />
            </Veiled>
          }
          value={worth !== null && <Veiled>{worth}</Veiled>}
          onClose={onClose}
        />
      }
    >
      <div className="part" data-sheet="group">
        <div className="asset-summary">
          <h2>Your balance</h2>
        </div>
        <Sides holdings={holdings} tokens={tokens} where={where} unit={group.symbol} />
        {worth !== null && missing && <p className="caption">{missing}</p>}
      </div>
      <section className="versions" aria-label="What you hold">
        <h2 className="part-title">What you hold</h2>
        {assetsIn(holdings, tokens, where).map(({ key, token }) => {
          const on = new Set(holdingsOf(holdings, tokens, { asset: key }).map((h) => h.network));
          const value = worthText(holdings, tokens, { asset: key });
          return (
            <Row
              key={key}
              leading={<TokenMark token={token} />}
              title={token.name}
              meta={
                <>
                  <Veiled unit={token.symbol}>
                    <Num value={amountOf(holdings, tokens, { asset: key })} round="down" mark={false} />
                  </Veiled>
                  <br />
                  {networks.filter((n) => on.has(n.key)).map((n) => n.shortName).join(', ')}
                </>
              }
              trailing={value !== null && <Veiled>{value}</Veiled>}
              trailingMeta={<HoldingKind holdings={holdings} tokens={tokens} where={{ asset: key }} />}
              onClick={() => nav.open({ token: key })}
            />
          );
        })}
      </section>
      <div className="part about">
        <h2 className="part-title">About {group.name}</h2>
        <p>{group.description}</p>
        <p>{group.about}</p>
      </div>
    </Sheet>
  );
};
