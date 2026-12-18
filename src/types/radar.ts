export type Health = 'ok' | 'warn' | 'err';
export type Bucket = 'high' | 'medium' | 'low';
export type CardState = 'saved' | 'dismissed' | null;

export type CoherenceLabel = 'focused' | 'broad' | 'mixed' | 'single' | 'none';

export interface SeedSimilarity {
  min: number;
  median: number;
  max: number;
}

/** ``POST /api/profiles``: the interest being saved, still a draft until its first scan (``saveRunId``) succeeds. */
export interface SavedDraft extends Profile {
  saveRunId: number | null;
}

export interface Profile {
  key: string;
  name: string;
  hue: number;
  health: Health;
  threshold: number;
  /** Median pairwise cosine among seeds. Read it through coherenceLabel / agreement. */
  coherence: number;
  seeds: number;
  saves30: number;
  dismisses30: number;
  isDraft?: boolean;
  coherenceLabel?: CoherenceLabel;
  /** 0–100 "how much the seeds agree", calibrated for the embedding model. */
  agreement?: number | null;
  /** Leave-one-out similarity band of the seeds to their centroid. */
  seedSimMin?: number | null;
  seedSimMax?: number | null;
  /** Publication years the feed draws from; null = open (yearTo null = to now). */
  yearFrom?: number | null;
  yearTo?: number | null;
  /** The stored researcher ("profile") this interest was built from, if any. */
  researcherId?: number | null;
}

export interface Card {
  id: string;
  title: string;
  authors: string[];
  venue: string;
  date: string;
  doi: string | null;
  openalex: string;
  profile: string;
  /** Rank percentile within the interest's pool (1 = top). */
  score: number;
  /** Raw cosine to the seed centroid — what the threshold is compared with. */
  similarity?: number | null;
  /** high = as similar as your own seeds, medium = above threshold, low = below. */
  bucket: Bucket;
  abstract: string;
  mesh: string[];
  terms: string[];
  matched: string[];
  topicMatch: number;
  centroidCos: number;
  noveltyDelta: number;
  mins: number;
  /** This card's own state, in the interest named by `profile`. */
  state?: CardState | null;
}

export interface VaultDoc {
  id: string;
  /** The public work an uploaded PDF (``local:upload:…``) is a copy of; null when OpenAlex has no record of it. */
  canonicalId?: string | null;
  title: string;
  authors: string[];
  venue: string;
  tags: string[];
  pages: number;
  chunks: number;
  added: string;
  /** Which of your files of this paper it is (1 = first uploaded), when you have two or more; null otherwise. */
  version?: number | null;
  abstract?: string | null;
  /** ``pdf``: read from your uploaded file, as OpenAlex has none; null: OpenAlex's. */
  abstractSource?: string | null;
  /** As a seed of the listed interest, sharing its title with another (FUNCTIONAL_SPEC M.4): "title" duplicate (an upload or an unmatched record) or "possible" duplicate (OpenAlex works). */
  sameTitle?: 'title' | 'possible' | null;
  /** The same for the seeds of one title. */
  sameTitleGroup?: string | null;
}

export interface Seed {
  id: string;
  /** The public work an uploaded seed (``local:upload:…``) is a copy of. */
  canonicalId?: string | null;
  idx: number;
  title: string;
  year: number;
  coh: number;
  /** As VaultDoc.version. */
  version?: number | null;
  /** When this file was uploaded, for every uploaded seed (CR.4). */
  uploaded?: string | null;
  /** Where the seed came from; null for seeds added before this was recorded. */
  source?: 'upload' | 'researcher' | 'vault' | 'feed' | 'orcid' | 'prosopia' | null;
  sourceResearcherId?: number | null;
  sourceResearcherName?: string | null;
  /** As VaultDoc.sameTitle / sameTitleGroup. */
  sameTitle?: 'title' | 'possible' | null;
  sameTitleGroup?: string | null;
}

