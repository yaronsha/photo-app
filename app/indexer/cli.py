import argparse
import sys
from pathlib import Path


def _thumb_kwargs(args) -> dict:
    return {} if args.workers is None else {"workers": args.workers}


def main():
    parser = argparse.ArgumentParser(description="Family Photos indexer")
    parser.add_argument(
        "--step",
        choices=["merge", "albums", "sidecars", "scan", "google_metadata", "location", "pre_caption", "caption", "embed", "thumb", "all"],
        required=True,
        help="Pipeline step to run",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="Max photos to process (caption defaults to 50 if unset)",
    )
    parser.add_argument(
        "--reindex",
        action="store_true",
        help="Re-process already-indexed photos",
    )
    parser.add_argument(
        "--folders",
        nargs="+",
        type=Path,
        default=None,
        help="Takeout folders (or Takeout .zip/.tgz files for --step albums / sidecars); required for --step merge, albums and sidecars",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Preview merge/albums/sidecars/google_metadata without writing anything",
    )
    parser.add_argument(
        "--workers",
        type=int,
        default=None,
        help="Parallel thumbnail workers for --step thumb / merge / all (default 4)",
    )
    parser.add_argument(
        "--ids-file",
        type=Path,
        default=None,
        help="--step caption: only caption the photo ids listed in this file (one per line)",
    )
    parser.add_argument(
        "--report",
        type=Path,
        default=None,
        help="--step google_metadata: write a CSV of every date it changes (or would change)",
    )
    args = parser.parse_args()

    if args.step == "merge":
        if not args.folders:
            parser.error("--step merge requires --folders")
        from .merge import run_merge
        from .scan import run_scan
        result = run_merge(args.folders, dry_run=args.dry_run)
        if not args.dry_run:
            run_scan(reindex=args.reindex, prehashed=result["items"])
            # Make the new photos' thumbnails now, so the first person to
            # open them doesn't wait for on-demand generation.
            from .thumb import run_thumb
            run_thumb(photo_ids=[pid for pid, _ in result["items"]], **_thumb_kwargs(args))

    elif args.step == "albums":
        if not args.folders:
            parser.error("--step albums requires --folders")
        from .albums import run_albums
        run_albums(args.folders, dry_run=args.dry_run, reindex=args.reindex)

    elif args.step == "sidecars":
        if not args.folders:
            parser.error("--step sidecars requires --folders")
        from .sidecars import run_sidecars
        run_sidecars(args.folders, dry_run=args.dry_run)

    elif args.step == "scan":
        from .scan import run_scan
        run_scan(reindex=args.reindex)

    elif args.step == "google_metadata":
        from .google_metadata import run_google_metadata
        run_google_metadata(reindex=args.reindex, dry_run=args.dry_run, report=args.report)

    elif args.step == "location":
        from .location import run_location
        run_location(reindex=args.reindex)

    elif args.step == "pre_caption":
        from .scan import run_scan
        from .google_metadata import run_google_metadata
        from .location import run_location
        run_scan(reindex=args.reindex)
        run_google_metadata(reindex=args.reindex)
        run_location(reindex=args.reindex)

    elif args.step == "caption":
        from .caption import run_caption
        ids = None
        limit = args.limit or 50
        if args.ids_file:
            ids = list(dict.fromkeys(
                ln.strip() for ln in args.ids_file.read_text().splitlines() if ln.strip()
            ))
            # A test set is captioned whole unless --limit says otherwise.
            limit = args.limit or len(ids)
            print(f"caption: {len(ids)} ids listed in {args.ids_file}, limit {limit}")
            if limit < len(ids):
                print(f"  note: --limit {limit} is smaller than the list; the rest wait for the next run")
        run_caption(limit=limit, reindex=args.reindex, photo_ids=ids)

    elif args.step == "embed":
        from .embed import run_embed
        run_embed(reindex=args.reindex, limit=args.limit)

    elif args.step == "thumb":
        from .thumb import run_thumb
        run_thumb(reindex=args.reindex, limit=args.limit, **_thumb_kwargs(args))

    elif args.step == "all":
        from .scan import run_scan
        from .google_metadata import run_google_metadata
        from .location import run_location
        from .caption import run_caption
        from .embed import run_embed
        run_scan(reindex=args.reindex)
        run_google_metadata(reindex=args.reindex)
        run_location(reindex=args.reindex)
        run_caption(limit=args.limit, reindex=args.reindex)
        run_embed(reindex=args.reindex)
        from .thumb import run_thumb
        run_thumb(reindex=args.reindex, **_thumb_kwargs(args))


if __name__ == "__main__":
    main()
