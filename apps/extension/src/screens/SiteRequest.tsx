/** What a site asks for, and the user's answer: in a sheet over the side panel, or in the request's own window. */
import { short } from '@ender/design';
import { Button, Card, Disc, Fact, KeyValue, Notice } from '../ui';
import { useWallet } from '../wallet';
import type { SiteRequest } from '../wallet';

export const requestTitle = (request: SiteRequest): string => (request.kind === 'connect' ? 'A site asks to connect' : 'A site asks you to sign');

/** The site as the browser gave it: its host, with the scheme when it is not https (a page on this computer). */
export const siteName = (origin: string): string => {
  const url = new URL(origin);
  return url.protocol === 'https:' ? url.host : `${url.protocol}//${url.host}`;
};

/**
 * The origin comes first: the browser gave it. The name is the site's own words. The wallet loads no
 * icon of a site: the request to the site's server would tell it when the user looks, and a copy of a
 * known site's logo is a tool of a fake site.
 */
export const SiteRequestBody = ({ request }: { request: SiteRequest }) => {
  const wallet = useWallet();
  return (
    <div className="request" data-request={request.kind}>
      <div className="request-site">
        <Disc icon="globe" size={34} />
        <span className="row-main">
          <span className="row-title" data-origin>
            {siteName(request.origin)}
          </span>
          <span className="row-meta">
            {request.kind === 'connect' ? 'wants to connect to your wallet' : request.typed ? 'wants your signature on typed data' : 'wants your signature on a message'}
          </span>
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
      ) : (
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
      )}
      <div className="trio">
        <Button variant="secondary" size="lg" onClick={() => wallet.sites.answer(request.id, false)}>
          Reject
        </Button>
        <Button size="lg" onClick={() => wallet.sites.answer(request.id, true)}>
          {request.kind === 'connect' ? 'Connect' : 'Sign'}
        </Button>
      </div>
    </div>
  );
};
