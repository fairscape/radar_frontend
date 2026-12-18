/** Data hooks. Keys are hierarchical so ``invalidate('profiles')`` hits them all. */
import { useQuery } from '../lib/query';
import type { DailyRadarFilters } from '../types/radar';
import { getChatHistory, getBackendHealth, getChatProviders } from './endpoints/chat';
import { getProfileDetail, listDrafts, listProfileFeedback, listProfileRuns, listProfiles } from './endpoints/profiles';
import { getDailyRadar } from './endpoints/radar';
import { getResearcher, getResearcherSuggestions, listResearchers } from './endpoints/researchers';
import { getMe, getMyProsopia } from './endpoints/users';
import { getTagCounts, getVaultMeta, getVaultStats, listVaultDocs } from './endpoints/vault';

export const keys = {
  profiles: 'profiles',
  drafts: 'profiles/drafts',
  profileDetail: (key: string) => `profiles/${key}/detail`,
  // The limit is part of the key: Overview (5) and Scans (30) share the
  // prefix, so invalidate('profiles/<key>/runs') still covers both.
  profileRuns: (key: string, limit?: number) => `profiles/${key}/runs${limit != null ? `?limit=${limit}` : ''}`,
  profileFeedback: (key: string) => `profiles/${key}/feedback`,
  radar: (f: DailyRadarFilters) => `radar?profile=${f.profile ?? 'all'}&bucket=${f.bucket ?? ''}&year=${f.yearFrom ?? ''}&day=${f.day ?? ''}`,
  vaultDocs: (tag: string) => `vault/docs?tag=${tag}`,
  vaultStats: 'vault/stats',
  vaultTags: 'vault/tags',
  vaultMeta: 'vault/meta',
  researchers: 'researchers',
  researcher: (id: number) => `researchers/${id}`,
  researcherSuggestions: (id: number) => `researchers/${id}/suggestions`,
  researcherTopics: (key: string) => `profiles/${key}/researcher-topics`,
  me: 'users/me',
  myProsopia: 'users/me/prosopia',
  chatHistory: 'chat/history',
  health: 'health',
  providers: 'chat/providers',
};

/** The signed-in account (``GET /api/users/me``); for a guest, its limits. */
export function useMe() {
  return useQuery(keys.me, getMe);
}

export function useProfiles() {
  return useQuery(keys.profiles, listProfiles);
}

/**
 * The server's unfinished drafts.
 *
 * Separate from ``useProfiles`` even though both describe drafts: the
 * profile list says a draft exists, this says what it is waiting for
 * (an import still running, one that failed, seeds attached, nothing yet),
 * which is what decides where resuming lands and whether an error needs
 * showing at all.
 */
export function useDrafts() {
  return useQuery(keys.drafts, listDrafts);
}

export function useProfileDetail(key: string | null) {
  return useQuery(key ? keys.profileDetail(key) : null, () => getProfileDetail(key!));
}

export function useProfileRuns(key: string | null, limit = 20) {
  return useQuery(key ? keys.profileRuns(key, limit) : null, () => listProfileRuns(key!, limit));
}

export function useProfileFeedback(key: string | null) {
  return useQuery(key ? keys.profileFeedback(key) : null, () => listProfileFeedback(key!));
}

export function useDailyRadar(filters: DailyRadarFilters) {
  return useQuery(keys.radar(filters), () => getDailyRadar(filters));
}

/** `enabled: false` skips the request -- the whole vault is not cheap to list. */
export function useVaultDocs(tag: string, enabled = true) {
  return useQuery(enabled ? keys.vaultDocs(tag) : null, () => listVaultDocs(tag));
}

export function useVaultStats() {
  return useQuery(keys.vaultStats, getVaultStats);
}

export function useVaultTags() {
  return useQuery(keys.vaultTags, getTagCounts);
}

export function useVaultMeta() {
  return useQuery(keys.vaultMeta, getVaultMeta);
}

export function useChatHistory() {
  return useQuery(keys.chatHistory, getChatHistory);
}

export function useBackendHealth() {
  return useQuery(keys.health, getBackendHealth);
}

export function useChatProviders() {
  return useQuery(keys.providers, getChatProviders);
}

export function useResearchers() {
  return useQuery(keys.researchers, listResearchers);
}

export function useResearcher(id: number | null) {
  return useQuery(id != null ? keys.researcher(id) : null, () => getResearcher(id!));
}

export function useResearcherSuggestions(id: number | null) {
  return useQuery(id != null ? keys.researcherSuggestions(id) : null, () => getResearcherSuggestions(id!));
}

/**
 * The signed-in person's own Prosopia profile, when Prosopia sign-in
 * named one (``self_rid``). An error counts the same as no profile: the
 * card it feeds is optional, so callers read ``data?.profile`` and show
 * nothing otherwise.
 */
export function useMyProsopia() {
  return useQuery(keys.myProsopia, getMyProsopia);
}
