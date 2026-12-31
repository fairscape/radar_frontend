// Cold-start mode (test site, 2026-12-14; backend rag_lib/coldstart.py): one day of new PubMed papers per scan,
// the day's N papers closest to the seeds (the encoder in use, GTE-Large since 12-31; nearest seed) until the interest has an LR model, then the N the
// LR finds most probable (user 12-17: top N, no threshold); a blind list labeled with Save / Dismiss.
import { apiGet, apiPost } from '../client';
import { useQuery } from '../../lib/query';

export type ColdModel = 'specter2' | 'medcpt' | 'gte_large';
export type Thresholds = Record<ColdModel, number>;
export const COLD_MODELS: ColdModel[] = ['specter2', 'medcpt', 'gte_large'];
export const COLD_MODEL_NAMES: Record<ColdModel, string> = { specter2: 'SPECTER2', medcpt: 'MedCPT', gte_large: 'GTE-Large' };
/** the encoder(s) in use, as the server reports them (user 12-31: GTE-Large by default; SPECTER2 12-17 to 12-31) */
export const coldEncoderName = (models?: ColdModel[]): string =>
  (models?.length ? models : (['gte_large'] as ColdModel[])).map((m) => COLD_MODEL_NAMES[m] ?? m).join(', ');

export interface ColdStatus { enabled: boolean; days?: string[]; latestDay?: string | null; /** the day a new interest starts with */ startDay?: string | null; models?: ColdModel[]; /** papers each list recommends a day (its N best) */ dayN?: number; error?: string }
export interface ColdDay {
  /** a day of 12-17 afternoon the LR model (this version) recommended none of, for which the user chose the nearest-seed list */
  fallback?: { version: number; cutoff: number } | null;
  day: string; items: number; labeled: number; done: boolean; locked: boolean;
  /** the rule the day's lists were made with: { top: N } (each list its N best); before 12-17 evening, per-encoder thresholds */
  rule: { top?: number } & Partial<Thresholds>;
  /** per list: an encoder's nearest-seed list ("specter2") and, from the interest's first saved paper on, its LR list ("lr:specter2") */
  results: Record<string, ColdListResult> | null;
  /** whether this day has LR lists */
  lr: boolean;
  /** what each encoder's LR was trained on; shown once the day is fully labeled */
  train: Record<ColdModel, ColdTrain> | null;
}
export interface ColdListResult { shown: number; interested: number; precision: number | null; /** the list's first LR_K papers (best first) */ top?: { n: number; interested: number; precision: number | null } }
/** what the LR model the day was recommended with learned from: seeds + saved (positive), dismissed + ``random`` new papers of the interest's days (negative, from 12-17; ``unsaved`` = papers listed but not saved, 12-16 to 12-17) */
export interface ColdTrain { seeds: number; saved: number; dismissed: number; unsaved?: number; /** days written before 12-16's change */ random?: number; missing: number; version?: number; skipped?: boolean; /** days of 12-17 afternoon: the LR recommended the papers at or above this probability, at most `cap` */ cutoff?: number; cap?: number; /** days whose papers could not be read that night (no random negatives from them; retrained the next night) */ days_skipped?: string[] }
export const COLD_LR_K = 10;
/** the LR model the next Scan now uses; trained by Train now or at night, only after the labels changed (user 12-16/17) */
export interface ColdModelStatus {
  version: number | null; trainedAt: string | null; train: Record<ColdModel, ColdTrain> | null;
  /** whether Scan now recommends with it (an encoder in use was trained, not skipped for one kind of example) */
  usable?: boolean;
  /** trained, but only with encoders no longer in use (user 12-31: SPECTER2 -> GTE-Large); empty otherwise */
  otherEncoders?: ColdModel[];
  /** the labels (saved or dismissed papers, seeds) changed since the current model: Train now or tonight updates it */
  pending: boolean;
  /** being trained right now: Scan now is paused */
  training: boolean;
  nextTrainingAt: string | null;
}
export interface ColdResults { dayN?: number; days: ColdDay[]; model?: ColdModelStatus; /** the encoders in use */ models?: ColdModel[] }
/** an encoder's display name, also for a list key ("lr:specter2") */
export const coldListName = (key: string) => {
  const lr = key.startsWith('lr:');
  const m = (lr ? key.slice(3) : key) as ColdModel;
  return `${COLD_MODEL_NAMES[m] ?? m} · ${lr ? 'LR' : 'nearest seed'}`;
};

// Known outside React too (where to go after saving): set when the status arrives.
let coldOn = false;
export const isColdMode = () => coldOn;
export const getColdStatus = () => apiGet<ColdStatus>('/api/coldstart/status').then((s) => {
  coldOn = s.enabled === true;
  return s;
});
/** Train now (user 12-17): the interest's LR model from its labels right away; trained=false when nothing changed */
export const trainColdNow = (slug: string) =>
  apiPost<{ trained: boolean; model: ColdModelStatus }>(`/api/coldstart/${encodeURIComponent(slug)}/train`);
export const getColdResults = (slug: string) => apiGet<ColdResults>(`/api/coldstart/${encodeURIComponent(slug)}/results`);

/** whether the site runs in cold-start mode (asked once per page load) */
export function useColdStatus() {
  return useQuery('coldstart/status', getColdStatus, { once: true });
}
export function useColdMode(): boolean {
  return useColdStatus().data?.enabled === true;
}

/** one day's saved labels: the training data it gives (Save labels, user 12-18) */
export interface ColdDaySummary { day: string; items: number; interested: number; notInterested: number; unlabeled: number }
export interface SaveLabelsResult { changed: number; days: ColdDaySummary[]; model: ColdModelStatus }

/** Save labels (user 12-18): write the interest's draft labels at once; only saved labels train its model */
export function saveColdLabels(slug: string, labels: { card_id: string; state: 'saved' | 'dismissed' | null }[]): Promise<SaveLabelsResult> {
  return apiPost<SaveLabelsResult>(`/api/coldstart/${encodeURIComponent(slug)}/labels`, { labels });
}

/** Reclassify (user 12-18): the current LR model's probabilities on one of the interest's days, read only; the page applies the threshold */
export interface ReclassifyPaper { id: string; title: string | null; probability: number | null; label?: 'saved' | 'dismissed' | null }
export interface ReclassifyResult {
  day: string; encoder: ColdModel; modelVersion: number; modelTrainedAt: string;
  /** labels saved since the model was trained: Train now first to include them */
  pending: boolean;
  /** at most this many of the day's labels were in the model's training data */
  dayLabelsInTraining: number;
  /** the day's candidates (seeds and papers labeled on other days left out) */
  candidates: number;
  /** every candidate's probability, highest first */
  probabilities: number[];
  /** the day's listed papers, most probable first; probability null: no longer a candidate */
  listed: ReclassifyPaper[];
  /** the most probable candidates not on the day's list */
  others: ReclassifyPaper[];
}
export const reclassifyColdDay = (slug: string, day: string | null) =>
  apiGet<ReclassifyResult>(`/api/coldstart/${encodeURIComponent(slug)}/reclassify${day ? `?day=${encodeURIComponent(day)}` : ''}`);
