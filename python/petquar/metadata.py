"""Python-facing wrapper around the Rust `_native` extension."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from petquar import _native


def load_metadata(path: Path) -> dict[str, Any]:
    """Read Parquet footer metadata for a local file and return it as a dict."""
    raw = _native.read_metadata(str(path))
    return json.loads(raw)


def load_page_header(path: Path, offset: int) -> dict[str, Any]:
    """Read and parse a single page's header at a byte offset from the file body.

    Unlike load_metadata, this seeks past the footer into the file -- but only
    reads the small Thrift-encoded header prefix, never the page's (possibly
    compressed) data.
    """
    raw = _native.read_page_header(str(path), offset)
    return json.loads(raw)
