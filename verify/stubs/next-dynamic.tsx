/**
 * SANDBOX STAND-IN for next/dynamic. It is NOT Next.js. It gives atlas-app.tsx the same shape (a loader, an `ssr`
 * flag, a `loading` component) using React.lazy and Suspense. The sandbox has no Next.js to run.
 */
import { createElement, lazy, Suspense } from 'react';
import type { ComponentType } from 'react';

interface Options {
  ssr?: boolean;
  loading?: ComponentType;
}

export default function dynamic<P extends object>(loader: () => Promise<{ default: ComponentType<P> } | ComponentType<P>>, options: Options = {}): ComponentType<P> {
  const Lazy = lazy(async () => {
    const mod = await loader();
    return { default: ((mod as { default?: ComponentType<P> }).default ?? mod) as ComponentType<P> };
  });
  const Loading = options.loading;
  return function Dynamic(props: P) {
    return createElement(Suspense, { fallback: Loading ? createElement(Loading) : null }, createElement(Lazy as ComponentType<any>, props));
  };
}
