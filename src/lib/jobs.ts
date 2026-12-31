/**
 * Background job tracker.
 *
 * Scans, dry-runs and Prosopia imports run on the server for minutes.
 * This store remembers every job the user started (sessionStorage, so a
 * reload keeps it), polls each running one, and tells the rest of the
 * app when something finishes. Pages render ``useJobs()`` in a status
 * strip so "what is happening right now" is always visible.
 */
import { useSyncExternalStore } from 'react';
import { backfill as backfillApi, gatherNow, listProfileRuns, type GatherRunStatus } from '../api/endpoints/profiles';
import { getProsopiaImportStatus, startOrcidImport as postOrcidImport, startProsopiaImport } from '../api/endpoints/prosopia';
import { startResearcherImport as postResearcherImport } from '../api/endpoints/researchers';
import type { ResearcherSource } from '../types/researchers';
import { getDraftDryRunStatus, startDraftDryRun, type DraftDryRun } from '../api/endpoints/wizard';
import type { ProsopiaImportResult } from '../types/prosopia';
import type { YearSpan } from '../types/radar';
import { ApiError, onSessionLost } from '../api/client';
import { errorMessage, parseServerTime, plural } from './format';
import { invalidate } from './query';
import { toast } from './toast';
import { getColdResults, isColdMode } from '../api/endpoints/coldstart';
import { confirmDialog } from '../ui';
import { resolveDrafts } from './coldDrafts';

export type JobKind = 'scan' | 'dryrun' | 'import';
export type JobStatus = 'running' | 'done' | 'error';

export interface Job {
  id: string;
  kind: JobKind;
  runId: number;
  /** Interest slug (draft slug for imports / dry-runs), or ``researcher:<id>`` for a profile import. */
  profileKey: string;
  profileName: string;
  /** Set for an import into a stored profile rather than a draft. */
  researcherId?: number | null;
  /**
   * True when the server did not start anything: an import of this person
   * was already in flight, so this job tracks *that* run and the selection
   * just submitted was discarded. Without carrying it here the UI would
   * report progress for works the server never saw.
   */
  joinedExisting?: boolean;
  /** A backfill's years, e.g. "2018–now", shown in place of "last N days". */
  yearsLabel?: string;
  startedAt: number;
  finishedAt: number | null;
  status: JobStatus;
  step: string | null;
  nProcessed: number | null;
  nTotal: number | null;
  message: string | null;
  /** When the current step began and what ``nProcessed`` read then — the
   *  base for the rate / time-left estimate in ``jobEstimate``. */
  stepStartedAt: number | null;
  stepBase: number | null;
  error: string | null;
  /** One line for the status strip once finished. */
  summary: string | null;
  /** Payload the starting page needs (dry-run scores, import counts). */
  result: DraftDryRun | ProsopiaImportResult | null;
  /** Scan window, for the summary. */
  days: number | null;
  dismissed: boolean;
}

const STORAGE_KEY = 'radar.jobs.v1';
const POLL_MS = 2500;
const KEEP_FINISHED_MS = 60 * 60 * 1000;
const MAX_POLL_FAILURES = 6;

const STEP_LABELS: Record<JobKind, Record<string, string>> = {
  scan: {
    loading_profile: 'Loading interest',
    fetching: 'Querying OpenAlex',
    embedding: 'Embedding candidates',
    reranking: 'Reranking',
    persisting: 'Saving results',
    done: 'Done',
  },
  dryrun: {
    loading_profile: 'Loading seeds',
    fetching: 'Querying OpenAlex',
    embedding: 'Embedding candidates',
    persisting: 'Finishing',
    done: 'Done',
  },
  import: {
    fetching_profile: 'Fetching profile',
    resolving: 'Resolving papers',
    embedding: 'Embedding seeds',
    attaching: 'Attaching seeds',
    done: 'Done',
  },
};

export function stepLabel(job: Pick<Job, 'kind' | 'step' | 'status'>): string {
  if (job.status === 'done') return 'Done';
  if (job.status === 'error') return 'Failed';
  if (!job.step) return 'Starting';
  return STEP_LABELS[job.kind][job.step] ?? job.step.replace(/_/g, ' ');
}

