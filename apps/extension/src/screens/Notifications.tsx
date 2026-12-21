/**
 * The notifications: what the wallet does by itself, and what of it failed. A button in the top bar,
 * and its sheet. Now: the reads of the private balance. The list is the present state, with no history.
 */
import { useStore } from '@ender/react';

import { Icon, Meter, Sheet, useFail } from '../ui';
import { NetworkIcon } from '../ui/NetworkIcon';
import { useWallet } from '../wallet';
import type { Scan } from '../wallet';

/** The reads that are not over, the failed ones first. */
const notesOf = (scans: Scan[]): Scan[] => [...scans.filter((s) => s.status === 'failed'), ...scans.filter((s) => s.status === 'scanning' || s.status === 'waiting')];

/** How far the reads are, from 0 to 1. Each network counts the same. */
const readOf = (scans: Scan[]): number => scans.reduce((sum, s) => sum + (s.status === 'scanning' ? s.progress : s.status === 'waiting' ? 0 : 1), 0) / (scans.length || 1);

/**
 * In the top bar, and only while the list has something. A read that runs is silent: a ring that
 * fills. A read that failed is a dot.
 */
export const NotificationsButton = ({ onOpen }: { onOpen: () => void }) => {
  const { scans } = useStore(useWallet().portfolio);
  const notes = notesOf(scans);
  if (!notes.length) return null;
  const failed = notes.some((s) => s.status === 'failed');
  const reading = notes.some((s) => s.status !== 'failed');
  const label = failed ? 'Notifications: a read of the private balance failed' : 'Notifications: updating private balances';
  const read = Math.round(readOf(scans) * 100);
  return (
    <button type="button" className="icon-btn bell" data-notes={failed ? 'failed' : 'reading'} aria-label={label} title={label} onClick={onOpen}>
      <Icon name="bell" />
      {reading && (
        <svg className="bell-ring" viewBox="0 0 36 36" aria-hidden="true">
          <circle cx="18" cy="18" r="16" />
          <circle cx="18" cy="18" r="16" pathLength="100" strokeDasharray={`${read} 100`} />
        </svg>
      )}
      {failed && <i className="bell-dot" />}
    </button>
  );
};

export const NotificationsSheet = ({ open, onClose }: { open: boolean; onClose: () => void }) => {
  const wallet = useWallet();
  const fail = useFail();
  const { scans } = useStore(wallet.portfolio);
  const { networks } = useStore(wallet.networks);
  const network = (key: string) => networks.find((n) => n.key === key);
  const notes = notesOf(scans);
  // A failure of the wallet itself is the same on each network: one line, and no retry repairs it.
  const own = [...new Set(notes.filter((s) => s.status === 'failed' && !s.retry).map((s) => s.error))];
  return (
    <Sheet title="Notifications" open={open} onClose={onClose}>
      <ul className="notes" data-sheet="notifications">
        {own.map((error) => (
          <li key={error} className="note bad" data-note="failed" role="alert">
            <span className="note-main">
              <span className="note-title">Private balance</span>
              <span className="note-text">The private balance did not load. {error} Saved balances may be out of date.</span>
            </span>
          </li>
        ))}
        {notes
          .filter((s) => s.status !== 'failed' || s.retry)
          .map((s) => {
            const chain = network(s.network);
            const name = chain?.shortName ?? s.network;
            return (
              <li key={s.network} className={s.status === 'failed' ? 'note bad' : 'note'} data-note={s.status} role={s.status === 'failed' ? 'alert' : undefined}>
                {chain && <NetworkIcon network={chain} size={20} />}
                <span className="note-main">
                  <span className="note-title">{name}</span>
                  {s.status === 'failed' ? (
                    <span className="note-text">The private balance did not load. {s.error} The wallet tries again. Saved balances may be out of date.</span>
                  ) : s.status === 'scanning' ? (
                    <>
                      <span className="note-text">Reading the private balance · {Math.round(s.progress * 100)}%</span>
                      <Meter value={s.progress} label={`The read of the private balance on ${name}`} />
                    </>
                  ) : (
                    <span className="note-text">Updating private balance…</span>
                  )}
                </span>
                {s.status === 'failed' && (
                  <button type="button" className="link" onClick={() => void wallet.portfolio.refresh().catch(fail)}>
                    Try now
                  </button>
                )}
              </li>
            );
          })}
        {/* The last read ended while the sheet was open. */}
        {!notes.length && (
          <li className="note">
            <span className="note-text">Nothing to show: each private balance is read.</span>
          </li>
        )}
      </ul>
    </Sheet>
  );
};
