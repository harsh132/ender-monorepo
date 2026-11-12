import draw from '@urbit/sigil-js/core';

/**
 * A sigil: the avatar of an address or a name. Four symbols in a 2 × 2 arrangement, chosen by a
 * hash of the seed, so that one address always has one face.
 *
 * A sigil is decoration, not a check. Its 32 bits are few enough to find a second address with
 * the same face, and the simple symbols of a small sigil give 16,900 faces only. The address text
 * stays where the user confirms a receiver.
 *
 * The symbols are those of Urbit (`@urbit/sigil-js`), which draws a name of four syllables. The
 * apps do not see that: they give a seed and get a picture. Another symbol set can go behind
 * `sigilSvg` and change no app.
 *
 * The library reads `process.env.NODE_ENV`. The app's bundler must give it a value: esbuild does
 * for the extension (`build.mjs`), and Metro does for React Native.
 */

/**
 * The 256 first and the 256 second syllables of an Urbit name, three letters each, in the order of
 * `urbit-ob`. sigil-js has a symbol for each one, and refuses all other syllables.
 */
const FIRST =
  'dozmarbinwansamlitsighidfidlissogdirwacsabwissibrigsoldopmodfoglidhopdardorlorhodfolrintogsilmirholpaslacrovlivdalsatlibtabhanticpidtorbolfosdotlosdilforpilramtirwintadbicdifrocwidbisdasmidloprilnardapmolsanlocnovsitnidtipsicropwitnatpanminritpodmottamtolsavposnapnopsomfinfonbanmorworsipronnorbotwicsocwatdolmagpicdavbidbaltimtasmalligsivtagpadsaldivdactansidfabtarmonranniswolmispallasdismaprabtobrollatlonnodnavfignomnibpagsopralbilhaddocridmocpacravripfaltodtiltinhapmicfanpattaclabmogsimsonpinlomrictapfirhasbosbatpochactidhavsaplindibhosdabbitbarracparloddosbortochilmactomdigfilfasmithobharmighinradmashalraglagfadtopmophabnilnosmilfopfamdatnoldinhatnacrisfotribhocnimlarfitwalrapsarnalmoslandondanladdovrivbacpollaptalpitnambonrostonfodponsovnocsorlavmatmipfip';
const SECOND =
  'zodnecbudwessevpersutletfulpensytdurwepserwylsunrypsyxdyrnuphebpeglupdepdysputlughecryttyvsydnexlunmeplutseppesdelsulpedtemledtulmetwenbynhexfebpyldulhetmevruttylwydtepbesdexsefwycburderneppurrysrebdennutsubpetrulsynregtydsupsemwynrecmegnetsecmulnymtevwebsummutnyxrextebfushepbenmuswyxsymselrucdecwexsyrwetdylmynmesdetbetbeltuxtugmyrpelsyptermebsetdutdegtexsurfeltudnuxruxrenwytnubmedlytdusnebrumtynseglyxpunresredfunrevrefmectedrusbexlebduxrynnumpyxrygryxfeptyrtustyclegnemfermertenlusnussyltecmexpubrymtucfyllepdebbermughuttunbylsudpemdevlurdefbusbeprunmelpexdytbyttyplevmylwedducfurfexnulluclennerlexrupnedlecrydlydfenwelnydhusrelrudneshesfetdesretdunlernyrsebhulrylludremlysfynwerrycsugnysnyllyndyndemluxfedsedbecmunlyrtesmudnytbyrsenwegfyrmurtelreptegpecnelnevfes';

/**
 * FNV-1a (32 bits), then the last step of MurmurHash3. Not for security: it only spreads the seeds
 * over the symbols. FNV-1a alone moves few bits for a change in the last characters, so two
 * addresses that differ at the end got faces that were partly the same.
 */
const hash = (text: string): number => {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
};

const syllable = (list: string, byte: number): string => list.slice(byte * 3, byte * 3 + 3);

export type SigilOptions = {
  /** The side of the picture, in pixels. */
  size?: number;
  /** The colour of the symbols. It goes into the SVG text as it is, and so does `background`: give colours from the code only. */
  foreground?: string;
  /** The colour behind the symbols. The lines that divide a symbol have this colour too. */
  background?: string;
};

/**
 * The seed's picture: a square SVG, as text, with the four symbols edge to edge. The app gives the
 * space around it and the shape that holds it. Case does not count: a checksummed address and its
 * lower-case form give the same sigil.
 */
export const sigilSvg = (seed: string, { size = 28, foreground = '#fff', background = '#000' }: SigilOptions = {}): string => {
  const h = hash(seed.toLowerCase());
  const point = syllable(FIRST, h >>> 24) + syllable(SECOND, (h >>> 16) & 255) + syllable(FIRST, (h >>> 8) & 255) + syllable(SECOND, h & 255);
  // The library's own rule: the fine lines of the full symbols do not show below 48 pixels.
  const svg = draw({ point, size, foreground, background, detail: size < 48 ? 'none' : 'default', space: 'none' });
  // The library writes for the DOM of a page. React Native has no `style` text, and reads `viewBox` in this case only.
  return svg
    .trim()
    .replace(/\sstyle="[^"]*"/, '')
    .replace(/\sviewbox=/, ' viewBox=');
};
