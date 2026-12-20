/**
 * The NFTs: the picture of one, home's rows, one NFT in a sheet, the add by its contract and its token
 * ID, and the send. An NFT has no price: no screen shows a dollar value for one.
 *
 * Every word of an NFT (its name, its collection) is the contract's, or a metadata document's that
 * anyone can write: React writes it as text, and nothing of it is a link. Its picture is only a
 * `data:image/…` URL that the wallet made (`nftImageSrc`), in an `<img>`.
 */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { addressKind, rounded, short } from '@ender/design';
import { RecipientReview } from './RecipientReview';
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import { receiversOf, sameReceiver } from '../send';
import { Button, Caution, Field, Icon, KeyValue, Notice, Num, OnChain, Row, Sheet, SheetTop, Sigil, Veiled, useFail, useHidden } from '../ui';
import { NetworkIcon } from '../ui/NetworkIcon';
import { NotYet, useWallet } from '../wallet';
import type { Nft, NftSendDraft, Review } from '../wallet';
import { publicAddresses } from '../wallet/addresses';
import { PRIVATE_NFT, SITE_NFT, entryKey, nftImageSrc, nftKey, nftTitle } from '../wallet/nfts';
import { KindMark, Pick, ReceiverField, ReviewLine, UNFINISHED, chosenMark, feeText, useSources } from './form';
import { NFT_SHOWS, Screen } from './parts';

const STANDARD: Record<Nft['standard'], string> = { erc721: 'ERC-721', erc1155: 'ERC-1155' };

/**
 * What the wallet says of every NFT: it cannot check its words, and a scam airdrop is common. A
 * caution: the line that stays in view has what to do, the reason is behind "Why?".
 */
const Unknown = () => (
  <Caution help="The wallet does not know this NFT. Its name, its collection and its picture are the words of its contract and of a document that anyone can write. Anyone can send an NFT to any address: an NFT that you did not ask for can tell you to open a site.">
    Do not open a site that an NFT names, or sign what such a site asks.
  </Caution>
);

/**
 * An NFT's picture: the image that the wallet made, or a plain placeholder when it has none, when it
 * did not come yet, or while the eye hides the balances (a picture shows what the wallet holds).
 */
export const NftPicture = ({ nft, size = 40 }: { nft: Nft; size?: number }) => {
  const wallet = useWallet();
  const hidden = useHidden();
  const [src, setSrc] = useState<string | null>(null);
  const key = nftKey(nft);
  useEffect(() => {
    setSrc(null);
    if (!nft.image) return;
    let live = true;
    void wallet.nfts.image(nft).then((s) => live && setSrc(s));
    return () => {
      live = false;
    };
    // The NFT, by its key: a new state of the list is the same NFT.
  }, [key, nft.image]);
  const shown = hidden ? null : nftImageSrc(src);
  return (
    <span className="nft-pic" style={{ width: size, height: size }} data-picture={shown ? 'image' : 'none'}>
      {shown ? <img src={shown} alt="" draggable={false} /> : <Icon name="portfolio" size={Math.round(size * 0.42)} />}
    </span>
  );
};

/** How many an address holds, when it is more than one: the eye hides it, as an amount. */
const Count = ({ nft }: { nft: Nft }) =>
  nft.count === '1' ? null : (
    <Veiled>
      ×<Num value={nft.count} round="down" mark={false} />
    </Veiled>
  );

/** An NFT in a list: its picture, its name, its collection and the address that holds it. */
export const NftRow = ({ nft, holder, onClick }: { nft: Nft; holder: string; onClick: () => void }) => (
  <Row leading={<NftPicture nft={nft} />} title={nftTitle(nft)} meta={nft.collection ? `${nft.collection} · ${holder}` : holder} trailing={nft.count === '1' ? undefined : <Count nft={nft} />} onClick={onClick} />
);

/**
 * What the wallet read of an NFT, and its contract and token ID whole: the sheet and the add show
 * them. Its name and its collection are the title above.
 */
