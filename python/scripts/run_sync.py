"""Run the full HealthVault ingestion and Markdown generation pipeline."""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from apply_ai_extractions import apply_ai_extractions
from build_markdown import build_markdown
from ingest_apple_health import ingest_apple_health
from ingest_dropbox import ingest_dropbox
from ingest_quest import ingest_quest
from init_db import init_db
from normalize_labs import normalize_labs


def main() -> None:
    db_path = init_db()
    print(f"[1/7] Database ready: {db_path}")

    dbx = ingest_dropbox()
    print(f"[2/7] Dropbox ingestion: {dbx}")

    ah = ingest_apple_health()
    print(f"[3/7] Apple Health ingestion: {ah}")

    quest = ingest_quest()
    print(f"[4/7] Quest inbox ingestion: {quest}")

    ai_ext = apply_ai_extractions()
    print(f"[5/7] AI extractions applied: {ai_ext}")

    norm = normalize_labs()
    print(f"[6/7] Labs normalized & deduplicated: {norm}")

    md = build_markdown()
    print(f"[7/7] Markdown build: {md}")


if __name__ == "__main__":
    main()
