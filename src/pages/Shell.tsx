import { useEffect, useState } from 'react';
import { useMe, useProfiles, useResearchers, useVaultStats } from '../api/hooks';
import { isGuestEmail } from '../api/endpoints/auth';
import { useColdMode } from '../api/endpoints/coldstart';
import type { GuestAction } from '../api/endpoints/users';
import { signOut } from '../lib/userEmail';
import { TERMS } from '../lib/terms';
import { discardLeftEdits } from '../api/endpoints/profiles';
import { tabId } from '../lib/tab';
import { invalidate } from '../lib/query';
import { daysLabel, plural } from '../lib/format';
import { dismissJob, kindLabel, stepLabel, useJobs, type Job } from '../lib/jobs';
import { navigate, paths, type Route } from '../lib/router';
import { setThemePref, useTheme } from '../lib/theme';
import { Button, Icon, IconButton, Spinner, Swatch, type IconName } from '../ui';
import { Link } from '../ui/Link';
import { ReportProblemDialog } from '../ui/ReportProblem';
import { JobProgress } from '../ui/domain';
import { HomePage } from './HomePage';
import { FeedPage } from './FeedPage';
import { InterestsPage } from './InterestsPage';
import { InterestDetailPage } from './InterestDetailPage';
import { EditInterestPage } from './EditInterestPage';
import { WizardPage } from './WizardPage';
import { VaultPage } from './VaultPage';
import { ProfilesPage } from './ProfilesPage';
import { ProfileDetailPage } from './ProfileDetailPage';
import { SettingsPage } from './SettingsPage';
import { NotFoundPage } from './NotFoundPage';
import { CHAT_ENABLED } from '../lib/features';
import { useOpenAlexPaused, useOpenAlexStatusFromErrors } from '../lib/openalex';
import { handedOverAt, useLease, VIEW_ONLY_TEXT } from '../lib/writeLease';

/**
 * While another tab or device holds this account (W.A R2): this tab only
 * views, and says so at the top of every page. When it is handed the right
 * (R4) it says that for a few seconds.
 */
function ViewOnlyBanner() {
  const lease = useLease();
  const [, tick] = useState(0);
  const handed = lease === 'editing' ? handedOverAt() : null;
  const showHanded = handed != null && Date.now() - handed < HANDED_SHOW_MS;
  useEffect(() => {
    if (!showHanded) return;
    const t = window.setTimeout(() => tick((n) => n + 1), HANDED_SHOW_MS - (Date.now() - handed!));
    return () => window.clearTimeout(t);
  }, [showHanded, handed]);
  if (lease === 'viewing') {
    return (
      <div className="callout callout-warn view-only-banner" role="status" data-testid="view-only">
        <Icon name="info" size={16} />
        <div className="callout-body">
          <div className="callout-title">View only</div>
          <div className="callout-text">{VIEW_ONLY_TEXT}</div>
        </div>
      </div>
    );
  }
  if (showHanded) {
    return (
      <div className="callout callout-ok view-only-banner" role="status" data-testid="can-edit-now">
        <Icon name="check" size={16} />
        <div className="callout-body">
          <div className="callout-title">This tab can change things now</div>
          <div className="callout-text">The other tab or device was closed or signed out.</div>
        </div>
      </div>
    );
  }
  return null;
}
const HANDED_SHOW_MS = 10_000;

/** While OpenAlex is paused (quota, API key): nothing that needs it runs. */
function OpenAlexBanner() {
  useOpenAlexStatusFromErrors();
  const paused = useOpenAlexPaused();
  if (!paused) return null;
  return (
    <div className="callout callout-err openalex-banner" role="alert">
      <Icon name="alert" size={16} />
      <div className="callout-body">
        <div className="callout-title">OpenAlex is unavailable</div>
        <div className="callout-text">
          {paused.kind === 'auth' ? 'OpenAlex is refusing requests without an API key.'
            : paused.kind === 'key' ? 'OpenAlex rejected the configured API key (wrong, revoked or expired).'
            : paused.kind === 'busy' ? 'OpenAlex is busy (too many requests at once).'
            : "OpenAlex's daily request limit has been reached."}
          {' '}Uploading PDFs, scans and imports are paused{paused.until ? ` until ${new Date(paused.until).toLocaleString()}` : ''}.
        </div>
      </div>
    </div>
  );
}

/**
 * A guest session (rag_lib.api.guest): when it ends, what is left of its
 * limits, and the way to an account that keeps its work.
 */
function GuestBanner() {
  const { data: me } = useMe();
  const cold = useColdMode();
  const g = me?.guest;
  if (!g) return null;
  const ends = g.expires_at ? new Date(g.expires_at).toLocaleString() : null;
  const left = (k: GuestAction) => Math.max(0, (g.limits[k] ?? 0) - (g.used[k] ?? 0));
  return (
    <div className="callout callout-warn guest-banner" role="status" data-testid="guest-banner">
      <Icon name="info" size={16} />
      <div className="callout-body">
        <div className="callout-title">Guest session</div>
        <div className="callout-text">
          {ends ? `Everything here is deleted on ${ends}. ` : 'Everything here is deleted after the session ends. '}
          Left: {plural(left('upload'), 'PDF upload')}, {plural(left('scan'), 'scan')}, {plural(left('import'), 'researcher import')}{cold ? <>, {plural(left('coldstart'), 'model training')} (Train now)</> : null}.{' '}
          To keep interests between visits,{' '}
          <button type="button" className="linklike" onClick={() => void signOut()}>sign in</button> with an account
          (work from this guest session is not carried over).
        </div>
      </div>
    </div>
  );
}

