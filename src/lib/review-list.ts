/**
 * Today's customers, in this browser only (localStorage). Names and numbers are never sent to GMBmirror: nothing in this
 * file or in components/ReviewRequests.tsx may pass them to a server action, a request or an address of ours.
 * One list per account and location. It is deleted when the local date changes (the next time the app is opened), on log
 * out, and when another account is used in the same browser.
 */
export type Row = { at: string; name: string; phone: string; code?: string; clicked?: boolean };
type Stored = { date: string; rows: Row[] };

const PREFIX = "gmbmirror:review-requests:";
export const listKey = (userId: string, loc: string) => `${PREFIX}${userId}:${loc}`;

export const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Storage can be switched off or full. The page then works without remembering the list. */
function quietly<T>(fn: () => T, fallback: T): T {
  try { return fn(); } catch { return fallback; }
}

function stored(key: string): Stored | null {
  return quietly(() => {
    const v = JSON.parse(localStorage.getItem(key) ?? "null") as Stored | null;
    return v && typeof v.date === "string" && Array.isArray(v.rows) ? v : null;
  }, null);
}

/** Today's rows, newest first. A list of another day is deleted. */
export function readList(key: string): Row[] {
  const v = stored(key);
  if (v?.date === localDate()) return v.rows;
  quietly(() => localStorage.removeItem(key), undefined);
  return [];
}

/** Returns whether the browser kept it. */
export function writeList(key: string, rows: Row[]): boolean {
  return quietly(() => { localStorage.setItem(key, JSON.stringify({ date: localDate(), rows } satisfies Stored)); return true; }, false);
}

/** Deletes every list that is not this account's of today. Without an account: every list. */
export function clearLists(keepUserId?: string) {
  quietly(() => {
    for (const k of Object.keys(localStorage)) {
      if (!k.startsWith(PREFIX)) continue;
      if (!keepUserId || !k.startsWith(`${PREFIX}${keepUserId}:`) || stored(k)?.date !== localDate()) localStorage.removeItem(k);
    }
  }, undefined);
}
