import { useEffect, useRef, type FocusEvent } from 'react';

interface TopBarProps {
  query: string;
  onQueryChange: (v: string) => void;
  onSearch: () => void;
  /** Escape or the native clear button emptied the box. */
  onClear: () => void;
  isPending: boolean;
}

export function TopBar({ query, onQueryChange, onSearch, onClear, isPending }: TopBarProps) {
  const showArrow = query.trim().length > 0;
  const inputRef = useRef<HTMLInputElement>(null);
  const onClearRef = useRef(onClear);
  onClearRef.current = onClear;

  // The native clear button fires `search` (not in React's event list) with an
  // empty value. Enter fires it too, with text; that is handled by onKeyDown.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const handler = () => { if (el.value === '') onClearRef.current(); };
    el.addEventListener('search', handler);
    return () => el.removeEventListener('search', handler);
  }, []);

  // Commit on blur only when focus leaves for nothing focusable in the page.
  // Moving to a button (a filter, a suggestion, a photo) must not re-render the
  // page under the click: filters commit the box text themselves, and a
  // suggestion replaces it. Switching tab or window keeps the edit pending.
  function handleBlur(e: FocusEvent<HTMLInputElement>) {
    if (e.relatedTarget || !document.hasFocus()) return;
    onSearch();
  }

  return (
    <header className="flex justify-between items-center px-margin-mobile md:px-margin-desktop py-md w-full sticky top-0 bg-surface z-40 border-b border-outline-variant">
      <div className="flex items-center gap-lg flex-1">
        <form
          className="relative w-full max-w-xl"
          role="search"
          onSubmit={e => {
            e.preventDefault();
            onSearch();
          }}
        >
          <span className="material-symbols-outlined absolute left-md top-1/2 -translate-y-1/2 text-on-surface-variant pointer-events-none">
            search
          </span>
          <input
            type="search"
            value={query}
            onChange={e => onQueryChange(e.target.value)}
            ref={inputRef}
            onKeyDown={e => {
              if (e.key === 'Enter') onSearch();
              else if (e.key === 'Escape') onClear();
            }}
            onBlur={handleBlur}
            placeholder="Search your archive"
            aria-label="Search photos"
            className="w-full bg-surface-container-low border border-outline-variant focus:border-primary focus:ring-1 focus:ring-primary rounded-xl py-sm pl-[48px] pr-[40px] text-body-md transition-all outline-none"
          />
          {showArrow && (
            <button
              type="submit"
              aria-label="Submit search"
              className={`absolute right-sm top-1/2 -translate-y-1/2 w-7 h-7 flex items-center justify-center rounded-full transition-all ${
                isPending
                  ? 'text-primary hover:bg-primary/10'
                  : 'text-on-surface-variant opacity-40 hover:opacity-60'
              }`}
            >
              <span className="material-symbols-outlined text-[20px]">arrow_forward</span>
            </button>
          )}
        </form>
      </div>
      <div className="flex items-center gap-md ml-lg">
        <button
          className="w-10 h-10 flex items-center justify-center text-on-surface-variant hover:bg-surface-container-low transition-colors rounded-full"
          aria-label="Notifications"
        >
          <span className="material-symbols-outlined">notifications</span>
        </button>
      </div>
    </header>
  );
}
