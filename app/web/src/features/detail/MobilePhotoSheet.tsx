import { useId, useRef } from 'react';
import type { PhotoInfo, SearchResult } from '../../api/types';
import { PhotoLabels } from './PhotoLabels';
import { PhotoAlbums } from './PhotoAlbums';
import { formatDate, formatTime, formatWeekday } from './formatTakenAt';

const DRAG_THRESHOLD = 40;

interface MobilePhotoSheetProps {
  photo: SearchResult;
  info: PhotoInfo | null | undefined;
  isLoadingInfo: boolean;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  /**
   * Omitted when there is no previous/next photo. The arrows then stay mounted
   * but aria-disabled (not `disabled`), so a focused arrow keeps focus at the ends.
   */
  onPrev?: () => void;
  onNext?: () => void;
  isLoadingNext?: boolean;
  /** Show Hide/Unhide. UI only; the server rejects non-admins. */
  isAdmin?: boolean;
  onToggleHidden?: (photoId: string, hidden: boolean) => void;
  isTogglingHidden?: boolean;
  /** An "In albums" chip was clicked. */
  onAlbumOpen?: () => void;
}

/**
 * Phone-only details for the photo viewer: a short sheet under the photo
 * (date, actions, two caption lines) that swipes or taps up to show labels
 * and the rest. The desktop sidebar is PhotoSidebar.
 */
