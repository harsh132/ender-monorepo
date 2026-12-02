/** The public addresses of the wallet, as a list shows them: each account, and the address of each site. */
import type { Account } from '@ender/sdk';

import type { Site } from './index';

export type PublicAddress = {
  address: string;
  /** The account's name, or the site's host. */
  label: string;
  /** For an address of the address book. */
  account?: Account;
  /** For the address that a site has. */
  site?: Site;
};

/** Every one of them: also an archived account, and a site that is not connected now. */
export const publicAddresses = (accounts: Account[], sites: Site[]): PublicAddress[] => [
  ...accounts.map((account) => ({ address: account.address, label: account.label, account })),
  ...sites.map((site) => ({ address: site.address, label: new URL(site.origin).host, site })),
];