const NftFacts = ({ nft, holders }: { nft: Nft; holders: Array<{ address: string; label: string }> }) => {
  const { networks } = useStore(useWallet().networks);
  return (
    <>
      <KeyValue label="Network">{networks.find((n) => n.key === nft.network)?.name ?? nft.network}</KeyValue>
      {holders.map((h) => (
        <KeyValue key={h.address} label="Held by">
          {h.label} · <span className="mono">{short(h.address)}</span>
        </KeyValue>
      ))}
      <KeyValue label="Standard">{STANDARD[nft.standard]}</KeyValue>
      {/* One is the usual case: only more than one shows. */}
      {nft.count !== '1' && (
        <KeyValue label="How many">
          <Veiled>
            <Num value={nft.count} round="down" />
          </Veiled>
        </KeyValue>
      )}
      <div className="fact">
        <span>Token ID</span>
        <code className="address">{nft.tokenId}</code>
      </div>
      <div className="fact">
        <span>Contract</span>
        <code className="address">{nft.contract}</code>
      </div>
      {!nft.metadata && <p className="caption">No name and picture yet. The wallet tries again later.</p>}
    </>
  );
};

/** The name of a public address of the wallet, as the other screens name it, or the address cut short. */
const useHolder = () => {
  const wallet = useWallet();
  const { accounts } = useStore(wallet.accounts);
  const { sites } = useStore(wallet.sites);
  const all = publicAddresses(accounts, sites);
  return (address: string) => all.find((a) => a.address.toLowerCase() === address.toLowerCase());
};

/** One NFT on the address that holds it (`entry`: its `entryKey`), in a sheet over home. Null closes it. */
export const NftSheet = ({ entry, onClose }: { entry: string | null; onClose: () => void }) => {
  const wallet = useWallet();
  const nav = useNav();
  const fail = useFail();
  const { nfts } = useStore(wallet.nfts);
  const holderOf = useHolder();
  // The hide asks first: the question replaces the actions.
  const [hiding, setHiding] = useState<'ask' | 'busy' | null>(null);
  useEffect(() => setHiding(null), [entry]);
  const nft = nfts.find((x) => entryKey(x) === entry);
  if (!nft || !entry) return <Sheet title="" open={false} onClose={onClose} children={null} />;

  const holder = holderOf(nft.owner);
  const send = (): void => {
    // The SDK sends from an account only: the address of a site gives the toast of the other forms.
    if (!holder?.account) return fail(new NotYet(SITE_NFT));
    onClose();
    nav.go({ name: 'send-nft', nft: entry });
  };
  const hide = (): void => {
    setHiding('busy');
    wallet.nfts.hide(nft).then(
      () => {
        setHiding(null);
        onClose();
      },
      (e: unknown) => {
        setHiding('ask');
        fail(e);
      },
    );
  };

  return (
    <Sheet
      title={nftTitle(nft)}
      open
      onClose={onClose}
      head={<SheetTop leading={<NftPicture nft={nft} size={44} />} title={nftTitle(nft)} meta={nft.collection ?? STANDARD[nft.standard]} value={<Count nft={nft} />} onClose={onClose} />}
    >
      <div className="part nft-big">
        <NftPicture nft={nft} size={176} />
      </div>
      <div className="part" data-sheet="nft">
        <NftFacts nft={nft} holders={[{ address: nft.owner, label: holder?.label ?? 'Not in the wallet' }]} />
      </div>
      <div className="sheet-pad">
        <Unknown />
      </div>
      {hiding ? (
        <div className="part stack" data-part="hide">
          <p className="caption">The NFT stays on the chain, at the same address. It stays out of the list until you add it again.</p>
          <div className="sheet-acts">
            <Button variant="secondary" disabled={hiding === 'busy'} onClick={() => setHiding(null)}>
              Keep it
            </Button>
            <Button variant="danger" busy={hiding === 'busy'} onClick={hide}>
              Hide it
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="sheet-acts">
            <Button variant="secondary" icon="send" onClick={send}>
              Send
            </Button>
          </div>
          <div className="part" data-part="hide">
            <button type="button" className="link" onClick={() => setHiding('ask')}>
              Hide it from the list
            </button>
          </div>
        </>
      )}
    </Sheet>
  );
};

