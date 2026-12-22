/**
 * The public addresses of the wallet, with what each one has: the accounts, and the address of each
 * site. One address opens in a sheet. The archive and a new address are sheets too.
 */
import { useState } from 'react';
import type { FormEvent } from 'react';
import { addressPalette, short } from '@ender/design';
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import type { Route } from '../nav';
import { Button, Field, Help, Icon, IconButton, Num, Row, Sheet, SheetTop, Sigil, Switch, TokenMark, Usd, Veiled, useFail, useLandscape } from '../ui';
import { useWallet } from '../wallet';
import type { TokenInfo } from '../wallet';
import { listedAddresses, publicAddresses } from '../wallet/addresses';
import type { PublicAddress } from '../wallet/addresses';
import { holdingsOf, notCounted, tokenAt, unpriced, worthOf, worthText } from '../wallet/holdings';
import { AddressMark, CopyButton, OldMark, TokenNote } from './parts';

/** What is open over the view: one address, the form for a new one, or the archive. */
export type PublicSheet = { kind: 'address'; address: string } | { kind: 'new' } | { kind: 'archive' } | null;

const TITLES = { address: 'Public address', new: 'New address', archive: 'Archived addresses' };

/** The frame keeps what is open: the search opens an address too. */
export const Public = ({ open, onOpen: setOpen }: { open: PublicSheet; onOpen: (sheet: PublicSheet) => void }) => {
  const wallet = useWallet();
  const nav = useNav();
  const { accounts } = useStore(wallet.accounts);
  const { sites } = useStore(wallet.sites);
  const { tokens, holdings, loading } = useStore(wallet.portfolio);
  const { networks } = useStore(wallet.networks);
  const fail = useFail();
  const close = (): void => setOpen(null);

  const all = publicAddresses(accounts, sites);
  // An address with only tokens that have no price has no dollar value.
  const worth = (address: string): string | null => worthText(holdings, tokens, { owner: address });
  const shown = listedAddresses(accounts, sites, holdings);
  const archived = accounts.filter((a) => a.archived);
  const entry = open?.kind === 'address' ? all.find((a) => a.address === open.address) : undefined;

  return (
    <>
      <div className="view-head">
        <h1>Public addresses</h1>
        <IconButton icon="archive" label="Archived addresses" className="ring" onClick={() => setOpen({ kind: 'archive' })} />
        <Button icon="plus" onClick={() => setOpen({ kind: 'new' })}>
          New
        </Button>
      </div>
      <div className="sum">
        <div className="grow">
          <div className="sum-value">
            <span data-balance="public">
              <Veiled>
                {loading && !holdings.length ? '…' : worthText(holdings, tokens, { side: 'public' }) ?? '—'}
              </Veiled>
            </span>
            {/* What the sum does not count: information, behind the "?". */}
            {notCounted(unpriced(holdings, tokens, { side: 'public' })) && <Help name="Not in the total">{notCounted(unpriced(holdings, tokens, { side: 'public' }))}</Help>}
          </div>
          {/* The open eye: what the chain shows. */}
          <p className="sum-eye">
            <Icon name="globe" size={16} />
            Anyone can see it
          </p>
        </div>
        <Button variant="secondary" onClick={() => nav.go({ name: 'move', to: 'private' })}>
          Make private
        </Button>
      </div>
      {shown.map((a) => (
        <Row
          key={a.address}
          leading={<AddressMark entry={a} />}
          title={a.label}
          meta={<span className="mono">{short(a.address)}</span>}
          end={
            <>
              <Marks entry={a} old={holdings.find((h) => h.owner === a.address && h.old)?.old} />
              {worth(a.address) !== null && (
                <span className="row-title">
                  <Veiled>{worth(a.address)}</Veiled>
                </span>
              )}
              <span className="chev">
                <Icon name="chevronRight" size={16} />
              </span>
            </>
          }
          onClick={() => setOpen({ kind: 'address', address: a.address })}
        />
      ))}
      <div className="tail" />

      <Sheet
        palette={entry && addressPalette(entry.address)}
        title={entry?.label ?? (open ? TITLES[open.kind] : '')}
        open={!!open && (open.kind !== 'address' || !!entry)}
        onClose={close}
        head={entry && <SheetTop leading={<AddressMark entry={entry} size={44} />} title={entry.label} meta={<span className="mono">{short(entry.address)}</span>} value={worth(entry.address) !== null && <Veiled>{worth(entry.address)}</Veiled>} onClose={close} />}
      >
        {entry && (
          <Address
            entry={entry}
            // The wallet keeps one address that is not archived.
            last={accounts.length - archived.length === 1}
            rows={holdingsOf(holdings, tokens, { owner: entry.address }).map((h) => ({
              token: tokenAt(tokens, h.network, h.token),
              amount: h.amount,
              old: h.old,
              network: networks.find((n) => n.key === h.network)?.shortName ?? h.network,
              worth: worthOf([h], tokens),
            }))}
            onClose={close}
          />
        )}
        {open?.kind === 'new' && <NewAddress next={`Account ${accounts.length + 1}`} onClose={close} />}
        {open?.kind === 'archive' && (
          <div data-sheet="archive">
            {archived.map((a) => (
              <Row
                key={a.address}
                leading={<Sigil seed={a.address} />}
                title={a.label}
                meta={<span className="mono">{short(a.address)}</span>}
                end={
                  <button type="button" className="link" onClick={() => void wallet.accounts.setArchived(a.index, false).catch(fail)}>
                    Restore
                  </button>
                }
              />
            ))}
            {archived.length === 0 && (
              <p className="sheet-note">
                Nothing is in the archive.
                <Help name="The archive">An address that you archive goes out of the list, and stays yours.</Help>
              </p>
            )}
          </div>
        )}
      </Sheet>
    </>
  );
};

