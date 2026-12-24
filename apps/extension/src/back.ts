/**
 * The browser's Back (Android's button or gesture, a desktop's button) goes one step back in the web
 * wallet, as the wallet's own back button does, and leaves the page only from the first screen.
 *
 * The history holds one entry for each step above the first screen, with its number and nothing else:
 * the address of the page never says what the user looks at. The wallet's own state decides the
 * steps. The history only follows it, so a Back that the wallet refuses (a wallet is being made) puts
 * the entry back. The extension has no Back of its own: nothing here runs there.
 */
import { useEffect, useRef } from 'react';

let steps = 0;
let goBack = (): void => {};
/** The wallet went back by itself, and the browser's answer is on its way: it is not a Back of the user. */
let moving = false;

const here = (): number => (history.state as { step?: number } | null)?.step ?? 0;

const follow = (): void => {
  if (moving) return;
  const at = here();
  for (let step = at + 1; step <= steps; step++) history.pushState({ step }, '');
  if (at > steps) {
    moving = true;
    history.go(steps - at);
  }
};

if (__WEB__)
  addEventListener('popstate', () => {
    const ours = moving;
    moving = false;
    if (!ours && here() < steps) {
      // A browser that does not close a dialog on Back by itself: the dialog is the top step.
      const dialog = [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].at(-1);
      if (dialog) dialog.dispatchEvent(new Event('cancel', { bubbles: true, cancelable: true }));
      else goBack();
    }
    // After the page shows its new state: what it refused, or where a jump over some steps ended.
    setTimeout(follow, 0);
  });

/** `count`: how many steps the page is above its first screen. `back`: one step back, or nothing when it cannot now. */
export const useBrowserBack = (count: number, back: () => void): void => {
  const newest = useRef(back);
  newest.current = back;
  useEffect(() => {
    if (!__WEB__) return;
    goBack = () => newest.current();
    steps = count;
    follow();
  }, [count]);
  useEffect(
    () => () => {
      if (!__WEB__) return;
      goBack = () => {};
      steps = 0;
      // The page that comes next can have steps of its own: only the end state counts.
      setTimeout(follow, 0);
    },
    [],
  );
};
