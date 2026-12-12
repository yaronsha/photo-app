export interface Person {
  id: string;
  name: string;
}

export interface SearchParams {
  q?: string;
  limit?: number;
  offset?: number;
  date_from?: string;  // 'YYYY-MM-DD'
  date_to?: string;    // 'YYYY-MM-DD'
  person_id?: string[];
  people_mode?: 'any' | 'all';
  include_docs?: boolean;
  hidden?: 'exclude' | 'only';  // 'only' = admin Hidden view
  album_id?: string;
}

export interface SearchResult {
  id: string;
  caption: string | null;
  taken_at: string | null;
  /** 'year' when only the year is known (an old print); null = exact. */
  taken_at_precision?: 'year' | null;
  thumb_url: string;
  score: number;
  location_name: string | null;
  tags: string[];
  people: Person[];
  activities: string[];
  content_type: string | null;
  subject_type: string | null;
  setting_type: string | null;
  sharpness: string | null;
  face_clarity_score: number | null;
  primary_focus: string | null;
  indoor_outdoor: string | null;
  hidden: boolean;
}

export interface SearchResponse {
  results: SearchResult[];
  has_more: boolean;
}

export interface PhotoInfo {
  id: string;
  caption: string | null;
  taken_at: string | null;
  /** 'year' when only the year is known (an old print); null = exact. */
  taken_at_precision?: 'year' | null;
  location_name: string | null;
  description: string | null;
  tags: string[];
  people: Person[];
  activities: string[];
  content_type: string | null;
  subject_type: string | null;
  primary_focus: string | null;
  indoor_outdoor: string | null;
  setting_type: string | null;
  sharpness: string | null;
  face_clarity_score: number | null;
  hidden: boolean;
  /** Albums this photo is in. Only on /photo/{id}/info. */
  albums?: AlbumRef[];
}

export interface AlbumRef {
  id: string;
  title: string;
}

/** own = made by a family member; google = made by Google Photos
 *  ("Spotlight on…"); people = one person over many years. */
export type AlbumKind = 'own' | 'google' | 'people';

export interface Album extends AlbumRef {
  photo_count: number;
  /** taken_at of the album's first and last photo. */
  start: string | null;
  end: string | null;
  /** When Google says the album was made. */
  album_date: string | null;
  access: string | null;
  source: string;
  kind: AlbumKind;
}

export interface AlbumSummary extends Album {
  cover_ids: string[];
}

export interface AlbumDetail extends Album {
  days: { date: string; count: number }[];
  people: (Person & { count: number })[];
}
