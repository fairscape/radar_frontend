// Cold-start mode (test site, 2026-12-14): per interest, how far the newest day's blind list is labeled, and each
// list's results once the whole day is labeled: the day's N papers closest to the seeds until the interest has an LR
// model, then the LR's N most probable (user 12-16/17: top N, no threshold).
import { useEffect, useState } from 'react';
import { COLD_LR_K, COLD_MODEL_NAMES, coldEncoderName, coldListName, getColdResults, reclassifyColdDay, trainColdNow, type ReclassifyPaper, type ColdDay, type ColdListResult, type ColdModel, type ColdModelStatus, type ColdTrain } from '../api/endpoints/coldstart';
import { errorMessage, plural } from '../lib/format';
import { invalidate, useQuery } from '../lib/query';
import { toast } from '../lib/toast';
import { TERMS } from '../lib/terms';
import type { Profile } from '../types/radar';
import { Badge, Button, Callout, ErrorBox, LoadingRows, NumberInput } from '../ui';
import { PaperTitle } from '../ui/pickers';
import { resolveDrafts, useColdDrafts } from '../lib/coldDrafts';

type ShowDay = (key: string, day: string | null) => void;

export function ColdPanel({ interests, shownDay, onShowDay }: { interests: Profile[]; shownDay: string | null; onShowDay: ShowDay }) {
  if (interests.length === 0) return null;
  return (
    <div className="stack" style={{ gap: 12, marginBottom: 14 }}>
      {interests.map((p) => <ColdInterest key={p.key} profile={p} shownDay={interests.length === 1 ? shownDay : null} onShowDay={onShowDay} />)}
    </div>
  );
}

const clock = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/**
 * Train now (user 12-17): the interest's model from its labels right away, instead of waiting for the night. Only
 * when the labels changed since the current model; the night's training still runs for the rest.
 */
function TrainNow({ slug, m }: { slug: string; m: ColdModelStatus }) {
  const [busy, setBusy] = useState(false);
  // unsaved labels of this interest: Train now asks to save them first (user 12-18)
  const drafts = useColdDrafts();
  const hasDrafts = [...drafts.values()].some((d) => d.profile === slug);
  async function go() {
    if (!(await resolveDrafts('train'))) return;      // unsaved labels: save them first, or train without them
    setBusy(true);
    try {
      const r = await trainColdNow(slug);
      if (r.trained && r.model.version != null) toast.success(`LR model version ${r.model.version} trained from your labels. The next Scan now uses it; days already listed keep theirs.`);
      else toast.info('The model already has all your labels: nothing to train.');
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
      invalidate('coldresults/', 'coldreclassify/', 'users/me');   // the guest banner's Train now count; Reclassify uses the new model
    }
  }
  return (
    <Button write size="sm" icon="refresh" onClick={() => void go()} loading={busy} disabled={(!m.pending && !hasDrafts) || m.training}
      title={hasDrafts ? 'Some labels are not saved yet: Train now asks to save them first'
        : m.pending ? 'Train this interest\'s LR model from your saved labels now, instead of at the night\'s training' : 'The model already has all your saved labels'}>
      Train now
    </Button>
  );
}

/** where the interest's LR model stands: trained at night, or now with Train now (user 12-16/17) */
function ModelNote({ slug, m, models }: { slug: string; m: ColdModelStatus; models?: ColdModel[] }) {
  if (m.training) {
    return <Callout tone="info">This {TERMS.interest}'s model is being trained (Train now, or the night's training). Scan now is paused until it is done: usually seconds to a few minutes, longer if a scan of it was still running when the night's training began (it is trained once that scan ends).</Callout>;
  }
  if (!m.nextTrainingAt) {
    // no training is scheduled on this server (scheduler off): promise none
    return (
      <p className="small muted" style={{ margin: '8px 0 0' }}>
        {m.version != null && m.usable !== false ? <>Scan now uses LR model version {m.version}, trained {m.trainedAt ? clock(m.trainedAt) : ''}.</> : m.version != null && m.otherEncoders?.length ? <>LR model version {m.version} was trained with {coldEncoderName(m.otherEncoders)}; this site now uses {coldEncoderName(models)}, so Scan now recommends with the nearest-seed list until it is trained again.</> : m.version != null ? <>LR model version {m.version} learned nothing (only one kind of example): Scan now recommends with the nearest-seed list.</> : <>No LR model yet: Scan now recommends with the nearest-seed list.</>}{' '}
        No night's training is scheduled on this server: use Train now after labeling.{' '}
        <TrainNow slug={slug} m={m} />
      </p>
    );
  }
  const next = clock(m.nextTrainingAt);
  const now = m.version != null && m.usable !== false ? <>Scan now uses LR model version {m.version}, trained {m.trainedAt ? clock(m.trainedAt) : ''}.</> : m.version != null && m.otherEncoders?.length ? <>LR model version {m.version} was trained with {coldEncoderName(m.otherEncoders)}; this site now uses {coldEncoderName(models)}, so Scan now recommends with the nearest-seed list until it is trained again.</> : m.version != null ? <>LR model version {m.version} learned nothing (only one kind of example): Scan now recommends with the nearest-seed list.</> : <>No LR model yet: Scan now recommends with the nearest-seed list.</>;
  return (
    <p className="small muted" style={{ margin: '8px 0 0' }}>
      {now}{' '}
      {m.otherEncoders?.length
        ? <b>Train now trains it again with {coldEncoderName(models)} at once, or the night&apos;s training ({next}) does.</b>
        : m.pending
        ? <b>Your labels have changed since this model: Train now updates it at once, or the night's training ({next}) does. A Scan now before that keeps the current model for its day.</b>
        : <>The model is up to date with your labels; it is updated by Train now or the night's training ({next}) after you label more.</>}{' '}
      <TrainNow slug={slug} m={m} />
    </p>
  );
}

