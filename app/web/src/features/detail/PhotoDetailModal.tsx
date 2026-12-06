import { useState, useEffect, useCallback } from 'react';
import type { SearchResult } from '../../api/types';
import { usePhotoInfo } from '../../api/queries';
import { useKeyboardNav } from '../../hooks/useKeyboardNav';
import { useSwipe } from '../../hooks/useSwipe';
import { PhotoSidebar } from './PhotoSidebar';
import { MobilePhotoSheet } from './MobilePhotoSheet';

interface PhotoDetailModalProps {
  photo: SearchResult;
  index: number;
  total: number;
  onClose: () => void;
  onPrev: () => void;
  onNext: () => void;
  hasPrev: boolean;
  hasNext: boolean;
  isLoadingNext?: boolean;
  isAdmin?: boolean;
  onToggleHidden?: (photoId: string, hidden: boolean) => void;
  isTogglingHidden?: boolean;
}

export function PhotoDetailModal({
  photo,
  index,
  total,
  onClose,
  onPrev,
  onNext,
  hasPrev,
  hasNext,
  isLoadingNext = false,
  isAdmin = false,
  onToggleHidden,
  isTogglingHidden = false,
}: PhotoDetailModalProps) {
  const [imgLoaded, setImgLoaded] = useState(false);
  // Phone details sheet; stays open across photos so details can be browsed.
  const [sheetExpanded, setSheetExpanded] = useState(false);

  const { data: info, isLoading: isLoadingInfo } = usePhotoInfo(photo.id);

  // Reset image state when photo changes
  useEffect(() => {
    setImgLoaded(false);
  }, [photo.id]);

  // Lock body scroll
  useEffect(() => {
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = '';
    };
  }, []);

  const handlePrev = useCallback(() => {
    if (hasPrev) onPrev();
  }, [hasPrev, onPrev]);

  const handleNext = useCallback(() => {
    if (hasNext) onNext();
  }, [hasNext, onNext]);

  const collapseSheet = useCallback(() => setSheetExpanded(false), []);

  useKeyboardNav({
    enabled: true,
    onPrev: handlePrev,
    onNext: handleNext,
    // On phones, Esc first closes the expanded details sheet.
    onClose: sheetExpanded ? collapseSheet : onClose,
  });

  const { onTouchStart, onTouchEnd } = useSwipe(handleNext, handlePrev);

  return (
    <div
      className="fixed inset-0 z-[100] flex flex-col bg-black"
      role="dialog"
      aria-modal="true"
      aria-label="Photo viewer"
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
    >
      {/* Top nav bar */}
      <nav className="hidden md:flex bg-surface border-b border-outline-variant justify-between items-center px-margin-desktop py-md flex-shrink-0">
        <div className="flex items-center gap-xl">
          <span className="text-headline-md font-bold text-primary">Gallery Pro</span>
        </div>
        <div className="flex items-center gap-md">
          {total > 1 && (
            <span className="text-label-md text-on-surface-variant" aria-live="polite">
              {index + 1} of {total}
            </span>
          )}
          <button
            onClick={onClose}
            className="p-sm hover:bg-surface-container-low transition-colors rounded-full flex items-center justify-center"
            aria-label="Close photo viewer"
          >
            <span className="material-symbols-outlined text-on-surface-variant">close</span>
          </button>
        </div>
      </nav>

      {/* Main area */}
      <main className="flex flex-col md:flex-row flex-1 overflow-hidden">
        {/* Photo viewer */}
        <div
          className="relative flex-1 min-h-0 bg-black flex items-center justify-center group overflow-hidden"
          onClick={e => {
            // On phones, tapping the photo closes the expanded details sheet.
            if (sheetExpanded && !(e.target as HTMLElement).closest('button')) setSheetExpanded(false);
          }}
        >
          {/* Phone top bar (the desktop nav above is hidden on small screens) */}
          <div className="md:hidden absolute top-0 inset-x-0 z-20 flex items-center justify-between px-xs pt-[env(safe-area-inset-top)] h-[calc(3.5rem+env(safe-area-inset-top))] bg-black/40">
            <button
              onClick={onClose}
              className="w-11 h-11 flex items-center justify-center text-white"
              aria-label="Close photo viewer"
            >
              <span className="material-symbols-outlined" aria-hidden="true">close</span>
            </button>
            {total > 1 && (
              <span className="text-body-md font-medium text-white/90" aria-live="polite">
                {index + 1} of {total}
              </span>
            )}
            <span className="w-11" aria-hidden="true" />
          </div>

          {/* Prev/next over the photo on desktop; phones get them in the details sheet */}
          {hasPrev && (
            <button
              onClick={handlePrev}
              className="hidden md:block absolute left-md z-10 p-md rounded-full bg-black/20 hover:bg-black/50 text-white transition-all backdrop-blur-md"
              aria-label="Previous photo"
            >
              <span className="material-symbols-outlined text-[32px]">chevron_left</span>
            </button>
          )}

          {/* Spinner */}
          {!imgLoaded && (
            <div className="absolute inset-0 flex items-center justify-center" aria-hidden="true">
              <div className="w-10 h-10 border-2 border-white/30 border-t-white rounded-full animate-spin" />
            </div>
          )}

          {/* Full-res image */}
          <img
            key={photo.id}
            src={`/photo/${photo.id}`}
            alt={photo.caption ?? ''}
            className={`absolute inset-0 w-full h-full object-contain transition-opacity duration-300 ${
              imgLoaded ? 'opacity-100' : 'opacity-0'
            }`}
            onLoad={() => setImgLoaded(true)}
            onError={() => setImgLoaded(true)}
          />

          {/* Next button */}
          {hasNext && (
            <button
              onClick={isLoadingNext ? undefined : handleNext}
              disabled={isLoadingNext}
              className={`hidden md:block absolute right-md z-10 p-md rounded-full text-white transition-all backdrop-blur-md ${
                isLoadingNext ? 'bg-black/10 cursor-wait' : 'bg-black/20 hover:bg-black/50'
              }`}
              aria-label={isLoadingNext ? 'Loading more photos' : 'Next photo'}
            >
              {isLoadingNext ? (
                <div className="w-8 h-8 border-2 border-white/30 border-t-white rounded-full animate-spin" />
              ) : (
                <span className="material-symbols-outlined text-[32px]">chevron_right</span>
              )}
            </button>
          )}
        </div>

        {/* Sidebar */}
        <PhotoSidebar
          photo={photo}
          info={info}
          isLoadingInfo={isLoadingInfo}
          isAdmin={isAdmin}
          onToggleHidden={onToggleHidden}
          isTogglingHidden={isTogglingHidden}
          onAlbumOpen={onClose}
        />
        <MobilePhotoSheet
          photo={photo}
          info={info}
          isLoadingInfo={isLoadingInfo}
          expanded={sheetExpanded}
          onExpandedChange={setSheetExpanded}
          onPrev={hasPrev ? handlePrev : undefined}
          onNext={hasNext ? handleNext : undefined}
          isLoadingNext={isLoadingNext}
          isAdmin={isAdmin}
          onToggleHidden={onToggleHidden}
          isTogglingHidden={isTogglingHidden}
          onAlbumOpen={onClose}
        />
      </main>
    </div>
  );
}
