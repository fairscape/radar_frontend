/**
 * Shared UI kit. Every interactive thing in the app is one of these, so
 * "looks clickable ⇒ is clickable" and "busy ⇒ shows it" hold everywhere.
 */
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';
import { Icon, type IconName } from './Icon';
import { dismissToast, toast, useToasts } from '../lib/toast';
import { errorMessage, swatchFor } from '../lib/format';
import { useCanEdit, VIEW_ONLY_TEXT } from '../lib/writeLease';

export { Icon } from './Icon';
export type { IconName } from './Icon';

// --- Button -----------------------------------------------------------------

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: 'sm' | 'md' | 'lg';
  loading?: boolean;
  icon?: IconName;
  iconRight?: IconName;
  /** Act on every click of a quick series too (a stepper); see lib/clicks. */
  repeat?: boolean;
  /** Changes something: off while another tab or device holds the account (W.A). */
  write?: boolean;
}

/** ``disabled`` and ``title`` of a write control in a view-only tab. */
function useWriteGate(write: boolean | undefined, disabled: boolean | undefined, title: string | undefined) {
  const can = useCanEdit();
  const off = !!write && !can;
  return { disabled: disabled || off, title: off ? VIEW_ONLY_TEXT : title, viewOnly: off };
}

export function Button({
  variant = 'secondary',
  size = 'md',
  loading = false,
  icon,
  iconRight,
  className,
  children,
  disabled,
  type = 'button',
  repeat,
  write,
  title,
  ...rest
}: ButtonProps) {
  const gate = useWriteGate(write, disabled, title);
  const cls = ['btn', `btn-${variant}`, `btn-${size}`, loading ? 'is-loading' : '', className ?? '']
    .filter(Boolean)
    .join(' ');
  const iconSize = size === 'sm' ? 14 : 16;
  return (
    <button type={type} className={cls} disabled={gate.disabled || loading} aria-busy={loading || undefined} data-repeat={repeat || undefined} data-write={write || undefined} title={gate.title} {...rest}>
      {loading ? <Spinner size={iconSize} /> : icon ? <Icon name={icon} size={iconSize} /> : null}
      {children != null && <span className="btn-label">{children}</span>}
      {iconRight && !loading && <Icon name={iconRight} size={iconSize} />}
    </button>
  );
}

