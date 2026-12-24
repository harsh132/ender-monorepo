/**
 * The search. The circle next to the dock opens into a field across it, and what the field finds
 * stands on the field. Before the user types, it shows the last receivers and tokens, and a grid of
 * the places and the sites.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent } from 'react';
import { useStore } from '@ender/react';

import { TILES, find, recentOf, searchIndex } from '../search';
import { useNav } from '../nav';
import type { Hit, Lead } from '../search';
import { Disc, Icon, IconButton, Num, Sigil, TokenMark, Veiled, wide } from '../ui';
import { NetworkIcon } from '../ui/NetworkIcon';
import { useWallet } from '../wallet';
import { listedAddresses } from '../wallet/addresses';

const Picture = ({ lead, size }: { lead: Lead; size: number }) => {
  if ('token' in lead) return <TokenMark symbol={lead.token} builtIn={lead.builtIn} size={size} />;
  if ('sigil' in lead) return <Sigil seed={lead.sigil} size={size} />;
  if ('site' in lead)
    return (
      <span className="disc site-mark" style={{ width: size, height: size, fontSize: Math.round(size * 0.38), background: lead.site.color }} aria-hidden="true">
        {lead.site.name.slice(0, 1)}
      </span>
    );
  if ('chainId' in lead) return <NetworkIcon network={lead} size={size} />;
  return <Disc icon={lead.icon} size={size} />;
};

/** The place of a part in the order that the parts come in. */
const nth = (n: number): CSSProperties => ({ '--n': n }) as CSSProperties;

/** A hit's place in a list: two can have the same title. */
const keyOf = (h: Hit): string => `${h.title} ${JSON.stringify(h.open)}`;

