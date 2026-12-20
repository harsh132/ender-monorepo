import { useRef, useState } from 'react';

const tricks = ['wave', 'jump', 'love', 'roll'] as const;
type Trick = typeof tricks[number] | 'peek';

// Keep the hit target still while the drawing moves. Only the drawing is
// replaced on another tap, so keyboard focus stays on the button.
export const WebPip = ({ valley = false, sleeping = false }: { valley?: boolean; sleeping?: boolean }) => {
  const next = useRef(0);
  const [reaction, setReaction] = useState<{ trick: Trick; id: number } | null>(null);
  const play = () => {
    const id = next.current++;
    setReaction({ trick: sleeping ? 'peek' : tricks[id % tricks.length]!, id });
  };
  const trick = reaction?.trick;
  const hearts = trick === 'love';
  return (
    <button type="button" className={valley ? 'valley-pip pip-play' : 'pip pip-play'}
      aria-label={sleeping ? 'Wake Pip for a moment' : 'Say hello to Pip'} onClick={play}>
      <svg viewBox="0 0 200 200" aria-hidden="true">
        <g key={reaction?.id} data-trick={trick} className={sleeping ? 'asleep' : undefined}>
          <g className="pip-actor" onAnimationEnd={(event) => {
            if (event.target === event.currentTarget) setReaction(null);
          }}>
            <use href="art/pip.svg#body" />
            <use className="pip-wing" href="art/pip.svg#wing" />
            <g className="pip-eye">
              <use href="art/pip.svg#open" />
              {hearts && <path className="pip-heart" d="M80 95h4v-4h6v4h6v-4h6v4h4v10h-4v4h-4v4h-3v4h-4v-4h-3v-4h-4v-4h-4z" />}
            </g>
            <use className="pip-lid" href="art/pip.svg#closed" />
            <use href="art/pip.svg#cheeks" />
            {hearts && <path className="pip-blush" d="M40 121h14v7H40zM132 121h14v7h-14z" />}
          </g>
          {trick && (
            <g className="pip-pixels">
              {['left', 'top', 'right'].map((place) => (
                <path key={place} className={place} d={hearts
                  ? 'M-12-6h3v-3h6v3h6v-3h6v3h3v9H9v3H6v3H3v3h-6V9h-3V6h-3V3h-3z'
                  : 'M-3-12h6v7h2v2h7v6H5v2H3v7h-6V5h-2V3h-7v-6h7v-2h2z'} />
              ))}
            </g>
          )}
        </g>
      </svg>
    </button>
  );
};
