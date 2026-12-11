// src/app/theme.js -- system, dark or light.  Dark is the default; the choice
// is this browser's (localStorage), applied as the `dark` class on <html>.

import { useEffect, useState } from 'react';

const KEY = 'clanker.appearance';
export const APPEARANCE_MODES = ['system', 'dark', 'light'];

function read() {
  try {
    const v = globalThis.localStorage && globalThis.localStorage.getItem(KEY);
    return APPEARANCE_MODES.includes(v) ? v : 'dark';
  } catch (e) {
    return 'dark';
  }
}

function apply(mode) {
  const doc = globalThis.document;
  if (!doc) return;
  const prefersDark = globalThis.matchMedia ? globalThis.matchMedia('(prefers-color-scheme: dark)').matches : true;
  const dark = mode === 'dark' || (mode === 'system' && prefersDark);
  doc.documentElement.classList.toggle('dark', dark);
  const meta = doc.querySelector('meta[name="theme-color"]:not([media])') || null;
  if (meta) meta.setAttribute('content', dark ? '#0a0a0f' : '#f7f7f8');
}

export function useAppearance() {
  const [mode, setMode] = useState(read);
  useEffect(() => {
    apply(mode);
    if (mode !== 'system' || !globalThis.matchMedia) return undefined;
    const m = globalThis.matchMedia('(prefers-color-scheme: dark)');
    const on = () => apply('system');
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, [mode]);
  const set = (next) => {
    try {
      globalThis.localStorage.setItem(KEY, next);
    } catch (e) {
      /* private mode: this tab only */
    }
    setMode(next);
  };
  return [mode, set];
}

// Before React: no flash of the wrong palette.
apply(read());