export function IconButton({
  icon,
  label,
  size = 'md',
  className,
  repeat,
  write,
  disabled,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { icon: IconName; label: string; size?: 'sm' | 'md'; repeat?: boolean; write?: boolean }) {
  const gate = useWriteGate(write, disabled, label);
  return (
    <button
      type="button"
      className={`icon-btn icon-btn-${size} ${className ?? ''}`}
      aria-label={label}
      title={gate.title}
      disabled={gate.disabled}
      data-repeat={repeat || undefined}
      data-write={write || undefined}
      {...rest}
    >
      <Icon name={icon} size={size === 'sm' ? 14 : 16} />
    </button>
  );
}

export function Spinner({ size = 16 }: { size?: number }) {
  return <span className="spinner" style={{ width: size, height: size }} aria-hidden="true" />;
}

// --- Form controls ----------------------------------------------------------

export function Input({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={`input ${className ?? ''}`} {...rest} />;
}

/**
 * A number field that can be emptied while typing. Driving ``<input
 * type="number">`` straight from a number turned "" into the minimum (or
 * 0) on the spot, so clearing a field and typing 30 gave 130, and clearing
 * the threshold saved 0.000. The text is kept as typed; ``onChange`` only
 * hears values that parse and sit in range, and leaving the field puts back
 * the last good value (or the nearest bound).
 */
export function NumberInput({
  value,
  onChange,
  min,
  max,
  integer,
  digits,
  className,
  onBlur,
  onValidity,
  ...rest
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'min' | 'max' | 'type'> & {
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  integer?: boolean;
  /** Decimals to show a value set from outside (a slider) with. */
  digits?: number;
  /** Whether the text typed is a number in range. While it is not, the
   * parent still holds the last value that was -- for "1.5" that is the
   * prefix "1", for "400" days it is 40 -- so a Save or Start button must
   * be disabled, or it submits a number the user never entered. */
  onValidity?: (ok: boolean) => void;
}) {
  const show = (v: number) => (digits != null ? String(Number(v.toFixed(digits))) : String(v));
  const [text, setText] = useState(show(value));
  // Follow outside changes (a slider, Reset) unless the text already means it.
  useEffect(() => {
    setText((t) => {
      if (t.trim() !== '' && Number(t) === value) return t;
      onValidity?.(true);   // replaced by the outside value, which is valid
      return show(value);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  const parse = (t: string): number | null => {
    if (t.trim() === '') return null;
    const n = Number(t);
    if (!Number.isFinite(n) || (integer && !Number.isInteger(n))) return null;
    return n;
  };
  const inRange = (n: number) => (min == null || n >= min) && (max == null || n <= max);
  return (
    <input
      {...rest}
      type="number"
      className={`input ${className ?? ''}`}
      min={min}
      max={max}
      value={text}
      aria-invalid={parse(text) == null || !inRange(parse(text)!) || undefined}
      onChange={(e) => {
        setText(e.target.value);
        const n = parse(e.target.value);
        const ok = n != null && inRange(n);
        onValidity?.(ok);
        if (ok) onChange(n);
      }}
      title={min != null || max != null ? `${min != null && max != null ? `Between ${min} and ${max}` : min != null ? `At least ${min}` : `At most ${max}`}` : undefined}
      // Nothing readable, or out of range, stays as typed and invalid. Clamping
      // turned 1.5 into 1 without a word (1 is a threshold nothing reaches);
      // putting the last accepted value back did the same thing later: the
      // blur comes on the mousedown of the disabled Save, which it enabled
      // before the click landed, and 366 days was sent as 36.
      onBlur={onBlur}
    />
  );
}

export function Textarea({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={`input textarea ${className ?? ''}`} {...rest} />;
}

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className={`select-wrap ${className ?? ''}`}>
      <select className="input select" {...rest}>
        {children}
      </select>
      <Icon name="chevron-down" size={14} className="select-caret" />
    </span>
  );
}

export function Field({
  label,
  hint,
  error,
  children,
  inline,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: string | null;
  children: ReactNode;
  inline?: boolean;
}) {
  return (
    <label className={`field ${inline ? 'field-inline' : ''}`}>
      <span className="field-label">{label}</span>
      {children}
      {error ? <span className="field-error">{error}</span> : hint ? <span className="field-hint">{hint}</span> : null}
    </label>
  );
}

export function Segmented<T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
  size = 'md',
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: ReactNode; count?: number | string | null }[];
  ariaLabel: string;
  size?: 'sm' | 'md';
}) {
  return (
    <div className={`segmented segmented-${size}`} role="radiogroup" aria-label={ariaLabel}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          className={`seg ${o.value === value ? 'on' : ''}`}
          onClick={() => onChange(o.value)}
        >
          {o.label}
          {o.count != null && <span className="seg-count">{o.count}</span>}
        </button>
      ))}
    </div>
  );
}

// --- Display ----------------------------------------------------------------

export type Tone = 'neutral' | 'ok' | 'warn' | 'err' | 'info' | 'high' | 'medium' | 'low';

export function Badge({ tone = 'neutral', children, dot, title }: { tone?: Tone; children: ReactNode; dot?: boolean; title?: string }) {
  return (
    <span className={`badge badge-${tone}`} title={title}>
      {dot && <span className="badge-dot" />}
      {children}
    </span>
  );
}

export function Swatch({ hue, size = 10 }: { hue: number; size?: number }) {
  return <span className="swatch" style={{ background: swatchFor(hue), width: size, height: size }} aria-hidden="true" />;
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="kbd">{children}</kbd>;
}

