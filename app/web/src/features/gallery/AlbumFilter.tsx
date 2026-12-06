import { useEffect, useId, useRef, useState } from 'react';
import { useAlbums } from '../../api/queries';
import type { AlbumSummary } from '../../api/types';
import { formatAlbumMonth } from '../albums/formatAlbumDates';
import { ThumbImg } from './ThumbImg';

interface AlbumFilterProps {
  albumId: string;
  onChange: (albumId: string) => void;
}

/** "Album" filter button that opens a picker; once picked it turns into an
 *  "Album: X" chip whose ✕ clears it. Search and browse then only look at
 *  that album's photos. */
export function AlbumFilter({ albumId, onChange }: AlbumFilterProps) {
  const [open, setOpen] = useState(false);
  const { data: albums, isError } = useAlbums();
  const selected = albums?.find(a => a.id === albumId);
  // An old link, or an album whose photos were all hidden since.
  const chipTitle = selected?.title ?? (isError ? 'unavailable' : albums ? 'not found' : '…');
  const pickerId = useId();

  return (
    <div className="relative flex flex-col gap-md">
      <h3 className="text-label-md text-on-surface-variant uppercase tracking-wider">Album</h3>
      {albumId ? (
        <div className="flex max-w-[280px] items-center rounded-xl border border-primary bg-primary-fixed text-primary">
          <button
            type="button"
            onClick={() => setOpen(v => !v)}
            aria-expanded={open}
            aria-controls={pickerId}
            className="flex min-h-11 min-w-0 items-center gap-sm py-sm pl-md pr-xs text-left"
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">photo_album</span>
            <span className="truncate text-body-md font-medium">
              Album: <span dir="auto">{chipTitle}</span>
            </span>
          </button>
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onChange('');
            }}
            aria-label="Remove album filter"
            className="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-xl hover:bg-primary/10"
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">close</span>
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setOpen(v => !v)}
          aria-expanded={open}
          aria-controls={pickerId}
          className="flex min-h-11 items-center gap-sm rounded-xl border border-outline-variant bg-surface-container-low px-md py-sm text-on-surface transition-colors hover:border-primary"
        >
          <span className="material-symbols-outlined text-[18px]" aria-hidden="true">photo_album</span>
          <span className="text-body-md">Album</span>
          <span className="material-symbols-outlined text-[18px] text-outline" aria-hidden="true">expand_more</span>
        </button>
      )}
      {open && (
        <AlbumPicker
          id={pickerId}
          albums={albums}
          isError={isError}
          selectedId={albumId}
          onPick={id => {
            setOpen(false);
            onChange(id);
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

function AlbumPicker({
  id,
  albums,
  isError,
  selectedId,
  onPick,
  onClose,
}: {
  id: string;
  albums: AlbumSummary[] | undefined;
  isError: boolean;
  selectedId: string;
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [text, setText] = useState('');
  const [openMore, setOpenMore] = useState<'google' | 'people' | null>(null);

  useEffect(() => {
    function onDown(e: MouseEvent) {
      if (ref.current && !ref.current.parentElement?.contains(e.target as Node)) onClose();
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const needle = text.trim().toLocaleLowerCase();
  const matches = needle
    ? (albums ?? []).filter(a => a.title.toLocaleLowerCase().includes(needle))
    : null;
  const own = albums?.filter(a => a.kind === 'own') ?? [];
  const google = albums?.filter(a => a.kind === 'google') ?? [];
  const people = albums?.filter(a => a.kind === 'people') ?? [];

  const row = (a: AlbumSummary) => (
    <li key={a.id}>
      <button
        type="button"
        onClick={() => onPick(a.id)}
        aria-current={a.id === selectedId ? 'true' : undefined}
        className={`flex min-h-11 w-full items-center gap-sm rounded-lg px-sm py-xs text-left hover:bg-surface-container-high ${
          a.id === selectedId ? 'bg-primary-fixed text-primary' : 'text-on-surface'
        }`}
      >
        <ThumbImg
          src={`/thumb/${a.cover_ids[0]}`}
          alt=""
          className="h-8 w-8 flex-shrink-0 rounded object-cover bg-surface-container-high"
        />
        <span dir="auto" className="min-w-0 flex-1 truncate text-body-md">{a.title}</span>
        <span className="flex-shrink-0 text-label-sm text-on-surface-variant">
          {formatAlbumMonth(a.start, a.end)} · {a.photo_count.toLocaleString('en-US')}
        </span>
      </button>
    </li>
  );

  const more = (kind: 'google' | 'people', label: string, list: AlbumSummary[]) =>
    list.length > 0 && (
      <div>
        <button
          type="button"
          onClick={() => setOpenMore(openMore === kind ? null : kind)}
          aria-expanded={openMore === kind}
          className="flex min-h-11 w-full items-center justify-between rounded-lg px-sm text-left text-body-md text-on-surface-variant hover:bg-surface-container-high"
        >
          <span>More: {label}</span>
          <span className="flex items-center gap-xs text-label-md">
            {list.length}
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
              {openMore === kind ? 'expand_less' : 'chevron_right'}
            </span>
          </span>
        </button>
        {openMore === kind && <ul className="flex flex-col">{list.map(row)}</ul>}
      </div>
    );

  return (
    <div
      ref={ref}
      id={id}
      role="dialog"
      aria-label="Pick an album"
      className="absolute left-0 top-full z-50 mt-sm md:left-auto md:right-0 flex max-h-[min(480px,70vh)] w-[min(360px,calc(100vw-32px))] flex-col gap-sm overflow-hidden rounded-xl border border-outline-variant bg-surface p-sm shadow-lg"
    >
      <label className="sr-only" htmlFor={`${id}-q`}>Search albums</label>
      <input
        id={`${id}-q`}
        type="search"
        autoFocus
        value={text}
        onChange={e => setText(e.target.value)}
        placeholder="Search albums"
        className="w-full rounded-lg border border-outline-variant bg-surface-container-low px-md py-sm text-body-md outline-none focus:border-primary focus:ring-1 focus:ring-primary"
      />
      <div className="flex flex-col gap-xs overflow-y-auto">
        {isError ? (
          <p className="px-sm py-xs text-body-md text-on-surface-variant">Couldn't load albums. Try again in a moment.</p>
        ) : !albums ? (
          <p className="px-sm py-xs text-body-md text-on-surface-variant">Loading albums…</p>
        ) : matches ? (
          matches.length ? (
            <ul className="flex flex-col">{matches.map(row)}</ul>
          ) : (
            <p className="px-sm py-xs text-body-md text-on-surface-variant">No album matches “{text.trim()}”</p>
          )
        ) : (
          <>
            {own.length > 0 && (
              <>
                <p className="px-sm pt-xs text-label-sm uppercase tracking-wider text-on-surface-variant">
                  Your albums · newest first
                </p>
                <ul className="flex flex-col">{own.map(row)}</ul>
              </>
            )}
            <div className="border-t border-outline-variant pt-xs">
              {more('google', 'made by Google', google)}
              {more('people', 'people albums', people)}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
