/**
 * Cold-start mode's draft labels (user 12-18). A label given on a card is a draft, kept in this tab only, until the
 * user clicks Save labels; the drafts are then written at once (POST /api/coldstart/{slug}/labels) and become the
 * interest's training data (Train now and the night's training use only saved labels). Leaving the feed, moving to
 * another day or interest, Scan now or Train now with drafts asks: save them, leave without saving (they are dropped),
 * or cancel. Closing or reloading the tab gets the browser's own question; drafts are lost then (accepted, user 12-18).
 */
import { useSyncExternalStore } from 'react';
import { saveColdLabels, type ColdDaySummary } from '../api/endpoints/coldstart';
import type { CardState } from '../types/radar';
import { addLeaveGuard } from './router';
import { errorMessage, plural } from './format';
import { invalidate } from './query';
import { toast } from './toast';
import { saveDiscardDialog } from '../ui';

export interface Draft { profile: string; cardId: string; state: CardState; server: CardState }
const key = (profile: string, cardId: string) => `${profile}\u0000${cardId}`;

let drafts = new Map<string, Draft>();
// labels just saved, shown until the feed's next read has them (or the card flashed back to unlabeled meanwhile)
let justSaved = new Map<string, CardState>();
const listeners = new Set<() => void>();
let stopGuard: (() => void) | null = null;
let saving: Promise<boolean> | null = null;

function changed(next: Map<string, Draft>) {
  drafts = next;
  // every way out of the page asks while there are drafts (router guards also cover closing the tab)
  if (drafts.size && !stopGuard) {
    stopGuard = addLeaveGuard(async () => {
      const ok = await resolveDrafts('leave');
      // the router drops a guard that said yes: forget it here too, so drafts given afterwards register a new one
      if (ok) stopGuard = null;
      return ok;
    }, 'cold-drafts', undefined, () => drafts.size > 0);
  }
  if (!drafts.size && stopGuard) { stopGuard(); stopGuard = null; }
  listeners.forEach((l) => l());
}

/** A label given on a card: a draft; back to what the server holds, no draft at all. */
export function setDraft(profile: string, cardId: string, state: CardState, server: CardState): void {
  const next = new Map(drafts);
  if (state === server) next.delete(key(profile, cardId));
  else next.set(key(profile, cardId), { profile, cardId, state, server });
  changed(next);
}

export function draftOf(profile: string, cardId: string): Draft | undefined { return drafts.get(key(profile, cardId)); }
/** a label saved since the feed was last read; the feed drops these once it has read the server again */
export function justSavedState(k: string): CardState | undefined { return justSaved.get(k); }
/** the feed read the server again: a just-saved label it now shows is no longer needed (one still in flight stays) */
export function forgetJustSaved(serverState: (k: string) => CardState | undefined): void {
  if (!justSaved.size) return;
  const next = new Map(justSaved);
  for (const [k, s] of justSaved) if (serverState(k) === s) next.delete(k);
  justSaved = next;
}
export function draftCount(): number { return drafts.size; }
export function discardDrafts(): void { if (drafts.size) changed(new Map()); }

export function useColdDrafts(): Map<string, Draft> {
  return useSyncExternalStore((cb) => { listeners.add(cb); return () => listeners.delete(cb); }, () => drafts, () => drafts);
}

function summaryText(name: string, days: ColdDaySummary[]): string {
  const ds = days.map((d) => `${d.day}: ${d.interested} saved, ${d.notInterested} dismissed`
    + (d.unlabeled ? `, ${d.unlabeled} not labeled` : '')).join('; ');
  return `Labels saved for "${name}" (${ds}). Train now uses them; so does the night's training.`;
}

/** Save labels: every draft, one call per interest. True when all were saved; drafts that failed stay. */
export function saveDrafts(names: Record<string, string> = {}): Promise<boolean> {
  if (saving) return saving;
  saving = (async () => {
    const byProfile = new Map<string, Draft[]>();
    for (const d of drafts.values()) byProfile.set(d.profile, [...(byProfile.get(d.profile) ?? []), d]);
    let ok = true;
    for (const [profile, list] of byProfile) {
      try {
        const days = new Map<string, ColdDaySummary>();
        for (let i = 0; i < list.length; i += 500) {         // the server takes 500 a call; a day can list more
          const part = list.slice(i, i + 500);
          const res = await saveColdLabels(profile, part.map((d) => ({ card_id: d.cardId, state: d.state })));
          for (const d of res.days) days.set(d.day, d);
          forgetDrafts(part);
        }
        toast.success(summaryText(names[profile] ?? profile, [...days.values()].sort((a, b) => a.day.localeCompare(b.day))));
      } catch (e) {
        ok = false;
        toast.error(`Couldn't save the labels of "${names[profile] ?? profile}": ${errorMessage(e)}`);
      }
    }
    // the feed, the Vault (a saved paper is listed there), the results panel and the model's state
    invalidate('profiles', 'vault', 'coldresults/', 'coldreclassify/', 'radar');
    return ok;
  })();
  return saving.finally(() => { saving = null; });
}

/** drafts just written: shown as saved until the feed reads them back, then no longer drafts */
function forgetDrafts(list: Draft[]): void {
  const next = new Map(drafts);
  justSaved = new Map(justSaved);
  for (const d of list) {
    justSaved.set(key(d.profile, d.cardId), d.state);
    // a card relabeled while the save was on its way keeps its newer draft
    if (next.get(key(d.profile, d.cardId))?.state === d.state) next.delete(key(d.profile, d.cardId));
  }
  changed(next);
}

let names: Record<string, string> = {};
/** the interests' names, for the messages (the feed keeps them current) */
export function setDraftNames(n: Record<string, string>): void { names = n; }

/**
 * Before leaving, moving to another day, Scan now or Train now: with drafts, ask. True: go on (saved, or dropped);
 * false: stay. ``why`` words the question.
 */
export async function resolveDrafts(why: 'leave' | 'day' | 'scan' | 'train'): Promise<boolean> {
  if (!drafts.size) return true;
  const n = drafts.size;
  const what = { leave: 'Going on', day: 'Showing another day', scan: 'Scanning the next day', train: 'Training' }[why];
  const choice = await saveDiscardDialog({
    title: `${plural(n, 'label')} not saved`,
    body: (
      <p>
        {plural(n, 'label')} you gave {n === 1 ? 'is' : 'are'} not saved yet. Only saved labels are training
        data{why === 'train' ? ', so Train now would not use them' : ''}. {what} without saving drops them.
      </p>
    ),
    saveLabel: 'Save labels',
    discardLabel: 'Don\u2019t save',
  });
  if (choice === 'cancel') return false;
  if (choice === 'discard') { discardDrafts(); return true; }
  return saveDrafts(names);
}
