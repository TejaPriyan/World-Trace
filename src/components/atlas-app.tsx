'use client';
/**
 * The application shell. It creates the store, restores the person's saved choices, starts the live updates, checks
 * alert rules, keeps choices saved, and lays the screen out. Everything on screen reads the store; nothing here draws
 * data itself.
 *
 * The first render, on the server and in the browser, is a plain start-up screen. The saved choices are read in an
 * effect and the real screen is mounted after that, so what the server sent and what the browser draws first agree.
 */
import dynamic from 'next/dynamic';
import { Component, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { clearSelection } from '@/lib/actions';
import { startAlertEngine } from '@/lib/alert-engine';
import type { ClientDeps } from '@/lib/api-client';
import { createAppStore } from '@/lib/app-store';
import type { Dialog } from '@/lib/app-store';
import type { Live, LiveEnv, StreamHandle } from '@/lib/live';
import { createLive } from '@/lib/live';
import { applyPrefs, loadPrefs } from '@/lib/persist';
import { startPersistence } from '@/lib/persist-sync';
import type { LayerId } from '@/lib/ui-layers';
import { AppProvider, useApp, useAppState, useMediaQuery } from './app-context';
import type { AppCtx } from './app-context';
import { CameraWallDialog } from './camera/camera-wall';
import { AlertsDialog } from './dialogs/alerts-dialog';
import { HealthDialog } from './dialogs/health-dialog';
import { HelpDialog } from './dialogs/help-dialog';
import { SettingsDialog } from './dialogs/settings-dialog';
import { ErrorBoundary } from './error-boundary';
import { LayerFlyout, LeftRail } from './left-rail';
import { RightPanel } from './panels/right-panel';
import { StatusBar } from './status-bar';
import { browserStorage } from './storage';
import { Timeline } from './timeline';
import { LogoMark, SEARCH_INPUT_ID, TopBar } from './top-bar';
import { Button } from './ui/primitives';

// MapLibre needs the browser (WebGL, the DOM), so it is never rendered on the server.
const MapView = dynamic(() => import('./map/map-view'), { ssr: false, loading: () => <MapPlaceholder /> });

function MapPlaceholder() {
  return (
    <div className="absolute inset-0 grid place-items-center text-[12.5px] text-muted" role="status">
      Loading the map…
    </div>
  );
}

/** What the live-update engine, the alert checker and the saver need from the browser. */
function browserEnv(): LiveEnv {
  return {
    fetch: (input, init) => window.fetch(input, init),
    now: () => Date.now(),
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: (handle) => window.clearTimeout(handle as number),
    openStream:
      typeof EventSource === 'undefined'
        ? null
        : (url): StreamHandle => {
            const es = new EventSource(url);
            return {
              addEventListener: (type, listener) => es.addEventListener(type, (ev) => listener({ data: (ev as MessageEvent).data })),
              close: () => es.close(),
              get readyState() {
                return es.readyState;
              },
            };
          },
    isHidden: () => document.visibilityState === 'hidden',
    onVisibilityChange: (listener) => {
      document.addEventListener('visibilitychange', listener);
      return () => document.removeEventListener('visibilitychange', listener);
    },
  };
}

function isTypingTarget(t: EventTarget | null): boolean {
  return t instanceof HTMLElement && (t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT');
}

function Splash() {
  return (
    <div className="grid h-dvh place-items-center bg-ink px-6 text-fg">
      <div className="text-center">
        <div className="mx-auto w-fit">
          <LogoMark size={44} />
        </div>
        <h1 className="mt-4 text-[18px] font-semibold tracking-[0.18em]">WORLDTRACE</h1>
        <p className="mt-1 text-[13px] text-muted">The world, in real time.</p>
        <p className="mt-6 text-[12px] text-muted" role="status">
          Starting…
        </p>
        <noscript>
          <p className="mx-auto mt-3 max-w-xs text-[12.5px] text-caution">WORLDTRACE needs JavaScript to draw the map and read live data.</p>
        </noscript>
      </div>
    </div>
  );
}

function DialogCrashOverlay({ onRetry, onDismiss }: { onRetry: () => void; onDismiss: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onDismiss();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onDismiss]);

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-ink/75 p-4 backdrop-blur-[2px]"
      onClick={(e) => {
        if (e.target === e.currentTarget) onDismiss();
      }}
    >
      <div role="alert" className="panel w-full max-w-md border-danger/40 p-4 text-[12.5px] leading-snug">
        <p className="font-semibold text-danger">The dialog stopped working.</p>
        <p className="mt-1 text-muted">The rest of the page is still running. Try again or close the dialog, and reload the page if it keeps happening.</p>
        <div className="mt-3 flex items-center gap-2">
          <Button size="sm" onClick={onRetry}>
            Try again
          </Button>
          <Button size="sm" variant="ghost" onClick={onDismiss}>
            Close dialog
          </Button>
        </div>
      </div>
    </div>
  );
}

