import { useState } from 'react';
import { matchRoute, type Route } from '../lib/router';
import { Dialog, Segmented } from './index';
import { Icon } from './Icon';

/**
 * "Report a problem": no form of our own and nothing sent by BioXplorer.
 * The dialog builds a filled-in GitHub "new issue" link (public, posted
 * from the reporter's own GitHub account) or a mailto: link, and the
 * reporter finishes and sends it there (record 40).
 *
 * What goes in is fixed and shown in the dialog: the kind of report, the
 * page by its name (never its address: an interest's address holds its
 * key), the browser and the time. Never the email address or anything
 * from the account -- the issue is public.
 */

export const REPORT_EMAIL = 'bioxplorerteam@gmail.com';

export type ReportKind = 'bug' | 'feedback' | 'idea';
export type ReportArea = 'page' | 'data' | 'unsure';

const KIND_TITLE: Record<ReportKind, string> = { bug: 'Problem', feedback: 'Feedback', idea: 'Suggestion' };

/** Where the issue goes. "Not sure" goes with the page: most of what
 *  people see starts there, and the developers move it if not. */
export const AREA_REPO: Record<ReportArea, string> = {
  page: 'fairscape/radar_frontend',
  data: 'fairscape/radar_backend',
  unsure: 'fairscape/radar_frontend',
};

const AREAS: { area: ReportArea; title: string; body: string }[] = [
  { area: 'page', title: 'The page itself', body: 'A button does nothing, text overlaps or is cut off, a page is blank or stuck.' },
  { area: 'data', title: 'Results, data or sign-in', body: "Papers that don't fit, odd scores, or a scan, import, save or sign-in that fails." },
  { area: 'unsure', title: 'Not sure', body: 'Send it anyway. The developers will move it to the right place.' },
];

const PAGE_NAME: Record<Route['name'], string> = {
  home: 'Home', feed: 'Feed', interests: 'Interests', interest: "An interest's page", interestEdit: 'Edit interest',
  wizard: 'New interest', profiles: 'Profiles', profile: "A profile's page", vault: 'Vault', settings: 'Settings',
  privacy: 'Privacy', about: 'About', notfound: 'Page not found',
};

/** The page's name, from the address bar. Only the route's name. */
export function currentPageName(): string {
  if (typeof window === 'undefined') return 'unknown';
  return PAGE_NAME[matchRoute(window.location.pathname).name];
}

export interface ReportContext {
  page: string;
  browser: string;
  screen: string;
  time: Date;
  /** The live site by its address; any other copy (the test site, a
   *  developer's) only as such, without its host name. */
  site: string;
}

