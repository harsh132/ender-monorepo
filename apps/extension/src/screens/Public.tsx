/** The public addresses of the wallet, with what each one has: the accounts, and the address of each site. */
import { short, usd } from '@ender/design';
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import { Button, Row, Sigil, Veiled } from '../ui';
import { useWallet } from '../wallet';
import { worthOf } from '../wallet/holdings';

export const Public = () => {
  const wallet = useWallet();
  const nav = useNav();
  const { accounts } = useStore(wallet.accounts);
  const sites = useStore(wallet.sites).connected;
  const { tokens, holdings } = useStore(wallet.portfolio);
  const addresses = [...accounts.filter((a) => !a.archived).map((a) => ({ address: a.address, label: a.label })), ...sites.map((s) => ({ address: s.address, label: new URL(s.origin).host }))];
  return (
    <>
      <h1 className="view-title">Public addresses</h1>
      <div className="sum">
        <div className="grow">
          <div className="sum-value" data-balance="public">
            <Veiled>{usd(worthOf(holdings, tokens, { side: 'public' }))}</Veiled>
          </div>
          <p>Anyone can see this money on the chain.</p>
        </div>
        <Button variant="secondary" onClick={() => nav.go({ name: 'move', to: 'private' })}>
          Make private
        </Button>
      </div>
      {addresses.map((a) => (
        <Row key={a.address} leading={<Sigil seed={a.address} />} title={a.label} meta={<span className="mono">{short(a.address)}</span>} trailing={<Veiled>{usd(worthOf(holdings, tokens, { owner: a.address }))}</Veiled>} />
      ))}
      <div className="tail" />
    </>
  );
};
