import { prosopiaNote } from '../ui/ProsopiaTopics';
import { coldEncoderName, useColdMode, useColdStatus } from '../api/endpoints/coldstart';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useProfileDetail, useProfileRuns, useProfiles, useResearchers } from '../api/hooks';
import {
  afterProfileDeleted,
  candidateScores,
  deleteProfile,
  getRerankerComparison,
  getTopicYield,
  listSaved,
  recomputeCoherence,
  removeSeed,
  updateProfileThreshold,
  updateProfileYears,
  type GatherRunStatus,
} from '../api/endpoints/profiles';
import { saveCard } from '../api/endpoints/radar';
import { uploadPdf } from '../api/endpoints/vault';
import { daysLabel, errorMessage, fmtDateTime, fmtDuration, fmtRelative, fmtScore, parseServerTime, plural } from '../lib/format';
import { SCAN_PER_TOPIC, startBackfill, startScan, useRunningJob, yearsLabel } from '../lib/jobs';
import { useQuery, invalidate, invalidateUnshown } from '../lib/query';
import { navigate, paths, addLeaveGuard } from '../lib/router';
import { TERMS } from '../lib/terms';
import { toast } from '../lib/toast';
import { topicProfileNote, topicSourceLabel, topicSourceTag } from '../lib/topicSource';
import { UmlsConcept } from '../ui/UmlsAllOn';
import { displayTitle, isUnmatched, noteNewVersions, noteUnmatchedUploads, openAlexStopped, sameTitleTag, seedKeys, seedSource, workId } from '../lib/unmatched';
import { useOpenAlexPaused } from '../lib/openalex';
import { notifyEmptyDrop } from '../lib/dropHint';
import type { Profile, Seed, VaultDoc } from '../types/radar';
import { Badge, Button, Callout, Dialog, EmptyState, ErrorBox, Field, Icon, IconButton, LoadingRows, NumberInput, Panel, Stat, Tabs, confirmDialog, useAction, useClearOnChange } from '../ui';
import { PaperTitle } from '../ui/pickers';
import { VaultSeedPicker } from '../ui/VaultSeedPicker';
import { FeedSeedPicker } from '../ui/FeedSeedPicker';
import { ThresholdPaperList } from '../ui/ThresholdPaperList';
import { ResearchTopics } from '../ui/ResearchTopics';
import { YearRange, fetchStart, inSpan } from '../ui/YearRange';
import type { YearSpan } from '../types/radar';
import { Link } from '../ui/Link';
import { CoherenceHistogram, HealthBadge, JobProgress, RerankerBumpChart, SectionNote, ThresholdHistogram, agreementTone, axisFor, healthOf } from '../ui/domain';
import { goToFeedFor } from './FeedPage';
import { getDraft, resetDraft } from '../lib/draft';

// gather_runs.SCAN_STALE_MINUTES: the server stops treating an open scan
// row as running once it has not reported progress for this long.
const SCAN_STALE_MS = 120 * 60_000;

type Tab = 'overview' | 'seeds' | 'topics' | 'threshold' | 'saved' | 'scans' | 'refinement';

const TABS: Tab[] = ['overview', 'seeds', 'topics', 'threshold', 'saved', 'scans', 'refinement'];

/** What the reranker's queries are, by its ``query_mode``. */
const QUERY_KIND: Record<string, string> = {
  article: 'one per seed, its title and abstract',
  title: 'the seed titles',
  topic: 'the topics that are on',
  terms: 'the research topics',
};

/**
 * Whether a scan of this interest is running: one this tab started, or one
 * the server lists as unfinished.
 */

/**
 * The line under a seed: where it came from and, for an uploaded file,
 * when it was uploaded (CR.4) -- so a PDF deleted and uploaded again reads
 * as two files, the old one marked deleted below with its own upload time.
 */
function seedNote(s: Seed): string | null {
  const from = seedSource(s);
  if (!s.uploaded || !s.id.startsWith('local:upload:')) return from;
  return `${from ?? 'Uploaded PDF'}, uploaded ${fmtDateTime(s.uploaded)}`;
}
export function useScanBusy(profileKey: string) {
  const tabJob = useRunningJob('scan', profileKey);
  // A scan this tab did not start (another tab, or before this tab opened)
  // is in the runs list as unfinished; "Scan now" answered 409 for it.
  // A row left open by a dead thread stays unfinished until the backend
  // restarts; the server stops counting it after SCAN_STALE_MS and would
  // accept a scan, so this does too.
  const { data: recentRuns, refresh: refreshRuns } = useProfileRuns(profileKey, 5);
  const serverRunning = recentRuns?.some((r) => {
    if (r.finished_at || !['scan', 'backfill'].includes(runKind(r.tier_used))) return false;
    const last = r.progress_updated_at || r.started_at;
    if (!last) return true;
    const t = parseServerTime(last).getTime();
    return Number.isNaN(t) || Date.now() - t < SCAN_STALE_MS;
  }) ?? false;
  const scanBusy = !!tabJob || serverRunning;
  // A scan this tab did not start (another tab, before a reload) has no
  // job to poll: re-read the runs until the server says it finished.
  useEffect(() => {
    if (!serverRunning || tabJob) return;
    const t = window.setInterval(() => void refreshRuns(), 5000);
    return () => window.clearInterval(t);
  }, [serverRunning, tabJob, refreshRuns]);
  return { tabJob, scanBusy };
}

