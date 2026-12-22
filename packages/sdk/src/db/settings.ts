import type { Sql } from '../ports';

/** Named settings keys, so that a typo is a compile error, not a lost value. */
export const SETTING = {
  activeNetwork: 'settings.activeNetwork',
  /** Comma-separated keys of pre-added networks removed from this wallet. */
  removedNetworks: 'settings.removedNetworks',
  /** '1' or '0'. */
  showTestnets: 'settings.showTestnets',
  autoEns: 'settings.autoEns',
  /** `nox`, `nym` or `direct` (`createTransport`). */
  rpcMode: 'settings.rpcMode',
  walletName: 'wallet.name',
} as const;

export type SettingKey = (typeof SETTING)[keyof typeof SETTING];

/** Preferences, in the app database. A failure throws: the service that asks decides the default. */
export const readSetting = async (db: Sql, key: SettingKey): Promise<string | null> =>
  (await db.all<{ value: string }>('SELECT value FROM settings WHERE key = ?', [key]))[0]?.value ?? null;

export const writeSetting = (db: Sql, key: SettingKey, value: string): Promise<void> =>
  db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', [key, value]);

export const deleteSetting = (db: Sql, key: SettingKey): Promise<void> => db.run('DELETE FROM settings WHERE key = ?', [key]);
