/**
 * The passkey prompts: quick unlock's, and those of a wallet that a passkey alone makes and opens. They run here, in a page that the user sees, when the core asks
 * from inside a vault operation (after the password check, for a new passkey); the core gets only
 * the PRF output. No server checks these passkeys: the challenge is random only because the API
 * needs one. What counts is that the authenticator gives the PRF output only after the user's touch
 * or PIN (`userVerification: 'required'`).
 */
import type { PasskeyAsk, PasskeyResult, WalletKeyResult } from '../core/offscreen';

const SALT = new TextEncoder().encode('ender-quick-unlock-v1');
const b64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
const unb64 = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));

const prfOf = (cred: Credential | null): string => {
  const first = (cred as PublicKeyCredential | null)?.getClientExtensionResults().prf?.results?.first;
  if (!first) throw new Error('This passkey cannot unlock the wallet: it has no PRF support.');
  return b64(new Uint8Array(first as ArrayBuffer));
};

/** The passkey's key. Only the passkey that sealed the password can open it. */
const passkeyKey = async (id: string): Promise<string> =>
  prfOf(
    await navigator.credentials.get({
      publicKey: {
        challenge: random(32),
        // A prompt holds the vault busy: it must end.
        timeout: 120_000,
        allowCredentials: [{ type: 'public-key', id: unb64(id) }],
        userVerification: 'required',
        extensions: { prf: { eval: { first: SALT } } },
      },
    }),
  );

/** A new passkey for this extension, and its key. Some authenticators give the key only at a sign-in: then it asks a second time. */
const newPasskey = async (): Promise<{ id: string; key: string }> => {
  const cred = (await navigator.credentials.create({
    publicKey: {
      rp: { name: 'Ender Wallet' },
      user: { id: random(16), name: 'Ender Wallet', displayName: 'Ender Wallet' },
      challenge: random(32),
      // A prompt holds the vault busy: it must end.
      timeout: 120_000,
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
      extensions: { prf: { eval: { first: SALT } } },
    },
  })) as PublicKeyCredential;
  const id = b64(new Uint8Array(cred.rawId));
  return { id, key: cred.getClientExtensionResults().prf?.results?.first ? prfOf(cred) : await passkeyKey(id) };
};

/**
 * A wallet's passkey. Its PRF output for this salt is the wallet (the SDK's `passkeyKeys`), on each
 * device that the passkey syncs to. CAUTION: a change of the salt, or of the site that the passkey is
 * for (`app.ender.money`, or the extension's ID), loses each wallet that has no written phrase. Both
 * prompts leave the site out: the browser then takes the exact host, so no other page of
 * `ender.money` can ask for the wallet.
 */
const WALLET_SALT = new TextEncoder().encode('ender-wallet-v1');
/** The start of a wallet passkey's user handle, with the format's version. Quick unlock's handles are random: their passkeys show in the same list and hold no wallet. */
const WALLET_MARK = [...new TextEncoder().encode('ender'), 1];

/** The mark, the time in seconds (a later build can start the private scan there), and random bytes, so that no new passkey replaces an old one. */
const walletHandle = (): Uint8Array<ArrayBuffer> => {
  const handle = random(16);
  handle.set(WALLET_MARK);
  new DataView(handle.buffer).setUint32(WALLET_MARK.length, Math.floor(Date.now() / 1000));
  return handle;
};
const holdsWallet = (handle: ArrayBuffer | null): boolean => {
  const bytes = new Uint8Array(handle ?? new ArrayBuffer(0));
  return WALLET_MARK.every((b, i) => bytes[i] === b);
};

/**
 * A passkey that was just made and whose provider says that it has no PRF: it can never hold a wallet, so
 * the password manager can hide it. Never after a cancel or a missing answer: that passkey can hold a
 * wallet, here later or on another device that it syncs to.
 */
const forget = async (credentialId: string): Promise<void> => {
  const signal = (PublicKeyCredential as { signalUnknownCredential?: (o: { rpId: string; credentialId: string }) => Promise<void> }).signalUnknownCredential;
  const url = credentialId.replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  await signal?.call(PublicKeyCredential, { rpId: location.hostname, credentialId: url }).catch(() => {});
};

