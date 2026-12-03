/** What a site asks for, and the user's answer: in a sheet over the side panel, or in the request's own window. */
import { useState, type ReactNode } from 'react';
import { exactAmount, short, usd } from '@ender/design';
import { useStore } from '@ender/react';

import { Button, Card, Checkbox, Disc, Disclosure, Fact, KeyValue, Notice } from '../ui';
import { useWallet } from '../wallet';
import type { SiteRequest, TxPreview } from '../wallet';
import { tokenAt } from '../wallet/holdings';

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
 * answer. A transaction that the user approved stays on the screen until the network takes it
 * (`sending`), or with the network's refusal (`error`) until the user closes it: else the screen
 * would close with no word of the result.
 */
export const useQuestion = () => {
  const wallet = useWallet();
  const waiting = useStore(wallet.sites).requests[0];
  const [sent, setSent] = useState<{ request: Transaction; error: string | null } | null>(null);
  const request = sent?.request ?? waiting;
  const answer = (approve: boolean): void => {
    if (!request || sent) return;
    // A question that is not there any more (answered in another page) has nothing to answer.
    if (!approve || !sends(request)) return void wallet.sites.answer(request.id, approve).catch(() => {});
    setSent({ request, error: null });
    wallet.sites.answer(request.id, true).then(
      () => setSent(null),
      (e: unknown) => setSent({ request, error: e instanceof Error ? e.message : String(e) }),
    );
  };
  return {
    request,
    sending: !!sent && sent.error === null,
    error: sent?.error ?? null,
    answer,
    /** Closes the network's refusal. */
    dismiss: () => setSent((s) => (s?.error === null ? s : null)),
  };
};
export type Question = ReturnType<typeof useQuestion>;

const AGREE_PENDING = 'Send it before the check ends';
const AGREE_DANGER = 'I read the warnings, and I want to send it';

/**
 * The origin comes first: the browser gave it. The name is the site's own words. The wallet loads no
 * icon of a site: the request to the site's server would tell it when the user looks, and a copy of a
 * known site's logo is a tool of a fake site.
 */
export const SiteRequestBody = ({ question }: { question: Question & { request: SiteRequest } }) => {
  const { request, sending, error, answer, dismiss } = question;
  // A transaction whose check runs, or that has a warning with danger, takes a second step: the box.
  const care = sends(request) ? (request.preview.status === 'pending' ? AGREE_PENDING : request.preview.warnings.some((w) => w.danger) ? AGREE_DANGER : null) : null;
  const [agreed, setAgreed] = useState<string | null>(null);
  const meta =
    request.kind === 'connect'
      ? 'wants to connect to your wallet'
      : request.kind === 'sign'
        ? request.typed
          ? 'wants your signature on typed data'
          : 'wants your signature on a message'
        : request.kind === 'transaction'
          ? 'wants to send a transaction from its address'
          : `wants to send ${request.calls.length === 1 ? 'a call' : `${request.calls.length} calls`} in one transaction`;
  return (
    <div className="request" data-request={request.kind}>
      <div className="request-site">
        <Disc icon="globe" size={34} />
        <span className="row-main">
          <span className="row-title" data-origin>
            {siteName(request.origin)}
          </span>
          <span className="row-meta">{meta}</span>
        </span>
      </div>
      {request.risk && <Notice tone="negative">{request.risk}</Notice>}
      {request.kind === 'connect' ? (
        <Card>
          {request.name && <KeyValue label="It calls itself">{request.name}</KeyValue>}
          <KeyValue label="Address for this site">
            <span className="mono">{short(request.address)}</span>
          </KeyValue>
          <Fact label="This address">{request.known ? 'The address that this site got before. Only this site has it.' : 'A new address, only for this site.'}</Fact>
          <Fact label="The site sees">This address, and what it holds.</Fact>
          <Fact label="It cannot see">Your private balance and your other addresses.</Fact>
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
              <p className="caption">Domain: the contract and the network that the signature is for</p>
              <pre className="message" tabIndex={0} aria-label="The domain of the typed data" data-part="domain">
                {request.typed.domain}
              </pre>
              <p className="caption">Message</p>
            </>
          )}
          <pre className="message" tabIndex={0} aria-label="The message to sign" data-part="message">
            {request.message}
          </pre>
          {request.typed ? (
            <Notice>Typed data can be a permit: with this signature, the site can move tokens from this address, with no other question. Sign only if you know what this message does.</Notice>
          ) : (
            <Notice>Sign only a message that you understand. A signature can give a site rights over this address.</Notice>
          )}
        </>
      ) : (
        <TransactionPart request={request} />
      )}
      {error !== null ? (
        <>
          <Notice tone="negative">
            <span data-part="refused">Ender could not send it. The network said: {error}</span>
          </Notice>
          {/insufficient funds|not enough/i.test(error) && <p className="caption">{fundsHint(request)}</p>}
          <Button variant="secondary" size="lg" onClick={dismiss}>
            Close
          </Button>
        </>
      ) : (
        <>
          {care && !sending && (
            <Checkbox checked={agreed === care} onChange={(on) => setAgreed(on ? care : null)}>
              {care}
            </Checkbox>
          )}
          <div className="trio">
            <Button variant="secondary" size="lg" disabled={sending} onClick={() => answer(false)}>
              Reject
            </Button>
            <Button size="lg" busy={sending} disabled={!!care && agreed !== care} onClick={() => answer(true)}>
              {request.kind === 'connect' ? 'Connect' : request.kind === 'sign' ? 'Sign' : sending ? 'Sending…' : 'Send'}
            </Button>
          </div>
        </>
      )}
    </div>
  );
};

