"""Resolve a user-supplied source (local path or URL) to a local file path.

v1 only supports local files. The `Source` abstraction exists so that
S3-compatible remotes can be plugged in later (e.g. via fsspec) without
touching the CLI, server, or metadata extraction code.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlparse


class UnsupportedSourceError(NotImplementedError):
    pass


@dataclass(frozen=True)
class Source:
    """A resolved, locally-readable Parquet file."""

    display_name: str
    local_path: Path


def resolve_source(location: str) -> Source:
    """Resolve `location` (a local path or URL) to a local file.

    Remote schemes (s3://, s3-compatible endpoints, etc.) are intentionally
    stubbed for now -- see resolve_remote_source below.
    """
    parsed = urlparse(location)

    if parsed.scheme in ("", "file"):
        path = Path(parsed.path if parsed.scheme == "file" else location).expanduser().resolve()
        if not path.is_file():
            raise FileNotFoundError(f"no such file: {path}")
        return Source(display_name=str(path), local_path=path)

    if parsed.scheme in ("s3", "s3a", "s3n"):
        return resolve_remote_source(location, parsed)

    raise UnsupportedSourceError(
        f"unsupported source scheme '{parsed.scheme}://' -- only local files are supported for now"
    )


def resolve_remote_source(location: str, parsed) -> Source:  # noqa: ARG001
    """Stub for S3-compatible remote sources.

    Planned implementation: use fsspec/s3fs (the `petquar[s3]` extra) to
    stream the footer bytes directly (Parquet footers are read via a ranged
    GET, so this never needs to download the whole object), falling back to
    a temp-file download only if a ranged read isn't supported.
    """
    raise UnsupportedSourceError(
        "S3-compatible remote sources are not implemented yet; "
        "install petquar[s3] and pass a local file for now"
    )
