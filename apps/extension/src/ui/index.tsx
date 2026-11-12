/**
 * The extension's components: React DOM and CSS (`ui.css`). The mobile app has its own set in React
 * Native, with the same names and props. What both draw comes from `@ender/design`.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import qrcode from 'qrcode-generator';
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from 'react';
import { BLINK, EYE_16, EYE_32, blinkClosure, eyeRuns, icons, sigilSvg } from '@ender/design';
import type { IconName, IconShape } from '@ender/design';

const cx = (...names: (string | false | null | undefined)[]): string => names.filter(Boolean).join(' ');

const shape = (s: IconShape, key: number, props?: Record<string, unknown>): ReactNode =>
  s[0] === 'path' ? (
    <path key={key} d={s[1]} {...props} />
  ) : s[0] === 'circle' ? (
    <circle key={key} cx={s[1]} cy={s[2]} r={s[3]} {...props} />
  ) : (
    <rect key={key} x={s[1]} y={s[2]} width={s[3]} height={s[4]} rx={s[5]} {...props} />
  );

/** An interface icon. Decoration only: the control that holds it has the name. */
export const Icon = ({ name, size = 18 }: { name: IconName; size?: number }) => (
  <svg className="icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
    {icons[name].map((s, i) => shape(s, i))}
  </svg>
);

/**
 * The eye. `size` must be a multiple of 16: a multiple of 32 uses the large drawing, and the other
 * sizes the small one. `fluid` in place of a size: half of the width that it is in, for the large eye
 * of a page. It blinks unless `still` is set or the system asks for less motion.
 */
export const Eye = ({ size = 64, fluid = false, still = false, label }: { size?: number; fluid?: boolean; still?: boolean; label?: string }) => {
  const eye = fluid || size % 32 === 0 ? EYE_32 : EYE_16;
  const half = eye.size / 2;
  // The lid in whole rows, so that a frame that moves no row draws nothing.
  const [lid, setLid] = useState(0);
  useEffect(() => {
    if (still || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let frame = 0;
    const blink = (): void => {
      const start = performance.now();
      const step = (now: number): void => {
        setLid(Math.round(blinkClosure(now - start) * half));
        if (now - start < BLINK.close + BLINK.hold + BLINK.open) frame = requestAnimationFrame(step);
      };
      frame = requestAnimationFrame(step);
    };
    const timer = setInterval(blink, BLINK.every);
    return () => {
      clearInterval(timer);
      cancelAnimationFrame(frame);
      setLid(0);
    };
  }, [still, half]);
  const runs = useMemo(() => eyeRuns(eye, lid / half), [eye, lid, half]);
  return (
    <svg className={fluid ? 'eye eye-fluid' : 'eye'} width={fluid ? undefined : size} height={fluid ? undefined : size} viewBox={`0 0 ${eye.size} ${eye.size}`} shapeRendering="crispEdges" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      {runs.map((r) => (
        <rect key={`${r.x}-${r.y}`} x={r.x} y={r.y} width={r.width} height={1} fill={r.color} />
      ))}
    </svg>
  );
};

/**
 * The avatar of an address or a name. The picture is a square in a disc: at 0.62 of the disc's
 * width, its corners stay in the disc.
 */
export const Sigil = ({ seed, size = 28 }: { seed: string; size?: number }) => {
  // The picture's text comes from `@ender/design`: the seed chooses the symbols, and no part of it goes into the text.
  const svg = useMemo(() => sigilSvg(seed, { size: Math.round(size * 0.62), foreground: 'currentColor', background: 'var(--surface-2)' }), [seed, size]);
  return <span className="disc sigil" style={{ width: size, height: size }} aria-hidden="true" dangerouslySetInnerHTML={{ __html: svg }} />;
};

/** A round holder for an icon, where a row has no sigil. */
export const Disc = ({ icon, size = 28 }: { icon: IconName; size?: number }) => (
  <span className="disc" style={{ width: size, height: size }}>
    <Icon name={icon} size={Math.round(size * 0.54)} />
  </span>
);

/** A token's mark: its first letter, until the wallet has token images. */
export const TokenMark = ({ symbol, size = 28 }: { symbol: string; size?: number }) => (
  <span className="disc token-mark" style={{ width: size, height: size, fontSize: Math.round(size * 0.43) }} aria-hidden="true">
    {symbol.slice(0, 1)}
  </span>
);

/** A money amount in the display font, with the part after the decimal point smaller and dimmer. */
export const Amount = ({ children, className }: { children: string; className?: string }) => {
  const point = children.lastIndexOf('.');
  return (
    <span className={cx('amount', className)}>
      {point < 0 ? children : children.slice(0, point)}
      {point >= 0 && <span className="amount-cents">{children.slice(point)}</span>}
    </span>
  );
};

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'danger';
  size?: 'md' | 'lg';
  icon?: IconName;
  /** The action runs: the button is off, and readers hear that it is busy. */
  busy?: boolean;
  /** As wide as its container. */
  block?: boolean;
};

