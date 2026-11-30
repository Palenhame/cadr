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

export type EconomyMode = 'gigachat' | 'ultra' | 'balanced' | 'direct';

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
}

export interface DeepSearchAnalysis {
  contentType: MediaContentType;
  contentTypeLabel: string;
  canonicalTitle: string;
  candidatesChecked: number;
  keptCount: number;
  filteredOutCount: number;
  summary?: string;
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
