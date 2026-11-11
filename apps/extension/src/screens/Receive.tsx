import { useEffect, useState } from 'react';
import { useStore } from '@ender/react';

import { Button, Qr, Segmented } from '../ui';
import { useWallet } from '../wallet';
import type { Side } from '../wallet';
import { SIDE_OPTIONS, Screen } from './parts';

/** The wallet's two addresses, each as a code to scan and as text to copy. */
export const Receive = () => {
  const wallet = useWallet();
  const { accounts, active, privateAddress } = useStore(wallet.accounts);
  const [side, setSide] = useState<Side>('private');
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);

  const account = accounts.find((a) => a.index === active) ?? accounts[0];
  const address = side === 'private' ? privateAddress : (account?.address ?? '');
  const copy = (): void => void navigator.clipboard.writeText(address).then(() => setCopied(true));

  return (
    <Screen
      name="receive"
      title="Receive"
      footer={
        <Button size="lg" block icon={copied ? 'check' : 'copy'} onClick={copy}>
          {copied ? 'Copied' : 'Copy the address'}
        </Button>
      }
    >
      <div className="body" style={{ justifyItems: 'center' }}>
        <div style={{ justifySelf: 'stretch' }}>
          <Segmented
            label="Address"
            options={SIDE_OPTIONS}
            value={side}
            onChange={(next) => {
              setSide(next);
              setCopied(false);
            }}
          />
        </div>
        <Qr text={address} size={208} label={`A code of your ${side} address`} />
        <code className="address" data-address={side}>
          {address}
        </code>
        <p className="caption center" style={{ maxWidth: 300 }}>
          {side === 'private'
            ? 'What comes to this address goes into your private balance. The sender needs a wallet that knows RAILGUN addresses.'
            : `What comes to this address is public until you make it private. This is ${account?.label ?? 'your public address'}.`}
        </p>
      </div>
    </Screen>
  );
};