export function InterestDetailPage({ profileKey, urlTab = null }: { profileKey: string; urlTab?: string | null }) {
  const { data: profiles, loading: listLoading } = useProfiles();
  const { data: detail, loading, error, refresh } = useProfileDetail(profileKey);
  // The tab is in the URL (?tab=) so Back moves between tabs and other
  // pages can link straight to one ("View seeds" after seeding from the feed).
  // Cold-start mode (test site): no topics, no threshold (each day's N best, user 12-17), no reranker.
  const cold = useColdMode();
  const COLD_HIDDEN: Tab[] = ['topics', 'threshold', 'refinement'];
  const tab: Tab = TABS.includes(urlTab as Tab) && !(cold && COLD_HIDDEN.includes(urlTab as Tab)) ? (urlTab as Tab) : 'overview';
  const setTab = (t: Tab) => navigate(paths.interest(profileKey, t === 'overview' ? null : t));
  const [scanOpen, setScanOpen] = useState(false);
  const { tabJob, scanBusy } = useScanBusy(profileKey);
  const running = tabJob;
  const listed = profiles?.find((p) => p.key === profileKey);

  // Only trust the freshly fetched detail here: right after the wizard
  // commits, the cached list can still say "draft" for a moment.
  useEffect(() => {
    if (detail?.profile.isDraft) navigate(paths.wizard(detail.profile.key), { replace: true });
  }, [detail]);

  if (!listLoading && profiles && !listed && !loading && !detail) {
    return (
      <div className="page">
        <EmptyState icon="alert" title={`No ${TERMS.interest} called "${profileKey}"`} body="It may have been deleted, or the link is wrong." action={<Link href={paths.interests} className="btn">All {TERMS.interests}</Link>} />
      </div>
    );
  }
  const profile: Profile | undefined = detail?.profile ?? listed;
  if (!profile) {
    return (
      <div className="page">
        {error ? <ErrorBox message={errorMessage(error)} onRetry={refresh} /> : <LoadingRows rows={4} />}
      </div>
    );
  }
  const health = healthOf(profile);

  return (
    <div className="page">
      <nav className="crumbs"><Link href={paths.interests}>{TERMS.Interests}</Link><Icon name="chevron-right" size={12} /><span>{profile.name}</span></nav>
      <header className="page-head">
        <div>
          <h1 className="page-title">
            <span className="swatch" style={{ background: `oklch(0.68 0.13 ${profile.hue})`, width: 14, height: 14 }} />
            {profile.name}
            <HealthBadge profile={profile} />
          </h1>
          <p className="page-sub">{health.hint}{profile.researcherId != null && <BuiltFrom id={profile.researcherId} />}</p>
        </div>
        <div className="page-actions">
          <Button write icon="sliders" onClick={() => navigate(paths.interestEdit(profile.key))} title="Go through the steps again: seeds, check, topics, threshold">Edit interest</Button>
          <Button icon="radar" onClick={() => goToFeedFor(profile.key)}>View in feed</Button>
          <Button write variant="primary" icon="play" onClick={() => setScanOpen(true)} disabled={scanBusy} title={scanBusy ? 'A scan is already running' : 'Look for new papers now'}>
            {scanBusy ? 'Scanning…' : 'Scan now'}
          </Button>
          <DeleteInterestButton profile={profile} busy={scanBusy} />
        </div>
      </header>

      {running && (
        <div style={{ marginBottom: 16 }}>
          <JobProgress job={running} />
        </div>
      )}

      <div className="stat-grid" style={{ marginBottom: 20 }}>
        <Stat label="Seed papers" value={profile.seeds} sub={profile.seeds < 5 ? 'Fewer than 5 is thin' : undefined} />
        {!cold && <Stat label="Threshold" value={profile.threshold.toFixed(3)} sub={profile.seedSimMin != null ? `your seeds score ${fmtScore(profile.seedSimMin)}+` : 'minimum similarity to count'} />}
        <Stat label="Seed agreement" value={profile.agreement != null ? `${profile.agreement}/100` : '—'} sub={health.label} tone={profile.agreement != null ? agreementTone(profile.agreement) : undefined} />
        <Stat label="Saved · dismissed" value={`${profile.saves30} · ${profile.dismisses30}`} sub="last 30 days" />
      </div>

      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        tabs={([
          { id: 'overview', label: 'Overview' },
          { id: 'seeds', label: 'Seeds', count: detail?.seeds.length ?? null },
          { id: 'topics', label: 'Topics', count: detail ? detail.topics.filter((t) => t.on).length : null },
          { id: 'threshold', label: 'Threshold' },
          { id: 'saved', label: 'Saved' },
          { id: 'scans', label: 'Scans' },
          { id: 'refinement', label: 'Rank refinement' },
        ] as { id: Tab; label: string; count?: number | null }[]).filter((t) => !(cold && COLD_HIDDEN.includes(t.id)))}
      />

      {error && !detail && <ErrorBox message={errorMessage(error)} onRetry={refresh} />}
      {loading && !detail && <LoadingRows rows={4} />}
      {detail && tab === 'overview' && <OverviewTab profile={profile} detail={detail} onScan={() => setScanOpen(true)} busy={scanBusy} />}
      {detail && tab === 'seeds' && <SeedsTab profile={profile} detail={detail} />}
      {detail && tab === 'topics' && <TopicsTab profile={profile} detail={detail} />}
      {detail && tab === 'threshold' && <ThresholdTab profile={profile} onScan={() => setScanOpen(true)} busy={scanBusy} readOnly />}
      {tab === 'saved' && <SavedTab profile={profile} />}
      {tab === 'scans' && <ScansTab profile={profile} onScan={() => setScanOpen(true)} busy={scanBusy} />}
      {detail && tab === 'refinement' && <RankRefinementTab profile={profile} />}

      <ScanDialog profile={profile} open={scanOpen} onClose={() => setScanOpen(false)} />
    </div>
  );
}

export type Detail = NonNullable<ReturnType<typeof useProfileDetail>['data']>;

function OverviewTab({ profile, detail, onScan, busy }: { profile: Profile; detail: Detail; onScan: () => void; busy: boolean }) {
  const cold = useColdMode();
  const coldModels = useColdStatus().data?.models;
  const { data: runs } = useProfileRuns(profile.key, 5);
  // Trial scans from the wizard and imports share the runs table; they are
  // not scans (a backfill is). The filter read 'dry-run'; the server writes
  // 'dry_run'.
  const last = runs?.find((r) => r.finished_at && ['scan', 'backfill'].includes(runKind(r.tier_used)));
  return (
    <div className="two-col">
      <Panel title="How this interest works">
        <div className="stack" style={{ fontSize: 13.5, color: 'var(--fg-2)' }}>
          {cold ? <p>Each scan recommends one day of new PubMed papers: at first {coldEncoderName(coldModels)} scores every paper of the day by its similarity to your <b>{detail.seeds.length}</b> seed {detail.seeds.length === 1 ? 'paper' : 'papers'} and recommends the closest ones (a fixed number a day); once you have saved papers, a model trained at night on your Save and Dismiss recommends the ones it finds most likely relevant instead. The recommended papers, their labeling and the results are in the feed: <Button size="sm" icon="radar" onClick={() => goToFeedFor(profile.key)}>View in feed</Button></p> : <p>BioXplorer queries OpenAlex for <b>{detail.topics.filter((t) => t.on).length}</b> {detail.topics.filter((t) => t.on).length === 1 ? 'topic' : 'topics'} and scores each new paper by how similar it is to your <b>{detail.seeds.length}</b> seed {detail.seeds.length === 1 ? 'paper' : 'papers'}. Anything at or above <b>{fmtScore(profile.threshold)}</b> under a topic that is on reaches the feed{profile.seedSimMin != null && <>; papers at <b>{fmtScore(profile.seedSimMin)}</b> or more are as close as your own seeds</>}.</p>}
          <p>BioXplorer does not scan on a schedule. Press Scan now to look for new papers.</p>
          <p>{cold
            ? <>Saving or dismissing a paper in the feed is recorded below for this {TERMS.interest}. It does not change the seeds; after you label, the {TERMS.interest}'s LR model is retrained from your labels by Train now (on the feed) or at night and recommends from the next day on. Saved papers are listed under Saved and in the Vault.</>
            : <>Saving or dismissing a paper in the feed is recorded below for this {TERMS.interest}. It does not change the seeds, the scores or the threshold; saved papers are listed under Saved and in the Vault.</>}</p>
        </div>
      </Panel>
      <Panel title="Recent activity" actions={<Button write size="sm" icon="play" onClick={onScan} disabled={busy}>{busy ? 'Scanning…' : 'Scan now'}</Button>}>
        {last ? (
          <div className="stack" style={{ gap: 6, fontSize: 13.5 }}>
            <div className="row spread"><span>Last scan</span><span>{fmtRelative(last.finished_at)}</span></div>
            <div className="row spread"><span>Result</span>{last.error ? <Badge tone="err">Failed</Badge> : <span>{last.n_fetched ?? 0} fetched · {last.n_new ?? 0} new</span>}</div>
            {last.error && <div className="small" style={{ color: 'var(--err)' }}>{last.error}</div>}
          </div>
        ) : (
          <p className="muted small">No scan has run yet.</p>
        )}
        <div style={{ marginTop: 14 }}>
          <div className="field-label" style={{ marginBottom: 6 }}>Latest feedback</div>
          {detail.feedbackLog.length === 0 ? (
            <p className="muted small">Nothing saved or dismissed yet.</p>
          ) : (
            <div className="mono small" style={{ background: 'var(--bg-inset)', border: '1px solid var(--line)', borderRadius: 6, padding: 10, maxHeight: 180, overflow: 'auto', lineHeight: 1.7 }}>
              {detail.feedbackLog.map((l, i) => <div key={i}>{l}</div>)}
              {detail.feedbackMoreCount > 0 && <div className="muted">… {detail.feedbackMoreCount} more</div>}
            </div>
          )}
        </div>
      </Panel>
    </div>
  );
}