export const Search = ({
  open,
  ready,
  onOpen,
}: {
  open: boolean;
  /** A view is on top, with no screen above it: the keys can open the search. */
  ready: boolean;
  onOpen: (open: boolean) => void;
}) => {
  const wallet = useWallet();
  const nav = useNav();
  const { tokens, holdings } = useStore(wallet.portfolio);
  const { accounts } = useStore(wallet.accounts);
  const { sites } = useStore(wallet.sites);
  const { networks } = useStore(wallet.networks);
  const activity = useStore(wallet.activity);
  const [text, setText] = useState('');
  const [chosen, setChosen] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useId();

  const index = useMemo(() => searchIndex({ tokens, holdings, addresses: listedAddresses(accounts, sites, holdings), networks, activity }), [tokens, holdings, accounts, sites, networks, activity]);
  const hits = useMemo(() => find(index, text), [index, text]);
  const recent = useMemo(() => recentOf(index, activity, tokens), [index, activity, tokens]);
  const typed = text.trim() !== '';
  // The wallet's data can change while the results show.
  const at = Math.min(chosen, hits.length - 1);

  // What had the focus when the search opened. A close with Escape or the veil gives it back, if it is
  // still in view (on a wide screen, the sidebar's button). A pick does not: what it opens comes next.
  const opener = useRef<HTMLElement | null>(null);
  const close = (restore = true): void => {
    onOpen(false);
    if (!restore) opener.current = null;
    // At once, in the key's own event: the field leaves the focus before the next screen comes.
    button.current?.focus({ preventScroll: true });
  };
  const pick = (hit: Hit): void => {
    // The search is closed, and the wallet opens what the user chose.
    close(false);
    nav.open(hit.open);
  };

  // The field is in view only after the page has the open state: then it can take the focus.
  // However it closed (the browser's Back closes it too), the next search starts empty.
  useEffect(() => {
    if (!open) {
      setText('');
      setChosen(0);
    }
    if (open) {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      input.current?.focus({ preventScroll: true });
    } else if (opener.current) {
      const back = opener.current;
      opener.current = null;
      (back !== document.body && back.isConnected && back.getClientRects().length > 0 ? back : button.current)?.focus({ preventScroll: true });
    }
  }, [open]);
  // The keys of the search: "/" or Ctrl+K opens it from a view, and Escape closes it.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      const above = document.querySelector('dialog[open], :popover-open');
      if (e.key === 'Escape') {
        // Escape closes the thing on top, one at a time: a site's request can come over the search.
        // The key is used then: Chrome closes the toolbar icon's pop-up on an Escape that the page did not use.
        if (open && !above) {
          e.preventDefault();
          close();
        }
        return;
      }
      const typing = /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName ?? '');
      const asks = (e.key === '/' && !typing) || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k');
      if (!asks || !ready || above) return;
      e.preventDefault();
      onOpen(true);
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [open, ready]);

  const onKeys = (e: KeyboardEvent<HTMLInputElement>): void => {
    const hit = hits[at];
    if (!hit) return;
    // The results stand on the field, the best one next to it: "up" goes into them.
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      // The list reads up from the field at the bottom. On a wide screen of the web build, the field is at the top and the list reads down.
      const down = wide() ? 1 : -1;
      setChosen((at + (e.key === 'ArrowUp' ? -down : down) + hits.length) % hits.length);
    }
    if (e.key === 'Enter') {
      // Without this, the key goes on to the search's button, which has the focus after the search closes, and opens the search again.
      e.preventDefault();
      pick(hit);
    }
  };

  return (
    <>
      {/* A click on the view behind the search closes the search. Escape and the field's own button do the same. */}
      <div className="veil" onClick={() => close()} />
      <button ref={button} type="button" className="search-btn" aria-label="Search" title="Search ( / )" aria-expanded={open} tabIndex={open ? -1 : 0} onClick={() => onOpen(true)}>
        <Icon name="search" size={22} />
      </button>
      <div className="search-bar" role="search">
        <Icon name="search" size={20} />
        <input
          ref={input}
          type="text"
          role="combobox"
          aria-label="Search the wallet"
          aria-autocomplete="list"
          aria-expanded={hits.length > 0}
          aria-controls={list}
          aria-activedescendant={hits.length > 0 ? `${list}-${at}` : undefined}
          placeholder="Search Ender"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          value={text}
          onChange={(e) => {
            setText(e.currentTarget.value);
            setChosen(0);
          }}
          onKeyDown={onKeys}
        />
        <IconButton icon="close" label="Close the search" onClick={() => close()} />
      </div>
      {/* After the field in the page: Tab goes from the field into what it shows. */}
      <div className="search-panel" inert={!open}>
        {typed ? (
          hits.length > 0 ? (
            <div className="search-results" id={list} role="listbox" aria-label="Results" style={nth(1)}>
              {hits.map((h, i) => (
                // The field keeps the focus, and names the chosen result to a screen reader.
                <button key={keyOf(h)} id={`${list}-${i}`} type="button" role="option" aria-selected={i === at} tabIndex={-1} onClick={() => pick(h)}>
                  <Picture lead={h.lead} size={36} />
                  <span className="row-main">
                    <span className="row-title">{h.title}</span>
                    {/* A list: what the user has, rounded down, with no mark. */}
                    {h.sub && (
                      <span className={h.mono ? 'row-meta mono' : 'row-meta'}>
                        {h.networkNames && <span title={h.networkNames}>{h.networkNames} · </span>}
                        {h.unit ? (
                          <Veiled unit={h.unit}>
                            <Num value={h.sub} round="down" mark={false} />
                          </Veiled>
                        ) : (
                          h.sub
                        )}
                      </span>
                    )}
                  </span>
                  <span className="kind">{h.kind}</span>
                </button>
              ))}
            </div>
          ) : (
            <div className="search-results" style={nth(1)}>
              <p role="status">Nothing in this wallet matches.</p>
            </div>
          )
        ) : (
          <div style={nth(1)}>
            {recent.length > 0 && (
              <>
                <h2 className="search-label">Recent</h2>
                <div className="search-recent">
                  {recent.map((h) => (
                    <button key={keyOf(h)} type="button" title={h.title} onClick={() => pick(h)}>
                      <Picture lead={h.lead} size={46} />
                      <span>{h.short ?? h.title}</span>
                    </button>
                  ))}
                </div>
              </>
            )}
            <div className="search-grid">
              {TILES.map((h) => (
                <button key={keyOf(h)} type="button" title={'url' in h.open ? `Opens ${h.sub} in a new tab` : undefined} onClick={() => pick(h)}>
                  {'url' in h.open && (
                    <span className="out">
                      <Icon name="send" size={12} />
                    </span>
                  )}
                  {'icon' in h.lead ? <Icon name={h.lead.icon} size={24} /> : <Picture lead={h.lead} size={28} />}
                  {h.title}
                </button>
              ))}
            </div>
          </div>
        )}
        <p className="search-note" style={nth(0)}>
          <Icon name="lock" size={12} />
          Searches stay on this device.
        </p>
      </div>
    </>
  );
};
