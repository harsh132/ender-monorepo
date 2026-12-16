/** The lock button, and the question before a lock that interrupts a transaction. */
import { useStore } from '@ender/react';

import { Button, Icon, Sheet } from '../ui';
import { useWallet } from '../wallet';

export const LockButton = ({ onLock }: { onLock: () => void }) => {
  const { waits } = useStore(useWallet().locker);
  const label = waits ? 'The wallet locks when the transaction ends' : 'Lock the wallet';
  return (
    <button type="button" className="icon-btn bell" data-lock={waits ? 'waits' : undefined} aria-label={label} title={label} onClick={onLock}>
      <Icon name="lock" />
      {waits && <i className="bell-dot is-calm" />}
    </button>
  );
};

/** It closes with no change: the wallet stays open. */
export const LockSheet = ({ open, onClose }: { open: boolean; onClose: () => void }) => {
  const wallet = useWallet();
  const { running, waits } = useStore(wallet.locker);
  const act = (run: () => void) => () => {
    onClose();
    run();
  };
  return (
    <Sheet title={waits ? 'The wallet locks soon' : 'Lock the wallet?'} open={open} onClose={onClose}>
      <div className="sheet-pad" data-sheet="lock" data-running={running ?? 'none'}>
        <p className="lock-text" role="status">
          {running === 'proving'
            ? 'Your transaction is not sent yet. If you lock now, it stops.'
            : running === 'sending'
              ? 'Your transaction is on its way. If you lock now, it can still go through. After the next unlock, the activity shows the result.'
              : 'No transaction runs now.'}
        </p>
        {running && waits && <p className="lock-text">The wallet locks when the transaction ends.</p>}
        {running && (
          <Button block onClick={act(waits ? wallet.locker.keepOpen : wallet.locker.whenDone)}>
            {waits ? 'Keep it open' : 'Lock when it ends'}
          </Button>
        )}
        <Button variant={running ? 'secondary' : 'primary'} block onClick={act(wallet.vault.lock)}>
          Lock now
        </Button>
      </div>
    </Sheet>
  );
};
