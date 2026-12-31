import { useEffect, useMemo, useRef, useState } from 'react';
import { useCanEdit, useOpensHere } from '../lib/writeLease';
import { LostRightNote, ViewOnlyPage } from './ViewOnlyPage';
import { useDrafts, useProfiles, useResearcher, useResearchers, useVaultDocs } from '../api/hooks';
import { uploadPdf } from '../api/endpoints/vault';
import { ApiError, isDraftOpenElsewhere, onDraftOpenElsewhere } from '../api/client';
import { createInterestFromResearcher } from '../api/endpoints/researchers';
import { addSeeds, getProfileDetail, removeSeed as removeSeedOnServer, saveTopics } from '../api/endpoints/profiles';
import { VaultSeedPicker } from '../ui/VaultSeedPicker';
import { ThresholdPaperList } from '../ui/ThresholdPaperList';
import { YearRange } from '../ui/YearRange';
import { UmlsNotice } from '../ui/UmlsNotice';
import { ProsopiaTag, prosopiaNote } from '../ui/ProsopiaTopics';
import type { VaultDoc, YearSpan } from '../types/radar';
import {
  commitDraft,
  createDraft,
  deleteDraft,
  getDraftCoherence,
  getDraftTopics,
  holdDraft,
  releaseDraft,
  releaseDraftOnLeave,
  startSeedUmls,
  type DraftCoherence,
  type SeedUmlsStatus,
  type DraftDryRun,
} from '../api/endpoints/wizard';
import { forDraft, getDraft, isSeedSource, resetDraft, useDraft, type DraftState, type SeedSource } from '../lib/draft';
import { errorMessage, fmtRelative, fmtScore, plural } from '../lib/format';
import { PER_YEAR, SCAN_PER_TOPIC, findJob, startDryRun, startImport, startOrcidImport, trackImport, trackSave, useJob, yearsLabel, type Job } from '../lib/jobs';
import { useQuery, invalidate } from '../lib/query';
import { addLeaveGuard, navigate, paths } from '../lib/router';
import { signOut } from '../lib/userEmail';
import { TERMS } from '../lib/terms';
import { toast } from '../lib/toast';
import { topicProfileNote, topicSourceLabel, topicSourceTag } from '../lib/topicSource';
import { ResearchTopics } from '../ui/ResearchTopics';
import { UmlsAllOn, UmlsConcept } from '../ui/UmlsAllOn';
import { useOpenAlexPaused } from '../lib/openalex';
import { displayTitle, isUnmatched, noteNewVersions, noteUnmatchedImport, noteUnmatchedUploads, openAlexStopped, sameTitleTag, seedKeys, workId } from '../lib/unmatched';
import { notifyEmptyDrop } from '../lib/dropHint';
import { setSeedImport, useSeedImport } from '../lib/seedImports';
import { coldEncoderName, isColdMode, useColdMode, useColdStatus } from '../api/endpoints/coldstart';
import type { ProsopiaImportResult } from '../types/prosopia';
import { Button, Callout, EmptyState, ErrorBox, Field, Icon, IconButton, Input, LoadingRows, Panel, Select, confirmDialog, useAction, useClearOnChange } from '../ui';
import { Link } from '../ui/Link';
import { CoherenceHistogram, JobProgress, ThresholdHistogram, agreementTone, axisFor } from '../ui/domain';
import { LookupPicker, ORCID_LOOKUP, PROSOPIA_LOOKUP, PaperLink, PaperPickList, PaperTitle, SaveProfileCheck, papersOf, type Lookup, type PickWork } from '../ui/pickers';
import { refuseSecret } from '../lib/secretText';

const STEPS = [
  { n: 1, label: 'Seeds', hint: 'name it, add papers' },
  { n: 2, label: 'Check', hint: 'do the papers agree?' },
  { n: 3, label: 'Topics', hint: 'what to search for' },
  { n: 4, label: 'Threshold', hint: 'how strict, then save' },
];

const DEFAULT_CRON = '0 4 * * *';
const DEFAULT_TZ = 'UTC';

const SOURCES: { source: SeedSource; icon: import('../ui').IconName; title: string; body: string }[] = [
  { source: 'upload', icon: 'upload', title: 'Papers you have', body: 'Upload PDFs. BioXplorer reads each one and finds it on OpenAlex.' },
  { source: 'orcid', icon: 'id', title: 'An ORCID', body: "A researcher's papers on OpenAlex. You pick which ones count." },
  { source: 'prosopia', icon: 'interests', title: 'A Prosopia profile', body: 'The papers on a Prosopia researcher profile. You pick which ones count.' },
  { source: 'profile', icon: 'user', title: `A saved ${TERMS.profile}`, body: `Papers from a ${TERMS.profile} you already imported. No waiting: they are ready to use.` },
];

type Hold = 'pending' | 'held' | 'elsewhere' | { saved: { key: string; name: string } } | 'deleted';

/**
 * One tab at a time on a new interest's draft (FUNCTIONAL_SPEC W.L, the
 * user 2026-11-04): this tab holds draft ``slug`` while the wizard shows
 * it -- says so every 30 s and when the tab comes back into view -- and
 * lets go when it moves off it, or the tab closes. Another tab holding it
 * ('elsewhere') stops this one before any step runs, Resume included;
 * saved or deleted meanwhile, the page says which (it used to fail the
 * next step with "Something went wrong"). ``retry``: Try again.
 */
function useDraftHold(slug: string | null): [Hold, () => void] {
  const [hold, setHold] = useState<Hold>('pending');
  const [attempt, setAttempt] = useState(0);
  const now = useRef<Hold>('pending');
  useEffect(() => {
    if (!slug) return;
    let alive = true;
    const set = (h: Hold) => { if (alive) { now.current = h; setHold(h); } };
    set('pending');
    const ping = () => {
      if (now.current !== 'pending' && now.current !== 'held') return;   // stopped: Try again starts over
      holdDraft(slug).then(() => set('held'), async (e) => {
        if (!alive) return;
        if (isDraftOpenElsewhere(e)) { set('elsewhere'); return; }
        if (e instanceof ApiError && e.status === 404) {
          // This tab's own save went through: its job takes the page on.
          const d = getDraft();
          if (d.slug === slug && d.saveJobId) return;
          const p = await getProfileDetail(slug).catch(() => null);
          set(p && !p.profile.isDraft ? { saved: { key: p.profile.key, name: p.profile.name } } : 'deleted');
          return;
        }
        // Offline, or the server erred: not a reason to stop. The steps'
        // own writes are still refused while another tab holds it.
        if (now.current === 'pending') set('held');
      });
    };
    ping();
    const onShow = () => { if (document.visibilityState === 'visible') ping(); };
    const onHide = () => { if (now.current === 'held') releaseDraftOnLeave(slug); };
    // A write refused for another tab's hold (its 2 minutes passed while
    // this tab slept, and that tab took it): at once, not at the next check.
    const offElsewhere = onDraftOpenElsewhere(() => { if (getDraft().slug === slug) set('elsewhere'); });
    const timer = window.setInterval(ping, 30_000);
    document.addEventListener('visibilitychange', onShow);
    window.addEventListener('pageshow', ping);
    window.addEventListener('pagehide', onHide);
    return () => {
      const held = now.current === 'held';
      alive = false;
      now.current = 'pending';
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onShow);
      window.removeEventListener('pageshow', ping);
      window.removeEventListener('pagehide', onHide);
      offElsewhere();
      if (held) void releaseDraft(slug).catch(() => {});
    };
  }, [slug, attempt]);
  return [slug ? hold : 'pending', () => setAttempt((n) => n + 1)];
}

/** Not opened in a view-only tab (W.A R2): it would open a draft or an edit copy. */
export function WizardPage(props: { draftSlug: string | null; source: string | null; researcher?: number | null; urlStep?: number | null }) {
  // Opened while this tab held the right: kept, read-only, if it goes (FC-2).
  const canEdit = useCanEdit();
  if (!useOpensHere()) return <ViewOnlyPage what="A new interest" />;
  return <>
    <LostRightNote />
    {/* Every field and button off while the right is elsewhere; links still lead away. */}
    <fieldset disabled={!canEdit} style={{ display: 'contents' }}>
      <WizardPageOpen {...props} />
    </fieldset>
  </>;
}