function ColdInterest({ profile, shownDay, onShowDay }: { profile: Profile; shownDay: string | null; onShowDay: ShowDay }) {
  const q = useQuery(`coldresults/${profile.key}`, () => getColdResults(profile.key));
  // the night's training changes the model with no action on the page: look again every few minutes
  useEffect(() => {
    const t = window.setInterval(() => void q.refresh(), q.data?.model?.training ? 15_000 : 300_000);
    return () => window.clearInterval(t);
  }, [q.refresh, q.data?.model?.training]); // eslint-disable-line react-hooks/exhaustive-deps
  const [showOld, setShowOld] = useState(false);
  const [reclassify, setReclassify] = useState(false);
  if (q.loading && !q.data) return <LoadingRows rows={1} />;
  if (q.error && !q.data) return <ErrorBox compact message={errorMessage(q.error)} onRetry={() => void q.refresh()} />;
  const data = q.data;
  if (!data) return null;
  const [newest, ...older] = data.days;
  return (
    <div className="panel" style={{ padding: '12px 14px' }}>
      <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
        <b>{profile.name}</b>
        {newest ? (
          <>
            <span className="muted">{newest.day}: {newest.labeled} of {newest.items} labeled</span>
            {newest.lr && <Badge tone="neutral">recommended by the LR model</Badge>}
            {newest.fallback && <Badge tone="neutral">SPECTER2 (model {newest.fallback.version} recommended none)</Badge>}
            {newest.done && <Badge tone="ok">done</Badge>}
          </>
        ) : <span className="muted">No day recommended yet.</span>}
        {newest && data.model?.version != null && (
          <Button size="sm" variant="ghost" icon="refresh" onClick={() => setReclassify((v) => !v)} aria-expanded={reclassify}
            title="Apply the current model to the day shown (threshold 0.5, adjustable): which papers it recommends now, and which not">
            {reclassify ? 'Hide reclassify' : 'Reclassify'}
          </Button>
        )}
      </div>
      {reclassify && newest && data.model?.version != null && <Reclassify slug={profile.key} day={shownDay ?? newest.day} version={data.model.version} />}
      {data.dayN != null && (
        <p className="small muted" style={{ margin: '8px 0 0' }}>
          Each Scan now recommends the next day&apos;s {data.dayN} papers: the {data.dayN} closest to your seeds ({coldEncoderName(data.models)}) until the {TERMS.interest} has a model, then the {data.dayN} the model (learned from your Save and Dismiss, retrained at night after you label) finds most likely relevant.
        </p>
      )}
      {newest && newest.items === 0 && (
        <p className="small muted" style={{ margin: '8px 0 0' }}>
          No paper of {newest.day} is in the feed: the day had none to recommend, or the listed ones have since left it (made seeds).
        </p>
      )}
      {data.model && <ModelNote slug={profile.key} m={data.model} models={data.models} />}
      {newest?.done && newest.results && <Results day={newest} />}
      {older.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <button type="button" className="paper-toggle" onClick={() => setShowOld((v) => !v)}>
            {showOld ? 'Hide' : 'Show'} earlier days ({older.length})
          </button>
          {showOld && older.map((d) => (
            <div key={d.day} style={{ marginTop: 6 }}>
              <span className="small">{d.day}: {d.labeled} of {d.items} labeled</span>{' '}
              {shownDay === d.day
                ? <Badge tone="neutral">in the feed below</Badge>
                : <button type="button" className="paper-toggle" onClick={() => onShowDay(profile.key, d.day)}>Show in the feed</button>}
              {d.done && d.results && <Results day={d} />}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Reclassify (user 12-18): the interest's current LR model applied to one of its days, recommended when the
 * probability is at least the threshold (0.5 by default; applied here, so changing it asks the server nothing).
 * Read only: the day's list, labels and model stay as they are.
 */
const OTHERS_SHOWN = 50;
function Reclassify({ slug, day, version }: { slug: string; day: string; version: number }) {
  const [threshold, setThreshold] = useState(0.5);
  // the model's version in the key: a model trained since (Train now, the night) is asked for again
  const q = useQuery(`coldreclassify/${slug}/${day}/v${version}`, () => reclassifyColdDay(slug, day));
  const r = q.data;
  const fmt = (p: number | null) => (p == null ? '' : p.toFixed(4));
  const label = (p: ReclassifyPaper) => (p.label === 'saved' ? <Badge tone="ok">saved</Badge>
    : p.label === 'dismissed' ? <Badge tone="err">dismissed</Badge> : <span className="muted">not labeled</span>);
  const above = r ? r.probabilities.filter((p) => p >= threshold).length : 0;
  const listedAbove = r ? r.listed.filter((p) => p.probability != null && p.probability >= threshold).length : 0;
  const listedScored = r ? r.listed.filter((p) => p.probability != null).length : 0;
  const othersAbove = r ? r.others.filter((p) => (p.probability ?? 0) >= threshold) : [];
  const othersCount = above - listedAbove;
  return (
    <div className="reclassify">
      <div className="row" style={{ gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <b>Reclassify {day}</b>
        <label className="small muted row" style={{ gap: 6 }}>Threshold
          <NumberInput min={0.01} max={0.99} step={0.01} digits={2} value={threshold} onChange={(v) => setThreshold(v)} style={{ width: 80 }} />
        </label>
        {r && <span className="small muted">Model v{r.modelVersion}. Probabilities on this day range from {fmt(r.probabilities[r.probabilities.length - 1] ?? null)} to {fmt(r.probabilities[0] ?? null)}.</span>}
      </div>
      {q.error && !r && <ErrorBox compact message={errorMessage(q.error)} onRetry={() => void q.refresh()} />}
      {q.loading && !r && <LoadingRows rows={2} label="Reclassifying" />}
      {r && (
        <>
          <p className="small" style={{ margin: '8px 0' }}>
            Recommended at probability {threshold} or more: <b>{listedAbove} of {listedScored}</b> papers on the day&apos;s list,
            and <b>{above.toLocaleString()} of {r.candidates.toLocaleString()}</b> of the day&apos;s candidates.
          </p>
          {r.dayLabelsInTraining > 0 && (
            <Callout tone="info">Model v{r.modelVersion} was trained on up to {plural(r.dayLabelsInTraining, 'label')} of this day, so it has already seen those papers and mostly agrees with them. A day it was not trained on shows better how it judges new papers.</Callout>
          )}
          {r.pending && <Callout tone="warn">Your saved labels changed since model v{r.modelVersion} was trained: Train now to include them.</Callout>}
          <table className="table rc-list" style={{ marginTop: 8 }}>
            <thead><tr><th>Paper on the day&apos;s list</th><th>Saved label</th><th className="r">Probability</th><th>Now</th></tr></thead>
            <tbody>
              {r.listed.map((p) => (
                <tr key={p.id}>
                  <td><PaperTitle title={p.title || p.id} id={p.id} /></td>
                  <td>{label(p)}</td>
                  <td className="r num">{fmt(p.probability)}</td>
                  <td>{p.probability == null ? <span className="muted">left out (now a seed, or labeled on another day)</span>
                    : p.probability >= threshold ? <Badge tone="ok">recommended</Badge> : <Badge tone="warn">not recommended</Badge>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {othersCount > 0 && (
            <>
              <p className="small" style={{ margin: '12px 0 4px' }}>
                Not on the day&apos;s list but at {threshold} or more: {othersCount.toLocaleString()}
                {othersCount > OTHERS_SHOWN ? ` (the ${OTHERS_SHOWN} most probable shown)` : ''}.
              </p>
              <table className="table rc-others">
                <thead><tr><th>Paper</th><th className="r">Probability</th></tr></thead>
                <tbody>
                  {othersAbove.slice(0, OTHERS_SHOWN).map((p) => (
                    <tr key={p.id}><td><PaperTitle title={p.title || p.id} id={p.id} /></td><td className="r num">{fmt(p.probability)}</td></tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </>
      )}
    </div>
  );
}

function Results({ day }: { day: ColdDay }) {
  const r = day.results!;
  const rows: { key: string; label: string; rule: string; res: ColdListResult; top: ColdListResult['top'] }[] = [];
  // the lists the day was written with, in the server's order (before 12-17: three encoders, each with both lists)
  // each encoder's nearest-seed row, then its LR row (encoders in their usual order)
  const order = (k: string) => { const lr = k.startsWith('lr:'); return Object.keys(COLD_MODEL_NAMES).indexOf(lr ? k.slice(3) : k) * 2 + (lr ? 1 : 0); };
  for (const [key, res] of Object.entries(r).sort(([a], [b]) => order(a) - order(b))) {
    const lr = key.startsWith('lr:');
    const m = (lr ? key.slice(3) : key) as ColdModel;
    const t = day.train?.[m];
    // since 12-17 evening every list is its day's N best; days before kept the rule they were made with
    const rule = day.rule?.top != null ? `top ${day.rule.top}`
      : !lr ? `≥ ${day.rule?.[m]?.toFixed(3) ?? '?'}` : t?.cutoff != null ? `p ≥ ${t.cutoff}${t.cap ? `, ≤ ${t.cap}` : ''}` : `top ${COLD_LR_K}`;
    rows.push({ key, label: coldListName(key), rule, res, top: res.top ?? { n: res.shown, interested: res.interested, precision: res.precision } });
  }
  const cell = { textAlign: 'right' as const, paddingRight: 16 };
  return (
    <div style={{ marginTop: 8 }}>
      <table className="small" style={{ borderCollapse: 'collapse' }}>
        <thead>
          <tr><th scope="col" style={{ textAlign: 'left', paddingRight: 16 }}>List</th><th scope="col" style={cell}>Rule</th><th scope="col" style={cell}>Recommended</th><th scope="col" style={cell}>Interested</th><th scope="col" style={cell}>Share</th><th scope="col" style={{ textAlign: 'right' }} title={`Share among each list's first ${COLD_LR_K} papers (nearest seed: highest cosine first), the same size for every list`}>Share of first {COLD_LR_K}</th></tr>
        </thead>
        <tbody>
          {rows.map((x) => (
            <tr key={x.key}>
              <td style={{ paddingRight: 16 }}>{x.label}</td>
              <td className="mono" style={cell}>{x.rule}</td>
              <td className="mono" style={cell}>{x.res.shown}</td>
              <td className="mono" style={cell}>{x.res.interested}</td>
              <td className="mono" style={cell}>{x.res.precision == null ? '—' : `${Math.round(x.res.precision * 100)}%`}</td>
              <td className="mono" style={{ textAlign: 'right' }}>{!x.top || x.top.precision == null ? '—' : `${Math.round(x.top.precision * 100)}%${x.top.n < COLD_LR_K ? ` (of ${x.top.n})` : ''}`}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {day.fallback && <p className="small muted" style={{ margin: '6px 0 0' }}>LR model version {day.fallback.version} recommended none of this day&apos;s papers (every probability below {day.fallback.cutoff}); you chose SPECTER2&apos;s nearest-seed list instead.</p>}
      {day.train && <TrainNote train={day.train} />}
    </div>
  );
}

function trainText(t: ColdTrain) {
  if (t.skipped) return 'not trained (only one kind of example)';
  const missing = (t.missing ? `; ${plural(t.missing, 'paper')} without stored vectors left out` : '')
    + (t.days_skipped?.length ? `; no random papers from ${t.days_skipped.join(', ')} (could not be read; retrained the next night)` : '');
  // from 12-17 (and before 12-16) random papers of the interest's days; 12-16 to 12-17, papers listed but not saved
  const other = t.unsaved != null ? `${t.unsaved} listed but not saved` : `${plural(t.random ?? 0, 'random new paper')} of its days`;
  return `${plural(t.seeds + t.saved, 'positive example')} (${plural(t.seeds, 'seed')} + ${t.saved} saved) and ${plural(t.dismissed + (t.unsaved ?? t.random ?? 0), 'negative example')} (${t.dismissed} dismissed + ${other})${missing}`;
}

function version(train: Record<ColdModel, ColdTrain>) {
  const v = Object.values(train).map((t) => t?.version).find((x) => x != null);
  return v != null ? `LR model version ${v}. ` : '';
}

function TrainNote({ train }: { train: Record<ColdModel, ColdTrain> }) {
  const texts = (Object.keys(train) as ColdModel[]).filter((m) => train[m]).map((m) => ({ m, text: trainText(train[m]) }));
  const same = texts.every((x) => x.text === texts[0]?.text);
  return (
    <p className="small muted" style={{ margin: '6px 0 0' }}>
      {same && texts.length > 0
        ? <>{version(train)}Each LR was trained on {texts[0].text}.</>
        : texts.map((x) => <span key={x.m} style={{ display: 'block' }}>{COLD_MODEL_NAMES[x.m]} LR: {x.text}.</span>)}
    </p>
  );
}
