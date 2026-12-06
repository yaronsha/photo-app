import { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAlbums } from '../../api/queries';
import type { AlbumSummary } from '../../api/types';
import { formatAlbumMonth, photoCount } from './formatAlbumDates';

export function AlbumsPage() {
  const { data: albums, isLoading, isError } = useAlbums();
  const [showGoogle, setShowGoogle] = useState(false);
  const googleId = useId();

  const own = albums?.filter(a => a.kind === 'own') ?? [];
  const people = albums?.filter(a => a.kind === 'people') ?? [];
  const google = albums?.filter(a => a.kind === 'google') ?? [];
  const totalPhotos = albums?.reduce((sum, a) => sum + a.photo_count, 0) ?? 0;

  return (
    <>
      <header className="sticky top-0 z-40 w-full border-b border-outline-variant bg-surface px-margin-mobile py-md md:px-margin-desktop">
        <h1 className="text-headline-sm font-bold text-primary">Albums</h1>
        {albums && albums.length > 0 && (
          <p className="text-label-md text-on-surface-variant">
            {albums.length} albums from Google Photos
            <span className="hidden sm:inline"> · {photoCount(totalPhotos)}</span>
          </p>
        )}
      </header>

      <main className="flex flex-1 flex-col gap-xl px-margin-mobile py-lg md:px-margin-desktop">
        {isLoading ? (
          <AlbumGrid>
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="aspect-[4/3] animate-pulse rounded-xl bg-surface-container-high" aria-hidden="true" />
            ))}
          </AlbumGrid>
        ) : isError ? (
          <p className="text-body-md text-on-surface-variant">Couldn't load albums. Try again in a moment.</p>
        ) : !albums?.length ? (
          <p className="text-body-md text-on-surface-variant">No albums yet.</p>
        ) : (
          <>
            {own.length > 0 && (
              <AlbumSection title="Your albums">
                {own.map(a => <AlbumCard key={a.id} album={a} />)}
              </AlbumSection>
            )}
            {people.length > 0 && (
              <AlbumSection title="People">
                {people.map(a => <AlbumCard key={a.id} album={a} />)}
              </AlbumSection>
            )}
            {google.length > 0 && (
              <section className="flex flex-col gap-md">
                <div className="flex items-center justify-between gap-md rounded-xl border border-outline-variant bg-surface-container-low px-lg py-md">
                  <div className="min-w-0">
                    <h2 className="text-body-lg font-semibold text-on-surface">
                      Made by Google · {google.length} album{google.length === 1 ? '' : 's'}
                    </h2>
                    <p className="truncate text-label-md text-on-surface-variant">
                      Albums Google Photos made by itself, like “{google[0].title}”
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowGoogle(v => !v)}
                    aria-expanded={showGoogle}
                    aria-controls={googleId}
                    className="min-h-11 flex-shrink-0 rounded-full border border-outline-variant px-lg text-label-md font-bold text-primary hover:bg-surface-container-high"
                  >
                    {showGoogle ? 'Hide' : 'Show'}
                  </button>
                </div>
                <div id={googleId} hidden={!showGoogle}>
                  <AlbumGrid>
                    {google.map(a => <AlbumCard key={a.id} album={a} />)}
                  </AlbumGrid>
                </div>
              </section>
            )}
          </>
        )}
      </main>
    </>
  );
}

function AlbumSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-md">
      <h2 className="text-label-md uppercase tracking-wider text-on-surface-variant">{title}</h2>
      <AlbumGrid>{children}</AlbumGrid>
    </section>
  );
}

function AlbumGrid({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-2 gap-md md:grid-cols-3 md:gap-lg xl:grid-cols-4">{children}</div>
  );
}

export function AlbumCover({ ids, className = '' }: { ids: string[]; className?: string }) {
  const [first, ...rest] = ids;
  return (
    <div className={`grid aspect-[4/3] grid-cols-3 gap-[2px] overflow-hidden rounded-xl bg-surface-container-high ${className}`}>
      <Thumb id={first} className={rest.length ? 'col-span-2 row-span-2' : 'col-span-3 row-span-2'} />
      {rest.length > 0 && (
        <div className="grid grid-rows-2 gap-[2px]">
          <Thumb id={rest[0]} />
          <Thumb id={rest[1]} />
        </div>
      )}
    </div>
  );
}

function Thumb({ id, className = '' }: { id?: string; className?: string }) {
  if (!id) return <div className={`bg-surface-container-high ${className}`} />;
  return (
    <img
      src={`/thumb/${id}`}
      alt=""
      loading="lazy"
      decoding="async"
      className={`h-full w-full object-cover ${className}`}
    />
  );
}

function AlbumCard({ album }: { album: AlbumSummary }) {
  const when = formatAlbumMonth(album.start, album.end);
  return (
    <Link
      to={`/albums/${encodeURIComponent(album.id)}`}
      className="group flex min-w-0 flex-col gap-sm rounded-xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
    >
      <AlbumCover ids={album.cover_ids} className="transition-opacity group-hover:opacity-90" />
      <div className="min-w-0">
        <p dir="auto" className="truncate text-body-md font-semibold text-on-surface">{album.title}</p>
        <p className="text-label-md text-on-surface-variant">
          {[when, photoCount(album.photo_count)].filter(Boolean).join(' · ')}
        </p>
      </div>
    </Link>
  );
}
