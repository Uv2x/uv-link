/** Which TV is selected: the viewer's choice, or the TV they last cast to. */

const LAST_TV_KEY = 'uvlink.lastTv.v1';

export function readLastTv(): string | null {
  try {
    return localStorage.getItem(LAST_TV_KEY);
  } catch {
    return null;
  }
}

export function rememberLastTv(id: string): void {
  try {
    localStorage.setItem(LAST_TV_KEY, id);
  } catch {
    // Storage blocked: the TV just isn't remembered.
  }
}

/**
 * Keeps the current choice while that TV is online, else goes back to the last TV cast to. Any other
 * device is only selected by itself before the first cast ever: later, a screen someone else added
 * must be chosen on purpose, so the picture never goes to a device the viewer didn't pick.
 */
export function pickReceiver(online: ReadonlyArray<{ id: string }>, selectedId: string, lastId: string | null): string {
  const isOnline = (id: string | null) => id !== null && online.some((tv) => tv.id === id);
  if (isOnline(selectedId)) return selectedId;
  if (isOnline(lastId)) return lastId!;
  return lastId === null && online.length === 1 ? online[0].id : '';
}