export function Stat({ label, value, sub, tone }: { label: ReactNode; value: ReactNode; sub?: ReactNode; tone?: Tone }) {
  return (
    <div className={`stat ${tone ? `stat-${tone}` : ''}`}>
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {sub != null && <div className="stat-sub">{sub}</div>}
    </div>
  );
}

export function Panel({
  title,
  description,
  actions,
  children,
  className,
  id,
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <section className={`panel ${className ?? ''}`} id={id}>
      {(title || actions) && (
        <header className="panel-head">
          <div>
            {title && <h2 className="panel-title">{title}</h2>}
            {description && <p className="panel-desc">{description}</p>}
          </div>
          {actions && <div className="panel-actions">{actions}</div>}
        </header>
      )}
      <div className="panel-body">{children}</div>
    </section>
  );
}

export function EmptyState({
  icon = 'info',
  title,
  body,
  action,
  compact,
}: {
  icon?: IconName;
  title: ReactNode;
  body?: ReactNode;
  action?: ReactNode;
  compact?: boolean;
}) {
  return (
    <div className={`empty ${compact ? 'empty-compact' : ''}`}>
      <div className="empty-icon">
        <Icon name={icon} size={compact ? 18 : 24} />
      </div>
      <div className="empty-title">{title}</div>
      {body && <div className="empty-body">{body}</div>}
      {action && <div className="empty-action">{action}</div>}
    </div>
  );
}

export function ErrorBox({
  title = 'Something went wrong',
  message,
  onRetry,
  retrying,
  compact,
}: {
  title?: ReactNode;
  message: ReactNode;
  onRetry?: () => void;
  retrying?: boolean;
  compact?: boolean;
}) {
  return (
    <div className={`callout callout-err ${compact ? 'callout-compact' : ''}`} role="alert">
      <Icon name="alert" size={16} />
      <div className="callout-body">
        <div className="callout-title">{title}</div>
        <div className="callout-text">{message}</div>
      </div>
      {onRetry && (
        <Button size="sm" onClick={onRetry} loading={retrying} icon="refresh">
          Retry
        </Button>
      )}
    </div>
  );
}

export function Callout({ tone = 'info', title, children, icon }: { tone?: 'info' | 'ok' | 'warn' | 'err'; title?: ReactNode; children: ReactNode; icon?: IconName }) {
  const iconName: IconName = icon ?? (tone === 'ok' ? 'check' : tone === 'info' ? 'info' : 'alert');
  return (
    <div className={`callout callout-${tone}`}>
      <Icon name={iconName} size={16} />
      <div className="callout-body">
        {title && <div className="callout-title">{title}</div>}
        <div className="callout-text">{children}</div>
      </div>
    </div>
  );
}

export function LoadingRows({ rows = 3, label = 'Loading' }: { rows?: number; label?: string }) {
  return (
    <div className="skeleton-list" role="status" aria-label={label}>
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="skeleton-row" />
      ))}
    </div>
  );
}

export function ProgressBar({
  value,
  label,
  sub,
  tone = 'info',
}: {
  /** 0–1, or null for indeterminate. */
  value: number | null;
  label?: ReactNode;
  sub?: ReactNode;
  tone?: 'info' | 'ok' | 'err';
}) {
  const pct = value == null ? null : Math.max(0, Math.min(1, value)) * 100;
  return (
    <div className={`progress progress-${tone}`}>
      {(label || sub) && (
        <div className="progress-head">
          <span className="progress-label">{label}</span>
          <span className="progress-sub">{sub}</span>
        </div>
      )}
      <div className={`progress-track ${pct == null ? 'indeterminate' : ''}`} role="progressbar" aria-valuenow={pct ?? undefined} aria-valuemin={0} aria-valuemax={100}>
        <div className="progress-fill" style={pct == null ? undefined : { width: `${pct}%` }} />
      </div>
    </div>
  );
}