/** The marks of an address in the list: an old amount, it is in the archive, its site is connected, and it makes what comes in private. */
const Marks = ({ entry, old }: { entry: PublicAddress; old?: string }) => (
  <span className="marks">
    {old && <OldMark reason={old} />}
    {entry.account?.archived && (
      <span role="img" aria-label="In the archive" title="In the archive. It is in the list while it has funds.">
        <Icon name="archive" size={15} />
      </span>
    )}
    {entry.site?.connected && (
      <span role="img" aria-label="The site is connected" title={`Connected: ${entry.label}`}>
        <Icon name="link" size={15} />
      </span>
    )}
    {entry.account?.autoShield && (
      <span role="img" aria-label="It makes what comes in private" title="What comes in goes to the private balance">
        <Icon name="shield" size={15} />
      </span>
    )}
  </span>
);

type HoldingRow = { token: TokenInfo; network: string; amount: string; old?: string; worth: number };

/** One address: the address itself, what it has, and for an account its two settings. */
const Address = ({ entry, last, rows, onClose }: { entry: PublicAddress; last: boolean; rows: HoldingRow[]; onClose: () => void }) => {
  const wallet = useWallet();
  const nav = useNav();
  const fail = useFail();
  const { account, site } = entry;
  const landscape = useLandscape(entry.address, 'banner');
  // Only an empty address goes to the archive: what it has must not go out of view with it. Funds
  // that arrive after that bring the address back into the list, until they leave.
  const keeps = account?.archived
    ? 'This address is in the archive. It is in the list while it has funds.'
    : rows.length > 0
      ? 'An address with funds cannot go to the archive.'
      : last
        ? 'The wallet keeps one address that is not in the archive.'
        : null;
  /** The sheet goes away before the screen comes. */
  const leaveTo = (route: Route): void => {
    onClose();
    nav.go(route);
  };
  return (
    <div data-sheet="address">
      <div className="address-cover landscape" style={landscape} aria-hidden="true" />
      <div className="part stack">
        <code className="address">{entry.address}</code>
        <CopyButton text={entry.address} variant="secondary" block>
          Copy the address
        </CopyButton>
      </div>
      {account && <Rename index={account.index} label={account.label} />}
      {site && (
        <div className="part">
          <div className="kvrow">
            <span className="k">
              <Icon name="link" size={15} />
              The address of this site
            </span>
            <span className={site.connected ? 'q' : 'zero'}>{site.connected ? 'Connected' : 'Not connected'}</span>
          </div>
        </div>
      )}
      {account && (
        <div className="part">
          <div className="arow">
            <span className="row-main">
              <span className="row-title">
                Make incoming private
                <Help name="Make incoming private">What arrives here goes into the private balance.</Help>
              </span>
            </span>
            <Switch label="Make incoming private" checked={account.autoShield} onChange={(on) => void wallet.accounts.setAutoShield(account.index, on).catch(fail)} />
          </div>
        </div>
      )}
      <div className="part">
        <div className="part-title">What it has</div>
        {rows.map((h) => (
          <div key={`${h.token.network} ${h.token.address}`} className="arow">
            <TokenMark symbol={h.token.symbol} builtIn={h.token.builtIn} size={32} />
            <span className="row-main">
              <span className="row-title">{h.token.name}</span>
              <span className="row-meta">
                {h.network}
                {h.old && (
                  <>
                    <br />
                    <span className="old-note">{h.old}</span>
                  </>
                )}
                {!h.token.builtIn && (
                  <>
                    <br />
                    <TokenNote token={h.token} />
                  </>
                )}
              </span>
            </span>
            <span className="row-end">
              {/* A token with no price has no dollar value. */}
              {h.token.price !== null && (
                <span className="q">
                  <Veiled>
                    <Usd value={h.worth} round="down" />
                  </Veiled>
                </span>
              )}
              {/* A sheet: what the address has, rounded down, with the mark. */}
              <span className="row-meta">
                <Veiled unit={h.token.symbol}>
                  <Num value={h.amount} round="down" />
                </Veiled>
                {h.old && <OldMark reason={h.old} />}
              </span>
            </span>
          </div>
        ))}
        {rows.length === 0 && <p className="zero">Nothing.</p>}
      </div>
      {/* What the user can do with the address. */}
      <div className="part stack">
        {rows.length > 0 && (
          <Button variant="secondary" icon="send" block onClick={() => leaveTo({ name: 'send', from: entry.address })}>
            Send from this address
          </Button>
        )}
        <Button variant="secondary" icon="shield" block onClick={() => leaveTo({ name: 'move', to: 'public', address: entry.address })}>
          Top up from the private balance
        </Button>
        {account?.archived && (
          <Button variant="secondary" icon="archive" block onClick={() => void wallet.accounts.setArchived(account.index, false).catch(fail)}>
            Restore from the archive
          </Button>
        )}
        {account && !account.archived && (
          <Button variant="secondary" icon="archive" block disabled={!!keeps} onClick={() => void wallet.accounts.setArchived(account.index, true).then(onClose, fail)}>
            Archive this address
          </Button>
        )}
        {account && keeps && <p className="caption center">{keeps}</p>}
      </div>
    </div>
  );
};

