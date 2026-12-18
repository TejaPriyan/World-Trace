'use client';
/**
 * Small interface building blocks in the shadcn style: plain components, Tailwind classes, class-variance-authority
 * for variants. No dialog or menu library: the modal is the browser's own <dialog>, which brings focus trapping and
 * the Escape key with it.
 */
import { cva } from 'class-variance-authority';
import type { VariantProps } from 'class-variance-authority';
import { useEffect, useRef } from 'react';
import type { ButtonHTMLAttributes, KeyboardEvent as ReactKeyboardEvent, ReactNode, Ref } from 'react';
import { cn } from '@/lib/cn';
import { X } from '../icons';

const buttonVariants = cva(
  'inline-flex select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-md border text-[12.5px] font-medium transition-colors active:translate-y-[0.5px] disabled:pointer-events-none disabled:opacity-45',
  {
    variants: {
      variant: {
        solid: 'border-observed/45 bg-observed/15 text-observed hover:border-observed/65 hover:bg-observed/25',
        ghost: 'border-transparent text-muted hover:bg-raised hover:text-fg',
        outline: 'border-line bg-panel/40 text-fg hover:border-muted/50 hover:bg-raised',
        danger: 'border-danger/45 bg-danger/5 text-danger hover:border-danger/70 hover:bg-danger/15',
      },
      size: { sm: 'h-7 px-2', md: 'h-8 px-3', icon: 'h-8 w-8', iconSm: 'h-7 w-7' },
    },
    defaultVariants: { variant: 'outline', size: 'md' },
  },
);

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & VariantProps<typeof buttonVariants> & { ref?: Ref<HTMLButtonElement> };

export function Button({ className, variant, size, type = 'button', ...props }: ButtonProps) {
  return <button type={type} className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}

/** A small coloured label. The colour is a palette hex (trust, freshness, health, camera media type). */
export function Badge({ color, children, title, className }: { color: string; children: ReactNode; title?: string; className?: string }) {
  return (
    <span
      title={title}
      className={cn('inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-sm border px-1.5 py-px text-[10.5px] font-semibold uppercase leading-4 tracking-wide', className)}
      style={{ color, borderColor: `${color}66`, background: `${color}1a` }}
    >
      {children}
    </span>
  );
}

/** A small filled dot for status. Carries a text alternative, because colour alone is not a message. */
export function Dot({ color, label, className }: { color: string; label: string; className?: string }) {
  return <span role="img" aria-label={label} title={label} className={cn('inline-block h-2 w-2 shrink-0 rounded-full', className)} style={{ background: color }} />;
}

export function Switch({ checked, onChange, label, disabled, className }: { checked: boolean; onChange: (next: boolean) => void; label: string; disabled?: boolean; className?: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative inline-flex h-6 w-10 shrink-0 items-center rounded-full border transition-colors disabled:opacity-45',
        checked ? 'border-observed/60 bg-observed/30 hover:bg-observed/35' : 'border-line bg-raised hover:border-muted/60',
        className,
      )}
    >
      <span className={cn('inline-block h-[18px] w-[18px] rounded-full shadow-xs transition-transform', checked ? 'translate-x-[18px] bg-observed' : 'translate-x-[2px] bg-muted')} />
    </button>
  );
}

/** The look of a text box or a select. */
export const FIELD_CLASS = 'h-8 w-full rounded-md border border-line bg-ink px-2 text-[13px] text-fg placeholder:text-muted transition-colors focus:border-observed/60';

/** A labelled form field with an optional line of help underneath. Pass `htmlFor` for a single control; leave it out for a group. */
export function Field({ label, htmlFor, hint, children }: { label: string; htmlFor?: string; hint?: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      {htmlFor ? (
        <label htmlFor={htmlFor} className="block text-[12.5px] font-medium">
          {label}
        </label>
      ) : (
        <span className="block text-[12.5px] font-medium">{label}</span>
      )}
      {children}
      {hint ? <p className="text-[11.5px] leading-snug text-muted">{hint}</p> : null}
    </div>
  );
}

