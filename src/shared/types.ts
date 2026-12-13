export type VideoPlatform =
  | 'vk'
  | 'rutube'
  | 'youtube'
  | 'anilibria'
  | 'animevost'
  | 'animego'
  | 'anime365'
  | 'anime'
  | 'dailymotion'
  | 'peertube'
  | 'mailru'
  | 'archive'
  | 'web';

export type SearchScope = 'priority' | 'movies' | 'anime' | 'vk' | 'rutube' | 'all';

export type EconomyMode = 'gigachat' | 'gigachat_fast' | 'ultra' | 'balanced' | 'direct';

export type ReleaseStatus = 'released' | 'ongoing' | 'not_released' | 'unknown';

export interface SearchReferenceLink {
  title: string;
  url: string;
  source: string;
}

export type VideoQuality = 'best' | '720p' | '480p';

export type MediaContentType =
  | 'movie'
  | 'anime'
  | 'cartoon'
  | 'series'
  | 'video'
  | 'music';

export type SearchProgressStage =
  | 'cache'
  | 'analyzing'
  | 'searching'
  | 'parsing'
  | 'refining'
  | 'filtering'
  | 'done';

export interface SearchProgressEvent {
  stage: SearchProgressStage;
  step: number;
  totalSteps: number;
  title: string;
  detail?: string;
  mediaType?: MediaContentType;
  mediaTypeLabel?: string;
  queries?: string[];
  suggestedTitles?: string[];
  candidatesCount?: number;
  sourcesCount?: number;
  titleSuggestionsCount?: number;
}

export interface SearchClarificationTurn {
  question: string;
  answer: string;
  assistantSummary?: string;
  shownTitles?: string[];
  shownVideoTitles?: string[];
  contentType?: MediaContentType;
}

export interface SearchClarificationOption {
  label: string;
  answer: string;
  hint?: string;
}

export interface SearchClarification {
  question: string;
  options: SearchClarificationOption[];
  allowFreeText?: boolean;
}

export interface TitleSuggestionCard {
  id: string;
  title: string;
  originalTitle?: string;
  contentType: MediaContentType;
  year?: string;
  country?: string;
  episodesInfo?: string;
  description: string;
  matchReason?: string;
  posterUrl?: string;
  frames: string[];
  searchQuery: string;
}

export interface SelectedTitlePick {
  title: string;
  originalTitle?: string;
  contentType?: MediaContentType;
  year?: string;
  country?: string;
  episodesInfo?: string;
  description?: string;
  matchReason?: string;
  searchQuery?: string;
}

export interface DiscoveryTitleCard extends TitleSuggestionCard {
  tier: 'top' | 'secondary';
  caveat?: string;
}

export interface DiscoveryChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  topPicks?: DiscoveryTitleCard[];
  question?: string;
  options?: SearchClarificationOption[];
  createdAt: string;
}

export interface DiscoveryChatHistoryTurn {
  role: 'user' | 'assistant';
  text: string;
  topTitles?: string[];
}

export interface DiscoveryChatTurnRequest {
  messages: DiscoveryChatHistoryTurn[];
  scope: SearchScope;
  shownTopTitles?: string[];
  shownSecondaryTitles?: string[];
}

export interface DiscoveryChatTurnResponse {
  assistantMessage: string;
  question?: string;
  options: SearchClarificationOption[];
  topPicks: DiscoveryTitleCard[];
  secondaryPicks: DiscoveryTitleCard[];
  model: string;
  totalTokens: number;
}

export interface DeepSearchAnalysis {
  contentType: MediaContentType;
  contentTypeLabel: string;
  canonicalTitle: string;
  candidatesChecked: number;
  keptCount: number;
  filteredOutCount: number;
  summary?: string;
  isBroadQuery?: boolean;
  releaseStatus?: ReleaseStatus;
  releaseStatusNote?: string;
  referenceLinks?: SearchReferenceLink[];
}

export interface VideoSearchResult {
  id: string;
  title: string;
  url: string;
  platform: VideoPlatform;
  channel: string;
  duration: string;
  durationSeconds?: number;
  thumbnail?: string;
  snippet?: string;
  publishedAt?: string;
  episodesCount?: number;
  episodesAired?: number;
  episodesTotal?: number;
  releaseStatus?: ReleaseStatus;
  hasEpisodes?: boolean;
  downloadableHint: 'direct' | 'extractor' | 'web';
  aiTag?: string;
  parsedInfo?: string;
}

export interface EpisodeItem {
  number: number;
  title: string;
  duration: string;
  durationSeconds?: number;
  thumbnail?: string;
  downloadUrl: string;
  sourceUrl: string;
  dubbings?: string[];
  downloadable: boolean;
}

export interface EpisodesResponse {
  title: string;
  platform: VideoPlatform;
  sourceUrl: string;
  poster?: string;
  year?: number;
  totalEpisodes: number;
  averageDuration?: string;
  episodes: EpisodeItem[];
}

export interface PreviewSkipSegment {
  start: number;
  end: number;
}

export interface PreviewSkipSegments {
  opening?: PreviewSkipSegment;
  ending?: PreviewSkipSegment;
}

export interface PreviewInfo {
  token: string;
  kind: 'mp4' | 'hls' | 'embed';
  mediaUrl: string;
  embedUrl?: string;
  fallbackEmbedUrl?: string;
  fallbackReason?: string;
  title: string;
  channel: string;
  platform: VideoPlatform;
  durationSeconds?: number;
  durationLabel?: string;
  thumbnail?: string;
  sourceUrl: string;
  replacedFromUrl?: string;
  replacedReason?: string;
  activeQualityId?: string;
  activeQualityHeight?: number;
  qualities?: PreviewQualityOption[];
  skipSegments?: PreviewSkipSegments;
}