/** The name of an address of the address book. It is for the user only. */
const Rename = ({ index, label }: { index: number; label: string }) => {
  const wallet = useWallet();
  const fail = useFail();
  const [text, setText] = useState(label);
  const save = (e: FormEvent): void => {
    e.preventDefault();
    if (text.trim()) void wallet.accounts.rename(index, text).catch(fail);
  };
  return (
    <form className="part" data-part="name" onSubmit={save}>
      <Field
        label="Name"
        value={text}
        onText={setText}
        maxLength={32}
        trailing={
          <Button type="submit" variant="secondary" disabled={!text.trim() || text.trim() === label}>
            Save
          </Button>
        }
      />
    </form>
  );
};

/** The next address of the address book, with a name and the choice to make what comes in private. */
const NewAddress = ({ next, onClose }: { next: string; onClose: () => void }) => {
  const wallet = useWallet();
  const fail = useFail();
  const [label, setLabel] = useState('');
  const [autoShield, setAutoShield] = useState(false);
  const [busy, setBusy] = useState(false);
  const make = (e: FormEvent): void => {
    e.preventDefault();
    setBusy(true);
    void wallet.accounts
      .create({ label, autoShield })
      .then(onClose, fail)
      .finally(() => setBusy(false));
  };
  return (
    <form className="sheet-pad" data-sheet="new" onSubmit={make}>
      <Field label="Name" placeholder={next} value={label} onText={setLabel} maxLength={32} data-autofocus hint="A name for you only." />
      <div className="arow">
        <span className="row-main">
          <span className="row-title">
            Make incoming private
            <Help name="Make incoming private">What arrives here goes into the private balance.</Help>
          </span>
        </span>
        <Switch label="Make incoming private" checked={autoShield} onChange={setAutoShield} />
      </div>
      <Button type="submit" size="lg" block busy={busy}>
        Make the address
      </Button>
    </form>
  );
};