/** A small either-or choice. Each option is a toggle button, so a screen reader hears which one is pressed. */
export function Segmented<T extends string>({ options, value, onChange, label }: { options: readonly { id: T; label: string }[]; value: T; onChange: (id: T) => void; label: string }) {
  return (
    <div role="group" aria-label={label} className="inline-flex divide-x divide-line overflow-hidden rounded-md border border-line bg-ink/50">
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          aria-pressed={o.id === value}
          onClick={() => onChange(o.id)}
          className={cn('h-7 px-2.5 text-[12.5px] font-medium transition-colors', o.id === value ? 'bg-observed/15 text-observed' : 'text-muted hover:bg-raised hover:text-fg')}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export interface TabItem {
  id: string;
  label: string;
  count?: number;
}

export function Tabs({ tabs, value, onChange, label }: { tabs: readonly TabItem[]; value: string; onChange: (id: string) => void; label: string }) {
  const btnRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const activeIdx = tabs.findIndex((t) => t.id === value);
  const focusableIdx = activeIdx >= 0 ? activeIdx : 0;

  const onKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, idx: number): void => {
    if (tabs.length === 0) return;
    let next: number | null = null;
    if (e.key === 'ArrowRight') next = (idx + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    if (next === null) return;
    e.preventDefault();
    const target = tabs[next];
    if (!target) return;
    onChange(target.id);
    btnRefs.current[next]?.focus();
  };

  return (
    <div role="tablist" aria-label={label} className="flex gap-0.5 border-b border-line">
      {tabs.map((t, i) => {
        const selected = t.id === value;
        return (
          <button
            key={t.id}
            ref={(el) => {
              btnRefs.current[i] = el;
            }}
            role="tab"
            type="button"
            aria-selected={selected}
            tabIndex={i === focusableIdx ? 0 : -1}
            onClick={() => onChange(t.id)}
            onKeyDown={(e) => onKeyDown(e, i)}
            className={cn(
              '-mb-px inline-flex min-h-8 items-center gap-1.5 border-b-2 px-2.5 py-1.5 text-[12.5px] font-medium transition-colors',
              selected ? 'border-observed text-fg' : 'border-transparent text-muted hover:bg-raised/40 hover:text-fg',
            )}
          >
            <span>{t.label}</span>
            {typeof t.count === 'number' ? (
              <span className={cn('tnum rounded-full px-1.5 py-px text-[10.5px] leading-tight', selected ? 'bg-observed/15 text-observed' : 'bg-raised text-muted')}>
                {t.count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export function Dialog({ open, onClose, title, children, wide }: { open: boolean; onClose: () => void; title: string; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
      className={cn(
        'm-auto max-h-[100dvh] w-full max-w-none border-0 bg-transparent p-0 max-lg:h-[100dvh]',
        wide ? 'lg:max-w-[980px]' : 'lg:max-w-[640px]',
      )}
    >
      {open ? (
        <div className="panel flex max-h-[100dvh] flex-col overflow-hidden max-lg:h-full max-lg:rounded-none lg:max-h-[86dvh]">
          <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line bg-raised/40 px-4 py-2.5">
            <h2 className="text-[14px] font-semibold tracking-wide">{title}</h2>
            <Button variant="ghost" size="iconSm" aria-label="Close" onClick={onClose}>
              <X size={16} />
            </Button>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
        </div>
      ) : null}
    </dialog>
  );
}

/** A labelled value row used across the panels. */
export function Row({ label, children, note }: { label: string; children: ReactNode; note?: string }) {
  return (
    <div className="grid grid-cols-[minmax(96px,120px)_1fr] gap-x-3 py-[5px] text-[12.5px] sm:grid-cols-[132px_1fr]">
      <dt className="text-muted">{label}</dt>
      <dd className="min-w-0 break-words">
        {children}
        {note ? <span className="mt-0.5 block text-[11.5px] leading-snug text-muted">{note}</span> : null}
      </dd>
    </div>
  );
}

export function Notice({ tone = 'info', children, className }: { tone?: 'info' | 'neutral' | 'caution' | 'danger'; children: ReactNode; className?: string }) {
  const color =
    tone === 'danger'
      ? 'var(--color-danger)'
      : tone === 'caution'
        ? 'var(--color-caution)'
        : tone === 'neutral'
          ? 'var(--color-unverified)'
          : 'var(--color-reported)';
  return (
    <div
      className={cn('rounded-md border px-2.5 py-1.5 text-[12px] leading-snug [overflow-wrap:anywhere]', className)}
      style={{ borderColor: `color-mix(in srgb, ${color} 45%, transparent)`, background: `color-mix(in srgb, ${color} 10%, transparent)` }}
    >
      {children}
    </div>
  );
}
