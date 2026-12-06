/** The addresses of the wallet, each as a code to scan and as text to copy: the private one, and each public one. */
import { useState } from 'react';
import { short } from '@ender/design';
import { useStore } from '@ender/react';

import { Qr, Row, Sheet } from '../ui';
import { PRIVATE, useWallet } from '../wallet';
import { listedAddresses, publicAddresses } from '../wallet/addresses';
import { Pick, SourcePicture, chosenMark } from './form';
import { CopyButton, Screen } from './parts';

/** `address`: the public address that shows first. Without it: the private address. */
export const Receive = ({ address: first }: { address?: string }) => {
  const wallet = useWallet();
  const { accounts, privateAddress } = useStore(wallet.accounts);
  const { sites } = useStore(wallet.sites);
  const { holdings } = useStore(wallet.portfolio);
  // `PRIVATE`, or one public address.
  const [chosen, setChosen] = useState(first ?? PRIVATE);
  const [choosing, setChoosing] = useState(false);

  const addresses = listedAddresses(accounts, sites, holdings);
  // The address stays the choice when the list has it no more: its last funds went while this screen was open.
  const entry = publicAddresses(accounts, sites).find((a) => a.address === chosen);
  const address = entry?.address ?? privateAddress;
  const choose = (next: string): void => {
    setChosen(next);
    setChoosing(false);
  };

  return (
    <>
      <Screen
        name="receive"
        title="Receive"
        footer={
          // A new button for another address: "Copied" is about the address that was copied.
          <CopyButton key={address} text={address} size="lg" block disabled={!address}>
            Copy the address
          </CopyButton>
        }
      >
        <h2 className="send-label">Into</h2>
        <div className="send-card">
          <Pick
            name="address"
            picture={<SourcePicture owner={entry ? entry.address : PRIVATE} />}
            title={entry ? entry.label : 'Private balance'}
            meta={entry ? <span className="mono">{short(entry.address)}</span> : undefined}
            onClick={() => setChoosing(true)}
          />
        </div>
        <div className="body" style={{ justifyItems: 'center', paddingTop: 18 }}>
          {address ? (
            <>
              <Qr text={address} size={208} label={entry ? `A code of the address of ${entry.label}` : 'A code of your private address'} />
              <code className="address" data-address={entry ? 'public' : 'private'}>
                {address}
              </code>
            </>
          ) : (
            // The private address comes from RAILGUN's engine, which starts after the unlock.
            <div className="ghost qr-wait" data-address="coming">
              <i />
              Your private address comes when the private balance opens.
            </div>
          )}
          <p className="caption center" style={{ maxWidth: 300 }}>
            {/* "Into" names where it goes: the line says only what is not plain from that. */}
            {!entry
              ? 'The sender needs a wallet that knows RAILGUN addresses.'
              : entry.site
                ? `Public. Only ${entry.label} uses this address.`
                : entry.account?.autoShield
                  ? 'Public when it arrives. Then the wallet makes it private.'
                  : 'Public until you make it private.'}
          </p>
        </div>
      </Screen>
      <Sheet title="Receive into" open={choosing} onClose={() => setChoosing(false)}>
        <div data-sheet="receive-into">
          <Row leading={<SourcePicture owner={PRIVATE} size={40} />} title="Private balance" end={entry ? undefined : chosenMark} onClick={() => choose(PRIVATE)} />
          {addresses.map((a) => (
            <Row
              key={a.address}
              leading={<SourcePicture owner={a.address} size={40} />}
              title={a.label}
              meta={<span className="mono">{short(a.address)}</span>}
              end={a.address === entry?.address ? chosenMark : undefined}
              onClick={() => choose(a.address)}
            />
          ))}
        </div>
      </Sheet>
    </>
  );
};
