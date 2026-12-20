import { setTheme } from '../theme';
import { WebEndy } from './WebEndy';

export const ValleyControls = () => (
  <>
    <div className="brand"><img src="art/iris.svg" width="25" height="25" alt="" />Ender</div>
    <button
      type="button"
      className="icon-btn day-night"
      aria-label="Switch light and dark mode"
      onClick={() => setTheme(getComputedStyle(document.documentElement).colorScheme === 'light' ? 'dark' : 'light')}
    >
      <svg width="20" height="20" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" fill="none" aria-hidden="true">
        <g className="sun"><circle cx="12" cy="12" r="4" /><path d="M12 1v3m0 16v3M1 12h3m16 0h3M4 4l2 2m12 12 2 2M4 20l2-2M18 6l2-2" /></g>
        <path className="moon" d="M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z" />
      </svg>
    </button>
  </>
);

export const Valley = ({ awake }: { awake: boolean }) => (
  <div className="valley">
    <ValleyControls />
    {__WEB__ ? <WebEndy valley sleeping={!awake} /> : <img className="valley-endy" src={awake ? 'art/endy.svg' : 'art/endy.svg#sleep'} alt="" />}
  </div>
);
