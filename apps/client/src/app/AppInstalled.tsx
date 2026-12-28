// src/app/AppInstalled.tsx -- the way back from GitHub once the team's app (TeamApp.tsx) was given its repositories.

import { useEffect } from 'react';
import { useSearch } from 'wouter';

import { useApp } from './AppContext.tsx';

/** `/account/installed?state=<integration>/<connection>`: it has its repositories, and the person goes on to sign in. */
export function AppInstalled() {
  const { navigate } = useApp();
  const at = /^([\w-]+)\/([\w.~-]+)$/.exec(new URLSearchParams(useSearch()).get('state') ?? '');
  const to = at ? `/account/${at[1]}/${at[2]}` : '/settings';
  useEffect(() => navigate(to, { replace: true }), [navigate, to]);
  return null;
}
