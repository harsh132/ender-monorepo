/**
 * The browser's Back (Android's button or gesture, a desktop's button) goes one step back in the web
 * wallet, as the wallet's own back button does, and leaves the page only from the first screen.
 *
 * The history holds one entry for each step above the first screen, an open sheet too, with its number and nothing else:
 * the address of the page never says what the user looks at. The wallet's own state decides the
 * steps. The history only follows it, so a Back that the wallet refuses (a wallet is being made) puts
 * the entry back. The extension has no Back of its own: nothing here runs there.
 */
import { useEffect, useRef } from 'react';

/** The steps of the page, without its sheets. */
let page = 0;
/** The sheets that are open. */
let sheets = 0;
let goBack = (): void => {};
/** The wallet went back by itself, and the browser's answer is on its way: it is not a Back of the user. */
let moving = false;

const here = (): number => (history.state as { step?: number } | null)?.step ?? 0;

const follow = (): void => {
  if (moving) return;
  const at = here();
  const steps = page + sheets;
  for (let step = at + 1; step <= steps; step++) history.pushState({ step }, '');
  if (at > steps) {
    moving = true;
    history.go(steps - at);
  }
};

/** After every change of one render: a sheet that closes as a screen opens is no step back. */
let timer: ReturnType<typeof setTimeout> | undefined;
const followSoon = (): void => {
  clearTimeout(timer);
  timer = setTimeout(follow, 0);
};

if (__WEB__)
  addEventListener('popstate', () => {
    const ours = moving;
    moving = false;
    if (!ours && here() < page + sheets) {
      // The top sheet, where the browser did not close it by itself (Chrome on Android does, and the history then follows).
      const dialog = [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].at(-1);
      if (dialog) dialog.dispatchEvent(new Event('cancel', { bubbles: true, cancelable: true }));
      else goBack();
    }
    // After the page shows its new state: what it refused, or where a jump over some steps ended.
    followSoon();
  });

/** `count`: how many steps the page is above its first screen. `back`: one step back, or nothing when it cannot now. */
export const useBrowserBack = (count: number, back: () => void): void => {
  const newest = useRef(back);
  newest.current = back;
  useEffect(() => {
    if (!__WEB__) return;
    goBack = () => newest.current();
    page = count;
    followSoon();
  }, [count]);
  useEffect(
    () => () => {
      if (!__WEB__) return;
      goBack = () => {};
      page = 0;
      followSoon();
    },
    [],
  );
};

/** An open sheet is a step above its screen: Back closes it, also above the first screen. */
export const useSheetStep = (open: boolean): void =>
  useEffect(() => {
    if (!__WEB__ || !open) return;
    sheets++;
    followSoon();
    return () => {
      sheets--;
      followSoon();
    };
  }, [open]);
