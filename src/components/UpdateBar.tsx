import React, { useCallback, useEffect, useState } from 'react';
import { plainButton, primaryButton } from './ui';
import type { UpdateStatus } from '../shared/updates';

/**
 * Shows the PC app's real update status (GitHub Releases, see server/pcUpdater.ts). Updates
 * download by themselves; this bar reports progress and offers "Restart to update".
 */
export const UpdateBar: React.FC = () => {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [restarting, setRestarting] = useState(false);

  const load = useCallback(() => {
    fetch('/api/update')
      .then((r) => (r.ok ? r.json() : null))
      .then((next: UpdateStatus | null) => {
        if (next?.state) setStatus(next);
      })
      .catch(() => {});
  }, []);

  useEffect(load, [load]);

  // Poll quickly while checking or downloading, slowly otherwise.
  const active = status?.state === 'checking' || status?.state === 'downloading';
  useEffect(() => {
    const timer = setInterval(load, active ? 1000 : 30_000);
    return () => clearInterval(timer);
  }, [active, load]);

  const post = async (path: string): Promise<boolean> => {
    setBusy(true);
    try {
      const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const next = (await res.json()) as UpdateStatus;
      if (next?.state) setStatus(next);
      return res.ok;
    } catch {
      return false;
    } finally {
      setBusy(false);
    }
  };

  const install = async () => {
    if (await post('/api/update/install')) setRestarting(true);
  };

  if (!status) return null;

  const { state, currentVersion, latestVersion, progress, error, releaseUrl, checkedAt, canControl } = status;
  const checkedTime = checkedAt
    ? new Date(checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : null;

  let message: string;
  let tone = 'text-muted';
  if (restarting) {
    message = `Installing ${latestVersion}. Uv Link restarts in a moment.`;
    tone = 'text-fg';
  } else if (state === 'disabled') {
    message = 'Updates come with the installed PC app';
  } else if (state === 'checking') {
    message = 'Checking for updates…';
  } else if (state === 'downloading') {
    message = `Downloading ${latestVersion}, ${progress != null ? Math.round(progress * 100) : 0}%`;
  } else if (state === 'ready') {
    message = `Version ${latestVersion} is ready. It installs when you restart or close Uv Link.`;
    tone = 'text-fg';
  } else if (state === 'error') {
    message = `Couldn't update: ${error}`;
    tone = 'text-warn';
  } else if (state === 'up-to-date') {
    message = `Up to date${checkedTime ? `, checked at ${checkedTime}` : ''}`;
  } else {
    message = 'Updates itself automatically';
  }

  return (
    <div data-testid="update-bar" className="min-h-9 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-muted">
      <span>Uv Link {currentVersion}</span>
      <span data-testid="update-status" role="status" className={tone}>
        {message}
      </span>
      {releaseUrl && latestVersion && (state === 'downloading' || state === 'ready') && (
        <a href={releaseUrl} target="_blank" rel="noreferrer" className="text-accent hover:text-accent-strong underline underline-offset-2">
          What&apos;s new
        </a>
      )}
      {canControl && !restarting && state === 'ready' && (
        <button type="button" onClick={install} disabled={busy} data-testid="update-install" className={`${primaryButton} px-4 py-1.5`}>
          Restart to update
        </button>
      )}
      {canControl && !restarting && state !== 'ready' && (
        <button
          type="button"
          onClick={() => void post('/api/update/check')}
          disabled={busy || active}
          data-testid="update-check"
          className={`${plainButton} px-3 py-1.5`}
        >
          {state === 'error' ? 'Try again' : 'Check for updates'}
        </button>
      )}
    </div>
  );
};