interface DialogBoundaryProps {
  dialog: Dialog;
  onDismiss: () => void;
  children: ReactNode;
}
interface DialogBoundaryState {
  failed: boolean;
  failedDialog: Dialog;
}

class DialogErrorBoundary extends Component<DialogBoundaryProps, DialogBoundaryState> {
  override state: DialogBoundaryState = { failed: false, failedDialog: null };

  static getDerivedStateFromError(): Partial<DialogBoundaryState> {
    return { failed: true };
  }

  static getDerivedStateFromProps(props: DialogBoundaryProps, state: DialogBoundaryState): Partial<DialogBoundaryState> | null {
    if (state.failed && state.failedDialog !== props.dialog) {
      return { failed: false, failedDialog: props.dialog };
    }
    if (!state.failed && state.failedDialog !== props.dialog) {
      return { failedDialog: props.dialog };
    }
    return null;
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('WORLDTRACE: the dialog stopped working.', error, info.componentStack);
  }

  private readonly retry = (): void => {
    this.setState({ failed: false });
  };

  private readonly dismiss = (): void => {
    this.props.onDismiss();
    this.setState({ failed: false, failedDialog: null });
  };

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return <DialogCrashOverlay onRetry={this.retry} onDismiss={this.dismiss} />;
  }
}

function Shell() {
  const { store } = useApp();
  const desktop = useMediaQuery('(min-width: 1024px)');
  const dialog = useAppState((s) => s.dialog);
  const dismissDialog = useCallback(() => store.set({ dialog: null }), [store]);
  return (
    <div className="flex h-dvh min-h-0 flex-col bg-ink text-fg">
      <TopBar />
      <main aria-label="Map" className="relative min-h-0 flex-1">
        <ErrorBoundary label="map">
          <MapView />
        </ErrorBoundary>
        {desktop ? <LeftRail variant="side" /> : null}
        <ErrorBoundary label="layer panel">
          <LayerFlyout />
        </ErrorBoundary>
        <ErrorBoundary label="intelligence panel">
          <RightPanel />
        </ErrorBoundary>
      </main>
      {desktop ? null : <LeftRail variant="bottom" />}
      <Timeline />
      <StatusBar />
      <DialogErrorBoundary dialog={dialog} onDismiss={dismissDialog}>
        <HealthDialog />
        <SettingsDialog />
        <AlertsDialog />
        <HelpDialog />
        <CameraWallDialog />
      </DialogErrorBoundary>
    </div>
  );
}

export function AtlasApp() {
  const [store] = useState(() => createAppStore());
  const [ready, setReady] = useState(false);
  const liveRef = useRef<Live | null>(null);
  const deps = useMemo<ClientDeps>(() => ({ fetch: (input, init) => window.fetch(input, init), apiBase: '' }), []);
  const refresh = useCallback((id?: LayerId) => liveRef.current?.refresh(id), []);
  const ctx = useMemo<AppCtx>(() => ({ store, deps, refresh }), [store, deps, refresh]);

  useEffect(() => {
    const storage = browserStorage();
    // Saved choices first, so the first layers read are the ones the person left on.
    store.set(applyPrefs(store.get(), loadPrefs(storage)));
    store.set({ online: navigator.onLine, ...(window.matchMedia('(max-width: 1023px)').matches ? { panelOpen: false } : {}) });

    let mounted = true;
    const env = browserEnv();
    const live = createLive(store, env);
    liveRef.current = live;
    const persistence = startPersistence(store, storage, env);
    const stopAlerts = startAlertEngine(store, env);
    live.start();
    queueMicrotask(() => {
      if (mounted) setReady(true);
    });

    const onOnline = (): void => {
      store.set({ online: true });
      live.refresh();
    };
    const onOffline = (): void => store.set({ online: false });
    const onHidden = (): void => {
      if (document.visibilityState === 'hidden') persistence.flush();
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return;
      const s = store.get();
      const isCmdK = (e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k';
      const isSlash = e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isTypingTarget(e.target);
      if ((isCmdK || isSlash) && s.dialog === null) {
        const search = document.getElementById(SEARCH_INPUT_ID);
        if (!search) return;
        e.preventDefault();
        search.focus();
        if (search instanceof HTMLInputElement) search.select();
        return;
      }
      if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey && s.dialog === null && !isTypingTarget(e.target)) {
        if (document.querySelector('[data-popover-open="true"]')) return;
        if (s.openGroup !== null) {
          e.preventDefault();
          store.set({ openGroup: null });
        } else if (s.selectedId !== null) {
          e.preventDefault();
          clearSelection(store);
        }
      }
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('pagehide', persistence.flush);
    document.addEventListener('visibilitychange', onHidden);
    document.addEventListener('keydown', onKey);

    return () => {
      mounted = false;
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('pagehide', persistence.flush);
      document.removeEventListener('visibilitychange', onHidden);
      document.removeEventListener('keydown', onKey);
      stopAlerts();
      persistence.stop();
      live.stop();
      liveRef.current = null;
    };
  }, [store]);

  return <AppProvider value={ctx}>{ready ? <Shell /> : <Splash />}</AppProvider>;
}
