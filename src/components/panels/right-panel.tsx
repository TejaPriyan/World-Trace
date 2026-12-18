'use client';
/**
 * Where the intelligence panel sits. On a wide screen it floats at the right edge of the map; on a phone it is a sheet
 * at the bottom. Only one of the two is ever mounted, so a camera never plays twice.
 */
import { useApp, useAppState, useMediaQuery } from '../app-context';
import { ChevronLeft, ChevronRight } from '../icons';
import { OverviewPanel } from './overview';
import { RecordPanel } from './record-panel';

export function RightPanel() {
  const { store } = useApp();
  const panelOpen = useAppState((s) => s.panelOpen);
  const openGroup = useAppState((s) => s.openGroup);
  const hasSelection = useAppState((s) => s.selectedId !== null);
  const desktop = useMediaQuery('(min-width: 1024px)');
  const wide = useMediaQuery('(min-width: 1280px)');

  // The layer panel and this panel share the space. Below 1280 px they take turns; the layer panel wins while it is open.
  const visible = panelOpen && (desktop && wide ? true : openGroup === null);
  const content = hasSelection ? <RecordPanel /> : <OverviewPanel />;

  if (desktop) {
    if (!visible) {
      return (
        <button
          type="button"
          aria-label="Show the intelligence panel"
          onClick={() => store.set({ panelOpen: true, ...(wide ? {} : { openGroup: null }) })}
          className="panel absolute right-3 top-3 z-20 flex h-8 items-center gap-1 px-2 text-[12.5px] text-muted hover:text-fg"
        >
          <ChevronLeft size={14} aria-hidden="true" /> Panel
        </button>
      );
    }
    return (
      <aside aria-label="Intelligence panel" className="panel absolute bottom-3 right-3 top-3 z-20 flex w-[400px] flex-col overflow-hidden">
        <button
          type="button"
          aria-label="Hide the intelligence panel"
          onClick={() => store.set({ panelOpen: false })}
          className="absolute right-3 top-3 z-10 grid h-7 w-7 place-items-center rounded-md text-muted transition-colors hover:bg-raised hover:text-fg"
        >
          <ChevronRight size={15} aria-hidden="true" />
        </button>
        {content}
      </aside>
    );
  }

  if (!visible) return null;
  return (
    <aside aria-label="Intelligence panel" className="panel absolute inset-x-2 bottom-2 z-20 flex max-h-[62dvh] min-h-[180px] flex-col overflow-hidden">
      <button type="button" aria-label="Hide the intelligence panel" onClick={() => store.set({ panelOpen: false })} className="flex h-7 w-full shrink-0 items-center justify-center">
        <span className="h-1 w-10 rounded-full bg-line" />
      </button>
      {content}
    </aside>
  );
}
