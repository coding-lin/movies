export interface WatchProgress {
  sourceId?: string;
  seasonNumber?: number;
  seasonIndex?: number;
  episodeIndex?: number;
  episodeLabel?: string;
  currentTime?: number;
  duration?: number;
  updatedAt?: number;
  manualPick?: {
    sourceId: string;
    vodName: string;
    keyword: string;
  };
}


export interface MediaItem {
  id: number;
  title?: string;
  name?: string;
  en_title?: string;
  zh_title?: string;
  is_chinese_origin?: boolean;
  poster_path: string | null;
  backdrop_path: string | null;
  overview: string;
  vote_average: number;
  media_type?: 'movie' | 'tv';
  release_date?: string;
  first_air_date?: string;
  watchProgress?: WatchProgress;
}
