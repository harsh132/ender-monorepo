/** What a site asks for, and the user's answer: in a sheet over the side panel, or in the request's own window. */
import { useState, type ReactNode } from 'react';
import { short } from '@ender/design';
import { useStore } from '@ender/react';

import { Button, Caution, Card, Checkbox, Disc, Disclosure, Fact, Help, KeyValue, Notice, Num, Usd } from '../ui';
import { NetworkIcon } from '../ui/NetworkIcon';
import { dappName } from '../registry';
import { useWallet } from '../wallet';
import type { SiteRequest, TxPreview } from '../wallet';
import { tokenAt } from '../wallet/holdings';
import { feeText } from './form';

const TITLES: Record<SiteRequest['kind'], string> = {
  connect: 'A site asks to connect',
  sign: 'A site asks you to sign',
  transaction: 'A site asks to send a transaction',
  calls: 'A site asks to send calls',
};
export const requestTitle = (request: SiteRequest): string => TITLES[request.kind];

/** The site as the browser gave it: its host, with the scheme when it is not https (a page on this computer). */
export const siteName = (origin: string): string => {
  const url = new URL(origin);
  return url.protocol === 'https:' ? url.host : `${url.protocol}//${url.host}`;
};

type Transaction = Extract<SiteRequest, { kind: 'transaction' | 'calls' }>;
const sends = (r: SiteRequest): r is Transaction => r.kind === 'transaction' || r.kind === 'calls';

/**
 * The question that a surface shows, and the user's answer. The question leaves the list at the
 * answer. A transaction that the user approved here stays on the screen until the network's answer
 * (`sending`), or until the user closes it. One that was not sent shows with the reason (`error`)
 * before the next question, in each surface, also one that opens later: the core keeps it.
 */
export const useQuestion = () => {
  const wallet = useWallet();
  const { requests, failed } = useStore(wallet.sites);
  const [sent, setSent] = useState<Transaction | null>(null);
  const refusal = sent ? undefined : failed[0];
  const request = sent ?? refusal?.request ?? requests[0];
  const answer = (approve: boolean): void => {
    if (!request || sent || refusal) return;
    // A question that is not there any more (answered in another page) has nothing to answer.
    if (!approve || !sends(request)) return void wallet.sites.answer(request.id, approve).catch(() => {});
    setSent(request);
    // The core's list has a refusal before this ends.
    const done = (): void => setSent((s) => (s === request ? null : s));
    wallet.sites.answer(request.id, true).then(done, done);
  };
  return {
    request,
    sending: !!sent,
    error: refusal?.error ?? null,
    answer,
    /** Closes the network's refusal. */
    dismiss: () => void (refusal && wallet.sites.dismiss(refusal.request.id).catch(() => {})),
    /** Closes a transaction that is on its way: the core goes on with it. */
    leave: () => setSent(null),
  };
};
export type Question = ReturnType<typeof useQuestion>;

const AGREE_PENDING = 'Send it before the check ends';
const AGREE_DANGER = 'I read the warnings, and I want to send it';

/**
 * The origin comes first: the browser gave it. The registry's name of the dapp on that host stands
 * below it, and never in its place. "It calls itself" has the site's own words. A question shows no
 * icon of the site: a copy of a known site's logo is a tool of a fake site, and here the user decides
 * whether to trust it. The lists of the sites that the user connected show the icon (`SiteMark`).
 */
