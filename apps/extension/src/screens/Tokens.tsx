/** The tokens that the wallet does not have built in: their list in the settings, and the form that adds one by its contract. */
import { useState } from 'react';
import type { FormEvent } from 'react';
import { short } from '@ender/design';
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import { Button, Caution, Field, Help, KeyValue, Notice, Num, Row, Sheet, TokenMark, Veiled, useFail } from '../ui';
import { NetworkIcon } from '../ui/NetworkIcon';
import { standing } from '../registry';
import { useWallet } from '../wallet';
import type { TokenInfo } from '../wallet';
import { amountOf, assetKey } from '../wallet/holdings';
import { Pick, chosenMark } from './form';
import { Screen, TokenNote } from './parts';
import { TokenUnits } from './TokenUnits';

/** Each token that is not built in: the ones that the user added, and the ones that the wallet found. One opens in its sheet. */
export const Tokens = () => {
  const wallet = useWallet();
  const nav = useNav();
  const { tokens, holdings } = useStore(wallet.portfolio);
  const { networks } = useStore(wallet.networks);
  // The native currency of a network that the user added is not built in either: it goes with its network.
  const added = tokens.filter((t) => !t.builtIn && t.address !== null);
  const defaults = tokens.filter((t) => t.builtIn && t.address !== null);
  return (
    <Screen
      name="tokens"
      title="Tokens"
      footer={
        <Button variant="secondary" size="lg" icon="plus" block onClick={() => nav.go({ name: 'add-token' })}>
          Add a token
        </Button>
      }
    >
      <p className="caption" style={{ padding: '12px 24px 4px' }}>
        Not built in
        <Help name="These tokens">The tokens that you added by their contract, and the tokens that the wallet found. One with an icon is in Ender's registry, which says what it is. The wallet does not know the others: their names are their contracts' own words.</Help>
      </p>
      {added.map((t) => {
        const has = amountOf(holdings, tokens, { asset: assetKey(t) });
        return (
          <Row
            key={`${t.network} ${t.address}`}
            leading={<TokenMark token={t} />}
            title={t.name}
            meta={
              <>
                {networks.find((n) => n.key === t.network)?.shortName ?? t.network}
                <br />
                {t.listed ? <span className="mono">{short(t.address!)}</span> : <TokenNote token={t} />}
              </>
            }
            trailing={
              has === '0' ? (
                <span className="dim">None</span>
              ) : (
                <Veiled unit={t.symbol}>
                  <Num value={has} round="down" mark={false} />
                </Veiled>
              )
            }
            onClick={() => nav.open({ token: assetKey(t) })}
          />
        );
      })}
      {added.length === 0 && <p className="list-note">No token yet.</p>}
      {!!defaults.length && <TokenUnits choices={defaults} label="Edit built-in token decimals" />}
    </Screen>
  );
};

/**
 * A token by its contract. The SDK reads its symbol, name and decimals on the chain and adds it at
 * once; the form then shows what the wallet read, with a way back. `network`: the network to start with.
 */
export const AddToken = ({ network: first }: { network?: string }) => {
  const wallet = useWallet();
  const nav = useNav();
  const fail = useFail();
  const { networks } = useStore(wallet.networks);
  const { tokens } = useStore(wallet.portfolio);
  const [network, setNetwork] = useState(first ?? networks[0]?.key ?? '');
  const [address, setAddress] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState(false);
  /** What the wallet read: the token is in the list. */
  const [added, setAdded] = useState<TokenInfo | null>(null);
  const chosen = networks.find((n) => n.key === network) ?? networks[0];

  const read = (e: FormEvent): void => {
    e.preventDefault();
    if (!chosen || !address.trim() || busy) return;
    setBusy(true);
    setError(null);
    wallet.portfolio
      .addToken(chosen.key, address)
      .then(setAdded, (err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  };
  const takeBack = (): void => {
    if (!added?.address) return;
    setBusy(true);
    wallet.portfolio
      .removeToken(added.network, added.address)
      .then(() => setAdded(null), fail)
      .finally(() => setBusy(false));
  };

  if (added) {
    // A copy of a built-in token's symbol: the user must see that this is another token.
    const copies = tokens.some((t) => t.builtIn && t.symbol.toLowerCase() === added.symbol.toLowerCase());
    return (
      <Screen
        name="add-token"
        title="Token added"
        footer={
          <>
            <Button variant="secondary" size="lg" busy={busy} onClick={takeBack}>
              Remove it
            </Button>
            <Button size="lg" onClick={nav.back}>
              Done
            </Button>
          </>
        }
      >
        <div data-added>
          <div className="send-card" style={{ marginTop: 12 }}>
            <Pick name="token" picture={<TokenMark token={added} size={36} />} title={added.name} meta={<TokenNote token={added} />} />
          </div>
          <div className="sheet-pad">
            {/* The name is the title above. */}
            <div>
              <KeyValue label="Symbol">{added.symbol}</KeyValue>
              <KeyValue label="Decimals">{added.decimals}</KeyValue>
              <KeyValue label="Network">{networks.find((n) => n.key === added.network)?.name ?? added.network}</KeyValue>
            </div>
            <div className="fact">
              <span>Contract</span>
              <code className="address">{added.address}</code>
            </div>
            {added.listed ? (
              <p className="caption">This contract is in Ender's registry. {standing(added.listed)}.</p>
            ) : (
            <Caution
              help={
                <>
                  {copies && `A built-in token has the symbol ${added.symbol} too: this is another token. `}
                  The wallet does not know this token. The symbol and the name are the contract's own words, and anyone can make a contract that calls itself USDC. Check the contract's address with a source
                  that you trust.
                </>
              }
            >
              {copies ? `Not the built-in ${added.symbol}. Check the contract.` : 'Not a built-in token. Check the contract.'}
            </Caution>
            )}
          </div>
        </div>
      </Screen>
    );
  }

  return (
    <>
      <Screen
        name="add-token"
        title="Add a token"
        footer={
          <Button type="submit" form="add-token" size="lg" block busy={busy} disabled={!chosen || !address.trim()}>
            {busy ? 'Reading the contract…' : 'Read the token'}
          </Button>
        }
      >
        <h2 className="send-label">Network</h2>
        <div className="send-card">
          {chosen && <Pick name="network" picture={<NetworkIcon network={chosen} size={30} />} title={chosen.name} onClick={() => setChoosing(true)} />}
        </div>
        <form id="add-token" className="sheet-pad" style={{ paddingTop: 12 }} onSubmit={read}>
          <Field
            label="Contract address"
            name="contract"
            placeholder="0x…"
            autoComplete="off"
            spellCheck={false}
            className="mono"
            value={address}
            onText={(v) => {
              setAddress(v);
              setError(null);
            }}
            autoFocus
          />
          {error && (
            <Notice tone="negative">
              <span data-problem>{error}</span>
            </Notice>
          )}
        </form>
      </Screen>
      <Sheet title="Network" open={choosing} onClose={() => setChoosing(false)}>
        <div data-sheet="network-list">
          {networks.map((n) => (
            <Row
              key={n.key}
              leading={<NetworkIcon network={n} size={32} />}
              title={n.name}
              meta={`Chain ${n.chainId}`}
              end={n.key === chosen?.key ? chosenMark : undefined}
              onClick={() => {
                setNetwork(n.key);
                setError(null);
                setChoosing(false);
              }}
            />
          ))}
        </div>
      </Sheet>
    </>
  );
};