export function MobilePhotoSheet({
  photo,
  info,
  isLoadingInfo,
  expanded,
  onExpandedChange,
  onPrev,
  onNext,
  isLoadingNext = false,
  isAdmin = false,
  onToggleHidden,
  isTogglingHidden = false,
  onAlbumOpen,
}: MobilePhotoSheetProps) {
  const touchY0 = useRef(0);
  const touchX0 = useRef(0);
  const startedAtTop = useRef(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<HTMLButtonElement>(null);
  const contentId = useId();

  const isHidden = info?.hidden ?? photo.hidden ?? false;
  const merged = info ?? photo;
  const caption = merged.caption;
  const description = info?.description;
  const takenAt = merged.taken_at;
  const precision = merged.taken_at_precision;
  const locationName = merged.location_name;
  const people = info?.people ?? photo.people ?? [];
  const tags = info?.tags ?? photo.tags ?? [];
  const activities = info?.activities ?? photo.activities ?? [];

  const weekday = formatWeekday(takenAt, precision);
  const time = formatTime(takenAt, precision);
  const subline = [weekday, time].filter(Boolean).join(' · ');

  const onTouchStart = (e: React.TouchEvent) => {
    touchY0.current = e.touches[0].clientY;
    touchX0.current = e.touches[0].clientX;
    // Read before the gesture scrolls the list, so a drag that scrolls back to the top doesn't also close it.
    startedAtTop.current = (scrollRef.current?.scrollTop ?? 0) <= 0;
    // While open, keep drags over the details from switching photos; swipe on the photo instead.
    if (expanded) e.stopPropagation();
  };

  const onTouchEnd = (e: React.TouchEvent) => {
    const dy = e.changedTouches[0].clientY - touchY0.current;
    const dx = e.changedTouches[0].clientX - touchX0.current;
    if (expanded) e.stopPropagation();
    if (Math.abs(dy) < DRAG_THRESHOLD || Math.abs(dy) < Math.abs(dx)) return;
    if (dy < 0 && !expanded) onExpandedChange(true);
    if (dy > 0 && expanded && startedAtTop.current) onExpandedChange(false);
  };

  return (
    <section
      aria-label="Photo details"
      className={`md:hidden relative z-10 -mt-md flex flex-shrink-0 flex-col rounded-t-[20px] bg-surface pb-[env(safe-area-inset-bottom)] ${
        expanded ? 'max-h-[62dvh]' : ''
      }`}
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
    >
      <div className="flex flex-shrink-0 items-center px-sm pt-xs">
        <button
          type="button"
          onClick={onPrev}
          aria-disabled={!onPrev}
          aria-label="Previous photo"
          className="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-[999px] text-on-surface active:bg-surface-container-low aria-disabled:opacity-30"
        >
          <span className="material-symbols-outlined text-[28px]" aria-hidden="true">chevron_left</span>
        </button>
        <button
          ref={handleRef}
          type="button"
          onClick={() => onExpandedChange(!expanded)}
          aria-expanded={expanded}
          aria-controls={contentId}
          aria-label={expanded ? 'Show less' : 'Show all details'}
          className="flex min-h-11 min-w-0 flex-1 items-center justify-center"
        >
          <span className="h-1 w-9 rounded-[2px] bg-outline-variant" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={isLoadingNext ? undefined : onNext}
          aria-disabled={!onNext || isLoadingNext}
          aria-label={isLoadingNext ? 'Loading more photos' : 'Next photo'}
          className={`flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-[999px] text-on-surface active:bg-surface-container-low ${
            isLoadingNext ? 'cursor-wait' : 'aria-disabled:opacity-30'
          }`}
        >
          {isLoadingNext ? (
            <span className="h-6 w-6 animate-spin rounded-[999px] border-2 border-outline-variant border-t-on-surface" aria-hidden="true" />
          ) : (
            <span className="material-symbols-outlined text-[28px]" aria-hidden="true">chevron_right</span>
          )}
        </button>
      </div>

      <div
        ref={scrollRef}
        id={contentId}
        className={`flex flex-col gap-sm px-lg pb-md ${expanded ? 'overflow-y-auto overscroll-contain' : ''}`}
      >
        <div className="flex items-center justify-between gap-md">
          <div className="min-w-0">
            {takenAt && <p className="text-body-lg font-semibold text-on-surface">{formatDate(takenAt, precision)}</p>}
            {subline && <p className="text-body-md text-on-surface-variant">{subline}</p>}
          </div>
          <div className="flex flex-shrink-0 gap-xs">
            <a
              href={`/photo/${photo.id}`}
              download
              aria-label="Download high res"
              title="Download high res"
              className="flex h-11 w-11 items-center justify-center rounded-[999px] bg-primary text-on-primary"
            >
              <span className="material-symbols-outlined text-[20px]" aria-hidden="true">download</span>
            </a>
            {isAdmin && onToggleHidden && (
              <button
                type="button"
                onClick={() => onToggleHidden(photo.id, !isHidden)}
                disabled={isTogglingHidden}
                aria-label={isHidden ? 'Unhide photo' : 'Hide photo'}
                title={isHidden ? 'Show this photo to everyone again' : 'Hide this photo from everyone except admins'}
                className="flex h-11 items-center justify-center gap-xs rounded-[999px] border border-outline-variant px-md text-body-md font-medium text-on-surface disabled:cursor-wait disabled:opacity-50"
              >
                <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
                  {isHidden ? 'visibility' : 'visibility_off'}
                </span>
                {isHidden ? 'Unhide' : 'Hide'}
              </button>
            )}
          </div>
        </div>

        {caption && (
          <p className={`text-body-md text-on-surface ${expanded ? '' : 'line-clamp-2'}`}>{caption}</p>
        )}

        {!expanded && (
          <button
            type="button"
            onClick={() => {
              onExpandedChange(true);
              // This button unmounts on expand; keep focus inside the dialog.
              handleRef.current?.focus();
            }}
            aria-expanded={false}
            aria-controls={contentId}
            aria-label="Show labels and details"
            className="flex items-center justify-center gap-xs self-center py-xs text-label-md text-on-surface-variant"
          >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">expand_less</span>
            Swipe up for labels and details
          </button>
        )}

        {expanded && (
          <div className="flex flex-col gap-md pt-xs">
            {people.length > 0 && (
              <div className="flex flex-wrap gap-xs">
                {people.map(p => (
                  <span
                    key={p.id}
                    className="rounded-full bg-primary-fixed px-sm py-xs text-label-md font-medium text-primary"
                  >
                    {p.name}
                  </span>
                ))}
              </div>
            )}

            {description && <p className="text-body-md text-on-surface-variant">{description}</p>}

            {isLoadingInfo ? (
              <div className="flex flex-wrap gap-xs" aria-hidden="true">
                <div className="h-6 w-16 animate-pulse rounded-full bg-surface-container-high" />
                <div className="h-6 w-20 animate-pulse rounded-full bg-surface-container-high" />
              </div>
            ) : (
              <PhotoLabels
                tags={tags}
                activities={activities}
                subjectType={merged.subject_type}
                primaryFocus={merged.primary_focus}
                settingType={merged.setting_type}
                indoorOutdoor={merged.indoor_outdoor}
                sharpness={merged.sharpness}
                faceClarityScore={merged.face_clarity_score}
                contentType={merged.content_type}
              />
            )}

            <PhotoAlbums albums={info?.albums} onOpen={onAlbumOpen} />

            {locationName && (
              <div className="flex items-center gap-sm text-body-md text-on-surface">
                <span className="material-symbols-outlined text-[20px] text-outline" aria-hidden="true">
                  location_on
                </span>
                {locationName}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