export interface PreviewQualityOption {
  id: string;
  label: string;
  height?: number;
  kind: 'mp4' | 'hls';
  mediaUrl: string;
}

export interface SearchUsage {
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
  model: string;
  cached: boolean;
  estimatedTokensSaved: number;
}

export interface SearchResponse {
  query: string;
  correctedQuery?: string;
  suggestedTitles?: string[];
  clarification?: SearchClarification;
  titleSuggestions?: TitleSuggestionCard[];
  appliedClarifications?: SearchClarificationTurn[];
  scope: SearchScope;
  economyMode: EconomyMode;
  results: VideoSearchResult[];
  usage: SearchUsage;
  sourcesUsed?: string[];
  deepAnalysis?: DeepSearchAnalysis;
  searchDepth?: number;
  searchedAt: string;
}

export type DownloadStatus =
  | 'queued'
  | 'extracting'
  | 'downloading'
  | 'completed'
  | 'error'
  | 'cancelled';

export interface DownloadJob {
  id: string;
  url: string;
  title: string;
  platform: VideoPlatform;
  channel: string;
  thumbnail?: string;
  quality: VideoQuality;
  status: DownloadStatus;
  progress: number;
  downloadedBytes: number;
  totalBytes?: number;
  speedBytesPerSec?: number;
  etaSeconds?: number;
  statusDetail: string;
  errorMessage?: string;
  libraryVideoId?: string;
  createdAt: string;
  updatedAt: string;
}

export type VideoStorageLocation = 'local' | 'drive' | 'both';

export interface LibraryVideo {
  id: string;
  title: string;
  sourceUrl: string;
  platform: VideoPlatform;
  channel: string;
  durationSeconds: number;
  durationLabel: string;
  fileSizeBytes: number;
  fileName: string;
  mimeType: string;
  thumbnail?: string;
  quality: VideoQuality;
  downloadedAt: string;
  watchedSeconds: number;
  storageLocation?: VideoStorageLocation;
  driveFileId?: string;
  driveFileName?: string;
  driveWebViewLink?: string;
  uploadedToDriveAt?: string;
}

export type WatchItemKind = 'series' | 'movie';

export interface EpisodeProgressRecord {
  episodeNumber: number;
  episodeTitle?: string;
  episodeUrl: string;
  watchedSeconds: number;
  durationSeconds: number;
  completed?: boolean;
  updatedAt: string;
}

export interface WatchHistoryItem {
  id: string;
  kind: WatchItemKind;
  title: string;
  platform: VideoPlatform;
  channel: string;
  thumbnail?: string;
  seriesUrl?: string;
  totalEpisodes?: number;
  activeUrl: string;
  activeTitle: string;
  activeEpisodeNumber?: number;
  activeEpisodeTitle?: string;
  watchedSeconds: number;
  durationSeconds: number;
  completed?: boolean;
  episodeProgress?: Record<string, EpisodeProgressRecord>;
  pinnedAt: string;
  updatedAt: string;
}

export interface WatchHistoryUpsertPayload {
  id?: string;
  kind?: WatchItemKind;
  title: string;
  platform: VideoPlatform;
  channel?: string;
  thumbnail?: string;
  seriesUrl?: string;
  totalEpisodes?: number;
  activeUrl: string;
  activeTitle?: string;
  activeEpisodeNumber?: number;
  activeEpisodeTitle?: string;
  watchedSeconds: number;
  durationSeconds?: number;
  allowReset?: boolean;
}

export interface WatchPlaybackContext {
  video: VideoSearchResult;
  seriesUrl?: string;
  seriesTitle?: string;
  seriesPoster?: string;
  totalEpisodes?: number;
  episodes?: EpisodeItem[];
  episodeNumber?: number;
  episodeTitle?: string;
  initialWatchedSeconds?: number;
}

export interface FavoriteItem {
  id: string;
  title: string;
  url: string;
  platform: VideoPlatform;
  channel: string;
  duration: string;
  durationSeconds?: number;
  thumbnail?: string;
  hasEpisodes?: boolean;
  episodesCount?: number;
  addedAt: string;
}

export interface FavoriteUpsertPayload {
  id?: string;
  title: string;
  url: string;
  platform: VideoPlatform;
  channel?: string;
  duration?: string;
  durationSeconds?: number;
  thumbnail?: string;
  hasEpisodes?: boolean;
  episodesCount?: number;
}

export type DriveOffloadStatus = 'uploading' | 'completed' | 'error';

export interface DriveOffloadJob {
  videoId: string;
  status: DriveOffloadStatus;
  progress: number;
  uploadedBytes: number;
  totalBytes: number;
  speedBytesPerSec?: number;
  statusDetail: string;
  deleteLocalAfterUpload: boolean;
  driveFileId?: string;
  driveWebViewLink?: string;
  errorMessage?: string;
  updatedAt: string;
}

export interface SearchHistoryEntry {
  id: string;
  query: string;
  scope: SearchScope;
  model: string;
  totalTokens: number;
  cached: boolean;
  resultCount: number;
  timestamp: string;
}

export interface TokenStats {
  totalRequests: number;
  apiCalls: number;
  cacheHits: number;
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedTokensSaved: number;
  cachedQueriesCount: number;
  history: SearchHistoryEntry[];
  aiProviders?: {
    gigachatConfigured: boolean;
    gigachatScope: string;
    geminiConfigured: boolean;
  };
}