export function kindLabel(kind: JobKind): string {
  return kind === 'scan' ? 'Scan' : kind === 'dryrun' ? 'Trial scan' : 'Import';
}

let jobs: Job[] = load();
const listeners = new Set<() => void>();
const failures = new Map<string, number>();
const inflight = new Set<string>();
// Bumped by resetJobs(): a poll in flight when the identity changed must
// not finish the previous person's job (toast, invalidation) under the new one.
let generation = 0;
let timer: number | null = null;
// No session (expired, or signed out in another tab): polling stops until
// the identity gate is through again (resumeJobs), instead of a 401 every
// 2.5 s on the sign-in page (B1-6). Signing in is a page load, which starts
// afresh anyway.
let paused = false;

function load(): Job[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Job[];
    const cutoff = Date.now() - KEEP_FINISHED_MS;
    return parsed.filter((j) => j.status === 'running' || (j.finishedAt ?? 0) > cutoff);
  } catch {
    return [];
  }
}

function persist() {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(jobs));
  } catch {
    /* ignore quota errors */
  }
}

function setJobs(next: Job[]) {
  jobs = next;
  persist();
  listeners.forEach((l) => l());
  ensurePolling();
}

function patch(id: string, p: Partial<Job>) {
  setJobs(jobs.map((j) => (j.id === id ? { ...j, ...p } : j)));
}

function ensurePolling() {
  const anyRunning = !paused && jobs.some((j) => j.status === 'running');
  if (anyRunning && timer === null) {
    timer = window.setInterval(tick, POLL_MS);
    void tick();
  } else if (!anyRunning && timer !== null) {
    window.clearInterval(timer);
    timer = null;
  }
}

async function tick() {
  for (const job of jobs) {
    if (job.status !== 'running' || inflight.has(job.id)) continue;
    inflight.add(job.id);
    void pollOne(job).finally(() => inflight.delete(job.id));
  }
}

// The server stops treating a run as in flight once it has not reported
// progress for this long (gather_runs.STALE_IMPORT_MINUTES, the scan cutoff):
// drafts can be committed or deleted and another scan started, while a row
// left open by a dead thread stays unfinished until the next restart. The
// client gives it up on the same rule; before, this tab showed it running
// (Next, Delete draft and Scan now disabled) until the backend restarted.
const STALE_MINUTES: Record<JobKind, number> = { scan: 120, dryrun: 30, import: 30 };
const STALE_MESSAGE = 'The job stopped reporting progress and the server no longer treats it as running. Start it again.';

function isStale(job: Job, run: GatherRunStatus): boolean {
  const last = run.progress_updated_at || run.started_at;
  if (!last) return false;
  const t = parseServerTime(last).getTime();
  if (Number.isNaN(t)) return false;
  return Date.now() - t > (STALE_MINUTES[job.kind] ?? 30) * 60_000;
}

function progressFrom(job: Job, run: GatherRunStatus): Partial<Job> {
  const p: Partial<Job> = {
    step: run.current_step,
    nProcessed: run.n_processed,
    nTotal: run.n_total,
    message: run.last_message,
  };
  // A new step restarts the clock: the rate of "embedding" says nothing
  // about "fetching", and a counter that reset would give a negative rate.
  const reset = run.current_step !== job.step || job.stepStartedAt == null || (run.n_processed ?? 0) < (job.stepBase ?? 0);
  if (reset) {
    p.stepStartedAt = Date.now();
    p.stepBase = run.n_processed ?? 0;
  }
  return p;
}

export interface JobEstimate {
  /** Items per second over the current step. */
  perSec: number;
  /** Seconds until the current step's ``nTotal`` at that rate. */
  secondsLeft: number | null;
}

