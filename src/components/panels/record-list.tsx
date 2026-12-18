'use client';
import type { ReactNode } from 'react';
import type { WtRecord } from '@/core/types';
import { cn } from '@/lib/cn';
import { oneLiner } from '@/lib/describe';
import { markerColor } from '@/lib/features';
import { formatAgo } from '@/lib/format';
import type { Units } from '@/lib/format';

/** One record in a list: a coloured dot, its title, a one-line summary and how old it is. Clicking selects it. */
export function RecordRow({
  rec,
  nowMs,
  units,
  onSelect,
  selected = false,
  trailing,
}: {
  rec: WtRecord;
  nowMs: number;
  units: Units;
  onSelect: (rec: WtRecord) => void;
  selected?: boolean;
  trailing?: ReactNode;
}) {
  const iso = rec.observedAt ?? rec.publishedAt;
  const color = markerColor(rec);
  return (
    <li>
      <button
        type="button"
        onClick={() => onSelect(rec)}
        aria-current={selected ? 'true' : undefined}
        className={cn(
          'flex min-h-9 w-full items-start gap-2 rounded-md border border-transparent px-2 py-1.5 text-left transition-colors hover:bg-raised',
          selected && 'border-observed/40 bg-raised',
        )}
      >
        <span
          className="mt-[5px] h-2 w-2 shrink-0 rounded-full"
          style={{ background: color, boxShadow: `0 0 0 2px ${color}24` }}
          aria-hidden="true"
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12.5px] font-medium leading-snug text-fg">{rec.title}</span>
          <span className="block truncate text-[11.5px] leading-snug text-muted">{oneLiner(rec, { units, nowMs })}</span>
        </span>
        <span className="tnum shrink-0 pt-0.5 text-[11px] text-muted">{iso ? formatAgo(iso, nowMs) : ''}</span>
        {trailing}
      </button>
    </li>
  );
}

/** A heading with an optional count, used above lists in the panels. */
export function SectionTitle({ children, count, right }: { children: ReactNode; count?: number; right?: ReactNode }) {
  return (
    <div className="mb-1.5 flex items-center justify-between gap-2">
      <h3 className="kicker flex items-center gap-1.5">
        <span>{children}</span>
        {typeof count === 'number' ? (
          <span className="tnum rounded-full border border-line bg-raised px-1.5 py-px text-[10px] font-medium normal-case tracking-normal text-fg/85">
            {count}
          </span>
        ) : null}
      </h3>
      {right}
    </div>
  );
}