/** "Backup state" in the authenticator's data: the passkey is in the user's account with its provider. */
const isSynced = (data: ArrayBuffer): boolean => (new Uint8Array(data)[32]! & 0x10) !== 0;

/** The ID as the prompt wants it, or null when the stored one is damaged: then the prompt offers every passkey. */
const idOf = (id: string | null): Uint8Array<ArrayBuffer> | null => {
  try {
    return id ? unb64(id) : null;
  } catch {
    return null;
  }
};

const getWallet = async (stored: string | null): Promise<WalletKeyResult> => {
  const id = idOf(stored);
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: random(32),
      timeout: 120_000,
      allowCredentials: id === null ? [] : [{ type: 'public-key', id }],
      userVerification: 'required',
      extensions: { prf: { eval: { first: WALLET_SALT } } },
    },
  })) as PublicKeyCredential;
  const answer = cred.response as AuthenticatorAssertionResponse;
  if (id === null && !holdsWallet(answer.userHandle)) return 'not-a-wallet';
  if (!cred.getClientExtensionResults().prf?.results?.first) return 'no-secret';
  return { id: b64(new Uint8Array(cred.rawId)), key: prfOf(cred), synced: isSynced(answer.authenticatorData) };
};

const createWallet = async (): Promise<WalletKeyResult> => {
  // The list of a password manager shows this name: it says which Ender, and which wallet of two, also of
  // two from the same minute (a setup that was started again).
  const name = `Ender ${__WEB__ ? 'web' : 'extension'} wallet, ${new Date().toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
  const cred = (await navigator.credentials.create({
    publicKey: {
      rp: { name: 'Ender Wallet' },
      user: { id: walletHandle(), name, displayName: name },
      challenge: random(32),
      timeout: 120_000,
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      // A new device finds the wallet with no ID: the passkey must be in the authenticator's own list.
      authenticatorSelection: { userVerification: 'required', residentKey: 'required' },
      extensions: { prf: { eval: { first: WALLET_SALT } } },
    },
  })) as PublicKeyCredential;
  const id = b64(new Uint8Array(cred.rawId));
  const prf = cred.getClientExtensionResults().prf;
  if (prf?.results?.first) return { id, key: prfOf(cred), synced: isSynced((cred.response as AuthenticatorAttestationResponse).getAuthenticatorData()) };
  if (prf?.enabled === false) {
    await forget(id);
    return 'no-secret';
  }
  // Some authenticators give the key only at a sign-in: a second prompt.
  return getWallet(id);
};

/** False when this browser says that no passkey can hold a wallet here. Not sure before a passkey is made: the provider decides. */
export const canHoldWallet = async (): Promise<boolean> => {
  if (typeof PublicKeyCredential === 'undefined') return false;
  const ask = (PublicKeyCredential as { getClientCapabilities?: () => Promise<Record<string, boolean>> }).getClientCapabilities;
  const known = await ask?.call(PublicKeyCredential).catch(() => undefined);
  return known?.['extension:prf'] !== false;
};

/**
 * Runs the prompt that the core asks for. Null: the user closed it. NotAllowedError is a cancel or a
 * timeout; WebAuthn gives the same error for a passkey that is gone, on purpose, so that a page
 * cannot probe for passkeys. Another prompt error goes to the core by its name only.
 */
export const answerPasskey = async (q: PasskeyAsk): Promise<PasskeyResult | WalletKeyResult> => {
  try {
    if (q.ask === 'create-wallet') return await createWallet();
    if (q.ask === 'get-wallet') return await getWallet(q.id);
    return q.ask === 'create' ? await newPasskey() : { id: q.id, key: await passkeyKey(q.id) };
  } catch (e) {
    if (e instanceof DOMException && e.name === 'NotAllowedError') return null;
    throw e instanceof DOMException ? new Error(e.name) : e;
  }
};