/** Live throughput for a running job, or null until there is enough signal. */
export function jobEstimate(job: Job, now = Date.now()): JobEstimate | null {
  if (job.status !== 'running' || job.stepStartedAt == null || job.stepBase == null || job.nProcessed == null) return null;
  const done = job.nProcessed - job.stepBase;
  const elapsed = (now - job.stepStartedAt) / 1000;
  if (done < 5 || elapsed < 3) return null;
  const perSec = done / elapsed;
  const left = job.nTotal != null && job.nTotal > job.nProcessed ? (job.nTotal - job.nProcessed) / perSec : null;
  return { perSec, secondsLeft: left };
}

export function fmtSeconds(s: number): string {
  const r = Math.max(0, Math.round(s));
  if (r < 60) return `${r}s`;
  const m = Math.floor(r / 60);
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m ${r % 60}s`;
}

async function pollOne(job: Job) {
  const gen = generation;
  try {
    if (job.kind === 'scan') {
      const runs = await listProfileRuns(job.profileKey, 10);
      if (gen !== generation) return;
      const run = runs.find((r) => r.id === job.runId);
      if (!run) throw new Error('run not found');
      answered(job);
      if (!run.finished_at) {
        if (isStale(job, run)) return fail(job, STALE_MESSAGE);
        patch(job.id, progressFrom(job, run));
        return;
      }
      if (run.error?.startsWith('Skipped:')) {
        // Not a failure: the server held the scan back on purpose (another scan of the interest, or its model
        // being trained at night); said as a notice, not a red "failed: Skipped: …" (user 12-16).
        const why = run.error.slice('Skipped:'.length).trim();
        finish(job, { summary: `Not run: ${why}`, result: null });
        toast.info(`Scan of "${job.profileName}" did not run: ${why}`);
        return;
      }
      if (run.error) return fail(job, run.error);
      const fetched = run.n_fetched ?? 0;
      const fresh = run.n_new ?? 0;
      finish(job, {
        summary: `${fetched.toLocaleString()} papers found, ${fresh.toLocaleString()} new`,
        result: null,
      });
      invalidate('radar', 'profiles', 'coldresults/');   // cold-start mode: the panel shows the newest day
      toast.success(`Scan of "${job.profileName}" finished: ${plural(fresh, 'new paper')}.`);
      return;
    }
    if (job.kind === 'dryrun') {
      const status = await getDraftDryRunStatus(job.profileKey, job.runId);
      if (gen !== generation) return;
      answered(job);
      if (!status.run.finished_at) {
        if (isStale(job, status.run)) return fail(job, STALE_MESSAGE);
        patch(job.id, progressFrom(job, status.run));
        return;
      }
      if (status.run.error) return fail(job, status.run.error);
      if (!status.result) return fail(job, 'The trial scan finished without a result.');
      finish(job, {
        summary: `${status.result.scores.length.toLocaleString()} candidates scored`,
        result: status.result,
      });
      return;
    }
    const status = await getProsopiaImportStatus(job.runId);
    if (gen !== generation) return;
    answered(job);
    if (!status.run.finished_at) {
      if (isStale(job, status.run)) return fail(job, STALE_MESSAGE);
      patch(job.id, progressFrom(job, status.run));
      return;
    }
    if (status.run.error) return fail(job, status.run.error);
    const result = status.result;
    // Into a draft: the seeds it gained (a seed already, or a paper with the
    // DOI of one, is not added twice; FUNCTIONAL_SPEC M.4).
    const seeded = job.researcherId == null && typeof result?.seeded === 'number' ? result.seeded : undefined;
    const n = seeded ?? (typeof result?.drafted === 'number' ? result.drafted : undefined);
    finish(job, {
      summary: n != null ? `${plural(n, job.researcherId != null ? 'paper' : 'seed')} imported` : 'Import finished',
      result: result ?? null,
      profileName: job.researcherId != null ? job.profileName : ((result?.name as string | undefined) ?? job.profileName),
    });
    invalidate('profiles', 'vault', 'researchers');
    if (job.researcherId != null) toast.success(`Profile "${job.profileName}" imported${n != null ? `: ${plural(n, 'paper')}` : ''}.`);
  } catch (e) {
    if (gen !== generation) return;
    // A trial scan of a draft since saved or deleted: the draft's status
    // route is gone (404). Nothing failed, and nobody is waiting for it, so
    // it is dropped quietly instead of ending in a "Lost contact" toast.
    if (job.kind === 'dryrun' && e instanceof ApiError && e.status === 404) {
      failures.delete(job.id);
      patch(job.id, { status: 'error', error: 'The draft is no longer there.', finishedAt: Date.now() });
      return;
    }
    // No session (expired, or signed out in another tab): every poll comes
    // back as the login page. The job is still running on the server;
    // the next poll after signing in again picks it up.
    // Polling pauses through onSessionLost (below), which a 401 for no
    // session fires; any 401 is not counted as a failure.
    if (e instanceof ApiError && e.status === 401) return;
    const n = (failures.get(job.id) ?? 0) + 1;
    failures.set(job.id, n);
    if (n >= MAX_POLL_FAILURES) {
      fail(job, `Lost contact with the job: ${errorMessage(e)}`);
    }
  }
}

/**
 * The server answered for ``job``: it is reachable, so earlier misses do
 * not count towards giving up. Only ``MAX_POLL_FAILURES`` in a row do; a
 * two-hour scan used to be reported failed after six blips spread over it,
 * and then never followed to its end (B1-3).
 */
function answered(job: Job) {
  failures.delete(job.id);
}

/** Stop polling while no one is signed in (B1-6). */
export function pauseJobs(): void {
  paused = true;
  if (timer !== null) {
    window.clearInterval(timer);
    timer = null;
  }
}

/** Signed in again: follow the running jobs again. */
export function resumeJobs(): void {
  if (!paused) return;
  paused = false;
  ensurePolling();
}

function finish(job: Job, p: Partial<Job>) {
  failures.delete(job.id);
  patch(job.id, { ...p, status: 'done', finishedAt: Date.now(), step: 'done', error: null });
}

function fail(job: Job, error: string) {
  failures.delete(job.id);
  patch(job.id, { status: 'error', error, finishedAt: Date.now() });
  toast.error(`${kindLabel(job.kind)} of "${job.profileName}" failed: ${error}`);
  // What the server now says about it (a draft's import_error, a
  // researcher's last_error, a run's error) is read at once, not when the
  // 15 s staleness passes.
  invalidate('profiles', 'researchers');
}

function add(job: Job): Job {
  setJobs([...jobs.filter((j) => j.id !== job.id), job]);
  return job;
}

/** The server joined a run already tracked here: that record, with its progress, not a fresh one. */
function addOrJoin(job: Job, joined: boolean): Job {
  const existing = joined ? jobs.find((j) => j.id === job.id && j.status === 'running') : undefined;
  return existing ?? add({ ...job, joinedExisting: joined });
}

/**
 * Drop every job: whoever was signed in before is gone from this tab. The
 * module read sessionStorage and started polling at import, before the
 * identity gate resolved, so clearing the storage key alone left the
 * previous person's jobs in memory (shown in the strip, polled under the
 * new identity, written straight back on the next change).
 */
export function resetJobs(): void {
  generation += 1;
  failures.clear();
  inflight.clear();
  setJobs([]);
}

function base(kind: JobKind, runId: number, profileKey: string, profileName: string): Job {
  return {
    id: `${kind}:${profileKey}:${runId}`,
    kind,
    runId,
    profileKey,
    profileName,
    startedAt: Date.now(),
    finishedAt: null,
    status: 'running',
    step: null,
    nProcessed: null,
    nTotal: null,
    message: null,
    stepStartedAt: null,
    stepBase: null,
    error: null,
    summary: null,
    result: null,
    days: null,
    dismissed: false,
  };
}

// What one scan takes from OpenAlex (backend gatherers.openalex.PER_TOPIC and
// years.BACKFILL_PER_YEAR; FUNCTIONAL_SPEC S.1), for the copy.
export const SCAN_PER_TOPIC = 40;
export const PER_YEAR = 40;

// --- public API -------------------------------------------------------------

/**
 * Cold-start mode (user 12-16): the LR model is trained at night. While the night's training runs, Scan now is
 * refused with the reason; with labels not yet in the model, the user is told what the next day will use and
 * chooses whether to scan now anyway. null: the user chose to wait.
 */
async function coldScanCheck(profile: { key: string; name: string }): Promise<boolean> {
  let m;
  try {
    m = (await getColdResults(profile.key)).model;
  } catch (e) {
    // no scan without knowing the model's state (user 12-16): it may be training
    throw new Error(`Couldn't check the state of "${profile.name}"'s model, so no scan was started (${errorMessage(e)}). Try again in a moment.`);
  }
  if (!m) return true;
  if (m.training) throw new Error(`"${profile.name}"'s model is being trained (Train now or the night's training). Scan now is paused until it finishes; try again shortly.`);
  if (!m.pending) return true;
  if (!m.nextTrainingAt) return true;   // no night's training on this server: nothing to wait for
  const when = new Date(m.nextTrainingAt).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return confirmDialog({
    title: 'Your new labels are not in the model yet',
    body: (when
      ? `The LR model is updated from your labels by Train now (on the feed, beside the model note) or at the night's training (${when}). `
      : 'The LR model is updated from your labels by Train now (on the feed, beside the model note) or at the night\'s training. ')
      + (m.version != null
        ? `Scanning now recommends the next day with the current model (version ${m.version}), and that day keeps it; your new labels count from the first scan after the training.`
        : 'Scanning now recommends the next day with the nearest-seed list (no model yet), and that day keeps it; your labels count from the first scan after the training.'),
    confirmLabel: 'Scan now anyway',
  });
}