function WizardPageOpen({ draftSlug, source, researcher, urlStep = null }: { draftSlug: string | null; source: string | null; researcher?: number | null; urlStep?: number | null }) {
  const { state, update, reset } = useDraft();
  const [hold, retryHold] = useDraftHold(state.slug);
  // Drafts this page did not make -- resumed, or already in this tab's
  // store as it opened (a reload, or a duplicated tab) -- show no step
  // until the hold answers: another tab may have them. One just made here
  // is nobody else's, and its step stays up meanwhile.
  const notMadeHere = useRef<Set<string>>(new Set(getDraft().slug ? [getDraft().slug!] : []));

  // ``?source=`` preselects where the seeds come from (from the home
  // page's entry points, or a profile's "new interest" button). It is a
  // request for a *new* interest: a draft still open in this tab is set
  // aside (it stays on the server, under Interests → Drafts) rather
  // than resumed. Applied once per URL value: re-applying on every
  // state change would snap the picker back to the URL's source
  // whenever the user clicked another one.
  const appliedSource = useRef<string | null>(null);
  useEffect(() => {
    if (draftSlug || !isSeedSource(source) || appliedSource.current === source) return;
    appliedSource.current = source;
    if (getDraft().slug) resetDraft();
    if (source !== getDraft().source) update({ source });
  }, [draftSlug, source, state.slug, state.source, update]);
  // Bare /wizard -- the sidebar's "+" and the Interests page's "New
  // interest", no ?draft= and no ?source= -- is a request for a new
  // interest too. It used to resume whatever draft this tab remembered, so
  // with one open the only ways out were finishing it or "choose a
  // different way to add seeds", which deletes it: a second interest could
  // not be started. The remembered draft is set aside, not deleted: it stays
  // on the server, offered by the prompt on step 1 and under Interests ->
  // Drafts. A reload mid-wizard is unaffected, because once a draft exists
  // the URL carries ?draft= and that path resumes it.
  // Runs on arriving at the bare URL -- first mount, or coming from a
  // ?draft= URL -- and not when this page itself drops the param.
  const lastDraftParam = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const prev = lastDraftParam.current;
    lastDraftParam.current = draftSlug;
    const arrived = prev === undefined || prev !== null;
    if (draftSlug || isSeedSource(source) || !arrived) return;
    if (getDraft().slug) resetDraft();
  }, [draftSlug, source]);
  const { data: profiles } = useProfiles();
  const [resuming, setResuming] = useState(false);
  const staleCheck = useRef<unknown[] | 'done' | null>(null);

  // Resume a server-side draft from ``?draft=slug``; keep the URL in sync otherwise.
  // Reads the store directly rather than ``state``: the effect above may
  // have just cleared the draft in this same commit (and StrictMode
  // replays effects), and a stale slug here would push ``?draft=`` for
  // the draft that was set aside.
  useEffect(() => {
    const slug = getDraft().slug;
    if (draftSlug && draftSlug !== slug) {
      const row = profiles?.find((p) => p.key === draftSlug);
      if (!profiles) return;
      if (!row || !row.isDraft) {
        // Not a draft any more (just committed, or never existed): start clean.
        if (!row) toast.error(`No draft called "${draftSlug}".`);
        resetDraft();
        navigate(row ? paths.interest(row.key) : paths.wizard(), { replace: true });
        return;
      }
      resetDraft();
      // A pasted or bookmarked ``&step=``: honoured as far as the draft
      // allows -- the check and the topics need seeds; the threshold step
      // needs topics chosen, which this tab does not hold yet, so step 4
      // opens on the topics. Without this the link always landed on step 1.
      const step = urlStep != null && row.seeds > 0 ? Math.min(Math.max(1, Math.floor(urlStep)), 3) : 1;
      notMadeHere.current.add(row.key);
      update({ slug: row.key, name: row.name, step, source: 'upload' });
      setResuming(true);
      return;
    }
    // A remembered draft that no longer exists on the server (deleted
    // elsewhere) must not be resumed. A draft created a moment ago (from
    // a profile's suggestion, say) is not in the cached list yet, so a
    // miss triggers one fresh fetch and only a second miss counts.
    // The second miss must come from a *different* list object: StrictMode
    // replays this effect with the same stale list, and that replay is
    // not evidence of anything.
    if (profiles && staleCheck.current !== 'done') {
      const missing = !!slug && !profiles.some((p) => p.key === slug && p.isDraft);
      if (!missing) {
        staleCheck.current = 'done';
      } else if (staleCheck.current === null) {
        staleCheck.current = profiles;
        invalidate('profiles');
        return;
      } else if (staleCheck.current !== profiles) {
        staleCheck.current = 'done';
        resetDraft();
        navigate(paths.wizard(), { replace: true });
        return;
      } else {
        return;
      }
    }
    if (!draftSlug && slug) navigate(paths.wizard(slug), { replace: true });
  }, [draftSlug, state.slug, profiles, update, urlStep]);

  useEffect(() => {
    if (resuming && state.slug === draftSlug) setResuming(false);
  }, [resuming, state.slug, draftSlug]);

  // A draft whose import is still running on the server (resumed from the
  // Drafts list, or opened in another tab): follow that import, so step 1
  // shows its progress and holds Next until the seeds are in.
  const drafts = useDrafts();
  useEffect(() => {
    if (!state.slug || state.importJobId) return;
    const d = drafts.data?.find((x) => x.slug === state.slug);
    if (d?.phase === 'importing' && d.import_run_id != null) {
      update({ importJobId: trackImport(d.import_run_id, d.slug, d.name || d.slug).id });
    }
  }, [drafts.data, state.slug, state.importJobId, update]);

  // A resumed draft starts as an upload (that is all the URL says). One
  // built from a stored researcher then read "Upload the PDFs that define
  // this interest" over seeds nobody uploaded; say where they came from.
  useEffect(() => {
    if (!state.slug || state.researcher || state.prosopia || state.source !== 'upload') return;
    const row = profiles?.find((p) => p.key === state.slug);
    const d = drafts.data?.find((x) => x.slug === state.slug);
    if (row?.researcherId == null || !d?.researcher_name) return;
    update({ source: 'profile', researcher: { id: row.researcherId, name: d.researcher_name, nSeeds: d.n_seeds } });
  }, [profiles, drafts.data, state.slug, state.researcher, state.prosopia, state.source, update]);

  // An "Add more seeds" import ends here, whichever step is showing: the
  // seeds it attached make coherence, topics, the trial and the threshold
  // stale, as any other seed change does.
  const extraJob = useJob(state.extraImportJobId ?? null);
  useEffect(() => {
    if (!state.extraImportJobId || !state.slug) return;
    if (extraJob && extraJob.status === 'running') return;
    update({ extraImportJobId: null, ...(extraJob?.status === 'done' ? { selectedTopicIds: null, dryRunJobId: null, threshold: null } : {}) });
    if (extraJob?.status === 'done') invalidate(`draft/${state.slug}/`, 'vault');
  }, [extraJob, state.extraImportJobId, state.slug, update]);

  // The step is mirrored into the URL (``&step=``) so the browser's Back
  // and Forward buttons move between steps. It used to live only in this
  // tab's store: Back from step 3 left the wizard altogether, which read
  // as "there is no way to go back". The store stays the source of truth
  // -- every step component moves with ``update({ step })`` -- and this
  // effect carries changes each way: a step change pushes a history entry;
  // a URL change (Back/Forward, a pasted link) moves the store, but never
  // past the furthest step reached here, whose state (topics, trial scan)
  // may not exist yet.
  // Not forward while an import is still attaching seeds: the later steps
  // would describe part of them (the server refuses coherence, topics, the
  // trial and the save then too). Gates the step rail and, below, the URL
  // (Back/Forward, a pasted link).
  const firstImport = useJob(state.importJobId ?? null);
  // An "Add more seeds" import being started: its job is not known yet.
  const moreStarting = useSeedImport(state.slug);
  const importing = firstImport?.status === 'running' || extraJob?.status === 'running' || moreStarting;
  // Saving runs the interest's first scan, and the interest goes live with
  // what was committed. Until that scan ends no step, year range, threshold
  // or delete may change the draft: the step rail, Back/Forward and the
  // buttons used to stay open, and seeds added then went into the interest
  // after it had been fitted. Its end is followed here, not on step 4, so
  // the page goes to the interest whatever step shows.
  const saveJob = useJob(state.saveJobId ?? null);
  const saving = saveJob?.status === 'running';
  useEffect(() => {
    // Only for the draft this tab is still saving: a finished save of an
    // earlier draft took a later New interest or Resume to that interest
    // (review R-2).
    const d = getDraft();
    if (saveJob?.status === 'done' && d.saveJobId === saveJob.id && d.slug === saveJob.profileKey) {
      goToSavedInterest(saveJob.profileKey, `"${saveJob.profileName}" is saved and live.`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saveJob?.status]);
  // Nor may the page be left until the save ends (user 2026-11-08): the
  // sidebar and links wait for it, closing the tab asks. Sign out alone
  // goes through (user 2026-11-08, review N-1): the server finishes the
  // save without the page, and a long year-range scan would otherwise keep
  // the person signed in. It is offered on this page, since Settings
  // cannot be reached meanwhile.
  useEffect(() => {
    if (!saving) return;
    return addLeaveGuard(async () => { toast.info(SAVING_WAIT); return false; }, SAVING_GUARD, undefined, () => true);
  }, [saving]);
  const prevUrlStep = useRef<number | null | undefined>(undefined);
  const prevStoreStep = useRef<number | undefined>(undefined);
  const maxReached = useRef({ slug: null as string | null, step: 1 });
  if (maxReached.current.slug !== state.slug) maxReached.current = { slug: state.slug, step: 1 };
  maxReached.current.step = Math.max(maxReached.current.step, state.step);
  useEffect(() => {
    const urlChanged = urlStep !== prevUrlStep.current;
    const storeChanged = state.step !== prevStoreStep.current;
    prevUrlStep.current = urlStep;
    prevStoreStep.current = state.step;
    if (!state.slug || draftSlug !== state.slug) return;   // no draft yet, or the resume above is still running
    if (urlChanged && saving && urlStep != null && urlStep !== state.step) toast.info(SAVING_WAIT);
    if (urlChanged && urlStep != null && urlStep !== state.step && urlStep <= maxReached.current.step
      && !(importing && urlStep > state.step) && !saving) {
      prevStoreStep.current = urlStep;
      update({ step: urlStep });
      return;
    }
    if (urlStep !== state.step) {
      // A step change of our own pushes; filling in a URL that had no step
      // (or one we can't go to) replaces.
      navigate(paths.wizard(state.slug, state.step), { replace: !storeChanged || urlStep == null || urlStep > maxReached.current.step });
    }
  }, [urlStep, state.step, state.slug, draftSlug, update, importing, saving]);

  const step = state.step;
  // Cold-start mode (test site): no topics step and nothing to set (top N a day, user 12-17): step 3 only saves.
  const cold = useColdMode();
  const steps = cold ? STEPS.filter((s) => s.n !== 3).map((s) => s.n === 4 ? { ...s, label: 'Save', hint: 'recommend the first day' } : s) : STEPS;
  const shown = (n: number) => (cold && n === 4 ? 3 : n);
  const canGo = (n: number) => n === step || (!saving && n < step)
    || (!saving && !importing && ((n === 2 && !!state.slug) || (n === 3 && !!state.slug && step >= 3)));

  async function cancel() {
    if (!state.slug) {
      reset();
      navigate(paths.interests);
      return;
    }
    const ok = await confirmDialog({
      title: 'Discard this draft?',
      body: (
        <>
          <p>"{state.name}" and its uploaded seeds will be deleted.</p>
          <p>If you would rather come back later, just leave this page: the draft stays under {TERMS.Interests} → Drafts.</p>
        </>
      ),
      confirmLabel: 'Delete draft',
      danger: true,
    });
    if (!ok) return;
    try {
      await deleteDraft(state.slug);
      toast.success('Draft deleted.');
    } catch (e) {
      toast.error(`Couldn't delete the draft on the server: ${errorMessage(e)}`);
    }
    reset();
    navigate(paths.interests);
  }

  // Off this draft, back to the list: the draft stays on the server.
  // Not while this tab's save runs: the draft was cleared, then the save's
  // guard kept the page, and the draft came back unheld (review N-3b).
  const leaveTo = (href: string) => {
    if (saving) { toast.info(SAVING_WAIT); return; }
    reset(); navigate(href);
  };
  const draftName = state.name || state.slug || '';
  if (state.slug && hold === 'elsewhere') {
    return (
      <div className="page">
        <EmptyState icon="alert" title={`"${draftName}" is open in another tab or window`}
          body="One tab works on a draft at a time. Finish it or leave the wizard there first. If that tab was closed without leaving (or the browser crashed), the draft is free again within 2 minutes."
          action={<div className="row"><Button variant="primary" onClick={retryHold}>Try again</Button><Button onClick={() => leaveTo(paths.interests)}>Back to {TERMS.interests}</Button></div>} />
      </div>
    );
  }
  if (state.slug && hold === 'deleted') {
    return (
      <div className="page">
        <EmptyState icon="alert" title={`"${draftName}" was deleted`} body="The draft is gone, perhaps deleted in another tab."
          action={<Button onClick={() => leaveTo(paths.interests)}>All {TERMS.interests}</Button>} />
      </div>
    );
  }
  if (state.slug && typeof hold === 'object') {
    return (
      <div className="page">
        <EmptyState icon="check" title={`"${hold.saved.name}" was saved, in another tab`} body={`The draft is now a saved ${TERMS.interest}.`}
          action={<Button variant="primary" onClick={() => leaveTo(paths.interest(hold.saved.key))}>Open the {TERMS.interest}</Button>} />
      </div>
    );
  }

  return (
    <div className="page">
      <nav className="crumbs"><Link href={paths.interests}>{TERMS.Interests}</Link><Icon name="chevron-right" size={12} /><span>{TERMS.newInterest}</span></nav>
      <header className="page-head">
        <div>
          <h1 className="page-title">{state.name ? state.name : TERMS.newInterest}</h1>
          <p className="page-sub">An {TERMS.interest} is a topic BioXplorer follows for you, defined by a set of papers. Four short steps; your progress is saved as a draft, so you can leave and come back.</p>
        </div>
        <div className="page-actions">
          {saving && <Button variant="ghost" onClick={() => void signOut([SAVING_GUARD])} title="The server finishes the save on its own">Sign out</Button>}
          <Button variant="ghost" onClick={() => void saveForLater()} disabled={saving} title={saving ? SAVING_WAIT : 'Keep the draft and come back later'}>Save for later</Button>
          <Button variant="danger" icon="trash" onClick={cancel} disabled={importing || saving} title={saving ? SAVING_WAIT : importing ? 'Wait for the import to finish first' : undefined}>{state.slug ? 'Delete draft' : 'Cancel'}</Button>
        </div>
      </header>

      {/* Everything on the page is off while the save runs. */}
      <fieldset disabled={saving} style={{ display: 'contents' }}>
      <div className="wizard">
        <aside className="wizard-rail" aria-label="Steps">
          {steps.map((s) => {
            const cls = s.n === step ? 'current' : s.n < step ? 'done' : '';
            const clickable = s.n !== step && canGo(s.n);
            return (
              <div key={s.n} className={`wizard-step ${cls} ${clickable ? 'clickable' : ''}`} onClick={() => clickable && update({ step: s.n })} role={clickable ? 'button' : undefined} tabIndex={clickable ? 0 : -1} onKeyDown={(e) => { if (clickable && (e.key === 'Enter' || e.key === ' ')) update({ step: s.n }); }}>
                <span className="wizard-step-n">{s.n < step ? <Icon name="check" size={12} /> : shown(s.n)}</span>
                <span>{s.label}<small>{s.hint}</small></span>
              </div>
            );
          })}
        </aside>
        <div>
          {resuming || (state.slug && hold === 'pending' && notMadeHere.current.has(state.slug)) ? <LoadingRows rows={3} /> : (
            <>
              {step === 1 && !state.slug && <UnfinishedDrafts />}
              {step === 1 && <StepSeeds state={state} preselectResearcher={researcher ?? null} />}
              {step === 2 && <StepCheck state={state} />}
              {step === 3 && !cold && <StepTopics state={state} />}
              {(step === 4 || (cold && step === 3)) && (cold ? <StepColdSave state={state} /> : <StepThreshold state={state} />)}
            </>
          )}
        </div>
      </div>
      </fieldset>
    </div>
  );
}

// --- Step 1 ------------------------------------------------------------------

/**
 * "You have unfinished interests" -- shown on step 1 before a new draft
 * exists. Drafts are saved on the server from step 1 on, but the only way
 * back to one was the Drafts panel on the Interests page: opening New
 * interest again started a fresh draft without a word, which read as the
 * old one being lost (and invited a duplicate). The pre-merge wizard asked
 * on entry; this asks the same, from GET /profiles/drafts.
 */
function UnfinishedDrafts() {
  const { data } = useDrafts();
  const [dismissed, setDismissed] = useState(false);
  const drafts = data ?? [];
  if (dismissed || drafts.length === 0) return null;
  const shown = drafts.slice(0, 3);
  const status = (d: (typeof drafts)[number]) =>
    d.phase === 'importing' ? 'still importing'
      : d.phase === 'failed' ? 'import failed'
        : d.phase === 'empty' ? 'no seeds yet'
          : plural(d.n_seeds, 'seed');
  return (
    <div style={{ marginBottom: 14 }}>
      <Callout tone="info" title={drafts.length === 1 ? `You have an unfinished ${TERMS.interest}` : `You have ${drafts.length} unfinished ${TERMS.interests}`}>
        <div className="stack" style={{ gap: 6, marginTop: 4 }}>
          {shown.map((d) => (
            <div className="row spread" key={d.slug} style={{ gap: 10 }}>
              <span className="truncate">
                <b>{d.name || d.slug}</b>
                <span className="muted small"> · {status(d)}{d.updated_at ? ` · ${fmtRelative(d.updated_at)}` : ''}</span>
              </span>
              <Link href={paths.wizard(d.slug)} className="btn btn-sm btn-primary">Resume</Link>
            </div>
          ))}
          {drafts.length > shown.length && (
            <span className="small muted">
              and {drafts.length - shown.length} more under <Link href={`${paths.interests}#drafts`}>Drafts</Link>
            </span>
          )}
          <div>
            <button type="button" className="linklike small" onClick={() => setDismissed(true)}>Start a new one instead</button>
          </div>
        </div>
      </Callout>
    </div>
  );
}

function StepSeeds({ state, preselectResearcher }: { state: DraftState; preselectResearcher: number | null }) {
  const { update } = useDraft();
  const [name, setName] = useState(state.name);
  const importJob = useJob(state.importJobId);
  const create = useAction(async () => {
    if (!name.trim()) throw new Error('Give it a name first.');
    refuseSecret(name);
    const before = getDraft().slug;
    const d = await createDraft(name.trim());
    // A name already in use gets a " (2)": say so, it is easy to miss.
    if (d.name !== name.trim()) toast.info(`You already have one called "${name.trim()}"; this one is "${d.name}".`);
    forDraft(before).update({ slug: d.slug, name: d.name, source: 'upload' });
  });
  useClearOnChange(create, [name]);

  // When an import finishes, record its result and continue. Once per
  // import: the update makes a new ``state.prosopia`` object, and an effect
  // that depended on it and ran on every change updated itself forever
  // ("Maximum update depth exceeded", a blank page).
  // Remembered in the draft (not a ref): step 1 unmounts on Next, and a
  // ref started over on every return, replaying the toast and rewriting
  // the name the user may have changed since.
  const prosopiaRef = state.prosopia?.ref ?? null;
  const notedId = state.importNotedId ?? null;
  useEffect(() => {
    if (!importJob || importJob.status !== 'done') return;
    if (notedId === importJob.id) return;
    const r = importJob.result as ProsopiaImportResult | null;
    noteUnmatchedImport(r?.unresolved);
    const note = addedToProfileNote(r);
    if (note) toast.info(note.trim());
    update({
      importNotedId: importJob.id,
      slug: r?.draft_slug ?? importJob.profileKey,
      name: (r?.name as string | undefined) ?? importJob.profileName,
      // Only for a draft this wizard started from ORCID/Prosopia: one resumed
      // from the Drafts list (source "upload", tracked import) read
      // "Imported from Prosopia ()".
      prosopia: prosopiaRef !== null ? { ref: prosopiaRef, nSeeds: typeof r?.seeded === 'number' ? r.seeded : typeof r?.drafted === 'number' ? r.drafted : null } : null,
    });
  }, [importJob, update, prosopiaRef, notedId]);

  if (!state.slug) {
    return (
      <Panel title="Step 1 · Name it and add seed papers" description="Seeds are the papers that define what you are interested in. 5–15 focused papers work best; one is enough to start.">
        <div className="stack" style={{ gap: 16 }}>
          <Field label="Name" hint={state.source === 'upload' ? 'How this interest appears in the feed and the sidebar.' : state.source === 'profile' ? "How this interest appears in the feed and the sidebar. Several interests can come from one profile, so say what this one is about." : "How this interest appears in the feed and the sidebar. Leave it blank to use the researcher's name."}>
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder="e.g. Neonatal vital-sign monitoring" autoFocus onKeyDown={(e) => { if (e.key === 'Enter' && state.source === 'upload' && name.trim() && !create.busy) void create.run(); }} />
          </Field>
          <div>
            <div className="field-label" style={{ marginBottom: 8 }}>Where do the seeds come from?</div>
            <div className="source-picker" role="radiogroup">
              {SOURCES.map((o) => (
                <button key={o.source} type="button" role="radio" aria-checked={state.source === o.source} className={`source-option ${state.source === o.source ? 'on' : ''}`} disabled={importJob?.status === 'running'} onClick={() => update({ source: o.source })}>
                  <Icon name={o.icon} />
                  <div><b>{o.title}</b><span>{o.body}</span></div>
                </button>
              ))}
            </div>
          </div>
          {state.source === 'upload' && (
            <div className="row">
              <Button variant="primary" iconRight="arrow-right" onClick={() => create.run()} loading={create.busy} disabled={!name.trim()}>Create draft and add PDFs</Button>
              {create.error && <span className="field-error">{create.error}</span>}
            </div>
          )}
          {state.source === 'orcid' && <WorkPicker key="orcid" name={name.trim()} lookup={ORCID_LOOKUP} start={(orcid, ids, n, save) => startOrcidImport(orcid, ids, n, undefined, save)} />}
          {state.source === 'prosopia' && <WorkPicker key="prosopia" name={name.trim()} lookup={PROSOPIA_LOOKUP} start={(slug, ids, n, save) => startImport(slug, n, ids, undefined, save)} />}
          {state.source === 'profile' && <ResearcherSeedPicker key="profile" name={name.trim()} preselect={preselectResearcher} />}
        </div>
      </Panel>
    );
  }
  return <SeedUploader state={state} />;
}

/**
 * The wizard's lookup pickers (ORCID, Prosopia): the shared picker plus
 * the draft bookkeeping. The import creates the draft on the server,
 * so the job's key is the draft slug and step 1 continues there.
 */
function WorkPicker({ name, lookup, start }: { name: string; lookup: Lookup; start: (key: string, ids: string[], name: string | undefined, saveProfile: boolean) => Promise<Job> }) {
  const { state, update } = useDraft();
  const importJob = useJob(state.importJobId);
  const [saveProfile, setSaveProfile] = useState(false);
  return (
    <LookupPicker
      lookup={lookup}
      job={importJob}
      initialRaw={state.prosopia?.ref ?? ''}
      start={(key, ids) => start(key, ids, name || undefined, saveProfile)}
      onStarted={(job, listing) => {
        update({ importJobId: job.id, name: name || listing.name || job.profileName, slug: job.profileKey, prosopia: { ref: listing.key, nSeeds: null } });
      }}
      footer={({ savedProfile }) => <SaveProfileCheck checked={saveProfile} onChange={setSaveProfile} disabled={importJob?.status === 'running'} saved={savedProfile} />}
    />
  );
}

/** "N papers also added to X's researcher profile." -- said when the import
 *  added to a profile the user already had (FUNCTIONAL_SPEC M.2a). */
function addedToProfileNote(r: ProsopiaImportResult | null): string {
  const n = r?.added_to_profile;
  if (typeof n !== 'number' || !r?.profile_name) return '';
  return ` ${plural(n, 'paper')} also added to ${r.profile_name}\u2019s researcher ${TERMS.profile}; ${n === 1 ? 'it stays' : 'they stay'} there either way.`;
}

/**
 * Seeds from a stored profile. Nothing is imported: the papers were
 * resolved and embedded when the profile was, so creating the draft is
 * one request and the wizard continues to the seed list at once.
 */
function ResearcherSeedPicker({ name, preselect }: { name: string; preselect: number | null }) {
  const list = useResearchers();
  const [id, setId] = useState<number | null>(preselect);
  // A preselected id that is not in the list (a forgotten profile, from a
  // stale page) is not chosen: the select showed another person while the
  // papers below were the forgotten one's.
  const known = id != null && (!list.data || list.data.some((r) => r.id === id)) ? id : null;
  const chosenId = known ?? (list.data && list.data.length > 0 ? list.data[0].id : null);
  const detail = useResearcher(chosenId);
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const papers = detail.data?.papers ?? [];
  const works: PickWork[] = useMemo(() => papers.map((p) => ({ id: p.id, title: p.title, year: p.year, venue: p.venue, authors: p.authors, note: p.resolved_by === 'none' ? 'unmatched' : null })), [papers]);
  // Every paper starts ticked once the list is known; changing profile resets the selection.
  useEffect(() => { setPicked(null); }, [chosenId]);
  const current = picked ?? new Set(papersOf(works).map((w) => w.id));
  const researcher = detail.data?.researcher ?? list.data?.find((r) => r.id === chosenId) ?? null;
  const finalName = name || (researcher ? `${researcher.name}'s papers` : '');

  const create = useAction(async () => {
    if (chosenId == null || current.size === 0 || !finalName.trim()) return;
    const before = getDraft().slug;
    const res = await createInterestFromResearcher(chosenId, { name: finalName.trim(), openalex_ids: Array.from(current) });
    forDraft(before).update({ slug: res.draft.slug, name: res.draft.name, source: 'profile', researcher: { id: chosenId, name: researcher?.name ?? '', nSeeds: res.n_seeds }, prosopia: null, importJobId: null });
    toast.success(`Draft created with ${plural(res.n_seeds, 'seed')}.`);
  });
  useClearOnChange(create, [id, picked, name]);

  if (list.error && !list.data) return <ErrorBox compact message={errorMessage(list.error)} onRetry={list.refresh} />;
  if (list.loading && !list.data) return <LoadingRows rows={2} />;
  if (list.data && list.data.length === 0) {
    return (
      <EmptyState compact icon="user" title={`No saved ${TERMS.profiles} yet`} body={`Import a researcher under ${TERMS.Profiles} first, or use an ORCID or a Prosopia profile here: importing either also saves the ${TERMS.profile}.`} action={<Link href={paths.profiles} className="btn">Open {TERMS.Profiles}</Link>} />
    );
  }
  return (
    <div className="stack">
      <Field label={TERMS.Profile} hint={`Whose papers to start from. Manage these under ${TERMS.Profiles}.`}>
        <Select value={chosenId ?? ''} onChange={(e) => setId(Number(e.target.value))}>
          {(list.data ?? []).map((r) => <option key={r.id} value={r.id}>{r.name} · {plural(r.n_papers, 'paper')}{r.importing ? ' (importing…)' : ''}</option>)}
        </Select>
      </Field>
      {detail.error && !detail.data && <ErrorBox compact message={errorMessage(detail.error)} onRetry={detail.refresh} />}
      {detail.loading && !detail.data && <LoadingRows rows={3} />}
      {detail.data && works.length === 0 && (
        <EmptyState compact icon="search" title={`This ${TERMS.profile} has no papers yet`} body={researcher?.importing ? 'Its import is still running. Come back in a moment.' : `Re-import it under ${TERMS.Profiles}, or choose another source.`} />
      )}
      {detail.data && works.length > 0 && (
        <div className="stack" style={{ gap: 8 }}>
          <PaperPickList works={works} picked={current} onChange={setPicked} head={researcher?.name ?? null} ariaLabel="Papers to use as seeds" />
          <div className="row">
            <Button variant="primary" iconRight="arrow-right" onClick={() => create.run()} loading={create.busy} disabled={current.size === 0 || !finalName.trim() || !!researcher?.importing} title={researcher?.importing ? 'Its import is still running; the draft would start with part of the papers' : undefined}>Create draft with {plural(current.size, 'seed')}</Button>
            {!name && researcher && <span className="small muted">Named "{finalName}" unless you type a name above.</span>}
            {create.error && <span className="field-error">{create.error}</span>}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Take a seed out of the draft, after a confirm (an imported paper can't
 * be re-added one at a time). Topics and the dry run depend on the seeds,
 * so their choices are cleared and recomputed on the way forward.
 */
function useRemoveSeed(slug: string) {
  const [busyId, setBusyId] = useState<string | null>(null);
  async function remove(id: string, title: string) {
    const ok = await confirmDialog({
      title: 'Remove this seed?',
      body: <p>"{title || id}" will no longer count towards this {TERMS.interest}. The paper stays in your library, and you can upload it again later.</p>,
      confirmLabel: 'Remove seed',
      danger: true,
    });
    if (!ok) return false;
    setBusyId(id);
    try {
      await removeSeedOnServer(slug, id);
      forDraft(slug).removeSeed(id);
      forDraft(slug).update({ selectedTopicIds: null, dryRunJobId: null, threshold: null });
      toast.success('Seed removed.');
      return true;
    } catch (e) {
      toast.error(`Couldn't remove the seed: ${errorMessage(e)}`);
      return false;
    } finally {
      setBusyId(null);
    }
  }
  return { remove, busyId };
}

type MoreSource = 'vault' | 'orcid' | 'profile' | 'prosopia';
const MORE_SOURCES: { value: MoreSource; label: string }[] = [
  { value: 'vault', label: 'Your Vault' },
  { value: 'orcid', label: 'An ORCID' },
  { value: 'profile', label: `A saved researcher ${TERMS.profile}` },
  { value: 'prosopia', label: 'A Prosopia profile' },
];

/**
 * "Add more seeds from: [source]" under the upload area once the draft
 * exists. The draft is made from one source, and there used to be no way
 * back to the others: the Vault list hid behind a link that could not be
 * folded away again, and an ORCID or Prosopia search was not offered at
 * all. One dropdown names every source and shows only the chosen picker.
 *
 * Edit interest's step 1 has it too, on the copy being edited
 * (FUNCTIONAL_SPEC E.12): without the Vault, which has its own picker
 * there (``onVaultAdded`` left out), and with ``saveNote`` in the toast.
 */
export function MoreSeeds({ slug, seedIds, disabled, onVaultAdded, onImported, onImportStarted, saveNote = '' }: {
  slug: string;
  seedIds: Set<string>;
  disabled: boolean;
  /** Vault docs the server accepted (the local seed list keeps them). Left out: no Vault source. */
  onVaultAdded?: (docs: import('../types/radar').VaultDoc[]) => void;
  /** Papers arrived some other way: refresh the seed list and what depends on it. */
  onImported: () => void;
  /** An ORCID or Prosopia import started (its job id). Whether one is under way: ``useSeedImport(slug)``. */
  onImportStarted?: (jobId: string) => void;
  /** After "Added N papers from X.", e.g. what keeps them. */
  saveNote?: string;
}) {
  const [source, setSource] = useState<MoreSource | ''>('');
  const sources = onVaultAdded ? MORE_SOURCES : MORE_SOURCES.filter((o) => o.value !== 'vault');
  return (
    <div className="stack" style={{ gap: 10, marginTop: 16 }}>
      <Field label="Add more seeds from" inline>
        <Select value={source} onChange={(e) => setSource(e.target.value as MoreSource | '')} disabled={disabled} aria-label="Where to add more seeds from" style={{ minWidth: 260 }}>
          <option value="">Choose a source…</option>
          {sources.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </Select>
      </Field>
      {source === 'vault' && onVaultAdded && <VaultSeedPicker bare profileKey={slug} seedIds={seedIds} disabled={disabled} onAdded={onVaultAdded} />}
      {(source === 'orcid' || source === 'prosopia') && <AddFromImport key={source} slug={slug} source={source} seedIds={seedIds} onAdded={onImported} onStarted={onImportStarted} saveNote={saveNote} />}
      {source === 'profile' && <AddFromResearcher slug={slug} seedIds={seedIds} onAdded={onImported} saveNote={saveNote} />}
    </div>
  );
}

/**
 * Another researcher's works, by ORCID or Prosopia profile, as more seeds
 * of this draft. The import runs with ``into``: the server attaches the
 * papers to the draft (so it completes even if the page is left), and the
 * picker resets for the next person.
 */
function AddFromImport({ slug, source, seedIds, onAdded, onStarted, saveNote }: {
  slug: string; source: 'orcid' | 'prosopia'; seedIds: Set<string>; onAdded: () => void;
  onStarted?: (jobId: string) => void; saveNote: string;
}) {
  const [running, setRunning] = useState<{ jobId: string; who: string } | null>(null);
  const job = useJob(running?.jobId ?? null);
  // Under way from the click on Add (setSeedImport in ``start`` below)
  // until the job is done or failed; a failure stays on screen in the
  // picker and must not hold Save changes for good.
  useEffect(() => {
    if (running && job && job.status !== 'running') setSeedImport(slug, false);
  }, [running, job, slug]);
  // Unmounted (the page left): the job, if still running, is the page's to read.
  useEffect(() => () => setSeedImport(slug, false), [slug]);
  const [round, setRound] = useState(0);
  const [saveProfile, setSaveProfile] = useState(false);
  // onAdded is a new function on every render of the parent, and calling it
  // re-renders the parent: as a dependency it re-ran this effect while the
  // job still read "done", which called it again -- an endless loop that
  // blanked the page after the first "Add N papers". Each job is handled
  // once, and onAdded is read from a ref.
  const handled = useRef<string | null>(null);
  const onAddedRef = useRef(onAdded);
  useEffect(() => { onAddedRef.current = onAdded; }, [onAdded]);
  useEffect(() => {
    if (!running || !job || job.status === 'running' || handled.current === job.id) return;
    if (job.status === 'done') {
      handled.current = job.id;
      const r = job.result as ProsopiaImportResult | null;
      // Seeds actually added: a paper that is a seed already, or has the DOI
      // of one, is not added again (FUNCTIONAL_SPEC M.4).
      const added = typeof r?.seeded === 'number' ? r.seeded : typeof r?.drafted === 'number' ? r.drafted : 0;
      toast.success(`Added ${plural(added, 'paper')} from ${running.who}.${saveNote}${addedToProfileNote(r)} You can add another.`);
      noteUnmatchedImport(r?.unresolved);
      setRound((n) => n + 1);   // a fresh picker for the next one
      setRunning(null);
      onAddedRef.current();
    }
    // an error stays on screen in the picker until the next attempt
  }, [job, running]);
  return (
    <LookupPicker
      key={round}
      lookup={source === 'orcid' ? ORCID_LOOKUP : PROSOPIA_LOOKUP}
      job={job}
      startLabel="Add"
      start={async (key, ids) => {
        setSeedImport(slug, true);
        try {
          const j = await (source === 'orcid' ? startOrcidImport(key, ids, undefined, slug, saveProfile) : startImport(key, undefined, ids, slug, saveProfile));
          if (!j) setSeedImport(slug, false);
          return j;
        } catch (e) {
          setSeedImport(slug, false);
          throw e;
        }
      }}
      onStarted={(j, listing) => { setRunning({ jobId: j.id, who: listing.name || listing.key }); onStarted?.(j.id); }}
      footer={({ savedProfile }) => <SaveProfileCheck checked={saveProfile} onChange={setSaveProfile} disabled={!!running} saved={savedProfile} />}
      seedIds={seedIds}
    />
  );
}

/**
 * Papers of a researcher already saved under Profiles. They are stored and
 * embedded, so they attach at once (no import). Nothing starts ticked: a
 * saved profile can hold hundreds of papers.
 */
function AddFromResearcher({ slug, seedIds, onAdded, saveNote }: { slug: string; seedIds: Set<string>; onAdded: () => void; saveNote: string }) {
  const list = useResearchers();
  const [id, setId] = useState<number | null>(null);
  // A preselected id that is not in the list (a forgotten profile, from a
  // stale page) is not chosen: the select showed another person while the
  // papers below were the forgotten one's.
  const known = id != null && (!list.data || list.data.some((r) => r.id === id)) ? id : null;
  const chosenId = known ?? (list.data && list.data.length > 0 ? list.data[0].id : null);
  const detail = useResearcher(chosenId);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  useEffect(() => { setPicked(new Set()); }, [chosenId]);
  const researcher = detail.data?.researcher ?? list.data?.find((r) => r.id === chosenId) ?? null;
  const works: PickWork[] = useMemo(
    () => (detail.data?.papers ?? []).filter((p) => !seedIds.has(p.id)).map((p) => ({ id: p.id, title: p.title, year: p.year, venue: p.venue, authors: p.authors, doi: p.doi, note: p.resolved_by === 'none' ? 'unmatched' : null })),
    [detail.data, seedIds],
  );
  const add = useAction(async () => {
    const ids = works.filter((w) => picked.has(w.id)).map((w) => w.id);
    if (ids.length === 0) return;
    if (chosenId == null) return;
    const res = await addSeeds(slug, ids, { source: 'researcher', researcherId: chosenId });
    setPicked(new Set());
    toast.success(`Added ${plural(res.attached, 'paper')} from ${researcher?.name ?? `the ${TERMS.profile}`}.${saveNote}`);
    onAdded();
  });
  useClearOnChange(add, [id, picked]);

  if (list.error && !list.data) return <ErrorBox compact message={errorMessage(list.error)} onRetry={list.refresh} />;
  if (list.loading && !list.data) return <LoadingRows rows={2} />;
  if (list.data && list.data.length === 0) {
    return <EmptyState compact icon="user" title={`No saved ${TERMS.profiles} yet`} body={`Import a researcher under ${TERMS.Profiles}, or choose "An ORCID" or "A Prosopia profile" above.`} />;
  }
  return (
    <div className="stack" style={{ gap: 8 }}>
      <Select value={chosenId ?? ''} onChange={(e) => setId(Number(e.target.value))} aria-label={`Saved researcher ${TERMS.profile}`}>
        {(list.data ?? []).map((r) => <option key={r.id} value={r.id}>{r.name} · {plural(r.n_papers, 'paper')}{r.importing ? ' (importing…)' : ''}</option>)}
      </Select>
      {detail.error && !detail.data && <ErrorBox compact message={errorMessage(detail.error)} onRetry={detail.refresh} />}
      {detail.loading && !detail.data && <LoadingRows rows={3} />}
      {detail.data && works.length === 0 && (
        <p className="muted small" style={{ margin: 0 }}>{(detail.data.papers ?? []).length === 0 ? `This ${TERMS.profile} has no papers yet.` : 'All of its papers are already seeds here.'}</p>
      )}
      {works.length > 0 && (
        <>
          <PaperPickList works={works} picked={picked} onChange={setPicked} head={researcher?.name ?? null} ariaLabel="Papers to add as seeds" />
          <div className="row">
            <Button variant="primary" icon="plus" onClick={() => add.run()} loading={add.busy} disabled={picked.size === 0}>Add {plural(picked.size, 'paper')}</Button>
            {add.error && <span className="field-error">{add.error}</span>}
          </div>
        </>
      )}
    </div>
  );
}

function SeedUploader({ state }: { state: DraftState }) {
  const { update } = useDraft();
  const slug = state.slug!;
  const docs = useVaultDocs(slug);
  const importJob = useJob(state.importJobId);
  const extraImport = useJob(state.extraImportJobId ?? null);
  const moreStarting = useSeedImport(slug);
  // The latest import's error, from the server: an import that died after
  // attaching part of its papers resumed as a healthy-looking seed list.
  const draftInfo = useDrafts().data?.find((d) => d.slug === slug);
  const importError = draftInfo?.phase !== 'importing' ? draftInfo?.import_error ?? null : null;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [over, setOver] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number; current: string } | null>(null);
  const uploadingRef = useRef(false);
  const [failures, setFailures] = useState<string[]>([]);
  const seeds = docs.data ?? state.seeds;
  const paused = useOpenAlexPaused();
  // An "Add more seeds" import holds Next too: the trial and the fit would
  // use part of the seeds, and the rest would land on the saved interest.
  const importing = importJob?.status === 'running' || extraImport?.status === 'running' || moreStarting;
  const removal = useRemoveSeed(slug);
  const haveSeeds = seeds.length > 0;
  // Coherence, the dry run, the threshold and the topic picks were all
  // computed from the seed set; adding seeds makes them stale just as
  // removing one does (useRemoveSeed clears the same three). Without this a
  // user who went back from step 3 to add papers resumed on the old
  // dry run and could commit its threshold.
  // The cached coherence and topics queries (draft/<slug>/...) go too: they
  // stay fresh for 15 s, and the upload route does not touch them, so
  // back-upload-forward inside that window showed the old seeds' coherence
  // and step 3 re-picked topics from the old seeds' list.
  // For this draft only: it runs after an upload or an add has answered.
  const invalidateDownstream = () => {
    forDraft(slug).update({ selectedTopicIds: null, dryRunJobId: null, threshold: null });
    invalidate(`draft/${slug}/`);
  };
  // Back to the source picker. The draft on the server is thrown away
  // (an import opens a new one) and the wizard keeps the name.
  const startOver = useAction(async () => {
    if (seeds.length > 0) {
      const ok = await confirmDialog({ title: 'Start over?', body: `This deletes the draft "${state.name}" and its ${plural(seeds.length, 'seed')}. The name and source choice are kept.`, confirmLabel: 'Start over', danger: true });
      if (!ok) return;
    }
    try {
      await deleteDraft(slug);
    } catch (e) {
      // Left behind, with the PDFs uploaded into it: it is under Drafts,
      // where discarding it removes them (FUNCTIONAL_SPEC D).
      toast.error(`The old draft was not deleted (${errorMessage(e)}). It is under Drafts; discard it there.`);
    }
    // Drop ``?draft=`` first: with it still in the URL the resume effect
    // would re-adopt the draft from the not-yet-refreshed interests list.
    navigate(paths.wizard(), { replace: true });
    update({ slug: null, seeds: [], prosopia: null, researcher: null, importJobId: null, dryRunJobId: null, selectedTopicIds: null, threshold: null, step: 1 });
  });

  // The import that opened this draft failed (OpenAlex unavailable, among
  // others): the server removed the draft and everything the import
  // brought in (FUNCTIONAL_SPEC D), so step 1 starts again from the source.
  const firstImportFailed = importJob?.status === 'error' ? importJob : null;
  useEffect(() => {
    if (!firstImportFailed) return;
    toast.error(`The import failed, and nothing was kept: ${firstImportFailed.error ?? 'unknown error.'}`);
    invalidate('profiles', 'researchers', 'vault');
    navigate(paths.wizard(), { replace: true });
    update({ slug: null, seeds: [], prosopia: null, researcher: null, importJobId: null, dryRunJobId: null, selectedTopicIds: null, threshold: null, step: 1 });
  }, [firstImportFailed, update]);

  async function upload(files: FileList | null) {
    if (!files || files.length === 0) return;
    // A second drop while a batch uploads ran a second loop: it wiped the
    // first batch's failures, and whichever finished first ended the busy
    // state, so Next ran coherence on part of the seeds.
    if (uploadingRef.current) { toast.info('Still uploading the previous files; drop these again when that finishes.'); return; }
    uploadingRef.current = true;
    const list = Array.from(files);
    setFailures([]);
    let added = 0;
    const unmatched: string[] = [];
    const uploaded: VaultDoc[] = [];
    for (let i = 0; i < list.length; i++) {
      setProgress({ done: i, total: list.length, current: list[i].name });
      try {
        const doc = await uploadPdf(list[i], slug);
        forDraft(slug).addSeed(doc);
        uploaded.push(doc);
        if (isUnmatched(doc)) unmatched.push(list[i].name);
        added += 1;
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
    setProgress(null);
    uploadingRef.current = false;
    if (added > 0) invalidateDownstream();
    // Re-read the seeds: a second file of a paper also numbers its first.
    invalidate(`vault/docs?tag=${slug}`);
    noteUnmatchedUploads(unmatched, 'draft');
    noteNewVersions(uploaded);
  }

  return (
    <Panel title="Step 1 · Seed papers" description={state.researcher ? `${plural(state.researcher.nSeeds, 'paper')} from the ${TERMS.profile} of ${state.researcher.name}. You can add more PDFs.` : state.prosopia ? (state.source === 'orcid' ? `Imported ${state.prosopia.nSeeds != null ? `${plural(state.prosopia.nSeeds, 'paper')} ` : ''}from ORCID ${state.prosopia.ref}. You can add more papers below.` : `Imported from Prosopia (${state.prosopia.ref}). You can add more papers below.`) : 'Upload the PDFs that define this interest. Each becomes a seed.'}>
      {!importing && (
        <p className="small muted" style={{ marginTop: -6, marginBottom: 12 }}>
          Wrong source? <button type="button" className="linklike" onClick={() => void startOver.run()} disabled={startOver.busy}>Choose a different way to add seeds</button>{seeds.length > 0 ? ' — this discards the draft and its seeds.' : '.'}
        </p>
      )}
      {importing && importJob && <div style={{ marginBottom: 14 }}><JobProgress job={importJob} /></div>}
      {!importing && importError && (
        <div style={{ marginBottom: 14 }}>
          <ErrorBox compact title="The last import did not finish" message={`${importError} The seeds below are the papers it attached before it stopped; add the rest from the same source, or carry on with these.`} />
        </div>
      )}
      <div
        className={`dropzone ${over ? 'over' : ''} ${progress || paused ? 'busy' : ''}`}
        aria-disabled={!!paused}
        onClick={() => !progress && !paused && inputRef.current?.click()}
        onDragOver={(e) => { e.preventDefault(); if (!paused) setOver(true); }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); if (paused) return; if (!e.dataTransfer.files?.length) { notifyEmptyDrop(); return; } void upload(e.dataTransfer.files); }}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => { if (!paused && (e.key === 'Enter' || e.key === ' ')) inputRef.current?.click(); }}
      >
        <Icon name="upload" size={20} />
        {progress ? (
          <span>Uploading {progress.done + 1} of {progress.total}: <b>{progress.current}</b></span>
        ) : paused ? (
          <span>Uploading is paused while OpenAlex is unavailable (see the notice above).</span>
        ) : (
          <span><b>Drop PDFs here</b> or click to browse. Several at once is fine.</span>
        )}
        <input ref={inputRef} type="file" accept="application/pdf,.pdf" multiple hidden onChange={(e) => { void upload(e.target.files); e.target.value = ''; }} />
      </div>
      {failures.length > 0 && <div style={{ marginTop: 10 }}><ErrorBox compact title="Some files were not added" message={failures.map((f) => <div key={f}>{f}</div>)} /></div>}

      <MoreSeeds
        slug={slug}
        seedIds={seedKeys(seeds)}
        disabled={importing || !!progress}
        // Same bookkeeping as an upload: the local seed list (step 2's
        // spinner reads its length, and it survives a reload) and the
        // results computed from the old seed set.
        onVaultAdded={(docs) => { docs.forEach(forDraft(slug).addSeed); invalidateDownstream(); }}
        onImported={() => { invalidateDownstream(); invalidate(`vault/docs?tag=${slug}`); void docs.refresh(); }}
        onImportStarted={(jobId) => update({ extraImportJobId: jobId })}
      />

      <div style={{ marginTop: 16 }}>
        <div className="row spread" style={{ marginBottom: 6 }}>
          <span className="field-label">Seeds · {seeds.length}</span>
          {docs.fetching && <span className="small muted">refreshing…</span>}
        </div>
        {docs.error && !docs.data && <ErrorBox compact message={errorMessage(docs.error)} onRetry={docs.refresh} />}
        {seeds.length === 0 && !docs.loading && !importing && <p className="muted small">No seeds yet.</p>}
        {seeds.map((d, i) => (
          <div className={`seed-row removable ${d.sameTitle ? 'same-title' : ''}`} key={d.id}>
            <span className="idx">{String(i + 1).padStart(2, '0')}</span>
            <span className="truncate"><PaperTitle title={displayTitle({ ...d, title: d.title || d.id })} id={workId(d)} />{sameTitleTag(d) && <span className="seed-dup" title={sameTitleTag(d)!.title}>{sameTitleTag(d)!.label}</span>}</span>
            <span className="muted small">{d.pages ? plural(d.pages, 'page') : ''}</span>
            <span className="muted small">{d.authors.slice(0, 2).join(', ')}</span>
            <IconButton icon="trash" size="sm" label={`Remove "${d.title || d.id}" from the seeds`} disabled={importing || !!progress || removal.busyId !== null} onClick={() => void removal.remove(d.id, d.title)} />
          </div>
        ))}
      </div>

      <div className="wizard-foot">
        <span className="note">
          {seeds.length === 0 ? 'Add at least one seed to continue.' : seeds.length === 1 ? 'One seed works, but coherence cannot be measured; the centroid is that paper.' : seeds.length < 5 ? 'A few more seeds would make the interest sharper.' : 'Good seed count.'}
        </span>
        <Button variant="primary" iconRight="arrow-right" disabled={!haveSeeds || importing || !!progress} onClick={() => update({ step: 2 })}>
          Next: check coherence
        </Button>
      </div>
    </Panel>
  );
}

// --- Step 2 ------------------------------------------------------------------

function StepCheck({ state }: { state: DraftState }) {
  const cold = useColdMode();
  const { update } = useDraft();
  const slug = state.slug!;
  const coh = useQuery(`draft/${slug}/coherence`, () => getDraftCoherence(slug), { once: true });  // a POST that recomputes: not again on every window focus
  const c = coh.data;
  const verdict = c ? verdictFor(c) : null;
  const removal = useRemoveSeed(slug);
  async function removeAndRecheck(id: string, title: string) {
    if (!(await removal.remove(id, title))) return;
    // Nothing left to check: back to adding seeds.
    if (c && c.n <= 1) update({ step: 1 });
  }
  return (
    <Panel title="Step 2 · Do the seeds agree?" description="BioXplorer checks whether your seed papers are about the same thing. Papers that agree make a sharp interest; a mix of topics makes a blurry one.">
      {coh.error && <ErrorBox message={errorMessage(coh.error)} onRetry={coh.refresh} />}
      {coh.loading && (
        <div className="row muted" style={{ padding: '18px 0' }}><span className="spinner" style={{ width: 16, height: 16 }} /> Computing coherence from {plural(state.seeds.length || 1, 'seed')}…</div>
      )}
      {c && verdict && (
        <div className="stack">
          <Callout tone={verdict.tone} title={verdict.title}>{verdict.body}</Callout>
          {c.n >= 2 && (
            <>
              <AgreementMeter agreement={c.agreement ?? null} n={c.n} />
              {c.least_similar && (
                <div className="stack" style={{ gap: 6 }}>
                  <div className="small muted">
                    Least alike pair (similarity {c.least_similar.cosine.toFixed(2)}). If one of them is off-topic, remove it and BioXplorer re-checks the rest.
                  </div>
                  {[
                    { id: c.least_similar.a_id, title: c.least_similar.a_title, canonicalId: c.least_similar.a_canonical_id },
                    { id: c.least_similar.b_id, title: c.least_similar.b_title, canonicalId: c.least_similar.b_canonical_id },
                  ].map((p) => (
                    <div className="seed-row pair-row" key={p.id}>
                      <span className="truncate" title={p.title}><PaperLink title={p.title || p.id} id={workId(p)} /></span>
                      <Button size="sm" variant="ghost" icon="trash" loading={removal.busyId === p.id} disabled={removal.busyId !== null || coh.fetching} onClick={() => void removeAndRecheck(p.id, p.title)}>Remove</Button>
                    </div>
                  ))}
                  <div className="small muted">To remove other seeds or add new ones, go <button type="button" className="linklike" onClick={() => update({ step: 1 })}>back to seeds</button>.</div>
                </div>
              )}
              <details>
                <summary className="small muted" style={{ cursor: 'pointer' }}>Technical detail</summary>
                <div className="row-wrap small muted" style={{ gap: 16, margin: '8px 0' }}>
                  <span>median pairwise cosine <b className="mono">{c.median.toFixed(3)}</b></span>
                  <span>spread (IQR) <b className="mono">{c.iqr.toFixed(3)}</b></span>
                  <span>{plural(c.n, 'seed')} · {((c.n * (c.n - 1)) / 2).toLocaleString()} pairs</span>
                  {c.seed_similarity && <span>each seed vs the others <b className="mono">{fmtScore(c.seed_similarity.min)}–{fmtScore(c.seed_similarity.max)}</b></span>}
                </div>
                <CoherenceHistogram bins={c.bins} />
              </details>
            </>
          )}
        </div>
      )}
      <div className="wizard-foot">
        <Button icon="arrow-left" onClick={() => update({ step: 1 })}>Back to seeds</Button>
        <div className="row">
          <Button variant="ghost" icon="refresh" onClick={coh.refresh} loading={coh.fetching}>Recompute</Button>
          <Button variant="primary" iconRight="arrow-right" disabled={!c} onClick={() => update({ step: cold ? 4 : 3 })}>{cold ? 'Next: save' : 'Next: choose topics'}</Button>
        </div>
      </div>
    </Panel>
  );
}

export function verdictFor(c: DraftCoherence): { tone: 'ok' | 'warn' | 'err' | 'info'; title: string; body: string } {
  // Prefer the backend's calibrated reading; fall back to the same bands locally.
  const label = c.label ?? (c.n < 2 ? 'single' : c.median >= 0.9 ? 'focused' : c.median >= 0.86 ? 'broad' : 'mixed');
  const body = c.summary || '';
  if (label === 'single' || label === 'none') return { tone: 'info', title: 'Only one seed', body: body || 'There is nothing to compare it with yet. The interest will be centred on that paper; add more seeds now or later.' };
  if (label === 'focused') return { tone: 'ok', title: 'Your seeds agree', body: body || 'They describe one clear topic, so matches should be on target.' };
  if (label === 'broad') return { tone: 'warn', title: 'Your seeds only loosely agree', body: body || 'They may cover two related topics. You can continue, but removing the odd ones out would sharpen results.' };
  return { tone: 'err', title: "Your seeds don't share a topic", body: body || 'They are about as similar as random papers from the same field. Split them into separate interests or remove the ones that do not belong.' };
}

export function AgreementMeter({ agreement, n }: { agreement: number | null; n: number }) {
  if (agreement == null) return null;
  const tone = agreementTone(agreement);
  return (
    <div className={`agreement agreement-${tone}`} title="0 = as unrelated as papers from different fields · 100 = near-identical papers. Focused interests score above about 60.">
      <span className="small" style={{ fontWeight: 600 }}>Agreement</span>
      <span className="agreement-track"><span className="agreement-fill" style={{ width: `${agreement}%` }} /></span>
      <b className="mono">{agreement}</b><span className="small muted">/100 across {plural(n, 'seed')}</span>
    </div>
  );
}

// --- Step 3 ------------------------------------------------------------------

/**
 * Waits for UMLS extraction over every seed. The topic list merges the
 * topics the seeds' UMLS concepts map to, so a list built while seeds were
 * still being read lacked theirs -- and nothing added them later. Seeds
 * added after going back, or whose text changed, are pending again.
 * The edit page's Topics step waits the same way (review U5): the list is
 * no longer built while seeds are read. ``topicsKey``: the query the list
 * is under, read again once reading ends; ``gone``: what a 404 says.
 */
export function useSeedUmls(
  slug: string,
  topicsKey = `draft/${slug}/topics`,
  gone = 'This draft no longer exists: it was deleted, perhaps in another tab. Start a new interest from the Interests page.',
) {
  const [status, setStatus] = useState<SeedUmlsStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    let waited = false;
    setStatus(null);
    setError(null);
    async function poll() {
      try {
        // POST each time: it only starts a job when one is needed, so a
        // job that died is restarted rather than waited on forever.
        const s = await startSeedUmls(slug);
        if (!alive) return;
        setStatus(s);
        if (s.pending > 0 || s.running) {
          waited = true;
          timer = window.setTimeout(() => void poll(), 2000);
        } else if (waited || attempt > 0) {
          // Asked again ("Read them now"): the list is built again too.
          invalidate(topicsKey);
        }
      } catch (e) {
        // The draft is gone (deleted in another tab): say so, not "profile
        // not found for current user".
        if (alive) setError(e instanceof ApiError && e.status === 404 ? gone : errorMessage(e));
      }
    }
    void poll();
    return () => {
      alive = false;
      if (timer) window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, attempt]);
  const ready = !!status && status.pending === 0 && !status.running;
  return { status, ready, error, retry: () => setAttempt((a) => a + 1) };
}

function StepTopics({ state }: { state: DraftState }) {
  const { update } = useDraft();
  const umls = useSeedUmls(state.slug!);
  if (!umls.ready) {
    const st = umls.status;
    return (
      <Panel title="Step 3 · What should BioXplorer query?" description="Reading each seed for UMLS concepts first: the topics they map to join the seeds' OpenAlex topics in the list.">
        {umls.error ? <ErrorBox title="Couldn't check the seeds" message={umls.error} onRetry={umls.retry} /> : (
          <>
            <LoadingRows rows={2} />
            <p className="small muted" role="status">
              {st ? `Extracting UMLS concepts: ${st.done} of ${plural(st.total, 'seed')} read${st.failed ? `, ${st.failed} could not be` : ''}…` : 'Checking the seeds…'}
            </p>
          </>
        )}
        <div className="wizard-foot">
          <Button icon="arrow-left" onClick={() => update({ step: 2 })}>Back</Button>
        </div>
      </Panel>
    );
  }
  return <StepTopicsList state={state} unread={umls.status?.failed ?? 0} readNow={umls.retry} />;
}

function StepTopicsList({ state, unread, readNow }: { state: DraftState; unread: number; readNow: () => void }) {
  const { update, toggleTopic } = useDraft();
  const slug = state.slug!;
  const topics = useQuery(`draft/${slug}/topics`, () => getDraftTopics(slug));
  useEffect(() => {
    // Start from what the draft has stored: a topic switched off before (and
    // saved by the trial scan) stays off when the draft is resumed.
    if (topics.data && state.selectedTopicIds === null) update({ selectedTopicIds: topics.data.filter((t) => t.on !== false).map((t) => t.id) });
  }, [topics.data, state.selectedTopicIds, update]);
  const list = topics.data ?? [];
  // Only ticks on topics the list still has count: another tab may have
  // replaced the seeds since this tab ticked (the ids are per tab), and a
  // tick on a vanished topic made "N of M selected" with nothing lit and a
  // trial scan refused for having no topic.
  const listed = new Set(list.map((t) => t.id));
  const selected = new Set((state.selectedTopicIds ?? []).filter((id) => topics.data === undefined || listed.has(id)));
  useEffect(() => {
    if (topics.data === undefined || state.selectedTopicIds === null) return;
    const kept = state.selectedTopicIds.filter((id) => listed.has(id));
    if (kept.length !== state.selectedTopicIds.length) update({ selectedTopicIds: kept });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- listed derives from topics.data
  }, [topics.data, state.selectedTopicIds, update]);
  // Each change of the ticks is stored on the draft, as the user leaves
  // them: a seed changed since re-reads the list from the server, and a
  // topic switched here would otherwise go back to what was stored before
  // (a Prosopia interest switched on, off again). None on is not stored:
  // a scan needs one, and step 4 says so.
  const pendingSave = useRef<string[] | null>(null);
  const flushSave = useRef<() => void>(() => {});
  flushSave.current = () => {
    const ids = pendingSave.current;
    pendingSave.current = null;
    if (ids && ids.length > 0) {
      saveTopics(slug, ids).catch((e) => toast.error(`Couldn't save the topics you switched: ${errorMessage(e)}`));
    }
  };
  useEffect(() => {
    if (topics.data === undefined || state.selectedTopicIds === null) return;
    const ids = state.selectedTopicIds.filter((id) => listed.has(id));
    const stored = new Set(list.filter((t) => t.on !== false).map((t) => t.id));
    if (ids.length === stored.size && ids.every((id) => stored.has(id))) {
      pendingSave.current = null;
      return;
    }
    pendingSave.current = ids;
    const timer = setTimeout(() => flushSave.current(), 400);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- listed and list derive from topics.data
  }, [topics.data, state.selectedTopicIds]);
  // Left (another step, a seed change) before the save went: send it now.
  useEffect(() => () => flushSave.current(), []);
  return (
    <Panel title="Step 3 · What should BioXplorer query?" description="These topics were aggregated from the seeds' OpenAlex records. BioXplorer asks OpenAlex for new papers in each selected topic, then scores them. Fewer, sharper topics mean less noise.">
      {topics.error && <ErrorBox message={errorMessage(topics.error)} onRetry={topics.refresh} />}
      <UmlsNotice profileKey={slug} listed={topics.data} onReadNow={readNow} />
      {topics.loading && <LoadingRows rows={3} />}
      {topics.data && list.length === 0 && (
        <EmptyState compact icon="alert" title="No topics were found" body="None of the seeds resolved to OpenAlex or UMLS topics. An interest needs at least one topic to search by. Generate research topics below with an Anthropic API key (without one they cannot be mapped), map them to OpenAlex topics and switch one on, or go back and add seeds that are on OpenAlex." />
      )}
      {list.length > 0 && (
        <>
          <div className="row spread" style={{ marginBottom: 10 }}>
            <span className="small muted">{selected.size} of {list.length} selected</span>
            <div className="row">
              <Button size="sm" variant="ghost" onClick={() => update({ selectedTopicIds: list.map((t) => t.id) })}>Select all</Button>
              <Button size="sm" variant="ghost" onClick={() => update({ selectedTopicIds: [] })}>Clear</Button>
            </div>
          </div>
          <UmlsAllOn list={list} selected={selected} onAdd={(ids) => update({ selectedTopicIds: [...selected, ...ids] })} />
          <div className="topics">
            {list.map((t) => (
              <button key={t.id} type="button" className={`topic-toggle ${selected.has(t.id) ? 'on' : ''} ${t.profile === 'not_interest' ? 'topic-profile-off' : ''}`} onClick={() => toggleTopic(t.id)} aria-pressed={selected.has(t.id)} title={`${t.papers ?? t.count} ${(t.papers ?? t.count) === 1 ? 'seed carries' : 'seeds carry'} this topic · ${topicSourceLabel(t.source, t.llm_label, t.umls_concept, t.umls_mention)} ${t.id}${topicProfileNote(t.profile) ? ` · ${topicProfileNote(t.profile)}` : ''}${prosopiaNote(t) ? ` · ${prosopiaNote(t)}` : ''}`}>
                <span className="tick">{selected.has(t.id) && <Icon name="check" size={10} />}</span>
                {t.profile === 'not_interest' ? <s>{t.name}</s> : t.name}
                <span className="tc">{t.papers ?? t.count}</span>
                {topicSourceTag(t.source) && t.source !== 'prosopia' && <span className="src">{topicSourceTag(t.source)}</span>}
                <ProsopiaTag topic={t} />
                <UmlsConcept topic={t} />
                {t.profile === 'interest' && t.source !== 'researcher' && <span className="src">PROFILE</span>}
                {t.profile === 'not_interest' && <span className="pf">not wanted</span>}
              </button>
            ))}
          </div>
        </>
      )}
      {unread > 0 && (
        <p className="small muted" style={{ marginTop: 10 }}>
          UMLS concepts could not be read from {plural(unread, 'seed')}; {unread === 1 ? 'its' : 'their'} OpenAlex topics are listed, and BioXplorer tries again later.
        </p>
      )}
      {list.length > 0 && selected.size === 0 && <NoTopicsChosen onBack={() => update({ step: 2 })} />}
      {/* Claude's research topics, as in Edit interest (FUNCTIONAL_SPEC RT):
          kept on the draft as they are generated or changed; mapped, they
          join the list above as LLM topics, switched off. */}
      <div style={{ marginTop: 16 }}>
        <ResearchTopics profileKey={slug} autoSave />
      </div>
      <div className="wizard-foot">
        <Button icon="arrow-left" onClick={() => update({ step: 2 })}>Back</Button>
        <Button variant="primary" iconRight="arrow-right" disabled={!topics.data || selected.size === 0} onClick={() => update({ step: 4 })}>Next: set the threshold</Button>
      </div>
    </Panel>
  );
}

/**
 * Leave the wizard, keeping the draft. The step 3 ticks live in this tab
 * only (they reach the server with the trial scan), so resuming the draft
 * elsewhere showed every topic ticked again: write them to the draft first.
 */
async function saveForLater() {
  const { slug, selectedTopicIds: ids } = getDraft();
  if (!slug) {
    // Before the first seed nothing exists on the server (FUNCTIONAL_SPEC
    // D): say so, and leave as asked -- it used to stay put, so the button
    // that says "leave" did nothing. The name typed so far goes too, so
    // Create interest starts fresh.
    toast.info('Nothing was saved: a draft is made once it has seed papers.');
    resetDraft();
    navigate(paths.interests);
    return;
  }
  if (ids && ids.length > 0) {
    try {
      await saveTopics(slug, ids);
      invalidate(`draft/${slug}/`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) toast.info('This draft is no longer there: it was saved or deleted, perhaps in another tab.');
      else toast.error(`The draft is kept, but its topic choices were not saved: ${errorMessage(e)}`);
    }
  }
  navigate(paths.interests);
}

/** Shown with no topic ticked: a scan searches by topics, so there is no step 4. */
function NoTopicsChosen({ onBack, onChoose }: { onBack?: () => void; onChoose?: () => void }) {
  return (
    <Callout tone="warn" title="Choose at least one topic to continue">
      <p style={{ margin: '0 0 8px' }}>BioXplorer asks OpenAlex for papers in the selected topics, so with none selected it has nothing to search. Tick at least one topic, go back to change the seeds, or leave and finish this draft later.</p>
      <div className="row">
        {onChoose && <Button size="sm" variant="primary" onClick={onChoose}>Choose topics</Button>}
        {onBack && <Button size="sm" icon="arrow-left" onClick={onBack}>Back</Button>}
        <Button size="sm" variant="ghost" onClick={() => void saveForLater()} title="The draft stays under Drafts">Save for later and exit</Button>
      </div>
    </Callout>
  );
}

// --- Step 4 ------------------------------------------------------------------

const SAVING_WAIT = 'Wait for the first scan to finish: the interest is being saved. You can still sign out or close the tab; the server finishes the save.';
const SAVING_GUARD = 'wizard-saving';

/** Off the wizard to the interest it saved. */
function goToSavedInterest(key: string, message: string) {
  // Leave the wizard before clearing its state, so no effect can re-adopt
  // the interest just committed from the ``?draft=`` URL.
  // Cold-start mode: the day's list is in the feed (the interest page lists no papers there).
  navigate(isColdMode() ? `${paths.feed}?interest=${encodeURIComponent(key)}` : paths.interest(key), { replace: true });
  resetDraft();
  toast.success(message);
  invalidate('profiles', 'vault', 'radar', 'researchers');
}

function StepThreshold({ state }: { state: DraftState }) {
  const { update } = useDraft();
  const slug = state.slug!;
  const job = useJob(state.dryRunJobId);
  const [kickError, setKickError] = useState<string | null>(null);
  const kicking = useRef(false);
  // The trial scans step 3's topics; a scan made with other ticks is stale.
  const topicsKey = state.selectedTopicIds ? [...state.selectedTopicIds].sort().join(' ') : null;
  // Step 4 can be reached with no topics chosen: browser Forward after a
  // seed change cleared them (they are re-read from the new seeds). The
  // trial then scanned the old ones and the save was refused, so stop here
  // and say why instead. Seeds with no topics at all are no exception: a
  // scan searches by topics, so with none it finds nothing (user
  // 2026-11-05, review BT4; it used to promise "a broader query").
  const topics = useQuery(`draft/${slug}/topics`, () => getDraftTopics(slug));
  const needsTopics = state.selectedTopicIds === null || state.selectedTopicIds.length === 0;

  // ``years`` passed explicitly when it just changed: ``state`` in this
  // closure is still the render before the update.
  // A change of years while a trial is being started was dropped: the
  // trial ran on the old years and Save stored the new ones with a
  // threshold set on the old. The latest such change runs next.
  const pendingKick = useRef<{ years: YearSpan | null } | null>(null);
  const kickingYears = useRef<string>('');
  // State as well as the ref: Save must wait while a trial is starting, or
  // a Save right after a change of years committed the new years with the
  // old trial's threshold (the old trial's result was still on screen).
  const [starting, setStarting] = useState(false);
  async function kick(years: YearSpan | null = state.years) {
    if (kicking.current) {
      // The same years again is the trial already starting (a repeated
      // effect, or the user changing back): nothing else is wanted after it.
      pendingKick.current = JSON.stringify(years) !== kickingYears.current ? { years } : null;
      return;
    }
    kicking.current = true;
    kickingYears.current = JSON.stringify(years);
    setStarting(true);
    setKickError(null);
    try {
      const j = await startDryRun(slug, state.name, 30, years, state.selectedTopicIds);
      // A new trial, a new suggestion: the threshold picked against the old
      // one would otherwise stick (the fill-in below only fills a blank).
      forDraft(slug).update({ dryRunJobId: j.id, dryRunTopics: topicsKey, threshold: null });
    } catch (e) {
      setKickError(errorMessage(e));
      // The old trial (other years, or other topics) must not stand in for
      // the one that failed to start: Save would commit the new years with
      // a threshold set on it.
      forDraft(slug).update({ dryRunJobId: null, threshold: null });
    } finally {
      kicking.current = false;
      const next = pendingKick.current;
      pendingKick.current = null;
      if (next) void kick(next.years);
      else setStarting(false);
    }
  }

  // Start the trial scan once on entry, if the remembered job vanished, or
  // if the topics were changed in step 3 since it ran (then the threshold
  // suggested for the old topics goes too).
  useEffect(() => {
    if (needsTopics) return;
    const changed = !!state.dryRunJobId && (state.dryRunTopics ?? null) !== topicsKey;
    if (changed) update({ threshold: null });
    if (!state.dryRunJobId || !findJob(state.dryRunJobId) || changed) void kick();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, topicsKey, needsTopics]);

  const result = job?.status === 'done' ? (job.result as DraftDryRun) : null;
  // What the trial covered, in words, for the copy below.
  const period = state.years ? yearsLabel(state.years) : 'the last 30 days';
  const scores = useMemo(() => result?.scores ?? [], [result]);
  const band = result?.seed_similarity ?? null;
  const suggested = useMemo(() => result?.suggested_threshold ?? suggestThreshold(scores, band?.min ?? null), [result, scores, band]);
  const [axisLo, axisHi] = useMemo(() => axisFor(scores, band, result?.score_range ?? null), [scores, band, result]);
  const value = state.threshold ?? suggested ?? 0.9;
  useEffect(() => {
    if (state.threshold === null && suggested != null) update({ threshold: suggested });
  }, [state.threshold, suggested, update]);
  const passing = scores.filter((s) => s >= value).length;

  // Saving runs the interest's first scan; it goes live only when that
  // succeeds (FUNCTIONAL_SPEC D.2-5), and until then it is still this draft.
  // Its end is followed by the page (WizardPageOpen), whatever step shows.
  const saveJob = useJob(state.saveJobId ?? null);
  const saving = saveJob?.status === 'running';
  const goToInterest = goToSavedInterest;

  const save = useAction(async () => {
    const years = state.years;
    let saved;
    try {
      saved = await commitDraft({
        slug, threshold: Number(value.toFixed(3)), selected_topic_ids: state.selectedTopicIds ?? [], cron: DEFAULT_CRON, tz: DEFAULT_TZ,
        years: years ? { year_from: years.from, year_to: years.to } : null,
      });
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 404) throw e;
      // Saved or deleted in another tab: "draft not found" said neither.
      const now = await getProfileDetail(slug).catch(() => null);
      if (now && !now.profile.isDraft) {
        goToInterest(now.profile.key, `"${now.profile.name}" was already saved, in another tab.`);
        return;
      }
      throw new Error('This draft was deleted, perhaps in another tab.');
    }
    if (!saved.isDraft) {
      goToInterest(saved.key, saved.saveRunId == null ? `"${saved.name}" was already saved, in another tab.` : `"${saved.name}" is saved and live.`);
      return;
    }
    if (saved.saveRunId == null) throw new Error('The save did not start. Try again.');
    update({ saveJobId: trackSave({ key: saved.key, name: saved.name }, saved.saveRunId, years ?? null).id });
  });
  useClearOnChange(save, [value]);

  if (needsTopics) {
    return (
      <Panel title="Step 4 · How strict should it be?">
        {topics.loading && state.selectedTopicIds !== null ? <LoadingRows rows={2} /> : (
          <NoTopicsChosen onChoose={() => update({ step: 3 })} />
        )}
      </Panel>
    );
  }

  return (
    <Panel title="Step 4 · How strict should it be?" description="BioXplorer runs a trial scan and scores every paper it finds against your seeds. The shaded band shows where your own seed papers score; the suggested threshold sits just below it. Move the bar to trade volume for precision. You can change it later.">
      <div style={{ marginBottom: 14 }}>
        <div className="field-label" style={{ marginBottom: 6 }}>Publication years</div>
        <YearRange
          value={state.years}
          disabled={job?.status === 'running' || saving}
          newOnlyLabel="New papers only (trial over the last 30 days)"
          onChange={(v) => { update({ years: v, threshold: null }); void kick(v); }}
        />
        <p className="small muted" style={{ margin: '6px 0 0' }}>
          {state.years
            ? `The trial takes each year's ${PER_YEAR} most cited papers. Saving fetches them from ${yearsLabel(state.years)} once; after that, Scan now on the interest looks for new papers.`
            : `BioXplorer follows new papers: the trial takes each topic's ${SCAN_PER_TOPIC} most cited papers from the last 30 days, and saving does the same for the last week once. Scan now on the interest looks again.`}
        </p>
      </div>
      {kickError && <ErrorBox title="Couldn't start the trial scan" message={kickError} onRetry={() => void kick()} />}
      {job && job.status === 'running' && (
        <JobProgress job={job} />
      )}
      {job && job.status === 'error' && <ErrorBox title="The trial scan failed" message={`${job.error ?? 'Unknown error.'} Saving needs a finished trial, so the threshold is calibrated against real papers: run it again.`} onRetry={() => void kick()} />}
      {result && scores.length === 0 && (
        <EmptyState compact icon="search" title="The trial scan found no papers" body={`Nothing from ${period} matched the selected topics. You can still save with a default threshold and adjust it after the first real scan.`} />
      )}
      {result && scores.length > 0 && (
        <div className="stack" style={{ gap: 16 }}>
          <Callout tone="info">
            <b>{passing}</b> of <b>{scores.length}</b> {state.years ? 'sampled ' : ''}papers from {period} ({scores.length ? Math.round((100 * passing) / scores.length) : 0}%) would have reached your feed at <b className="mono">{value.toFixed(3)}</b>.
            {band && <> Your own seeds score <b className="mono">{fmtScore(band.min)}–{fmtScore(band.max)}</b>; papers above <b className="mono">{fmtScore(band.min)}</b> are as close as your seeds.</>}
            {suggested != null && !saving && Math.abs(value - suggested) > 0.0005 && (
              <> <Button size="sm" variant="ghost" onClick={() => update({ threshold: suggested })}>Use suggested {suggested.toFixed(3)}</Button></>
            )}
          </Callout>
          <ThresholdHistogram scores={scores} value={value} min={axisLo} max={axisHi} seedBand={band} suggested={suggested} periodLabel={`would pass · ${period}`} disabled={saving} onChange={(v) => update({ threshold: Number(v.toFixed(3)) })} />
          {result.papers && result.papers.length > 0 ? (
            <ThresholdPaperList papers={result.papers} value={value} label="Papers from the trial scan" />
          ) : result.preview.length > 0 && (
            <div>
              <div className="field-label" style={{ marginBottom: 6 }}>Top matches from the trial scan</div>
              {result.preview.slice(0, 8).map((c, i) => (
                <div className="preview-row" key={c.id || i} style={{ opacity: (c.similarity ?? c.score) >= value ? 1 : 0.5 }}>
                  <span className="sc">{fmtScore(c.similarity ?? c.score)}</span>
                  <span>
                    <div><PaperLink title={c.title} id={c.openalex} doi={c.doi} /></div>
                    <div className="v">{c.venue || '—'}{(c.similarity ?? c.score) < value ? ' · below threshold' : ''}</div>
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {save.error && <div style={{ marginTop: 12 }}><ErrorBox compact title="Couldn't save" message={save.error} /></div>}
      {saveJob && saving && (
        <div style={{ marginTop: 12 }}>
          <p className="small muted" style={{ margin: '0 0 6px' }}>Running the first scan. The {TERMS.interest} is saved when it finishes; until then it stays a draft. This page waits for it; you can also sign out or close the tab, and the server finishes the save on its own.</p>
          <JobProgress job={saveJob} />
        </div>
      )}
      {saveJob?.status === 'error' && (
        <div style={{ marginTop: 12 }}>
          <ErrorBox compact title="Not saved: the first scan failed" message={`${saveJob.error ?? 'Unknown error.'} The ${TERMS.interest} is still a draft, with everything you added. Save again to retry.`} />
        </div>
      )}
      <div className="wizard-foot">
        <Button icon="arrow-left" onClick={() => update({ step: 3 })} disabled={saving}>Back</Button>
        <div className="row">
          {job?.status !== 'running' && !saving && <Button variant="ghost" icon="refresh" onClick={() => void kick()}>Run trial again</Button>}
          <Button variant="primary" icon="check" onClick={() => save.run()} loading={save.busy || saving} disabled={!result || starting || saving} title={!result || starting ? (job?.status === 'error' || kickError ? 'The trial scan failed: run it again first' : 'Wait for the trial scan to finish') : undefined}>
            Save {TERMS.interest} and start scanning
          </Button>
        </div>
      </div>
    </Panel>
  );
}

/**
 * Cold-start mode, step 3 (user 2026-12-14; top N since 12-17 evening): nothing to set. Saving recommends the day's
 * N papers closest to the seeds (the encoder in use, GTE-Large since 12-31; nearest seed); once the interest has saved papers, a model trained at night
 * recommends the following days' N most probable instead (no threshold, as in Tim Clark's review). Nothing is scored
 * here: the list is made by the save and labeled blind.
 */
function StepColdSave({ state }: { state: DraftState }) {
  const { update } = useDraft();
  const cold = useColdMode();
  const status = useColdStatus().data;
  const n = status?.dayN ?? 20;
  const day = status?.startDay ?? null;
  const slug = state.slug!;
  const saveJob = useJob(state.saveJobId ?? null);
  const saving = saveJob?.status === 'running';

  const save = useAction(async () => {
    let saved;
    try {
      saved = await commitDraft({ slug, threshold: 0, selected_topic_ids: [], cron: DEFAULT_CRON, tz: DEFAULT_TZ, years: null });
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 404) throw e;
      const now = await getProfileDetail(slug).catch(() => null);
      if (now && !now.profile.isDraft) {
        goToSavedInterest(now.profile.key, `"${now.profile.name}" was already saved, in another tab.`);
        return;
      }
      throw new Error('This draft was deleted, perhaps in another tab.');
    }
    if (!saved.isDraft) {
      goToSavedInterest(saved.key, `"${saved.name}" is saved.`);
      return;
    }
    if (saved.saveRunId == null) throw new Error('The save did not start. Try again.');
    update({ saveJobId: trackSave({ key: saved.key, name: saved.name }, saved.saveRunId, null).id });
  });
  if (!cold) return null;

  return (
    <Panel title="Step 3 · Save" description={`Saving recommends the ${n} new PubMed papers of ${day ?? 'the latest complete day'} closest to your seeds (${coldEncoderName(status?.models)}, cosine to the nearest seed). Each Scan now then recommends the next day's ${n}. Once you have saved papers, a model trained at night on your Save and Dismiss picks each new day's ${n} instead. The papers appear in the feed shuffled and without scores, for you to label with Save (interested) or Dismiss (not interested).`}>
      {save.error && <div style={{ marginTop: 12 }}><ErrorBox compact title="Couldn't save" message={save.error} /></div>}
      {saveJob && saving && <div style={{ marginTop: 12 }}><JobProgress job={saveJob} /></div>}
      {saveJob?.status === 'error' && (
        <div style={{ marginTop: 12 }}>
          <ErrorBox compact title="Not saved" message={`${saveJob.error ?? 'Unknown error.'} The ${TERMS.interest} is still a draft. Save again to retry.`} />
        </div>
      )}
      <div className="wizard-foot">
        <Button icon="arrow-left" onClick={() => update({ step: 2 })} disabled={saving}>Back</Button>
        <Button variant="primary" icon="check" onClick={() => save.run()} loading={save.busy || saving} disabled={saving}>
          Save {TERMS.interest} and recommend {day ?? 'the day'}
        </Button>
      </div>
    </Panel>
  );
}

/** Local fallback for older backends: same rule as rag_lib.calibration.suggest_threshold. */
function suggestThreshold(scores: number[], seedMin: number | null): number | null {
  const sorted = [...scores].filter(Number.isFinite).sort((a, b) => b - a);
  if (seedMin != null) {
    let thr = seedMin - 0.01;
    if (sorted.length >= 10) {
      const p75 = sorted[Math.floor(sorted.length * 0.25)];
      const p98 = sorted[Math.floor(sorted.length * 0.02)];
      thr = Math.min(Math.max(thr, p75), p98);
    }
    return Number(thr.toFixed(3));
  }
  if (sorted.length >= 10) return Number(sorted[Math.floor(sorted.length * 0.1)].toFixed(3));
  return null;
}

export function currentDraftSlug(): string | null {
  return getDraft().slug;
}