function utc(d: Date): string {
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export function reportTitle(kind: ReportKind): string {
  return `[${KIND_TITLE[kind]}] `;
}

export function reportBody(kind: ReportKind, area: ReportArea, ctx: ReportContext): string {
  const what = kind === 'bug'
    ? '### What happened\n\n\n### Steps to reproduce\n\n1. \n2. \n\n### What you expected\n\n'
    : kind === 'idea'
      ? '### Your suggestion\n\n\n### Why it would help\n\n'
      : '### Your feedback\n\n';
  return [
    what,
    '---',
    `Type: ${KIND_TITLE[kind]}`,
    `Area: ${AREAS.find((a) => a.area === area)!.title}`,
    `Page: ${ctx.page}`,
    `Browser: ${ctx.browser}`,
    `Screen: ${ctx.screen}`,
    `Time: ${utc(ctx.time)}`,
    ctx.site,
  ].join('\n');
}

export function githubIssueUrl(kind: ReportKind, area: ReportArea, ctx: ReportContext): string {
  const q = new URLSearchParams({ title: reportTitle(kind), body: reportBody(kind, area, ctx) });
  return `https://github.com/${AREA_REPO[area]}/issues/new?${q.toString()}`;
}

// mailto links open in a new tab: where a web mail claims mailto:, the
// current tab went there and left a save or an upload behind (review M2).
export function reportMailto(kind: ReportKind, area: ReportArea, ctx: ReportContext): string {
  // encodeURIComponent, not URLSearchParams: mail programs read "+" as a plus.
  const subject = encodeURIComponent(`BioXplorer: ${KIND_TITLE[kind]}`);
  const body = encodeURIComponent(reportBody(kind, area, ctx));
  return `mailto:${REPORT_EMAIL}?subject=${subject}&body=${body}`;
}

function readContext(page: string | undefined): ReportContext {
  const w = typeof window === 'undefined' ? null : window;
  return {
    page: page ?? currentPageName(),
    browser: w?.navigator.userAgent ?? 'unknown',
    screen: w ? `${w.innerWidth}×${w.innerHeight}` : 'unknown',
    time: new Date(),
    site: w?.location.hostname === 'bioxplorer.org' ? 'Sent from https://bioxplorer.org' : 'Sent from a test or development copy of BioXplorer',
  };
}

/** ``page``: the name to report when the address bar would say otherwise
 *  (the sign-in page shows at any address). */
export function ReportProblemDialog({ open, onClose, page }: { open: boolean; onClose: () => void; page?: string }) {
  // Mounted afresh on every open: the last report's choices are not
  // carried into the next (a forgotten "Results or data" sent it to the
  // other repository), and the time is the time it was opened.
  return open ? <ReportBox onClose={onClose} page={page} /> : null;
}

function ReportBox({ onClose, page }: { onClose: () => void; page?: string }) {
  const [kind, setKind] = useState<ReportKind>('bug');
  const [area, setArea] = useState<ReportArea>('page');
  const [ctx] = useState(() => readContext(page));
  return (
    <Dialog
      open
      onClose={onClose}
      title="Report a problem or send feedback"
      width={560}
      footer={(
        <>
          <a className="btn btn-secondary btn-md" href={reportMailto(kind, area, ctx)} target="_blank" rel="noopener noreferrer" onClick={onClose}>
            <Icon name="send" size={16} /><span className="btn-label">Email instead</span>
          </a>
          <a className="btn btn-primary btn-md" href={githubIssueUrl(kind, area, ctx)} target="_blank" rel="noopener noreferrer" onClick={onClose}>
            <Icon name="external" size={16} /><span className="btn-label">Open a GitHub issue</span>
          </a>
        </>
      )}
    >
      <div className="stack report-dialog" style={{ gap: 16 }}>
        <div className="field">
          <span className="field-label">What is it?</span>
          <div>
            <Segmented<ReportKind> ariaLabel="What is it?" value={kind} onChange={setKind} options={[
              { value: 'bug', label: 'Problem' },
              { value: 'feedback', label: 'Feedback' },
              { value: 'idea', label: 'Suggestion' },
            ]} />
          </div>
        </div>
        <div>
          <div className="field-label" style={{ marginBottom: 8 }}>Where does it show up?</div>
          <div className="report-areas" role="radiogroup" aria-label="Where does it show up?">
            {AREAS.map((o) => (
              <button key={o.area} type="button" role="radio" aria-checked={area === o.area} aria-label={o.title} aria-describedby={`report-area-${o.area}`} className={`source-option ${area === o.area ? 'on' : ''}`} onClick={() => setArea(o.area)}>
                <span><b>{o.title}</b><span id={`report-area-${o.area}`}>{o.body}</span><span className="report-repo mono">→ GitHub: {AREA_REPO[o.area]}</span></span>
              </button>
            ))}
          </div>
        </div>
        <p className="small">
          The GitHub issue opens in a new tab, filled in with the kind of report, the page's name, your browser and the time.
          Add what happened, then post it from your GitHub account.
          {' '}<b>GitHub issues are public:</b> leave out personal details.
        </p>
        <p className="small muted">
          No GitHub account, or it is about your own account? Email <a href={`mailto:${REPORT_EMAIL}`} target="_blank" rel="noopener noreferrer" className="linklike">{REPORT_EMAIL}</a>.
        </p>
      </div>
    </Dialog>
  );
}

/** A "Report a problem" link with its own dialog, for the screens outside
 *  the signed-in app (sign-in, server unreachable, About, Privacy): GitHub
 *  and email need nothing from BioXplorer's server (review M1, record 40). */
export function ReportLink({ page, label = 'Report a problem' }: { page?: string; label?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="linklike" onClick={() => setOpen(true)}>{label}</button>
      <ReportProblemDialog open={open} onClose={() => setOpen(false)} page={page} />
    </>
  );
}