export async function startScan(
  profile: { key: string; name: string },
  opts: { days: number },
): Promise<Job | null> {
  // cold-start mode: unsaved labels are saved or dropped first (user 12-18), then the scan's own checks
  if (isColdMode() && !(await resolveDrafts('scan'))) return null;
  if (isColdMode() && !(await coldScanCheck(profile))) return null;
  const { run_id } = await gatherNow(profile.key, opts);
  invalidate(`profiles/${profile.key}/runs`);
  // cold-start mode: a scan takes the next PubMed day, so no "last N days" on the progress line
  return add({ ...base('scan', run_id, profile.key, profile.name), days: isColdMode() ? null : opts.days });
}

export function yearsLabel(years: YearSpan): string {
  if (years.to === years.from) return String(years.from);
  return `${years.from}–${years.to ?? 'now'}`;
}

export async function startDryRun(slug: string, name: string, days = 30, years?: YearSpan | null, selectedTopicIds?: string[] | null): Promise<Job> {
  const { run_id } = await startDraftDryRun(slug, days, years, selectedTopicIds);
  return years ? add({ ...base('dryrun', run_id, slug, name), yearsLabel: yearsLabel(years) }) : add({ ...base('dryrun', run_id, slug, name), days });
}

/**
 * A draft's save: its first scan, already started by ``commitDraft``. The
 * job is done when the scan succeeded, and then the interest is live.
 */