export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
}: {
  tabs: { id: T; label: ReactNode; count?: number | null }[];
  value: T;
  onChange: (id: T) => void;
}) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          aria-selected={t.id === value}
          className={`tab ${t.id === value ? 'on' : ''}`}
          onClick={() => onChange(t.id)}
        >
          {t.label}
          {t.count != null && <span className="tab-count">{t.count}</span>}
        </button>
      ))}
    </div>
  );
}

// --- Dialog + confirm -------------------------------------------------------

/** A modal dialog is open (Dialog, the confirm). A page's own keyboard
 *  shortcuts listen on window and must stand down then: with the Report
 *  dialog open on the Feed, ArrowDown moved focus to a card behind it and
 *  `x` dismissed that unseen paper (review H2, record 40). */
export function modalOpen(): boolean {
  return typeof document !== 'undefined' && document.querySelector('[aria-modal="true"]') != null;
}


export function Dialog({
  open,
  title,
  children,
  footer,
  onClose,
  width = 480,
}: {
  open: boolean;
  title: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  width?: number;
}) {
  const id = useId();
  const boxRef = useRef<HTMLDivElement | null>(null);
  // Taken while rendering the open: by the effects, an autoFocus button
  // inside already holds the focus.
  const before = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  if (open && !wasOpen.current && typeof document !== 'undefined') before.current = document.activeElement as HTMLElement | null;
  wasOpen.current = open;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // Only the topmost dialog closes: Escape on a confirm over this dialog closed both.
      const modals = document.querySelectorAll('[aria-modal="true"]');
      if (modals.length && modals[modals.length - 1] !== boxRef.current) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  // Focus moves into the dialog, Tab stays in it, and closing hands focus
  // back: it stayed on the button behind the modal, Tab walked the page
  // underneath, and after Cancel focus was on <body>.
  useEffect(() => {
    if (!open) return;
    const back = before.current;
    const box = boxRef.current;
    const focusables = () => Array.from(box?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ) ?? []);
    if (box && !box.contains(document.activeElement)) {
      const first = focusables().find((el) => !el.closest('.dialog-head')) ?? focusables()[0];
      first?.focus();
    }
    const onTab = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || !box) return;
      const els = focusables();
      if (els.length === 0) return;
      const first = els[0], last = els[els.length - 1];
      if (!box.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
      else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onTab);
    return () => {
      document.removeEventListener('keydown', onTab);
      if (back && back !== document.body && document.contains(back)) back.focus();
    };
  }, [open]);
  if (!open) return null;
  return (
    <div className="dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={boxRef} className="dialog" role="dialog" aria-modal="true" aria-labelledby={id} style={{ width }}>
        <header className="dialog-head">
          <h2 id={id} className="dialog-title">{title}</h2>
          <IconButton icon="x" label="Close" size="sm" onClick={onClose} />
        </header>
        <div className="dialog-body">{children}</div>
        {footer && <footer className="dialog-foot">{footer}</footer>}
      </div>
    </div>
  );
}

interface ConfirmRequest {
  title: string;
  body: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  /** a third button between Cancel and Confirm (saveDiscardDialog's "leave without saving"); answers 'alt' */
  altLabel?: string;
  resolve: (ok: boolean | 'alt') => void;
}

let pending: ConfirmRequest | null = null;
const confirmListeners = new Set<() => void>();

export function confirmDialog(req: Omit<ConfirmRequest, 'resolve'>): Promise<boolean> {
  return new Promise((resolve) => {
    // A second question before the first was answered replaced it, and the
    // first promise never settled: its handler simply never ran. It is
    // answered "no" instead, so that click reads as cancelled.
    pending?.resolve(false);
    pending = { ...req, resolve: (v) => resolve(v === true) };
    confirmListeners.forEach((l) => l());
  });
}

