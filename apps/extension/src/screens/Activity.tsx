import { useEffect, useState } from 'react';
import { useStore } from '@ender/react';

import { addressKind, amount, short, usd } from '../format';
import { useNav } from '../nav';
import { chainShowsMove, chainShowsSend, chainShowsSwap } from '../privacy';
import { Amount, Button, Card, Eye, Fact, KeyValue, Segmented } from '../ui';
import { useWallet } from '../wallet';
import type { Activity as Item } from '../wallet';
import { ActivityRow, describe } from './rows';
import { Screen } from './parts';

const FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'private', label: 'Private' },
  { value: 'public', label: 'Public' },
] as const;

export const Activity = () => {
  const wallet = useWallet();
  const nav = useNav();
  const all = useStore(wallet.activity);
  const [filter, setFilter] = useState<(typeof FILTERS)[number]['value']>('all');
  // A move between the two balances belongs to both.
  const shown = all.filter((a) => filter === 'all' || a.kind === 'shield' || a.kind === 'unshield' || a.side === filter);

  return (
    <Screen name="activity" title="Activity">
      <div className="body" style={{ paddingBottom: 6 }}>
        <Segmented label="Show" options={FILTERS} value={filter} onChange={setFilter} />
      </div>
      {shown.map((a) => (
        <ActivityRow key={a.id} activity={a} onClick={() => nav.go({ name: 'activity-detail', id: a.id })} />
      ))}
      {shown.length === 0 && (
        <div className="empty">
          <div className="hero" style={{ paddingTop: 36, paddingBottom: 22, justifySelf: 'stretch' }}>
            <div className="dots" />
            <Eye size={64} />
          </div>
          <h2>{all.length ? 'Nothing here' : 'No activity yet'}</h2>
          <p>{all.length ? 'No activity matches this choice.' : 'What you send, receive and swap shows here.'}</p>
          {!all.length && (
            <Button icon="receive" style={{ marginTop: 16 }} onClick={() => nav.go({ name: 'receive' })}>
              Receive
            </Button>
          )}
        </div>
      )}
    </Screen>
  );
};

const KIND: Record<Item['kind'], string> = { send: 'Sent', receive: 'Received', swap: 'Swap', shield: 'Made private', unshield: 'Made public' };

export const ActivityDetail = ({ id }: { id: string }) => {
  const wallet = useWallet();
  const item = useStore(wallet.activity).find((a) => a.id === id);
  const network = useStore(wallet.networks).active;
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);

  if (!item) {
    return (
      <Screen name="activity-detail" title="Activity">
        <div className="empty" style={{ paddingTop: 48 }}>
          <h2>This activity is not in the wallet</h2>
        </div>
      </Screen>
    );
  }
  const d = describe(item);
  // What the review said before the transaction. A payment whose receiver the wallet no longer knows has no such line.
  const to = item.counterparty ? addressKind(item.counterparty) : null;
  const shows =
    item.kind === 'swap' ? chainShowsSwap(item.side) : item.kind === 'shield' ? chainShowsMove('private') : item.kind === 'unshield' ? chainShowsMove('public') : item.kind === 'send' && to ? chainShowsSend(item.side, to) : null;
  return (
    <Screen
      name="activity-detail"
      title={KIND[item.kind]}
      footer={
        <Button variant="secondary" size="lg" block icon={copied ? 'check' : 'copy'} onClick={() => void navigator.clipboard.writeText(item.hash).then(() => setCopied(true))}>
          {copied ? 'Copied' : 'Copy the transaction hash'}
        </Button>
      }
    >
      <div className="body">
        <div className="center" style={{ padding: '14px 0 4px' }}>
          <Amount className="balance">{`${d.incoming ? '+' : ''}${usd(item.usd)}`}</Amount>
          <div className="caption" style={{ marginTop: 4 }}>
            {new Date(item.at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}
          </div>
        </div>
        <Card>
          <KeyValue label="Status">Confirmed</KeyValue>
          <KeyValue label="Balance">{item.kind === 'shield' ? 'Public to private' : item.kind === 'unshield' ? 'Private to public' : item.side === 'private' ? 'Private' : 'Public'}</KeyValue>
          {item.counterparty && (
            <KeyValue label={item.kind === 'receive' ? 'From' : 'To'}>
              <span className="mono">{short(item.counterparty)}</span>
            </KeyValue>
          )}
          <KeyValue label={item.kind === 'swap' ? 'Paid' : 'Amount'}>
            {amount(item.amount, 6)} {item.token}
          </KeyValue>
          {item.toToken && item.toAmount !== undefined && (
            <KeyValue label="Got">
              {amount(item.toAmount, 6)} {item.toToken}
            </KeyValue>
          )}
          <KeyValue label="Network">{network.name}</KeyValue>
          <KeyValue label="Transaction">
            <span className="mono">{short(item.hash)}</span>
          </KeyValue>
        </Card>
        {shows && (
          <Card>
            <Fact label="The chain shows">{shows}</Fact>
          </Card>
        )}
      </div>
    </Screen>
  );
};
