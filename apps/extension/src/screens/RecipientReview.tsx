import { useCallback, useEffect, useRef, useState } from 'react';
import { short } from '@ender/design';

import { useWallet } from '../wallet';
import { NewTag } from './form';

type Props = {
  address: string;
  network: string;
  name?: string;
  owner?: string;
  /** Undefined for NFT reviews, which always show the whole address. */
  fresh?: boolean;
};

/** The preview owns the destination. A primary name can only annotate it. */
export function RecipientReview({ address, network, name, owner, fresh }: Props) {
  const { transfers, rpc } = useWallet();
  const eligible = !name && !owner && address.startsWith('0x');
  const [expanded, setExpanded] = useState(false);
  const [result, setResult] = useState<'idle' | 'loading' | 'error' | 'empty' | { name: string }>('idle');
  const lookup = useCallback(() => {
    setResult('loading');
    transfers.reverse(address, network).then(
      (primary) => setResult(primary ? { name: primary } : 'empty'),
      () => setResult('error'),
    );
  }, [address, network, transfers]);
  // Each review is keyed by its preview ID. Check the preference once, never while typing.
  const started = useRef(false);
  useEffect(() => {
    if (started.current || !eligible || !rpc.getState().autoEns) return;
    started.current = true;
    lookup();
  }, [eligible, lookup, rpc]);
  const compact = fresh === false && !name;
  const label = name ?? owner ?? (typeof result === 'object' ? result.name : null);
  return (
    <div className="recipient-review">
      <div>
        <span>To</span>
        {label && <bdi>{label}</bdi>}
        {fresh && <NewTag />}
        {compact && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Shorten address' : 'Show full address'}
        </button>}
      </div>
      <bdi dir="ltr" className="mono">{compact && !expanded ? short(address) : address}</bdi>
      {eligible && (
        <div>
          <button type="button" aria-disabled={result === 'loading'} onClick={() => { if (result !== 'loading') lookup(); }}>
            {result === 'idle' ? 'Look up ENS via Ethereum RPC' : result === 'error' ? 'Retry ENS lookup' : 'Check ENS again'}
          </button>
          <span role="status">
            {result === 'loading' && 'Checking ENS…'}
            {result === 'empty' && 'No matching ENS name on this network'}
            {result === 'error' && 'ENS unavailable'}
            {typeof result === 'object' && 'ENS matches this address'}
          </span>
        </div>
      )}
    </div>
  );
}
