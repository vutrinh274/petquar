"""Local web server that serves the parsed metadata and the visualization UI.

Runs as a real (if small) web app rather than a static HTML dump so later
work -- e.g. a predicate-pushdown playground that highlights which row
groups / pages a filter would prune -- can be added as more API routes
without changing the delivery model.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import uvicorn
from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from petquar.metadata import load_metadata, load_page_header, walk_pages
from petquar.reader import Source

STATIC_DIR = Path(__file__).parent / "static"


class NoCacheStaticFiles(StaticFiles):
    """StaticFiles that always revalidates.

    Plain StaticFiles sends no Cache-Control header, so browsers fall back to
    heuristic caching and can silently serve a stale JS/CSS file after a
    normal reload -- confusing during active frontend work on this local dev
    server, where every file on disk can change between requests.
    """

    async def get_response(self, path: str, scope):
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-store"
        return response


def create_app(source: Source) -> FastAPI:
    app = FastAPI(title="petquar")
    metadata_cache: dict[str, Any] = {}

    @app.get("/api/metadata")
    def get_metadata() -> dict[str, Any]:
        if "value" not in metadata_cache:
            metadata_cache["value"] = load_metadata(source.local_path)
        return metadata_cache["value"]

    @app.get("/api/page-header")
    def get_page_header(offset: int) -> dict[str, Any]:
        return load_page_header(source.local_path, offset)

    @app.get("/api/walk-pages")
    def get_walked_pages(start_offset: int, total_compressed_size: int) -> dict[str, Any]:
        return walk_pages(source.local_path, start_offset, total_compressed_size)

    @app.get("/api/pushdown")
    def simulate_pushdown() -> dict[str, Any]:
        # Placeholder for the query-pushdown playground: given a predicate,
        # return which row groups / column chunks would survive stats-based
        # pruning. Not implemented yet.
        return {"implemented": False}

    app.mount("/static", NoCacheStaticFiles(directory=STATIC_DIR), name="static")

    @app.get("/")
    def index() -> FileResponse:
        return FileResponse(STATIC_DIR / "index.html", headers={"Cache-Control": "no-store"})

    return app


def serve(source: Source, host: str = "127.0.0.1", port: int = 8000) -> None:
    app = create_app(source)
    uvicorn.run(app, host=host, port=port, log_level="warning")
