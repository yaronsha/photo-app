# Register the HEIF opener once for every indexer step (scan, thumb, caption),
# since each can run on its own via `photos-index --step <name>`. Guarded like
# app/api/main.py: without pillow-heif, JPEG/PNG still work and HEIC is skipped.
try:
    import pillow_heif

    pillow_heif.register_heif_opener()
except ImportError:
    pass