export const SiteRequestBody = ({ question }: { question: Question & { request: SiteRequest } }) => {
  const { request, sending, error, answer, dismiss, leave } = question;
  // A transaction whose check runs, or that has a warning with danger, takes a second step: the box.
  const care = sends(request) ? (request.preview.status === 'pending' ? AGREE_PENDING : request.preview.warnings.some((w) => w.danger) ? AGREE_DANGER : null) : null;
  const [agreed, setAgreed] = useState<string | null>(null);
  return (
    <div className="request" data-request={request.kind}>
      <RequestDetails request={request} error={error} />
      <div className="request-actions">
        {error !== null ? (
          <Button variant="secondary" size="lg" onClick={dismiss}>
            Close
          </Button>
        ) : (
          <>
            {sending && <p className="caption center">You can close this: it goes on.</p>}
            {care && !sending && (
              <Checkbox checked={agreed === care} onChange={(on) => setAgreed(on ? care : null)}>
                {care}
              </Checkbox>
            )}
            <div className="trio">
              <Button variant="secondary" size="lg" onClick={() => (sending ? leave() : answer(false))}>
                {sending ? 'Close' : 'Reject'}
              </Button>
              <Button size="lg" busy={sending} disabled={!!care && agreed !== care} onClick={() => answer(true)}>
                {request.kind === 'connect' ? 'Connect' : request.kind === 'sign' ? 'Sign' : sending ? 'Sending…' : 'Send'}
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};

const RequestDetails = ({ request, error }: { request: SiteRequest; error: string | null }) => {
  const { networks } = useStore(useWallet().networks);
  const network = sends(request) ? networks.find((n) => n.key === request.network) : undefined;
  const known = dappName(request.origin);
  // The title says what the site asks: a connect and a signature need no line more.
  const meta =
    request.kind === 'connect' || request.kind === 'sign'
      ? null
      : request.kind === 'transaction'
        ? 'From its own address'
        : `${request.calls.length === 1 ? 'A call' : `${request.calls.length} calls`} in one transaction, from its own address`;
  return (
    <div className="request-details">
      <div className="request-site">
        <Disc icon="globe" size={34} />
        <span className="row-main">
          <span className="row-title" data-origin>
            {siteName(request.origin)}
          </span>
          {known && <span className="row-meta" data-dapp>{known}, in Ender's registry</span>}
          {sends(request) && (
            <span className="request-network">
              {network && <NetworkIcon network={network} size={18} />}
              <span>{network ? `${network.name} · Chain ID ${network.chainId}` : `Network: ${request.network}`}</span>
            </span>
          )}
          {meta && <span className="row-meta">{meta}</span>}
        </span>
      </div>
      {request.risk && <Notice tone="negative">{request.risk}</Notice>}
      {request.kind === 'connect' ? (
        <Card>
          {request.name && <KeyValue label="It calls itself">{request.name}</KeyValue>}
          {/* The address is only for this site: new, or the one that it got before. */}
          <KeyValue label={request.known ? 'Its address, as before' : 'A new address for it'}>
            <span className="mono">{short(request.address)}</span>
          </KeyValue>
          <KeyValue label="It sees">This address and its funds</KeyValue>
          <KeyValue label="Hidden">Private balance · Other addresses</KeyValue>
        </Card>
      ) : request.kind === 'sign' ? (
        <>
          <Card>
            <KeyValue label="Signs as">
              <span className="mono">{short(request.address)}</span>
            </KeyValue>
            {request.typed && <KeyValue label="Type">{request.typed.primaryType}</KeyValue>}
          </Card>
          {request.typed && (
            <>
              <p className="caption">
                Domain
                <Help name="Domain">The contract and the network that the signature is for.</Help>
              </p>
              <pre className="message" tabIndex={0} aria-label="The domain of the typed data" data-part="domain">
                {request.typed.domain}
              </pre>
              <p className="caption">Message</p>
            </>
          )}
          <pre className="message" tabIndex={0} aria-label="The message to sign" data-part="message">
            {request.message}
          </pre>
          {/* A caution: one line in view, the reason behind "Why?". */}
          {request.typed ? (
            <Caution help="With a permit, the site can move tokens from this address, with no other question. Sign only if you know what this message does.">It can be a permit: the site could then move your tokens.</Caution>
          ) : (
            <Caution help="A signature can give a site rights over this address.">Sign only a message that you understand.</Caution>
          )}
        </>
      ) : (
        <TransactionPart request={request} symbol={network?.nativeCurrency.symbol} />
      )}
      {error !== null && (
        <>
          <Notice tone="negative">
            <span data-part="refused">Ender could not send it. The network said: {error}</span>
          </Notice>
          {/insufficient funds|not enough/i.test(error) && <p className="caption">{fundsHint(request)}</p>}
        </>
      )}
    </div>
  );
};

/** What a user must do today to pay from a site's address: no form pays from it yet. */
const fundsHint = (request: SiteRequest): string =>
  `This site's address pays for what the site sends. To add funds to it, open Send, pay from one of your accounts, and paste this address as the receiver: ${request.address}`;

/**
 * A site's transaction or batch. The result first: what each call would do, what the site's address
 * would lose and get, and the most fee. A danger stays on top. Who pays, the receiver,
 * each call's parts and the data are one click away, in "Details".
 */
const TransactionPart = ({ request, symbol: currency }: { request: Transaction; symbol?: string }) => {
  const wallet = useWallet();
  const { tokens } = useStore(wallet.portfolio);
  const native = tokenAt(tokens, request.network, null);
  const symbol = currency ?? native.symbol;
  // What the site's address pays: rounded up.
  const money = (text: string) => (
    <>
      <Num value={text} round="up" /> {symbol}
      {native.price !== null && Number(text) > 0 && (
        <span className="caption">
          {' · '}
          <Usd value={Number(text) * native.price} round="up" />
        </span>
      )}
    </>
  );
  const { preview } = request;
  return (
    <>
      {preview.status === 'done' &&
        preview.warnings
          .filter((w) => w.danger)
          .map((w, i) => (
            <Notice key={i} tone="negative">
              <span data-warning="danger">{w.text}</span>
            </Notice>
          ))}
      {request.kind === 'calls' && request.delegates && (
        <Caution
          help={
            <span data-part="delegates">
              This transaction changes the site's address for good: it gets the code of a smart account (Simple7702Account), which lets it send several calls in one transaction. The address keeps this
              code after this transaction. Your other addresses do not change.
            </span>
          }
        >
          Makes this address a smart account, for good.
        </Caution>
      )}
      <Card>
        <PreviewPart preview={preview} />
        <KeyValue label="Network fee">
          <span data-part="fee">{feeText(request.fee, { ...native, symbol })}</span>
        </KeyValue>
      </Card>
      {preview.status === 'done' && !preview.simulated && <Caution>Not simulated: these lines come from its data only.</Caution>}
      {preview.status === 'done' &&
        preview.warnings
          .filter((w) => !w.danger)
          .map((w, i) => (
            <Caution key={i}>
              <span data-warning="note">{w.text}</span>
            </Caution>
          ))}
      {preview.status === 'done' && <p className="caption">An estimate, not a promise.</p>}
      <Disclosure title="Details">
        <Card>
          <KeyValue label="Pays">
            <span className="mono" data-part="from">
              {short(request.address)}
            </span>
          </KeyValue>
          <Fact label="Who pays">The address of this site pays the amount and the network fee. Your accounts and your private balance do not pay.</Fact>
          {request.kind === 'transaction' && (
            <>
              <KeyValue label="To">{request.to ? <span className="mono" data-part="to">{short(request.to)}</span> : <span data-part="to">A new contract</span>}</KeyValue>
              <KeyValue label="Amount">
                <span data-part="value">{money(request.value)}</span>
              </KeyValue>
            </>
          )}
        </Card>
        {request.kind === 'calls' && request.calls.map((c, i) => <CallPart key={i} index={i} call={c} money={money} />)}
        {request.kind === 'transaction' && <DataPart data={request.data} />}
        <p className="caption">The preview comes from a simulation. The contracts that it calls decide what happens. Send it only to a site that you trust.</p>
      </Disclosure>
    </>
  );
};

/** What each call would do, from its data. */
const CallLines = ({ lines }: { lines: string[] }) => (
  <Fact label="What it would do">
    <span data-preview="done">
      {lines.map((line, i) => (
        <span key={i} className="preview-line">
          {line}
        </span>
      ))}
    </span>
  </Fact>
);

/** One call of a batch: its receiver or contract, its amount, and its data. */
const CallPart = ({ index, call, money }: { index: number; call: { to: string; value: string; data: string }; money: (text: string) => ReactNode }) => (
  <div data-call={index}>
    <p className="caption">Call {index + 1}</p>
    <Card>
      <KeyValue label="To">
        <span className="mono">{short(call.to)}</span>
      </KeyValue>
      <KeyValue label="Amount">{money(call.value)}</KeyValue>
    </Card>
    <DataPart data={call.data} />
  </div>
);

/** The data, whole, behind one click: it can be long, and the rest of the question stays in view. */
const DataPart = ({ data }: { data: string }) =>
  data === '0x' ? null : (
    <Disclosure title={`Data (${(data.length - 2) / 2} bytes)`}>
      <pre className="message" tabIndex={0} aria-label="The data of the transaction" data-part="data">
        {data}
      </pre>
    </Disclosure>
  );

/**
 * What the transaction would do, at the top of its card: a line for each call, from its data, and
 * what the address would lose and get, from a simulation. Advice, never a promise.
 *
 * The lines of the calls are never behind a click. A call can give a right and change no balance (an
 * allowance that is not unlimited, a right inside Permit2): the preview has a warning for an
 * unlimited allowance only, so the call's line is then the one sign of it.
 */
const PreviewPart = ({ preview }: { preview: TxPreview }) => {
  if (preview.status === 'pending') {
    return (
      <Fact label="This address would">
        <span data-preview="pending">Checking on the network…</span>
      </Fact>
    );
  }
  return (
    <>
      <CallLines lines={preview.calls} />
      {preview.simulated && (
        <Fact label="This address would">
          {preview.changes.length ? (
            preview.changes.map((c, i) => (
              <span key={i} className={c.in ? 'preview-line accent' : 'preview-line'} data-change={c.in ? 'in' : 'out'}>
                {c.in ? 'Get' : 'Lose'} {c.text.replace(/^[+−]/, '')}
              </span>
            ))
          ) : (
            <span className="preview-line">Show no change of the balances that Ender checked</span>
          )}
        </Fact>
      )}
    </>
  );
};
