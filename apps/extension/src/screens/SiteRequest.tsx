/** What a site asks for, and the user's answer: in a sheet over the side panel, or in the request's own window. */
import { short } from '@ender/design';
import { Button, Card, Disc, Fact, KeyValue, Notice } from '../ui';
import { useWallet } from '../wallet';
import type { SiteRequest } from '../wallet';

export const requestTitle = (request: SiteRequest): string => (request.kind === 'connect' ? 'A site asks to connect' : 'A site asks you to sign');

export const SiteRequestBody = ({ request }: { request: SiteRequest }) => {
  const wallet = useWallet();
  const host = new URL(request.origin).host;
  return (
    <div className="request" data-request={request.kind}>
      <div className="request-site">
        <Disc icon="globe" size={34} />
        <span className="row-main">
          <span className="row-title">{host}</span>
          <span className="row-meta">{request.kind === 'connect' ? 'wants to connect to your wallet' : 'wants your signature on a message'}</span>
        </span>
      </div>
      {request.kind === 'connect' ? (
        <Card>
          <KeyValue label="Address for this site">
            <span className="mono">{short(request.address)}</span>
          </KeyValue>
          <Fact label="The site sees">This address, and what it holds.</Fact>
          <Fact label="It cannot see">Your private balance and your other addresses.</Fact>
        </Card>
      ) : (
        <>
          <Card>
            <KeyValue label="Signs as">
              <span className="mono">{short(request.address)}</span>
            </KeyValue>
          </Card>
          <pre className="message" tabIndex={0} aria-label="The message to sign">
            {request.message}
          </pre>
          <Notice>Sign only a message that you understand. A signature can give a site rights over this address.</Notice>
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