export function trackSave(profile: { key: string; name: string }, runId: number, years: YearSpan | null): Job {
  invalidate(`profiles/${profile.key}/runs`);
  return add(years ? { ...base('scan', runId, profile.key, profile.name), yearsLabel: yearsLabel(years) }
    : { ...base('scan', runId, profile.key, profile.name), days: 7 });
}

/** Papers from past years into a live interest: tracked like a scan. */
export async function startBackfill(profile: { key: string; name: string }, years: YearSpan): Promise<Job> {
  const { run_id } = await backfillApi(profile.key, years);
  invalidate(`profiles/${profile.key}/runs`);
  return add({ ...base('scan', run_id, profile.key, profile.name), yearsLabel: yearsLabel(years) });
}

/** ``into``: add the papers to that existing draft rather than opening a new one. */
export async function startImport(ref: string, name?: string, paperIds?: string[], into?: string, saveProfile = false): Promise<Job> {
  const start = await startProsopiaImport({ ref, ...(name ? { name } : {}), ...(paperIds ? { paper_ids: paperIds } : {}), ...(into ? { into } : {}), save_profile: saveProfile });
  const slug = requireDraft(start);
  return addOrJoin(base('import', start.run_id, slug, name || ref), start.already_running === true);
}

/**
 * Thrown when the server joined an import that builds no draft. The wizard
 * would otherwise carry on with a null slug and sit on step 1 for good.
 */
