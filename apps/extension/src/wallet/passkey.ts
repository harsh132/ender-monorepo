/**
 * Quick unlock's passkey prompts. They run here, in a page that the user sees, when the core asks
 * from inside a vault operation (after the password check, for a new passkey); the core gets only
 * the PRF output. No server checks these passkeys: the challenge is random only because the API
 * needs one. What counts is that the authenticator gives the PRF output only after the user's touch
 * or PIN (`userVerification: 'required'`).
 */
import type { PasskeyAsk, PasskeyResult } from '../core/offscreen';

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
 * Runs the prompt that the core asks for. Null: the user closed it. NotAllowedError is a cancel or a
 * timeout; WebAuthn gives the same error for a passkey that is gone, on purpose, so that a page
 * cannot probe for passkeys. Another prompt error goes to the core by its name only.
 */
export const answerPasskey = async (q: PasskeyAsk): Promise<PasskeyResult> => {
  try {
    return q.ask === 'create' ? await newPasskey() : { id: q.id, key: await passkeyKey(q.id) };
  } catch (e) {
    if (e instanceof DOMException && e.name === 'NotAllowedError') return null;
    throw e instanceof DOMException ? new Error(e.name) : e;
  }
};