/**
 * An NFT by its contract and its token ID. The SDK reads it on the chain and adds it at once when an
 * address of the wallet holds it; the form then shows what the wallet read, with a way back (the
 * hide). `network`: the network to start with.
 */
export const AddNft = ({ network: first }: { network?: string }) => {
  const wallet = useWallet();
  const nav = useNav();
  const fail = useFail();
  const holderOf = useHolder();
  const { networks } = useStore(wallet.networks);
  const [network, setNetwork] = useState(first ?? networks[0]?.key ?? '');
  const [contract, setContract] = useState('');
  const [tokenId, setTokenId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState(false);
  /** What the wallet read: the NFT is in the list, on each address that holds it. */
  const [added, setAdded] = useState<Nft[] | null>(null);
  const chosen = networks.find((n) => n.key === network) ?? networks[0];
  const typed = (set: (v: string) => void) => (v: string) => {
    set(v);
    setError(null);
  };

  const read = (e: FormEvent): void => {
    e.preventDefault();
    if (!chosen || !contract.trim() || !tokenId.trim() || busy) return;
    setBusy(true);
    setError(null);
    wallet.nfts
      .add(chosen.key, contract, tokenId)
      .then(setAdded, (err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  };
  const takeBack = (): void => {
    const nft = added?.[0];
    if (!nft) return;
    setBusy(true);
    wallet.nfts
      .hide(nft)
      .then(() => setAdded(null), fail)
      .finally(() => setBusy(false));
  };

  const nft = added?.[0];
  if (added && nft) {
    return (
      <Screen
        name="add-nft"
        title="NFT added"
        footer={
          <>
            <Button variant="secondary" size="lg" busy={busy} onClick={takeBack}>
              Hide it
            </Button>
            <Button size="lg" onClick={nav.back}>
              Done
            </Button>
          </>
        }
      >
        <div data-added>
          <div className="send-card" style={{ marginTop: 12 }}>
            <Pick name="nft" picture={<NftPicture nft={nft} size={36} />} title={nftTitle(nft)} meta={nft.collection ?? STANDARD[nft.standard]} />
          </div>
          <div className="sheet-pad">
            <div>
              <NftFacts nft={nft} holders={added.map((x) => ({ address: x.owner, label: holderOf(x.owner)?.label ?? short(x.owner) }))} />
            </div>
            <Unknown />
          </div>
        </div>
      </Screen>
    );
  }

  return (
    <>
      <Screen
        name="add-nft"
        title="Add an NFT"
        footer={
          <Button type="submit" form="add-nft" size="lg" block busy={busy} disabled={!chosen || !contract.trim() || !tokenId.trim()}>
            {busy ? 'Reading the NFT…' : 'Read the NFT'}
          </Button>
        }
      >
        <h2 className="send-label">Network</h2>
        <div className="send-card">
          {chosen && <Pick name="network" picture={<NetworkIcon network={chosen} size={30} />} title={chosen.name} onClick={() => setChoosing(true)} />}
        </div>
        <form id="add-nft" className="sheet-pad" style={{ paddingTop: 12 }} onSubmit={read}>
          <Field label="Contract address" name="contract" placeholder="0x…" autoComplete="off" spellCheck={false} className="mono" value={contract} onText={typed(setContract)} autoFocus />
          <Field
            label="Token ID"
            name="tokenId"
            placeholder="1"
            inputMode="numeric"
            autoComplete="off"
            spellCheck={false}
            className="mono"
            value={tokenId}
            onText={typed(setTokenId)}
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

/**
 * The send of an NFT from the address that holds it, which pays the network fee in the network's
 * currency. The receiver is a 0x address or a name, as in a payment; never a private address. The
 * review is the core's preview, which the core keeps: the page sends it by its ID.
 */
export const SendNft = ({ nft: wanted, again }: { nft?: string; again?: NftSendDraft }) => {
  const wallet = useWallet();
  const nav = useNav();
  const fail = useFail();
  const { nfts } = useStore(wallet.nfts);
  const activity = useStore(wallet.activity);
  const { addresses, tokens, networkName, busy } = useSources();
  const holderOf = useHolder();
  const [entry] = useState(() => (again ? entryKey({ network: again.network ?? '', contract: again.contract, tokenId: again.tokenId, owner: again.address ?? '' }) : (wanted ?? '')));
  const [to, setTo] = useState(again?.to ?? '');
  const [count, setCount] = useState(again?.amount ?? '1');
  const [sheet, setSheet] = useState(false);
  /** The check of the send for its review, with the draft that it is for. */
  const [checked, setChecked] = useState<{ key: string; review?: Review; problem?: string } | null>(null);
  const [checking, setChecking] = useState<string | null>(null);
  const nft = nfts.find((x) => entryKey(x) === entry);

  const receiver = to.trim();
  const kind = addressKind(receiver);
  // A private address, also one that the user still types: refused here, before any request.
  const toPrivate = kind === 'private' || /^0zk/i.test(receiver);
  const own = addresses.find((a) => sameReceiver(a.address, receiver));
  const self = !!nft && !!kind && sameReceiver(nft.owner, receiver);
  const many = !!nft && nft.standard === 'erc1155' && nft.count !== '1';
  const whole = /^\d+$/.test(count.trim()) && BigInt(count.trim()) > 0n;
  const over = whole && !!nft && BigInt(count.trim()) > BigInt(nft.count);
  const ready = !!nft && !!kind && !toPrivate && !self && (!many || (whole && !over));
  const draft: NftSendDraft | null =
    ready && nft ? { to: receiver, contract: nft.contract, tokenId: nft.tokenId, amount: many ? BigInt(count.trim()).toString() : '1', name: nft.collection ?? nft.name ?? 'NFT', network: nft.network, address: nft.owner } : null;
  const key = JSON.stringify(draft);
  const review = checked?.key === key ? checked.review : undefined;
  const problem = checked?.key === key ? checked.problem : undefined;
  useEffect(() => {
    if (sheet && !review) setSheet(false);
  }, [sheet, review]);

  const check = (): void => {
    if (!draft || checking === key) return;
    setChecking(key);
    wallet.transfers
      .review({ kind: 'nft', ...draft })
      .then(
        (r) => {
          setChecked({ key, review: r });
          setSheet(true);
        },
        (e: unknown) => {
          if (e instanceof NotYet) fail(e);
          else setChecked({ key, problem: e instanceof Error ? e.message : String(e) });
        },
      )
      .finally(() => setChecking((k) => (k === key ? null : k)));
  };
  // A send to try again opens at its review.
  const checkAgain = useRef(!!again);
  useEffect(() => {
    if (!checkAgain.current || !draft) return;
    checkAgain.current = false;
    check();
  });
  const confirm = (): void => {
    if (!review || busy) return;
    wallet.transfers.send(review.id).then(() => nav.home({ name: 'transfer' }), fail);
  };

  if (!nft) {
    return (
      <Screen name="send-nft" title="Send an NFT">
        <p className="list-note">The list does not have this NFT any more.</p>
      </Screen>
    );
  }
  const holder = holderOf(nft.owner);
  const native = tokens.find((t) => t.network === nft.network && t.address === null);
  const hint = toPrivate
    ? PRIVATE_NFT
    : receiver && !kind && !UNFINISHED.test(receiver)
      ? 'This is not an address or a name.'
      : self
        ? 'This address holds the NFT. Give another receiver.'
        : null;
  // The receivers that a payment went to, as the Send form offers them: never an NFT's contract, and never a private address here.
  const receivers = receiversOf(activity)
    .filter((r) => addressKind(r) !== 'private')
    .slice(0, 5);
  const others = addresses.filter((a) => !sameReceiver(a.address, nft.owner));

  return (
    <form
      style={{ display: 'contents' }}
      onSubmit={(e) => {
        e.preventDefault();
        check();
      }}
    >
      <Screen
        name="send-nft"
        title="Send an NFT"
        footer={
          kind ? (
            <Button type="submit" size="lg" block disabled={!ready || checking === key}>
              {checking === key ? 'Checking…' : 'Review'}
            </Button>
          ) : undefined
        }
      >
        <div className="send-card" style={{ marginTop: 12 }}>
          <Pick
            name="nft"
            picture={<NftPicture nft={nft} size={36} />}
            title={nftTitle(nft)}
            meta={nft.collection ?? STANDARD[nft.standard]}
            end={
              nft.count === '1' ? undefined : (
                <span className="bal">
                  ×<Num value={nft.count} round="down" mark={false} />
                </span>
              )
            }
          />
        </div>
        <h2 className="send-label">To</h2>
        <ReceiverField
          to={to}
          onTo={setTo}
          chosen={
            kind
              ? {
                  title: (
                    <>
                      {own ? own.label : <span className="addr">{short(receiver)}</span>}
                      <KindMark kind={kind} />
                    </>
                  ),
                  meta: own ? <span className="mono">{short(receiver)}</span> : undefined,
                }
              : null
          }
          placeholder="0x… or a name"
          hint={hint}
        />
        {!receiver && (
          <>
            {receivers.length > 0 && (
              <section aria-label="Recent">
                <h2 className="send-label">Recent</h2>
                {receivers.map((r) => (
                  <Row
                    key={r}
                    leading={<Sigil seed={r} />}
                    title={
                      <>
                        <span className="addr">{short(r)}</span>
                        <KindMark kind={addressKind(r) ?? 'public'} />
                      </>
                    }
                    onClick={() => setTo(r)}
                  />
                ))}
              </section>
            )}
            {others.length > 0 && (
              <section aria-label="Your addresses">
                <h2 className="send-label">Your addresses</h2>
                {others.map((a) => (
                  <Row key={a.address} leading={<Sigil seed={a.address} />} title={a.label} meta={<span className="mono">{short(a.address)}</span>} onClick={() => setTo(a.address)} />
                ))}
              </section>
            )}
          </>
        )}
        {kind && (
          <div className="send-rest">
            <h2 className="send-label">From</h2>
            <div className="send-card">
              <Pick name="source" picture={<Sigil seed={nft.owner} size={36} />} title={holder?.label ?? short(nft.owner)} meta={<span className="mono">{short(nft.owner)}</span>} />
            </div>
            {many && (
              <div className="sheet-pad" style={{ paddingTop: 12 }}>
                <Field
                  label="How many"
                  name="count"
                  inputMode="numeric"
                  autoComplete="off"
                  value={count}
                  onText={setCount}
                  error={count.trim() && !whole ? 'Type a whole number, more than zero.' : over ? `${holder?.label ?? 'The address'} holds ${rounded(nft.count).exact}.` : null}
                />
              </div>
            )}
            {problem && (
              <div data-problem role="alert">
                <Notice tone="negative">{problem}</Notice>
              </div>
            )}
          </div>
        )}
      </Screen>

      <Sheet title="Check the send" open={sheet && !!review} onClose={() => setSheet(false)}>
        {review && (
          <div data-sheet="review-nft">
            <div className="part nft-review">
              <NftPicture nft={nft} size={56} />
              <span className="row-main">
                <span className="row-title">{nftTitle(nft)}</span>
                <span className="row-meta">
                  {review.amount === '1' ? (
                    STANDARD[nft.standard]
                  ) : (
                    <>
                      {review.amount} of <Num value={nft.count} round="down" />
                    </>
                  )}
                </span>
              </span>
            </div>
            <div className="part">
              {/* The receiver whole: for a name, the address that it gave. */}
              <RecipientReview key={review.id} address={review.to} network={nft.network}
                name={kind === 'name' ? receiver : undefined} owner={own?.label} />
              <ReviewLine label="From">
                {holder?.label ?? short(nft.owner)} · {networkName(nft.network)}
              </ReviewLine>
              {/* How many: the line under the NFT's name. The "From" line names the account that pays the fee. */}
              <ReviewLine label="Network fee">{feeText(review.fee, native)}</ReviewLine>
            </div>
            <div className="part">
              <OnChain facts={NFT_SHOWS} />
            </div>
            <div className="sheet-pad">
              {busy && <Caution>Another transaction runs. Wait until it ends.</Caution>}
              {/* The verb only: what it sends is just above. */}
              <Button size="lg" block disabled={busy} onClick={confirm}>
                Send
              </Button>
            </div>
          </div>
        )}
      </Sheet>
    </form>
  );
};