export class JoinedResearcherImport extends Error {}

function requireDraft(start: { draft_slug: string | null; already_running?: boolean }): string {
  if (start.draft_slug) return start.draft_slug;
  throw new JoinedResearcherImport(
    'This person is already being imported from the Profiles page, and that import does not make a draft. '
    + 'When it finishes, start this interest from the saved profile instead.',
  );
}

/** ``into``: add the works to that existing draft rather than opening a new one. ``saveProfile``: also save a researcher profile (FUNCTIONAL_SPEC M.2). */
export async function startOrcidImport(orcid: string, openalexIds: string[], name?: string, into?: string, saveProfile = false): Promise<Job> {
  const start = await postOrcidImport({ orcid, openalex_ids: openalexIds, ...(name ? { name } : {}), ...(into ? { into } : {}), save_profile: saveProfile });
  const slug = requireDraft(start);
  return addOrJoin(base('import', start.run_id, slug, name || orcid), start.already_running === true);
}

/**
 * Import (or refresh) a stored profile. Polled like any import; no draft is created.
 * ``baseUrl``: the Prosopia instance the profile was imported from; without
 * it a re-import read the default instance. ``refreshOf``: the stored
 * profile "check for new papers" adds to; without it a person already
 * stored is refused (409, FUNCTIONAL_SPEC O.2 D). Throws when an import of
 * this person is already running: the papers picked now would not be added.
 */
export async function startResearcherImport(source: ResearcherSource, ref: string, name: string, paperIds?: string[], baseUrl?: string | null, refreshOf?: number): Promise<Job> {
  const start = await postResearcherImport({ source, ref, ...(paperIds ? { paper_ids: paperIds } : {}), ...(baseUrl ? { base_url: baseUrl } : {}), ...(refreshOf != null ? { researcher_id: refreshOf } : {}) });
  if (start.already_running) {
    // The run is already tracked (it was started here or picked up from the
    // server); replacing its job would reset its progress for a poll.
    throw new Error(`${name || ref} is already being imported. Pick the papers again once that import has finished.`);
  }
  return add({ ...base('import', start.run_id, `researcher:${start.researcher_id}`, name || ref), researcherId: start.researcher_id });
}

export function researcherJobKey(id: number): string {
  return `researcher:${id}`;
}

export function dismissJob(id: string) {
  patch(id, { dismissed: true });
}

export function clearFinishedJobs() {
  setJobs(jobs.filter((j) => j.status === 'running'));
}

/**
 * Track an import already running on the server (a resumed draft's). The
 * draft list hands back its run id; without this the wizard resumed with
 * no progress, a partial seed list and Next enabled.
 */
export function trackImport(runId: number, slug: string, name: string): Job {
  const job = base('import', runId, slug, name);
  return findJob(job.id) ?? add(job);
}

export function findJob(id: string | null | undefined): Job | undefined {
  return id ? jobs.find((j) => j.id === id) : undefined;
}

export function runningJob(kind: JobKind, profileKey: string): Job | undefined {
  return jobs.find((j) => j.kind === kind && j.profileKey === profileKey && j.status === 'running');
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function useJobs(): Job[] {
  return useSyncExternalStore(subscribe, () => jobs, () => jobs);
}

export function useJob(id: string | null | undefined): Job | undefined {
  const all = useJobs();
  return id ? all.find((j) => j.id === id) : undefined;
}

export function useRunningJob(kind: JobKind, profileKey: string | null): Job | undefined {
  const all = useJobs();
  return profileKey
    ? all.find((j) => j.kind === kind && j.profileKey === profileKey && j.status === 'running')
    : undefined;
}

if (typeof window !== 'undefined') {
  onSessionLost(pauseJobs);
  ensurePolling();
}
