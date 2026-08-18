from __future__ import annotations

import argparse
import sys
import threading
import webbrowser

from petquar import __version__
from petquar.reader import UnsupportedSourceError, resolve_source
from petquar.server import serve


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="petquar",
        description="Visualize Apache Parquet file internals from metadata only.",
    )
    parser.add_argument("source", help="path or URL to a Parquet file (local files only, for now)")
    parser.add_argument("--host", default="127.0.0.1", help="server bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8000, help="server bind port (default: 8000)")
    parser.add_argument("--no-browser", action="store_true", help="don't auto-open a browser tab")
    parser.add_argument("--version", action="version", version=f"petquar {__version__}")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    try:
        source = resolve_source(args.source)
    except UnsupportedSourceError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    except FileNotFoundError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1

    url = f"http://{args.host}:{args.port}/"
    if not args.no_browser:
        threading.Timer(0.75, lambda: webbrowser.open(url)).start()

    print(f"petquar: serving {source.display_name} at {url}")
    serve(source, host=args.host, port=args.port)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