export const Button = ({ variant = 'primary', size = 'md', icon, busy, block, className, children, disabled, ...rest }: ButtonProps) => (
  <button type="button" {...rest} className={cx('btn', `btn-${variant}`, `btn-${size}`, block && 'btn-block', className)} disabled={disabled || busy} aria-busy={busy || undefined}>
    {icon && <Icon name={icon} size={size === 'lg' ? 18 : 16} />}
    {children}
  </button>
);

/** A round button with an icon only. `label` is its name for readers and its tooltip. */
export const IconButton = ({ icon, label, className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { icon: IconName; label: string }) => (
  <button type="button" {...rest} className={cx('icon-btn', className)} aria-label={label} title={label}>
    <Icon name={icon} />
  </button>
);

export const Chip = ({ tone = 'neutral', dot, icon, children }: { tone?: 'neutral' | 'warning' | 'accent'; dot?: boolean; icon?: IconName; children: ReactNode }) => (
  <span className={cx('chip', `chip-${tone}`)}>
    {dot && <i className="dot" />}
    {icon && <Icon name={icon} size={13} />}
    {children}
  </span>
);

export const Card = ({ children, className }: { children: ReactNode; className?: string }) => <div className={cx('card', className)}>{children}</div>;

/** One line of a card: a label and its value. */
export const KeyValue = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="kv">
    <span>{label}</span>
    <span>{children}</span>
  </div>
);

/** A fact in a card whose value is a sentence: the label above, the sentence below. */
export const Fact = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="fact">
    <span>{label}</span>
    <p>{children}</p>
  </div>
);

type FieldProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> & {
  label: string;
  /** The label stays for readers, but is not shown. */
  hideLabel?: boolean;
  icon?: IconName;
  /** A control at the end of the field, such as "show the password". */
  trailing?: ReactNode;
  error?: string | null;
  hint?: ReactNode;
  /** A text area with this many rows, for a recovery phrase. */
  rows?: number;
  /** For a text area: `onChange` of an input does not fit its element. */
  onText?: (value: string) => void;
};

export const Field = ({ label, hideLabel, icon, trailing, error, hint, rows, onText, className, onChange, ...rest }: FieldProps) => {
  const id = useId();
  const note = error || hint;
  const shared = { id, 'aria-invalid': error ? true : undefined, 'aria-describedby': note ? `${id}-note` : undefined } as const;
  return (
    <div className={cx('field-wrap', className)}>
      <label htmlFor={id} className={cx('field-label', hideLabel && 'sr')}>
        {label}
      </label>
      <div className={cx('field', !!rows && 'field-area', error && 'field-bad')}>
        {icon && <Icon name={icon} />}
        {rows ? (
          <textarea {...shared} rows={rows} value={rest.value} placeholder={rest.placeholder} autoCapitalize="none" autoComplete="off" spellCheck={false} onChange={(e) => onText?.(e.target.value)} />
        ) : (
          <input {...rest} {...shared} onChange={(e) => (onChange?.(e), onText?.(e.target.value))} />
        )}
        {trailing}
      </div>
      {note && (
        <p id={`${id}-note`} className={cx('field-note', error && 'field-note-bad')} role={error ? 'alert' : undefined}>
          {note}
        </p>
      )}
    </div>
  );
};

type RowProps = {
  leading?: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  trailing?: ReactNode;
  trailingMeta?: ReactNode;
  /** A control or a mark at the end, as it is: a switch, a link, an arrow. */
  end?: ReactNode;
  /** With it, the row is a button. */
  onClick?: () => void;
};

export const Row = ({ leading, title, meta, trailing, trailingMeta, end, onClick }: RowProps) => {
  const body = (
    <>
      {leading}
      <span className="row-main">
        <span className="row-title">{title}</span>
        {meta && <span className="row-meta">{meta}</span>}
      </span>
      {(trailing || trailingMeta) && (
        <span className="row-end">
          {trailing && <span className="row-title">{trailing}</span>}
          {trailingMeta && <span className="row-meta">{trailingMeta}</span>}
        </span>
      )}
      {end}
    </>
  );
  return onClick ? (
    <button type="button" className="row row-btn" onClick={onClick}>
      {body}
    </button>
  ) : (
    <div className="row">{body}</div>
  );
};

