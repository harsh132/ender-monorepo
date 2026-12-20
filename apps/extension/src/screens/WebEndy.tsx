import { useRef, useState } from 'react';

const tricks = ['wave', 'jump', 'love', 'roll'] as const;
type Trick = typeof tricks[number] | 'peek';

// Keep the hit target still while the drawing moves. Only the drawing is
// replaced on another tap, so keyboard focus stays on the button.
export const WebEndy = ({ valley = false, sleeping = false }: { valley?: boolean; sleeping?: boolean }) => {
  const next = useRef(0);
  const [reaction, setReaction] = useState<{ trick: Trick; id: number } | null>(null);
  const play = () => {
    const id = next.current++;
    setReaction({ trick: sleeping ? 'peek' : tricks[id % tricks.length]!, id });
  };
  const trick = reaction?.trick;
  const hearts = trick === 'love';
  return (
    <button type="button" className={valley ? 'valley-endy endy-play' : 'endy endy-play'}
      aria-label={sleeping ? 'Wake Endy for a moment' : 'Say hello to Endy'} onClick={play}>
      <svg viewBox="0 0 200 200" aria-hidden="true">
        <g key={reaction?.id} data-trick={trick} className={sleeping ? 'asleep' : undefined}>
          <g className="endy-actor" onAnimationEnd={(event) => {
            if (event.target === event.currentTarget) setReaction(null);
          }}>
            <use href="art/endy.svg#body" />
            <use className="endy-wing" href="art/endy.svg#wing" />
            <g className="endy-eye">
              <use href="art/endy.svg#open" />
              {hearts && <path className="endy-heart" d="M80 95h4v-4h6v4h6v-4h6v4h4v10h-4v4h-4v4h-3v4h-4v-4h-3v-4h-4v-4h-4z" />}
            </g>
            <use className="endy-lid" href="art/endy.svg#closed" />
            <use href="art/endy.svg#cheeks" />
            {hearts && <path className="endy-blush" d="M40 121h14v7H40zM132 121h14v7h-14z" />}
          </g>
          {trick && (
            <g className="endy-pixels">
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