/**
 * Seed uploads running, by interest. Module-wide: the loop outlives the
 * tab or step that started it, and one shown again must still show it
 * busy (it read idle and let Next check half the seeds).
 */
type UploadProgress = { done: number; total: number; current: string };
const seedUploads = new Map<string, UploadProgress>();
const seedUploadListeners = new Set<() => void>();
function setSeedUpload(key: string, p: UploadProgress | null) {
  if (p) seedUploads.set(key, p); else seedUploads.delete(key);
  seedUploadListeners.forEach((l) => l());
}
function subscribeSeedUploads(cb: () => void) {
  seedUploadListeners.add(cb);
  return () => { seedUploadListeners.delete(cb); };
}
/** The seed upload running for this interest, if any. */
export function useSeedUpload(key: string): UploadProgress | null {
  return useSyncExternalStore(subscribeSeedUploads, () => seedUploads.get(key) ?? null);
}
if (typeof window !== 'undefined') {
  // Closing the tab drops the files not uploaded yet.
  window.addEventListener('beforeunload', (e) => { if (seedUploads.size > 0) e.preventDefault(); });
}

/**
 * The seeds. ``editing``: Edit interest's step 1, on the copy being edited
 * (FUNCTIONAL_SPEC E): seeds are added and removed there and kept only by
 * Save changes. Otherwise the saved interest's page, which only shows them
 * (E.4 Q1).
 */
export function SeedsTab({ profile, detail, editing = false, more }: {
  profile: Profile; detail: Detail; editing?: boolean;
  /** Edit interest's other sources (ORCID, Prosopia, a saved researcher profile), under the Vault and feed pickers (E.12). */
  more?: ReactNode;
}) {
  const health = healthOf(profile);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [over, setOver] = useState(false);
  const progress = useSeedUpload(profile.key);
  const [failures, setFailures] = useState<string[]>([]);
  // Coherence only. It used to run recompute-topics too, which switches
  // every topic the new seeds bring in *on* -- widening the next scan
  // unseen. Topics are chosen in Edit interest -> Topics now.
  const recompute = useAction(async () => {
    await recomputeCoherence(profile.key);
    toast.success('Coherence recomputed.');
  });
  useClearOnChange(recompute, [detail.seeds.length]);

  const paused = useOpenAlexPaused();
  async function upload(files: FileList | null) {
    if (!files || files.length === 0) return;
    // A second drop while a batch uploads ran a second loop: it wiped the
    // first batch's failures and ended the busy state early.
    if (seedUploads.has(profile.key)) { toast.info('Still uploading the previous files; drop these again when that finishes.'); return; }
    const list = Array.from(files);
    setFailures([]);
    let ok = 0;
    const unmatched: string[] = [];
    const uploaded: VaultDoc[] = [];
    // A PDF that is one of the seeds already is refused by the server
    // (409, CR.10), and its message lands with the other failures.
    for (let i = 0; i < list.length; i++) {
      setSeedUpload(profile.key, { done: i, total: list.length, current: list[i].name });
      try {
        const doc = await uploadPdf(list[i], profile.key);
        if (isUnmatched(doc)) unmatched.push(list[i].name);
        uploaded.push(doc);
        ok += 1;
      } catch (e) {
        setFailures((f) => [...f, `${list[i].name}: ${errorMessage(e)}`]);
        if (openAlexStopped(e)) {
          // OpenAlex cannot answer: every next file would be refused the
          // same way, so the batch stops (FUNCTIONAL_SPEC D2).
          const rest = list.slice(i + 1).map((f) => f.name);
          if (rest.length) setFailures((f) => [...f, `Not uploaded: ${rest.join(', ')}.`]);
          break;
        }
      }
    }
    setSeedUpload(profile.key, null);
    // Each upload re-fits the interest on the server; the coherence and
    // topic views are what still need a Recompute.
    if (ok > 0) toast.success(`${plural(ok, 'seed')} added. Save changes to keep ${ok === 1 ? 'it' : 'them'}; the recommendations follow the new seeds from the next scan.`);
    noteUnmatchedUploads(unmatched, 'interest');
    noteNewVersions(uploaded);
  }

  // Removed from the copy only: the interest keeps it until Save changes,
  // and its recommendations until the next scan (E.4 Q5). The topics only
  // this seed brought stay as they are, only marked (E.2-3). The last seed
  // cannot go.
  const [removing, setRemoving] = useState<string | null>(null);
  async function remove(id: string, title: string) {
    const ok = await confirmDialog({
      title: 'Remove this seed?',
      body: <p>"{title || id}" will no longer count towards this {TERMS.interest} once you save the changes. Topics it brought in stay as they are; you can switch them off under Topics. The paper stays in your Vault.</p>,
      confirmLabel: 'Remove seed',
      danger: true,
    });
    if (!ok) return;
    setRemoving(id);
    try {
      await removeSeed(profile.key, id);
      toast.success('Seed removed. Save changes to keep this; the recommendations follow the seeds from the next scan.');
    } catch (e) {
      toast.error(`Couldn't remove the seed: ${errorMessage(e)}`);
    } finally {
      setRemoving(null);
    }
  }

  return (
    <div className="two-col">
      <Panel title="Seed papers" description="What this interest is made of." actions={editing ? <Button write size="sm" icon="refresh" onClick={() => recompute.run()} loading={recompute.busy} title="Recompute coherence from the current seeds">Recompute</Button> : undefined}>
        {!editing && (
          <SectionNote>
            To add or remove seeds, use <Link href={paths.interestEdit(profile.key, 1)}>Edit interest</Link>: the changes are kept when you save them there.
          </SectionNote>
        )}
        {recompute.error && <ErrorBox compact message={recompute.error} />}
        {detail.seeds.length === 0 ? <p className="muted small">No seeds recorded.</p> : detail.seeds.map((s) => (
          <div className={`seed-row ${editing ? 'removable' : ''} ${s.sameTitle ? 'same-title' : ''}`} key={s.id}>
            <span className="idx">{String(s.idx).padStart(2, '0')}</span>
            <span className="truncate">
              <PaperTitle title={displayTitle(s)} id={workId(s)} />
              {sameTitleTag(s) && <span className="seed-dup" title={sameTitleTag(s)!.title}>{sameTitleTag(s)!.label}</span>}
              {seedNote(s) && <span className="muted small" style={{ display: 'block' }}>{seedNote(s)}</span>}
            </span>
            <span className="muted mono small">{s.year || ''}</span>
            <span className="mono small" title="How similar this seed is to the other seeds (leave-one-out). The lowest values are the least typical papers." style={{ color: s.coh > 0 && profile.seedSimMin != null && s.coh <= profile.seedSimMin + 1e-6 && profile.seedSimMax != null && profile.seedSimMax - profile.seedSimMin > 0.02 ? 'var(--warn)' : 'var(--fg-3)' }}>
              {s.coh > 0 ? fmtScore(s.coh) : '—'}
            </span>
            {editing && <IconButton write icon="trash" size="sm" label={`Remove "${s.title || s.id}" from the seeds`} disabled={removing !== null || !!progress || detail.seeds.length <= 1} onClick={() => void remove(s.id, s.title)} />}
          </div>
        ))}
        {(detail.deletedSeeds ?? []).map((s) => (
          <div className="seed-row" key={`deleted-${s.id}`} title="This interest's current recommendations were worked out with this paper, but its content has been deleted. It goes from this list after the next scan.">
            <span className="idx">—</span>
            <span className="truncate">
              <s className="muted">{s.title || 'Untitled PDF'}</s> <Badge tone="warn">deleted</Badge>
              <span className="muted small" style={{ display: 'block' }}>{s.uploaded ? `Uploaded ${fmtDateTime(s.uploaded)}; deleted` : 'Deleted'} from the {TERMS.vault} {fmtRelative(s.deletedAt)}. The current recommendations still include it; the next scan works without it.</span>
            </span>
          </div>
        ))}
        {editing && <>
        <div
          className={`dropzone ${over ? 'over' : ''} ${progress || paused ? 'busy' : ''}`}
          style={{ marginTop: 14 }}
          aria-disabled={!!paused}
          onClick={() => !progress && !paused && inputRef.current?.click()}
          onDragOver={(e) => { e.preventDefault(); if (!paused) setOver(true); }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => { e.preventDefault(); setOver(false); if (paused) return; if (!e.dataTransfer.files?.length) { notifyEmptyDrop(); return; } void upload(e.dataTransfer.files); }}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => { if (!paused && (e.key === 'Enter' || e.key === ' ')) inputRef.current?.click(); }}
        >
          <Icon name="upload" />
          {progress ? <span>Uploading {progress.done + 1} of {progress.total}: <b>{progress.current}</b></span> : paused ? <span>Uploading is paused while OpenAlex is unavailable (see the notice above).</span> : <span><b>Add seed PDFs</b> — drop files here or click to browse</span>}
          <input ref={inputRef} type="file" accept="application/pdf,.pdf" multiple hidden onChange={(e) => { void upload(e.target.files); e.target.value = ''; }} />
        </div>
        {failures.length > 0 && <ErrorBox compact title="Some files failed" message={failures.map((f) => <div key={f}>{f}</div>)} />}
        <VaultSeedPicker profileKey={profile.key} seedIds={seedKeys(detail.seeds)} disabled={!!progress || removing !== null} />
        <FeedSeedPicker copySlug={profile.key} disabled={!!progress || removing !== null} />
        {more}
        </>}
      </Panel>
      <Panel title="Do the seeds agree?" description="Whether the seed papers are about the same thing. The similarity column on the left shows how typical each seed is; the lowest ones are the odd ones out.">
        {detail.seeds.length < 2 ? (
          <p className="muted small">Needs at least two seeds.</p>
        ) : detail.coherenceBins.length === 0 ? (
          <p className="muted small">{editing ? 'Not computed yet. Click Recompute.' : 'Not computed yet.'}</p>
        ) : (
          <>
            <Callout tone={health.tone === 'ok' ? 'ok' : health.tone === 'err' ? 'err' : health.tone === 'warn' ? 'warn' : 'info'} title={health.label}>{health.hint}</Callout>
            <details style={{ marginTop: 10 }}>
              <summary className="small muted" style={{ cursor: 'pointer' }}>Technical detail</summary>
              <div className="row-wrap small muted" style={{ margin: '8px 0', gap: 16 }}>
                <span>median pairwise cosine <b className="mono">{profile.coherence.toFixed(3)}</b></span>
                <span>range <b className="mono">{detail.coherenceStats.min.toFixed(2)}–{detail.coherenceStats.max.toFixed(2)}</b></span>
                <span>{((detail.seeds.length * (detail.seeds.length - 1)) / 2).toLocaleString()} pairs</span>
                {profile.seedSimMin != null && profile.seedSimMax != null && <span>each seed vs the others <b className="mono">{fmtScore(profile.seedSimMin)}–{fmtScore(profile.seedSimMax)}</b></span>}
              </div>
              <CoherenceHistogram bins={detail.coherenceBins} />
            </details>
          </>
        )}
      </Panel>
    </div>
  );
}

