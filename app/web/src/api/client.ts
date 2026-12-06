import type {
  AlbumDetail,
  AlbumSummary,
  Person,
  SearchParams,
  SearchResponse,
  PhotoInfo,
} from './types';
import { supabase } from '../lib/supabase';

const BASE = '';

async function authHeaders(): Promise<Headers> {
  const headers = new Headers();
  if (!supabase) return headers;
  const { data } = await supabase.auth.getSession();
  if (data.session) {
    headers.set('Authorization', `Bearer ${data.session.access_token}`);
  }
  return headers;
}

async function apiFetch<T>(path: string): Promise<T> {
  const headers = await authHeaders();
  const resp = await fetch(`${BASE}${path}`, { headers });
  if (!resp.ok) {
    throw new Error(`API error ${resp.status}: ${resp.url}`);
  }
  return resp.json() as Promise<T>;
}

async function apiPost<T>(path: string): Promise<T> {
  const headers = await authHeaders();
  const resp = await fetch(`${BASE}${path}`, { method: 'POST', headers });
  if (!resp.ok) {
    throw new Error(`API error ${resp.status}: ${resp.url}`);
  }
  return resp.json() as Promise<T>;
}

export interface Me {
  email?: string;
  sub?: string;
  auth_enabled: boolean;
  /** Can hide/unhide photos (email in ADMIN_EMAILS). Enforced server-side. */
  is_admin?: boolean;
}

/** Authorization probe: 200 = allowed, 403 = email not in allowlist.
 *  Rejects with an Error carrying `.status` so callers can distinguish a
 *  hard "not allowed" (403) from a transient failure. */
export async function fetchMe(): Promise<Me> {
  const headers = await authHeaders();
  const resp = await fetch(`${BASE}/api/me`, { headers });
  if (!resp.ok) {
    const err = new Error(`API error ${resp.status}`) as Error & { status?: number };
    err.status = resp.status;
    throw err;
  }
  return resp.json() as Promise<Me>;
}

export function fetchPeople(): Promise<Person[]> {
  return apiFetch<Person[]>('/people');
}

export function fetchSearch(params: SearchParams): Promise<SearchResponse> {
  const q = new URLSearchParams();
  if (params.q) q.set('q', params.q);
  if (params.limit != null) q.set('limit', String(params.limit));
  if (params.offset != null) q.set('offset', String(params.offset));
  if (params.date_from) q.set('date_from', params.date_from);
  if (params.date_to) q.set('date_to', params.date_to);
  if (params.person_id?.length) {
    params.person_id.forEach(id => q.append('person_id', id));
  }
  if (params.people_mode && params.people_mode !== 'any') {
    q.set('people_mode', params.people_mode);
  }
  if (params.include_docs) q.set('include_docs', 'true');
  if (params.hidden === 'only') q.set('hidden', 'only');
  if (params.album_id) q.set('album_id', params.album_id);
  return apiFetch<SearchResponse>(`/search?${q.toString()}`);
}

export function setPhotoHidden(
  photoId: string,
  hidden: boolean,
): Promise<{ id: string; hidden: boolean }> {
  const action = hidden ? 'hide' : 'unhide';
  return apiPost(`/photo/${encodeURIComponent(photoId)}/${action}`);
}

export function fetchPhotoInfo(photoId: string): Promise<PhotoInfo> {
  return apiFetch<PhotoInfo>(`/photo/${encodeURIComponent(photoId)}/info`);
}

export function fetchAlbums(): Promise<AlbumSummary[]> {
  return apiFetch<AlbumSummary[]>('/api/albums');
}

export function fetchAlbum(albumId: string): Promise<AlbumDetail> {
  return apiFetch<AlbumDetail>(`/api/albums/${encodeURIComponent(albumId)}`);
}

export function fetchAlbumPhotos(
  albumId: string,
  params: { day?: string; limit: number; offset: number },
): Promise<SearchResponse> {
  const q = new URLSearchParams({ limit: String(params.limit), offset: String(params.offset) });
  if (params.day) q.set('day', params.day);
  return apiFetch<SearchResponse>(`/api/albums/${encodeURIComponent(albumId)}/photos?${q}`);
}
