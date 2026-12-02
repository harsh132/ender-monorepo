/** The details of one activity. Home has the list. */
import { addressKind, amount, chainShowsMove, chainShowsSend, chainShowsSwap, short, usd } from '@ender/design';
import { useStore } from '@ender/react';

import { Amount, Card, Fact, KeyValue } from '../ui';
import { useWallet } from '../wallet';
import type { Activity as Item } from '../wallet';
import { describe } from './rows';
import { CopyButton, Screen } from './parts';

const KIND: Record<Item['kind'], string> = { send: 'Sent', receive: 'Received', swap: 'Swap', shield: 'Made private', unshield: 'Made public' };

export const ActivityDetail = ({ id }: { id: string }) => {
  const wallet = useWallet();
  const item = useStore(wallet.activity).find((a) => a.id === id);
  const { networks } = useStore(wallet.networks);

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
        <CopyButton text={item.hash} variant="secondary" size="lg" block>
          Copy the transaction hash
        </CopyButton>
      }
    >
      <div className="body">
        <div className="center" style={{ padding: '14px 0 4px' }}>
          <Amount className="balance">{`${d.incoming ? '+' : item.kind === 'send' ? '−' : ''}${usd(item.usd)}`}</Amount>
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
          <KeyValue label="Network">{networks.find((n) => n.key === item.network)?.name ?? item.network}</KeyValue>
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