/** What a user must do today to pay from a site's address: no form pays from it yet. */
const fundsHint = (request: SiteRequest): string =>
  `This site's address pays for what the site sends. To add funds to it, open Send, pay from one of your accounts, and paste this address as the receiver: ${request.address}`;

/** A site's transaction or batch: who pays, what it sends, what it would do, the most fee, and the data. */
const TransactionPart = ({ request }: { request: Transaction }) => {
  const wallet = useWallet();
  const { networks } = useStore(wallet.networks);
  const { tokens } = useStore(wallet.portfolio);
  const native = tokenAt(tokens, request.network, null);
  const network = networks.find((n) => n.key === request.network);
  const symbol = network?.nativeCurrency.symbol ?? native.symbol;
  const money = (text: string) => (
    <>
      {exactAmount(text)} {symbol}
      {native.price !== null && Number(text) > 0 && <span className="caption"> · {usd(Number(text) * native.price)}</span>}
    </>
  );
  return (
    <>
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
        <KeyValue label="Network">{network?.name ?? request.network}</KeyValue>
      </Card>
      {request.kind === 'calls' && request.delegates && (
        <Notice>
          <span data-part="delegates">
            This transaction also changes the site's address for good: it gets the code of a smart account (Simple7702Account), which lets it send several calls in one transaction. The address keeps
            this code after this transaction. Your other addresses do not change.
          </span>
        </Notice>
      )}
      <PreviewPart preview={request.preview} />
      {request.kind === 'calls' && request.calls.map((c, i) => <CallPart key={i} index={i} call={c} money={money} />)}
      <Card>
        <KeyValue label="Most network fee">
          <span data-part="fee">{money(request.fee)}</span>
        </KeyValue>
      </Card>
      {request.kind === 'transaction' && <DataPart data={request.data} />}
    </>
  );
};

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
 * What the transaction would do: advice from a simulation, never a promise. A warning with danger
 * comes first, in red. With no simulation, the lines come from the data alone.
 */
const PreviewPart = ({ preview }: { preview: TxPreview }) => {
  if (preview.status === 'pending') {
    return (
      <Card>
        <Fact label="What it would do">
          <span data-preview="pending">Ender is checking it on the network now.</span>
        </Fact>
      </Card>
    );
  }
  const dangers = preview.warnings.filter((w) => w.danger);
  const others = preview.warnings.filter((w) => !w.danger);
  return (
    <>
      {dangers.map((w, i) => (
        <Notice key={i} tone="negative">
          <span data-warning="danger">{w.text}</span>
        </Notice>
      ))}
      <Card>
        <Fact label="What it would do">
          <span data-preview="done">
            {preview.calls.map((line, i) => (
              <span key={i} className="preview-line">
                {line}
              </span>
            ))}
          </span>
        </Fact>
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
      </Card>
      {!preview.simulated && <Notice>Ender could not simulate it. The lines above come from its data alone: they do not show what it would change.</Notice>}
      {others.map((w, i) => (
        <Notice key={i}>
          <span data-warning="note">{w.text}</span>
        </Notice>
      ))}
      <p className="caption">This is advice, not a promise: the contracts that it calls decide what happens. Send it only to a site that you trust.</p>
    </>
  );
};