/** One choice from a few, all in view. Radio inputs below: the arrow keys move the choice. */
export const Segmented = <T extends string>({ label, options, value, onChange }: { label: string; options: readonly { value: T; label: string }[]; value: T; onChange: (value: T) => void }) => {
  const name = useId();
  return (
    <fieldset className="seg">
      <legend className="sr">{label}</legend>
      {options.map((o) => (
        <label key={o.value}>
          <input type="radio" className="sr" name={name} checked={o.value === value} onChange={() => onChange(o.value)} />
          <span>{o.label}</span>
        </label>
      ))}
    </fieldset>
  );
};

/** A bar from 0 to 1: progress, or a strength. */
export const Meter = ({ value, label, tone = 'accent' }: { value: number; label: string; tone?: 'accent' | 'warning' | 'negative' }) => (
  <div className={cx('meter', `meter-${tone}`)} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value * 100)}>
    <i style={{ width: `${Math.round(Math.min(1, Math.max(0, value)) * 100)}%` }} />
  </div>
);

/** A short message in the page: a caution, or an error that belongs to no field. */
export const Notice = ({ tone = 'warning', children }: { tone?: 'warning' | 'negative'; children: ReactNode }) => (
  <p className={cx('notice', `notice-${tone}`)} role={tone === 'negative' ? 'alert' : undefined}>
    {children}
  </p>
);

export const Checkbox = ({ checked, onChange, children }: { checked: boolean; onChange: (checked: boolean) => void; children: ReactNode }) => (
  <label className="check">
    <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
    <span>{children}</span>
  </label>
);

/**
 * A panel that comes up from the bottom, over the page: a list to choose from, or a short task. A
 * native dialog: it keeps the focus inside.
 *
 * `open` alone opens and closes it. Escape and a click outside only ask, through `onClose`: the
 * owner can then show something else in the same sheet. The content is on the page only while the
 * sheet is open, so what it holds is gone when it closes.
 */
export const Sheet = ({ title, open, onClose, children }: { title: string; open: boolean; onClose: () => void; children: ReactNode }) => {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    // A click on the dialog itself is a click on its backdrop: the content is in the element below.
    <dialog
      ref={ref}
      className="sheet"
      aria-label={title}
      onCancel={(e) => {
        // Escape: without this, the dialog closes by itself while `open` still says that it is open.
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      {open && (
        <div className="sheet-body">
          <div className="sheet-head">
            <h2>{title}</h2>
            <IconButton icon="close" label="Close" onClick={onClose} />
          </div>
          {children}
        </div>
      )}
    </dialog>
  );
};

/** A QR code. Always dark on white, in both themes: a camera reads it best that way. */
export const Qr = ({ text, size = 200, label }: { text: string; size?: number; label: string }) => {
  const path = useMemo(() => {
    const code = qrcode(0, 'M');
    code.addData(text);
    code.make();
    const count = code.getModuleCount();
    let d = '';
    for (let row = 0; row < count; row++) for (let col = 0; col < count; col++) if (code.isDark(row, col)) d += `M${col} ${row}h1v1h-1z`;
    return { d, count };
  }, [text]);
  // Four modules of white on each side: the code's quiet zone.
  return (
    <svg className="qr" width={size} height={size} viewBox={`-4 -4 ${path.count + 8} ${path.count + 8}`} shapeRendering="crispEdges" role="img" aria-label={label}>
      <rect x={-4} y={-4} width={path.count + 8} height={path.count + 8} fill="#fff" />
      <path d={path.d} fill="#000" />
    </svg>
  );
};

/**
 * A line of quiet text that opens to show more. What is behind it is one click away, not on the
 * page. The browser's own element: the keyboard opens and closes it.
 */
export const Disclosure = ({ title, children }: { title: string; children: ReactNode }) => (
  <details className="more">
    <summary>
      {title}
      <Icon name="chevronDown" size={14} />
    </summary>
    <div className="more-body">{children}</div>
  </details>
);

/** A setting that is on or off, and changes at once. */
export const Switch = ({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean }) => (
  <button type="button" role="switch" className="switch" aria-label={label} aria-checked={checked} disabled={disabled} onClick={() => onChange(!checked)}>
    <i />
  </button>
);

/** The head of a list: its name, and one action at the end. */
export const SectionHeader = ({ title, action }: { title: string; action?: ReactNode }) => (
  <div className="sec">
    <h2>{title}</h2>
    {action}
  </div>
);