export interface Topic {
  id: string;
  name: string;
  /** Topic assignments across the seeds (a seed's primary topic twice); ranks the list. */
  count: number;
  /** Seeds carrying the topic, each once; absent on lists saved before it was recorded. */
  papers?: number | null;
  on: boolean;
  source?: string | null;
  /** Topic preview only: found by the seeds since the topics were last saved. */
  new?: boolean | null;
  /** What the researcher's profile says about it, once its topics are applied: wanted or not. */
  profile?: 'interest' | 'not_interest' | null;
  /** ``source: llm``: the research topic it was mapped from. */
  llm_label?: string | null;
  /** ``source: umls``: the UMLS concept it was mapped from, and the concept's confidence. */
  umls_concept?: string | null;
  umls_confidence?: number | null;
  /** The seed's own word the UMLS concept was read from ("tick" for Ixodida). */
  umls_mention?: string | null;
  /** Edit page's list only: a saved topic no seed brings any more (a seed removed since); kept as saved. */
  unmatched?: boolean | null;
  /** Why no seed brings it (with ``unmatched``): a seed removed in this edit brought it, or no seed does now for another reason (a seed read again, or classed again by OpenAlex). */
  unmatched_why?: 'seed_removed' | 'no_seed' | null;
  /** The Prosopia profiles that list it as an interest (FUNCTIONAL_SPEC M.3), by name. */
  prosopia?: { profile: string }[] | null;
}

export interface SweepRow {
  th: number;
  n: number;
  top: string;
}

export interface ChatSource {
  n: number;
  title: string;
  score: number;
  text?: string;
}

export interface ChatTurn {
  who: 'user' | 'assistant';
  t: string;
  body: string | string[];
  sources?: ChatSource[];
}

export interface DailyRadarFilters {
  profile?: string;
  bucket?: Bucket;
  /** "Published since": on top of each interest's own years. */
  yearFrom?: number | null;
  /** Cold-start mode: one recommended day of the interest (default: its newest). */
  day?: string | null;
}

/** A publication-year range; ``to`` null = to now. */
export interface YearSpan {
  from: number;
  to: number | null;
}

export interface DailyRadarResponse {
  date: string;
  fetchedAt: string;
  fetchMs: number;
  candidatesScored: number;
  cards: Card[];
  states: Record<string, CardState>;
  /** Papers to review the shared cap left out (at least this many). */
  untriagedNotShown?: number;
  /** The same, by bucket, as far as the server read; a bucket missing here had none left out. */
  untriagedNotShownByBucket?: Partial<Record<string, number>>;
}

export interface VaultStats {
  docs: number;
  pages: number;
  chunks: number;
  lastIngest: string;
}

export interface RerankerCandidate {
  openalex_id: string;
  title: string;
  score_selector: number;
  score_blended: number;
  rank_before: number;
  rank_after: number;
}

export interface RerankerComparisonResponse {
  ok: boolean;
  key: string;
  n: number;
  candidates: RerankerCandidate[];
  avg_rank_change: number;
  max_rank_up: number;
  max_rank_down: number;
  queries_used: string[];
  /** article | title | topic | terms; what the queries are. */
  query_mode?: string | null;
}

export interface TopicYield {
  topic_id: string;
  display_name: string;
  on: boolean;
  n_candidates: number;
  n_shown: number;
  n_saved: number;
  n_dismissed: number;
  last_fetched_at: string | null;
}

export interface TopicYieldResponse {
  ok: boolean;
  key: string;
  days: number;
  topics: TopicYield[];
}

export interface FeedbackEvent {
  id: number;
  profile_id: number;
  openalex_id: string;
  doi: string | null;
  action: string;
  score: number | null;
  selector: string | null;
  ts: string;
}

export type LLMProvider = 'ollama' | 'anthropic' | 'openai';

export interface BackendHealth {
  status: string;
  version: string;
  ollama_model: string | null;
  llm_provider?: LLMProvider | null;
  llm_model?: string | null;
}

export interface ProviderInfo {
  id: LLMProvider;
  model: string;
  configured: boolean;
}

export interface ProvidersResponse {
  default: LLMProvider;
  available: ProviderInfo[];
}