const NAV: { name: Route['name']; href: string; label: string; icon: IconName; hint: string }[] = [
  { name: 'feed', href: paths.feed, label: TERMS.feed, icon: 'radar', hint: `New papers, scored against your ${TERMS.interests}` },
  { name: 'interests', href: paths.interests, label: TERMS.Interests, icon: 'interests', hint: `The topics BioXplorer scans for, each defined by a set of papers` },
  { name: 'profiles', href: paths.profiles, label: TERMS.Profiles, icon: 'user', hint: `Researchers you imported, with their papers; build ${TERMS.interests} from them` },
  { name: 'vault', href: paths.vault, label: TERMS.vault, icon: 'vault', hint: CHAT_ENABLED ? 'Your uploaded PDFs; ask questions about them' : 'Every paper you have uploaded or imported' },
];

export function Shell({ route, email }: { route: Route; email: string }) {
  const { data: profiles } = useProfiles();
  // Here, not in the sidebar: the sidebar is sticky, so a dialog inside it
  // was layered under the page's cards and selects (review H1, record 40).
  const [reportOpen, setReportOpen] = useState(false);

  // An Edit interest closed without saving left its copy behind: this
  // tab's goes when the site opens here anywhere but an edit page (which
  // discards it itself), and any not heard from for 2 minutes; another
  // tab's edit still going stays (FUNCTIONAL_SPEC E.7 R5).
  useEffect(() => {
    if (route.name === 'interestEdit') return;
    tabId().then(discardLeftEdits).then((r) => { if (r.discarded > 0) invalidate('vault', 'researchers'); }, () => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A user with nothing set up yet lands on "what you can do" rather
  // than an empty feed. Only from the bare root, so /feed stays /feed.
  useEffect(() => {
    if (route.name === 'feed' && window.location.pathname === '/' && profiles && profiles.length === 0) {
      navigate(paths.home, { replace: true });
    }
  }, [route.name, profiles]);

  return (
    <div className="app">
      <Sidebar route={route} email={email} onReport={() => setReportOpen(true)} />
      <div className="main">
        <ViewOnlyBanner />
        <GuestBanner />
        <OpenAlexBanner />
        <JobsStrip />
        {route.name === 'home' && <HomePage />}
        {route.name === 'feed' && <FeedPage />}
        {route.name === 'interests' && <InterestsPage />}
        {/* Keyed by the object shown: going from one to another (a job's Open,
            the address bar) carried the first one's state onto the second (B5-5). */}
        {route.name === 'interest' && <InterestDetailPage key={route.key} profileKey={route.key} urlTab={route.tab} />}
        {route.name === 'interestEdit' && <EditInterestPage key={route.key} profileKey={route.key} urlStep={route.step} />}
        {route.name === 'wizard' && <WizardPage draftSlug={route.draft} source={route.source} researcher={route.researcher} urlStep={route.step} />}
        {route.name === 'profiles' && <ProfilesPage />}
        {route.name === 'profile' && <ProfileDetailPage key={route.id} id={route.id} check={route.check} />}
        {route.name === 'vault' && <VaultPage />}
        {route.name === 'settings' && <SettingsPage />}
        {route.name === 'notfound' && <NotFoundPage path={route.path} />}
      </div>
      <ReportProblemDialog open={reportOpen} onClose={() => setReportOpen(false)} />
    </div>
  );
}

function Sidebar({ route, email, onReport }: { route: Route; email: string; onReport: () => void }) {
  const { data: profiles } = useProfiles();
  const { data: vaultStats } = useVaultStats();
  const { data: researchers } = useResearchers();
  const jobs = useJobs();
  const { resolved } = useTheme();
  const live = (profiles ?? []).filter((p) => !p.isDraft);
  const drafts = (profiles ?? []).filter((p) => p.isDraft);
  const counts: Partial<Record<Route['name'], number | undefined>> = {
    interests: profiles ? live.length : undefined,   // as the Interests page counts: drafts are listed apart
    profiles: researchers?.length,
    vault: vaultStats?.docs,
  };
  const activeKey = route.name === 'interest' || route.name === 'interestEdit' ? route.key : route.name === 'wizard' ? route.draft : null;
  const navActive = (name: Route['name']) => route.name === name || (name === 'profiles' && route.name === 'profile');
  // On a phone the sidebar is a bar and the navigation unfolds from a menu
  // button (CSS under 760px; the button is hidden above). It folds again
  // on every navigation.
  const [navOpen, setNavOpen] = useState(false);
  useEffect(() => { setNavOpen(false); }, [route]);

  return (
    <aside className={`sidebar ${navOpen ? '' : 'nav-closed'}`}>
      <div className="sidebar-top">
        <Link href={paths.home} className={`sidebar-brand ${route.name === 'home' ? 'active' : ''}`} title="What you can do in BioXplorer">
          <span className="brand-mark"><Icon name="radar" size={15} /></span>
          <span className="brand-name">BioXplorer</span>
          <Icon name="help" size={14} className="brand-help" />
        </Link>
        <IconButton className="sidebar-menu" icon={navOpen ? 'x' : 'list'} label={navOpen ? 'Hide the menu' : 'Show the menu'} aria-expanded={navOpen} onClick={() => setNavOpen((o) => !o)} />
      </div>
      <nav className="nav" aria-label="Main">
        {NAV.map((n) => (
          <Link key={n.name} href={n.href} className={`nav-item ${navActive(n.name) ? 'active' : ''}`} title={n.hint}>
            <Icon name={n.icon} size={16} />
            <span>{n.label}</span>
            {counts[n.name] != null && <span className="nav-count">{counts[n.name]}</span>}
          </Link>
        ))}
        <div className="nav-section">
          <span className="nav-section-label">Your {TERMS.interests}</span>
          <IconButton write icon="plus" label={TERMS.newInterest} size="sm" onClick={() => navigate(paths.wizard())} />
        </div>
        {profiles && profiles.length === 0 && <div className="nav-empty">None yet. <Link href={paths.wizard()}>Add one</Link></div>}
        {live.map((p) => {
          const scanning = jobs.some((j) => j.kind === 'scan' && j.profileKey === p.key && j.status === 'running');
          return (
            <Link key={p.key} href={paths.interest(p.key)} className={`nav-sub ${activeKey === p.key ? 'active' : ''}`} title={p.name}>
              <Swatch hue={p.hue} size={8} />
              <span className="truncate">{p.name}</span>
              {scanning ? <Spinner size={12} /> : <span className="nav-sub-status">{p.saves30 + p.dismisses30 > 0 ? `${p.saves30}/${p.dismisses30}` : ''}</span>}
            </Link>
          );
        })}
        {drafts.map((p) => (
          <Link key={p.key} href={paths.wizard(p.key)} className={`nav-sub ${activeKey === p.key ? 'active' : ''}`} title={`${p.name} (draft)`}>
            <Swatch hue={p.hue} size={8} />
            <span className="truncate muted">{p.name}</span>
            <span className="nav-sub-status">draft</span>
          </Link>
        ))}
      </nav>
      <div className="sidebar-foot">
        <Link href={paths.settings} className={`nav-item sidebar-user truncate ${route.name === 'settings' ? 'active' : ''}`} title={email} style={{ padding: '6px 8px' }}>
          <Icon name="settings" size={15} />
          <span className="truncate">{isGuestEmail(email) ? 'Guest session' : email}</span>
        </Link>
        <IconButton icon="flag" label="Report a problem or send feedback" onClick={onReport} />
        <IconButton icon={resolved === 'dark' ? 'sun' : 'moon'} label={resolved === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'} onClick={() => setThemePref(resolved === 'dark' ? 'light' : 'dark')} />
      </div>
    </aside>
  );
}

function JobsStrip() {
  const jobs = useJobs().filter((j) => !j.dismissed && j.kind !== 'dryrun' && (j.kind !== 'import' || j.researcherId != null));
  if (jobs.length === 0) return null;
  return (
    <div className="jobs-strip" aria-live="polite">
      {jobs.map((j) => <JobRow key={j.id} job={j} />)}
    </div>
  );
}

function JobRow({ job }: { job: Job }) {
  const icon = job.status === 'running' ? <Spinner size={16} /> : job.status === 'done' ? <Icon name="check" className="ok" /> : <Icon name="alert" className="err" />;
  return (
    <div className={`job-row ${job.status}`}>
      {icon}
      <div className="job-main">
        <div className="job-title">
          <b>{kindLabel(job.kind)} · {job.profileName}</b>
          <span className="job-step">
            {job.status === 'running' ? `${stepLabel(job)}${job.yearsLabel ? ` · ${job.yearsLabel}` : job.days ? ` · last ${daysLabel(job.days)}` : ''}` : job.status === 'done' ? job.summary : 'Failed'}
          </span>
        </div>
        {job.status === 'running' ? <JobProgress job={job} compact /> : job.status === 'error' && <div className="job-msg">{job.error}</div>}
      </div>
      <div className="job-side">
        {job.status === 'done' && job.researcherId == null && <Button size="sm" variant="ghost" onClick={() => navigate(paths.feed)}>View feed</Button>}
        <Link href={job.researcherId != null ? paths.profile(job.researcherId) : paths.interest(job.profileKey)} className="btn btn-ghost btn-sm">Open</Link>
        {job.status !== 'running' && <IconButton icon="x" label="Dismiss" size="sm" onClick={() => dismissJob(job.id)} />}
      </div>
    </div>
  );
}
