import { useRef, useEffect, useLayoutEffect, type RefObject } from 'react';
import { MonthYearPicker, type MonthYear } from './MonthYearPicker';

interface DateRangePopoverProps {
  dateFrom: string;
  dateTo: string;
  onApply: (from: string, to: string) => void;
  onClose: () => void;
  /** Element that toggles the popover; clicks on it are not "outside" clicks. */
  anchorRef?: RefObject<HTMLElement | null>;
}

function parseIso(iso: string): MonthYear | null {
  if (!iso) return null;
  const m = /^(\d{4})-(\d{2})/.exec(iso);
  if (!m) return null;
  return { year: Number(m[1]), month: Number(m[2]) - 1 };
}

function fromIso(my: MonthYear | null): string {
  if (!my) return '';
  const mm = String(my.month + 1).padStart(2, '0');
  return `${my.year}-${mm}-01`;
}

function toIsoEnd(my: MonthYear | null): string {
  if (!my) return '';
  const lastDay = new Date(my.year, my.month + 1, 0).getDate();
  const mm = String(my.month + 1).padStart(2, '0');
  const dd = String(lastDay).padStart(2, '0');
  return `${my.year}-${mm}-${dd}`;
}

export function DateRangePopover({
  dateFrom,
  dateTo,
  onApply,
  onClose,
  anchorRef,
}: DateRangePopoverProps) {
  const ref = useRef<HTMLDivElement>(null);

  // Keep the popover on screen. On wide screens it is left-aligned to the chip and
  // can run past the right edge of the content area; nudge it back, but never over
  // the side menu. On phones it is stacked and tall, so scroll it fully into view
  // above the bottom nav.
  useLayoutEffect(() => {
    function fit() {
      const el = ref.current;
      if (!el) return;
      el.style.transform = '';
      const rect = el.getBoundingClientRect();
      const bounds = el.closest('main')?.getBoundingClientRect();
      const minLeft = bounds?.left ?? 0;
      const maxRight = Math.min(bounds?.right ?? Infinity, document.documentElement.clientWidth);
      let dx = 0;
      if (rect.right > maxRight) dx = Math.max(maxRight - rect.right, minLeft - rect.left);
      else if (rect.left < minLeft) dx = minLeft - rect.left;
      if (dx) el.style.transform = `translateX(${dx}px)`;
    }
    fit();
    // Wait a frame so the page has its final height, then scroll just enough to
    // show the bottom (Done) above the scroll margin, keeping the top in view.
    const raf = requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const margin = parseFloat(getComputedStyle(el).scrollMarginBottom) || 0;
      // Use the smallest viewport height: mobile browser bars make innerHeight unreliable.
      const vh = Math.min(window.innerHeight, document.documentElement.clientHeight, window.visualViewport?.height ?? Infinity);
      const overflow = rect.bottom + margin - vh;
      if (overflow > 0) window.scrollBy(0, Math.min(overflow, rect.top));
    });
    window.addEventListener('resize', fit);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', fit);
    };
  }, []);

  useEffect(() => {
    function handler(e: MouseEvent) {
      const target = e.target as Node;
      if (anchorRef?.current?.contains(target)) return;
      if (ref.current && !ref.current.contains(target)) onClose();
    }
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [onClose, anchorRef]);

  useEffect(() => {
    function handler(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [onClose]);

  const fromValue = parseIso(dateFrom);
  const toValue = parseIso(dateTo);

  function handleFromChange(v: MonthYear | null) {
    onApply(fromIso(v), dateTo);
  }

  function handleToChange(v: MonthYear | null) {
    onApply(dateFrom, toIsoEnd(v));
  }

  function handleClearAll() {
    onApply('', '');
  }

  return (
    <div
      ref={ref}
      className="absolute left-0 right-0 md:right-auto z-50 scroll-mb-[76px] mt-xs bg-surface border border-outline-variant rounded-xl shadow-lg p-md flex flex-col gap-md"
      role="dialog"
      aria-label="Date range picker"
    >
      <div className="flex flex-col lg:flex-row gap-lg">
        <MonthYearPicker label="From" value={fromValue} onChange={handleFromChange} max={toValue} data-testid="from-picker" />
        <MonthYearPicker label="To" value={toValue} onChange={handleToChange} min={fromValue} data-testid="to-picker" />
      </div>
      <div className="flex justify-between items-center border-t border-outline-variant pt-sm">
        <button
          type="button"
          onClick={handleClearAll}
          className="px-md py-xs rounded-xl text-label-md text-on-surface-variant hover:bg-surface-container-high transition-colors"
        >
          Clear all
        </button>
        <button
          type="button"
          onClick={onClose}
          className="px-md py-xs rounded-xl bg-primary text-on-primary text-label-md hover:opacity-90 transition-opacity"
        >
          Done
        </button>
      </div>
    </div>
  );
}
