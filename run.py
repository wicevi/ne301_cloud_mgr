#!/usr/bin/env python3
"""Start NE301 cloud manager (Windows / Linux)."""

from __future__ import annotations

import os
import sys

# Allow `python run.py` from this directory
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import uvicorn

from app.config import settings


def main() -> None:
    settings.ensure_dirs()
    uvicorn.run(
        "app.main:app",
        host=settings.host,
        port=settings.port,
        reload=False,
        log_level="info",
    )


if __name__ == "__main__":
    main()