/** Save / leave without saving / cancel (cold-start mode's unsaved labels, user 12-18). */
export function saveDiscardDialog(req: { title: string; body: ReactNode; saveLabel: string; discardLabel: string }): Promise<'save' | 'discard' | 'cancel'> {
  return new Promise((resolve) => {
    pending?.resolve(false);
    pending = {
      title: req.title, body: req.body, confirmLabel: req.saveLabel, altLabel: req.discardLabel,
      resolve: (v) => resolve(v === true ? 'save' : v === 'alt' ? 'discard' : 'cancel'),
    };
    confirmListeners.forEach((l) => l());
  });
}

export function ConfirmHost() {
  const req = useSyncExternalStore(
    (cb) => {
      confirmListeners.add(cb);
      return () => confirmListeners.delete(cb);
    },
    () => pending,
    () => null,
  );
  const settle = useCallback((ok: boolean | 'alt') => {
    const r = pending;
    pending = null;
    // A double click's second click landed on whatever lay under the
    // closed dialog (an interest card, which then opened): swallowed. Only
    // that one (detail 2): a quick next click elsewhere is the user's.
    const swallow = (e: MouseEvent) => {
      window.removeEventListener('click', swallow, { capture: true });
      if (e.detail >= 2) { e.stopPropagation(); e.preventDefault(); }
    };
    window.addEventListener('click', swallow, { capture: true });
    setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 600);
    confirmListeners.forEach((l) => l());
    r?.resolve(ok);
  }, []);
  if (!req) return null;
  return (
    <Dialog
      open
      title={req.title}
      onClose={() => settle(false)}
      footer={
        <>
          {/* Enter on a destructive question cancels: Delete then Enter deleted. */}
          <Button onClick={() => settle(false)} autoFocus={!!req.danger}>Cancel</Button>
          {req.altLabel && <Button variant="danger" onClick={() => settle('alt')}>{req.altLabel}</Button>}
          <Button variant={req.danger ? 'danger' : 'primary'} onClick={() => settle(true)} autoFocus={!req.danger}>
            {req.confirmLabel ?? 'Confirm'}
          </Button>
        </>
      }
    >
      {req.body}
    </Dialog>
  );
}

// --- Toaster ----------------------------------------------------------------

export function Toaster() {
  const toasts = useToasts();
  if (toasts.length === 0) return null;
  return (
    <div className="toaster" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.kind}`}>
          <Icon name={t.kind === 'success' ? 'check' : t.kind === 'error' ? 'alert' : 'info'} size={16} />
          <span className="toast-text">{t.text}</span>
          {t.action && (
            <Button size="sm" variant="ghost" onClick={() => { t.action?.onClick(); dismissToast(t.id); }}>
              {t.action.label}
            </Button>
          )}
          <IconButton icon="x" label="Dismiss" size="sm" onClick={() => dismissToast(t.id)} />
        </div>
      ))}
    </div>
  );
}

// --- Misc hooks -------------------------------------------------------------

/** Track an async action's busy + error state for one control. */
/**
 * Clear an action's error once what it acted on is edited: the error of a
 * failed save stayed under a value changed since, and after a Reset to the
 * saved one (only Settings cleared its own).
 */
export function useClearOnChange(action: { clearError: () => void }, deps: unknown[]): void {
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    action.clearError();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

export function useAction<A extends unknown[]>(fn: (...args: A) => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // An action that fails after its page is gone -- Save, then a sidebar
  // link while it is on its way (no guard asks then) -- set an error no
  // one would see: the change was lost without a word (round 19). It
  // comes up as a toast instead.
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const run = useCallback(
    async (...args: A) => {
      setBusy(true);
      setError(null);
      try {
        await fn(...args);
      } catch (e) {
        if (mounted.current) setError(errorMessage(e));
        else toast.error(`Couldn't finish what you started on the page you left: ${errorMessage(e)}`);
      } finally {
        setBusy(false);
      }
    },
    [fn],
  );
  return { run, busy, error, clearError: () => setError(null) };
}