function TopicsTab({ profile, detail }: { profile: Profile; detail: Detail }) {
  const yieldQ = useQuery(`profiles/${profile.key}/topic-yield`, () => getTopicYield(profile.key, 30));
  const yieldBy = Object.fromEntries((yieldQ.data?.topics ?? []).map((t) => [t.topic_id, t]));
  return (
    <div className="stack">
    <Panel title="Topics" description="What BioXplorer asks OpenAlex for. Aggregated from the seeds; chosen when the interest was created.">
      <SectionNote>
        To switch topics on or off, or pick up topics that new seeds brought in, use{' '}
        <Link href={paths.interestEdit(profile.key, 3)}>Edit interest → Topics</Link>. A topic switched off takes the papers it found out of the feed once you save (unless another of their topics is on); a topic switched on is searched from the next scan.
      </SectionNote>
      {detail.topics.length === 0 ? (
        <p className="muted small">No topics. In Edit interest, add seeds whose OpenAlex records resolve.</p>
      ) : (
        <table className="table">
          <thead>
            <tr><th>Topic</th><th>Source</th><th>Seeds</th><th>Status</th><th className="r" title="Candidates gathered from this topic in the last 30 days">Found · 30 d</th><th className="r">Saved</th><th className="r">Dismissed</th></tr>
          </thead>
          <tbody>
            {detail.topics.map((t) => {
              const y = yieldBy[t.id];
              return (
                <tr key={t.id} style={{ opacity: t.on ? 1 : 0.6 }}>
                  <td>{t.profile === 'not_interest' ? <s>{t.name}</s> : t.name} <span className="muted mono small">{t.id}</span></td>
                  <td>
                    <Badge title={topicSourceLabel(t.source, t.llm_label, t.umls_concept, t.umls_mention)}>{topicSourceTag(t.source) ?? 'OpenAlex'}</Badge>
                    {t.source === 'umls' && <> <UmlsConcept topic={t} /></>}
                    {t.profile === 'interest' && t.source !== 'researcher' && <> <Badge tone="info" title={topicProfileNote(t.profile) ?? undefined}>Profile</Badge></>}
                    {prosopiaNote(t) && t.source !== 'prosopia' && <> <Badge tone="info" title={prosopiaNote(t) ?? undefined}>Prosopia interest</Badge></>}
                  </td>
                  <td className="r">{t.papers ?? t.count}</td>
                  <td>
                    {t.on ? <Badge tone="ok">Queried</Badge> : <Badge>Off</Badge>}
                    {t.profile === 'not_interest' && <> <Badge tone="warn" title={topicProfileNote(t.profile) ?? undefined}>Not wanted</Badge></>}
                  </td>
                  <td className="r">{yieldQ.loading ? '…' : y ? y.n_candidates : '—'}</td>
                  <td className="r">{y ? y.n_saved : '—'}</td>
                  <td className="r">{y ? y.n_dismissed : '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {yieldQ.error && <div style={{ marginTop: 10 }}><ErrorBox compact title="Topic yield unavailable" message={errorMessage(yieldQ.error)} onRetry={yieldQ.refresh} /></div>}
    </Panel>
      <ResearchTopics profileKey={profile.key} readOnly />
    </div>
  );
}

const noChange = () => {};

/**
 * The threshold and the publication years.
 *
 * ``readOnly``: a saved interest's page, which shows them; they are changed
 * in Edit interest (FUNCTIONAL_SPEC E.4 Q1). ``canFetch``: offer fetching
 * papers from the saved years -- only on Edit interest's page once the
 * changes are saved (E.6 R3), not on the interest's page.
 *
 * ``editOf``: Edit interest's step 4, where ``profile`` is the copy being
 * edited and ``editOf`` the saved interest. The copy has no papers of its
 * own, so the scores are the interest's. A value set here
 * is written to the copy at once and kept by Save changes; fetching papers
 * waits until the changes are saved (E.6 R3). ``onPending`` says while a
 * value is not on the copy yet, so Save changes waits for it.
 */
export function ThresholdTab({ profile, onScan, busy = false, readOnly = false, canFetch = !readOnly, editOf, onPending, mayWrite }: {
  profile: Profile; onScan: () => void; busy?: boolean; readOnly?: boolean; canFetch?: boolean; editOf?: string; onPending?: (pending: boolean) => void;
  /** Edit interest: whether the copy still takes writes (not saved, saving or gone). */
  mayWrite?: () => boolean;
}) {
  const scoresKey = editOf ?? profile.key;
  const editing = editOf != null;
  const scoresQ = useQuery(`profiles/${scoresKey}/scores`, () => candidateScores(scoresKey), { once: true });
  const [value, setExact] = useState<number>(profile.threshold);
  // On the 3-place grid the saved bar is on, however it is set: a typed
  // 0.9005 was compared to the scores as itself and saved as 0.901, so the
  // list and counts here disagreed with the feed (round 19).
  const setValue = useCallback((v: number) => setExact(Number(v.toFixed(3))), []);
  // Follow a threshold saved elsewhere (another tab) only over an untouched
  // value: a typed one was replaced without a word and Save went grey.
  const followed = useRef({ key: profile.key, threshold: profile.threshold });
  useEffect(() => {
    const was = followed.current;
    followed.current = { key: profile.key, threshold: profile.threshold };
    setExact((v) => (was.key !== profile.key || v === was.threshold ? profile.threshold : v));
  }, [profile.threshold, profile.key]);
  // What is saved, as far as this tab knows: set on a successful save, so
  // the refetch of the interest is not what ends "unsaved" (until it
  // landed, Save stayed live and leaving asked about a saved value).
  const [savedThreshold, setSavedThreshold] = useState(profile.threshold);
  useEffect(() => setSavedThreshold(profile.threshold), [profile.threshold, profile.key]);
  // The publication years this interest's feed draws from (null = all).
  const profileYears: YearSpan | null = profile.yearFrom != null ? { from: profile.yearFrom, to: profile.yearTo ?? null } : null;
  const [savedYears, setSavedYears] = useState<YearSpan | null>(profileYears);
  const [years, setYears] = useState<YearSpan | null>(profileYears);
  // As the threshold: follow the server's value only over an untouched
  // one. On the copy each change is written at once, and the refetch of
  // the first of two quick changes put it back over the second.
  const followedYears = useRef({ key: profile.key, years: JSON.stringify(profileYears) });
  useEffect(() => {
    const was = followedYears.current;
    followedYears.current = { key: profile.key, years: JSON.stringify(profileYears) };
    setYears((v) => (was.key !== profile.key || JSON.stringify(v) === was.years ? profileYears : v));
    setSavedYears(profileYears);
  }, [profile.yearFrom, profile.yearTo, profile.key]);   // eslint-disable-line react-hooks/exhaustive-deps
  const yearsDirty = JSON.stringify(years) !== JSON.stringify(savedYears);
  const storedPapers = scoresQ.data?.papers ?? [];
  const papersInYears = storedPapers.filter((p) => inSpan(p.year, years));
  // From the paper list whenever there is one: the server's ``scores`` are
  // filtered by the *saved* years, so a range only tried here (above all
  // "Any year") drew the saved range's histogram, or none.
  const shownScores = scoresQ.data?.papers ? papersInYears.map((p) => p.score) : scoresQ.data?.scores ?? [];
  const oldestStored = (scoresQ.data?.papers ?? []).reduce<number | null>((m, p) => (p.year != null && (m == null || p.year < m) ? p.year : m), null);
  // Against the first year a backfill can reach: a range longer than 15
  // years fetches only its last 15, so comparing with ``from`` kept the
  // button up for good, each click repeating the same fetch.
  const needsBackfill = canFetch && !editing && !!savedYears && !yearsDirty && (oldestStored == null || fetchStart(savedYears) < oldestStored);
  const saveYears = useAction(async () => {
    await updateProfileYears(profile.key, years);
    setSavedYears(years);
    if (!editOf) toast.success(years ? `The feed now shows papers from ${yearsLabel(years)}.` : 'The feed shows papers from any year.');
  });
  useClearOnChange(saveYears, [years]);
  const fetchYears = useAction(async () => {
    if (!savedYears) return;
    await startBackfill({ key: profile.key, name: profile.name }, savedYears);
    toast.info(`Fetching papers from ${yearsLabel(savedYears)}. They appear here and in the feed when the run finishes.`);
  });
  useClearOnChange(fetchYears, [savedYears]);
  const band = scoresQ.data?.seed_similarity ?? (profile.seedSimMin != null && profile.seedSimMax != null ? { min: profile.seedSimMin, median: (profile.seedSimMin + profile.seedSimMax) / 2, max: profile.seedSimMax } : null);
  const suggested = scoresQ.data?.suggested_threshold ?? null;
  const [axisLo, axisHi] = axisFor(shownScores, band, scoresQ.data?.score_range ?? null);
  const save = useAction(async () => {
    const v = Number(value.toFixed(3));
    await updateProfileThreshold(profile.key, v);
    setSavedThreshold(v);
    if (!editOf) toast.success(`Threshold saved as ${v.toFixed(3)}.`);
  });
  useClearOnChange(save, [value]);
  const dirty = value !== savedThreshold;
  const [exactOk, setExactOk] = useState(true);
  // On the copy, a value is applied as it is set: there is one Save, Save
  // changes, for the whole edit. A threshold waits for the dragging or
  // typing to pause; Save changes waits for both (``onPending``).
  // The latest run, without restarting the timer on every render. A failed
  // write is not retried until the value changes (its error shows below).
  const apply = useRef({ threshold: save.run, years: saveYears.run });
  apply.current = { threshold: save.run, years: saveYears.run };
  useEffect(() => {
    if (!editing || !dirty || !exactOk || save.busy || save.error) return;
    const t = window.setTimeout(() => void apply.current.threshold(), 400);
    return () => window.clearTimeout(t);
  }, [editing, dirty, exactOk, save.busy, save.error, value]);
  useEffect(() => {
    if (editing && yearsDirty && !saveYears.busy && !saveYears.error) void apply.current.years();
  }, [editing, yearsDirty, saveYears.busy, saveYears.error, years]);
  // Leaving the step (browser Back, which no guard asks inside Edit
  // interest) cleared the timer above and the value set less than a moment
  // before was lost (B3-5): it is written now instead. Save changes waits
  // for it (``updateProfileThreshold`` is tracked).
  const flushOnLeave = useRef(() => {});
  flushOnLeave.current = () => {
    if (!editOf || !dirty || !exactOk || save.busy || save.error) return;
    if (mayWrite && !mayWrite()) return;
    // Only to another step: leaving Edit interest discards the copy.
    if (window.location.pathname !== paths.interestEdit(editOf).split('?')[0]) return;
    const v = Number(value.toFixed(3));
    updateProfileThreshold(profile.key, v).catch((e) => toast.error(`Couldn't apply the threshold ${v.toFixed(3)}: ${errorMessage(e)}`));
  };
  useEffect(() => () => flushOnLeave.current(), []);
  const pending = editing && ((dirty && exactOk) || yearsDirty || save.busy || saveYears.busy);
  useEffect(() => { onPending?.(pending); }, [pending, onPending]);
  useEffect(() => () => onPending?.(false), [onPending]);
  // Threshold and years wait for their own Save: switching tab, Done on
  // Edit interest, the sidebar or Back dropped a typed value unseen.
  // An emptied or invalid box over the saved value loses nothing.
  // Nor while a save is on its way: that asked "not saved" beside "saved".
  const unsaved = !editing && (dirty || yearsDirty) && !save.busy && !saveYears.busy;
  useEffect(() => {
    if (!unsaved) return;
    const stop = addLeaveGuard(() => confirmDialog({
      title: 'Leave without saving?',
      body: <p>{yearsDirty && !dirty ? 'The publication years are' : dirty && yearsDirty ? 'The threshold and the publication years are' : 'The threshold is'} not saved; the feed still uses the saved {yearsDirty && !dirty ? 'years' : 'threshold'}.</p>,
      confirmLabel: 'Discard changes',
      danger: true,
    }));
    return stop;
  }, [unsaved, dirty, yearsDirty]);
  return (
    <Panel
      title="Threshold"
      description={readOnly
        ? 'The similarity a paper needs to reach your feed. Scans keep every paper they find; the threshold decides which ones you see. To change it or the publication years, use Edit interest.'
        : editing
          ? 'The similarity a paper needs to reach your feed, over the papers this interest has found so far, counted with its saved topics: topics switched on or off in step 3 change these counts once saved. Scans keep every paper they find; the threshold decides which ones you see. A new threshold or year range applies to the feed when you save the changes. The shaded band is where your own seed papers score; the suggested value sits just below it.'
          : 'The similarity a paper needs to reach your feed. Scans keep every paper they find; the threshold decides which ones you see, and saving applies at once. The shaded band is where your own seed papers score; the suggested value sits just below it.'}
      actions={readOnly || editing ? undefined : (
        <>
          <Button size="sm" variant="ghost" onClick={() => setValue(savedThreshold)} disabled={!dirty}>Reset</Button>
          <Button write size="sm" variant="primary" onClick={() => save.run()} loading={save.busy} disabled={!dirty || !exactOk} title={exactOk ? undefined : 'Enter a threshold between 0 and 1'}>Save threshold</Button>
        </>
      )}
    >
      {save.error && <ErrorBox compact message={save.error} />}
      <div style={{ marginBottom: 14 }}>
        <div className="field-label" style={{ marginBottom: 6 }}>Publication years</div>
        <YearRange value={years} onChange={setYears} newOnlyLabel="Any year" disabled={readOnly} />
        {editing && savedYears && <p className="small muted" style={{ margin: '6px 0 0' }}>To fetch papers from these years, save the changes first.</p>}
        <div className="row" style={{ gap: 8, marginTop: 8 }}>
          {yearsDirty && !editing && <Button write size="sm" variant="primary" icon="check" loading={saveYears.busy} onClick={() => saveYears.run()}>Save years</Button>}
          {yearsDirty && !editing && <Button size="sm" variant="ghost" onClick={() => setYears(savedYears)}>Reset</Button>}
          {needsBackfill && (
            <>
              <span className="small muted">{oldestStored == null ? 'No papers stored yet.' : `The oldest paper stored is from ${oldestStored}.`}</span>
              <Button write size="sm" icon="play" loading={fetchYears.busy} onClick={() => fetchYears.run()}>Fetch papers from {yearsLabel(savedYears!)}</Button>
            </>
          )}
        </div>
        {(saveYears.error || fetchYears.error) && <ErrorBox compact message={saveYears.error ?? fetchYears.error ?? ''} />}
      </div>
      {scoresQ.error && <ErrorBox compact message={errorMessage(scoresQ.error)} onRetry={scoresQ.refresh} />}
      {scoresQ.loading && <LoadingRows rows={3} />}
      {scoresQ.data && scoresQ.data.scores.length === 0 && storedPapers.length === 0 && (
        editing
          ? <EmptyState compact icon="radar" title="No gathered papers to calibrate against" body="Save the changes, then scan; come back to tune the threshold once papers are found." />
          : <EmptyState compact icon="radar" title="No gathered papers to calibrate against" body="Run a scan first, then come back to tune the threshold." action={<Button write icon="play" onClick={onScan} disabled={busy}>{busy ? 'Scanning…' : 'Scan now'}</Button>} />
      )}
      {scoresQ.data && shownScores.length === 0 && storedPapers.length > 0 && (
        // Papers are stored, none from the years chosen above.
        <EmptyState compact icon="radar" title={`No stored papers from ${years ? yearsLabel(years) : 'these years'}`} body={`${plural(storedPapers.length, 'paper')} from other years ${storedPapers.length === 1 ? 'is' : 'are'} stored${yearsDirty ? ' outside this range' : ' and hidden from the feed by the year range'}. Widen the range, or fetch papers from these years.`} />
      )}
      {scoresQ.data && shownScores.length > 0 && (
        <>
          {!readOnly && suggested != null && Math.abs(suggested - value) > 0.0005 && (
            <div className="row" style={{ marginBottom: 10 }}>
              <span className="small muted">Suggested for these seeds: <b className="mono">{suggested.toFixed(3)}</b></span>
              <Button size="sm" variant="ghost" onClick={() => setValue(suggested)}>Use suggested</Button>
            </div>
          )}
          <ThresholdHistogram scores={shownScores} value={value} min={axisLo} max={axisHi} onChange={readOnly ? noChange : setValue} reference={profile.threshold} seedBand={band} suggested={suggested} periodLabel="of gathered papers would pass" />
          {/* Scans before 2026-10-01 dropped every paper below the threshold
              of the day, so an older interest has nothing below it to show. */}
          {scoresQ.data.papers && scoresQ.data.papers.length > 0 && !scoresQ.data.papers.some((p) => p.score < profile.threshold) && (
            <Callout tone="info">
              Nothing below <b className="mono">{profile.threshold.toFixed(3)}</b> is stored yet: earlier scans kept only the papers above the threshold. Scans now keep everything, so after the next one a lower threshold shows what it adds.{' '}
              {!editing && <Button write size="sm" variant="ghost" icon="play" onClick={onScan} disabled={busy}>{busy ? 'Scanning…' : 'Scan now'}</Button>}
            </Callout>
          )}
          {scoresQ.data.papers && scoresQ.data.papers.length > 0 && (
            <div style={{ marginTop: 14 }}>
              <ThresholdPaperList papers={years ? papersInYears : scoresQ.data.papers} value={value}
                label={`${dirty ? 'Papers gathered so far (not saved yet)' : 'Papers gathered so far'}${years ? ` · ${yearsLabel(years)}` : ''}`} />
            </div>
          )}
        </>
      )}
      <div className="row" style={{ marginTop: 12 }}>
        <Field label="Exact value" inline>
          <NumberInput min={0} max={1} step={0.001} digits={3} value={value} onChange={setValue} onValidity={setExactOk} style={{ width: 110 }} disabled={readOnly} />
        </Field>
        {/* The chart and list keep the last valid value; say so rather than show "0 of 426 would pass" for 1.5. */}
        {!exactOk && <span className="field-error">Enter a value between 0 and 1. The counts above are for {value.toFixed(3)}.</span>}
      </div>
    </Panel>
  );
}

/**
 * The papers saved in this interest's feed, last saved first
 * (FUNCTIONAL_SPEC 5.2-3): whatever the threshold and years say now, and
 * one made a seed since marked so. Un-saving takes a paper off this list
 * only: it stays in the Vault, stays a seed if it is one, and goes back
 * to the feed after the other papers if it still passes (5.5).
 */
function SavedTab({ profile }: { profile: Profile }) {
  const cold = useColdMode();
  const q = useQuery(`profiles/${profile.key}/saved`, () => listSaved(profile.key));
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const unsave = async (id: string, title: string) => {
    if (cold) return;                // cold-start mode: labels change only in the feed, through Save labels (user 12-18)
    setBusy((b) => new Set(b).add(id));
    try {
      await saveCard(id, profile.key, false);
      toast.success(cold
        ? `Unsaved "${title.slice(0, 60)}". It stays in the Vault and is unlabeled again, in its day's list (the feed, or Show earlier days in the feed's panel). If its day was fully labeled, that day's encoder results are hidden until you label it again.`
        : `Unsaved "${title.slice(0, 60)}". It stays in the Vault, and goes back to the feed after the other papers if it still passes the threshold.`);
      invalidate('profiles', 'vault', 'coldresults/');
      invalidateUnshown('radar');
    } catch (e) {
      toast.error(`Couldn't unsave "${title.slice(0, 60)}": ${errorMessage(e)}`);
    } finally {
      setBusy((b) => { const n = new Set(b); n.delete(id); return n; });
    }
  };
  const papers = q.data ?? [];
  return (
    <Panel title="Saved" description={cold
      ? "Papers you saved in this interest's feed, last saved first: its training data with the dismissed ones. Labels are changed only in the feed, and count once you click Save labels there. Saving does not change the seeds; to make one a seed, use Edit interest → Add from the feed."
      : "Papers you saved in this interest's feed, last saved first. Saving does not change the seeds, the scores or the threshold; to make one a seed, use Edit interest → Add from the feed."} className="panel-flush">
      <div style={{ padding: '0 18px 12px' }}>
        {q.error && !q.data && <ErrorBox compact message={errorMessage(q.error)} onRetry={q.refresh} />}
        {q.loading && !q.data && <LoadingRows rows={3} />}
        {q.data && papers.length === 0 && (cold
          ? <EmptyState compact icon="radar" title="Nothing saved yet" body="The recommended papers are labeled in the feed, not here: press Save on a relevant paper there and it is listed here. Papers you dismissed are not listed here; they show in the feed with the saved ones." action={<Button size="sm" icon="radar" onClick={() => goToFeedFor(profile.key)}>View in feed</Button>} />
          : <EmptyState compact icon="radar" title="Nothing saved yet" body="Press Save on a paper in the feed to keep it here." />)}
        {papers.length > 0 && (
          <table className="table">
            <thead><tr><th>Paper</th><th>Saved</th><th /></tr></thead>
            <tbody>
              {papers.map((p) => (
                <tr key={p.id}>
                  <td>
                    <PaperTitle title={p.title || p.id} id={p.id} />
                    <div className="small muted">{[p.year, p.venue, p.score != null ? `score ${fmtScore(p.score)}` : null].filter(Boolean).join(' · ')}{p.is_seed && <> <Badge tone="ok" title="Also a seed of this interest">seed</Badge></>}</div>
                  </td>
                  <td className="small">{fmtRelative(p.saved_at)}</td>
                  <td className="r">
                    {/* cold-start mode: labels change only in the feed, through Save labels (user 12-18) */}
                    {!cold && <Button write size="sm" variant="ghost" loading={busy.has(p.id)} disabled={busy.has(p.id)} onClick={() => void unsave(p.id, p.title || p.id)} title="Take it off this list; it stays in the Vault">Unsave</Button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </Panel>
  );
}

function ScansTab({ profile, onScan, busy }: { profile: Profile; onScan: () => void; busy: boolean }) {
  const { data: runs, loading, error, refresh } = useProfileRuns(profile.key, 30);
  return (
    <Panel title="Scans" description="Every gather pass for this interest, newest first. Scans run only when you start one." actions={<Button write size="sm" icon="play" onClick={onScan} disabled={busy}>{busy ? 'Scanning…' : 'Scan now'}</Button>} className="panel-flush">
      <div style={{ padding: '0 18px 12px' }}>
        {error && !runs && <ErrorBox compact message={errorMessage(error)} onRetry={refresh} />}
        {loading && !runs && <LoadingRows rows={3} />}
        {runs && runs.length === 0 && <EmptyState compact icon="clock" title="No scans yet" body="Start a scan to look for new papers." />}
        {runs && runs.length > 0 && (
          <table className="table">
            <thead><tr><th>Started</th><th title="What the run was; for a scan, the OpenAlex query tier it used">Kind</th><th>Status</th><th className="r">Fetched</th><th className="r">New</th><th className="r">Duration</th></tr></thead>
            <tbody>
              {runs.map((r) => <RunRow key={r.id} run={r} />)}
            </tbody>
          </table>
        )}
      </div>
    </Panel>
  );
}

type RunKind = 'scan' | 'trial' | 'import' | 'backfill';
const RUN_LABEL: Record<RunKind, string> = { scan: 'Scan', trial: 'Trial (wizard)', import: 'Import', backfill: 'Backfill' };

function runKind(tier: string | null | undefined): RunKind {
  if (tier === 'dry_run' || tier === 'dry-run') return 'trial';
  if (tier?.endsWith('_import')) return 'import';
  if (tier?.startsWith('backfill')) return 'backfill';
  return 'scan';
}

function RunRow({ run }: { run: GatherRunStatus }) {
  const status = run.error ? <Badge tone="err">Failed</Badge> : run.finished_at ? <Badge tone="ok">Done</Badge> : <Badge tone="info" dot>Running</Badge>;
  return (
    <tr>
      <td className="nowrap" title={run.started_at}>{fmtDateTime(run.started_at)}</td>
      <td className="muted" title={run.tier_used ?? undefined}>{RUN_LABEL[runKind(run.tier_used)]}{runKind(run.tier_used) === 'scan' && run.tier_used ? ` · ${run.tier_used}` : ''}</td>
      <td>{status}{run.error && <div className="small" style={{ color: 'var(--err)', maxWidth: 360 }}>{run.error}</div>}</td>
      <td className="r">{run.n_fetched ?? '—'}</td>
      <td className="r">{run.n_new ?? '—'}</td>
      <td className="r">{fmtDuration(run.started_at, run.finished_at)}</td>
    </tr>
  );
}

// A reranker query is a seed's whole "TITLE: ... ABSTRACT: ..." text; list it by title.
function queryTitle(q: string): string {
  const m = /^TITLE:\s*(.*?)\s*(?:ABSTRACT:|$)/s.exec(q);
  return (m?.[1] || q).trim();
}

function RankRefinementTab({ profile }: { profile: Profile }) {
  // The server's most (500): its default 50 left "Show all" short of the reranked count.
  const rr = useQuery(`profiles/${profile.key}/reranker`, () => getRerankerComparison(profile.key, 500));
  return (
    <Panel title="Reranker comparison" description="How the second-stage reranker reordered the selector's ranking. Empty unless a reranker is enabled on the backend.">
      {rr.error && <ErrorBox compact message={errorMessage(rr.error)} onRetry={rr.refresh} />}
      {rr.loading && <LoadingRows rows={4} />}
      {rr.data && rr.data.n === 0 && <EmptyState compact icon="info" title="Nothing reranked" body="Run a scan with the reranker enabled to populate this view." />}
      {rr.data && rr.data.n > 0 && (
        <>
          <div className="stat-grid" style={{ marginBottom: 14 }}>
            <Stat label="Reranked" value={rr.data.n} />
            <Stat label="Avg. rank change" value={rr.data.avg_rank_change.toFixed(1)} sub="mean absolute" />
            <Stat label="Largest promotion" value={`+${rr.data.max_rank_up}`} tone="ok" />
            <Stat label="Largest demotion" value={`-${rr.data.max_rank_down}`} tone="err" />
          </div>
          {rr.data.queries_used.length > 0 && (
            <details className="rr-queries small" style={{ marginBottom: 10 }}>
              <summary className="muted">Queries the reranker scored against ({rr.data.queries_used.length}, {QUERY_KIND[rr.data.query_mode ?? ''] ?? 'as configured'})</summary>
              <ol>
                {rr.data.queries_used.map((q) => (
                  <li key={q}>
                    <details>
                      <summary title={queryTitle(q)}>{queryTitle(q)}</summary>
                      <p className="muted">{q}</p>
                    </details>
                  </li>
                ))}
              </ol>
            </details>
          )}
          <RerankerBumpChart candidates={rr.data.candidates} n={rr.data.n} />
        </>
      )}
    </Panel>
  );
}

/** Mounted only while open: a Cancel left an invalid value's "disabled" and the last error behind for the next open. */
export function ScanDialog(props: { profile: Profile; open: boolean; onClose: () => void }) {
  return props.open ? <ScanDialogBody {...props} /> : null;
}

function ScanDialogBody({ profile, open, onClose }: { profile: Profile; open: boolean; onClose: () => void }) {
  const cold = useColdMode();
  const [days, setDays] = useState(7);
  const [daysOk, setDaysOk] = useState(true);
  const go = useAction(async () => {
    if (!(await startScan(profile, { days }))) return;   // chose to wait for the night's training
    invalidate(`profiles/${profile.key}/runs`);
    toast.info(cold ? `Scanning "${profile.name}": its next day of new PubMed papers.` : `Scanning "${profile.name}" for papers from the last ${daysLabel(days)}.`);
    onClose();
  });
  useClearOnChange(go, [days]);
  return (
    <Dialog
      open={open}
      title={`Scan "${profile.name}" now`}
      onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button write variant="primary" icon="play" onClick={() => go.run()} loading={go.busy} disabled={!daysOk} title={daysOk ? undefined : 'Days 1–365'}>Start scan</Button></>}
    >
      <div className="stack">
        {cold ? (
          // cold-start mode: a scan takes the interest's next PubMed day; there is no window to choose (user 12-17)
          <p>BioXplorer will recommend the next day of new PubMed papers this {TERMS.interest} has not had yet, and add them to your feed.</p>
        ) : (
          <>
          <p>BioXplorer will query OpenAlex for recent papers on this {TERMS.interest}'s topics, score them, and add the results to your feed: each topic's {SCAN_PER_TOPIC} most cited papers from the window. This usually takes a few minutes.</p>
          <div className="row" style={{ gap: 12 }}>
            <Field label="Look back (days)"><NumberInput integer min={1} max={365} value={days} onChange={setDays} onValidity={setDaysOk} /></Field>
          </div>
          </>
        )}
        {go.error && <ErrorBox compact message={go.error} />}
        <Callout tone="info">You can leave this page; progress shows at the top of every screen.</Callout>
      </div>
    </Dialog>
  );
}

/** "Built from the profile of X", when the interest came from a stored researcher. */
function DeleteInterestButton({ profile, busy }: { profile: Profile; busy: boolean }) {
  const [deleting, setDeleting] = useState(false);
  async function remove() {
    const ok = await confirmDialog({
      title: `Delete ${TERMS.interest} "${profile.name}"?`,
      body: (
        <p>
          Its {plural(profile.seeds, 'seed')}, its stored papers and their scores, your saves and dismissals for it, and its scan history are all removed.
          The papers themselves stay in your {TERMS.vault}: only deleting them there removes them. This cannot be undone.
        </p>
      ),
      confirmLabel: `Delete ${TERMS.interest}`,
      danger: true,
    });
    if (!ok) return;
    setDeleting(true);
    try {
      await deleteProfile(profile.key);
      if (getDraft().slug === profile.key) resetDraft();
      // check-classes-ok: the interest is gone, nothing left to keep
      navigate(paths.interests, { replace: true, force: true });
      // Next tick: the interest's page has unmounted by then.
      setTimeout(() => afterProfileDeleted(profile.key), 0);
      toast.success(`Deleted "${profile.name}".`);
    } catch (e) {
      toast.error(`Couldn't delete it: ${errorMessage(e)}`);
      setDeleting(false);
    }
  }
  return (
    <Button write variant="danger" icon="trash" onClick={remove} loading={deleting} disabled={busy || deleting}
      title={busy ? 'Wait for the running scan to finish' : `Delete this ${TERMS.interest}`}>
      Delete
    </Button>
  );
}

function BuiltFrom({ id }: { id: number }) {
  const { data: researchers } = useResearchers();
  const r = researchers?.find((x) => x.id === id);
  if (!r) return null;
  return <> · Built from the {TERMS.profile} of <Link href={paths.profile(r.id)}>{r.name}</Link></>;
}
