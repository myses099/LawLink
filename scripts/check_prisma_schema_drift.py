#!/usr/bin/env python3
"""Reject Prisma schema drift while allowing known unmodelled pg_trgm indexes."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
from pathlib import Path


ALLOWED_UNMODELLED_INDEX_DROPS = (
    "EnterpriseArchive_normalizedName_trgm",
    "EnterpriseArchive_legalRepresentative_trgm",
    "EnterpriseFormerName_normalizedName_trgm",
)

CONCURRENT_INDEX_DIR = Path("prisma/concurrent-indexes")
ALLOWED_CONCURRENT_INDEX_CREATES = (
    "ClientActivity_createdById_outcome_visitAt_idx",
    "Notification_refType_refId_createdAt_idx",
    "ClientFollowUp_status_dueAt_idx",
    "SalesLead_poolStatus_closedAt_ownerId_idx",
)


def concurrent_index_names() -> tuple[str, ...]:
    paths = sorted(CONCURRENT_INDEX_DIR.glob("*.sql"))
    if not paths:
        raise ValueError(f"{CONCURRENT_INDEX_DIR} contains no SQL files")
    names: list[str] = []
    pattern = re.compile(
        r'CREATE\s+INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+"([^"]+)"',
        re.IGNORECASE,
    )
    for path in paths:
        names.extend(pattern.findall(path.read_text(encoding="utf8")))
    if sorted(names) != sorted(ALLOWED_CONCURRENT_INDEX_CREATES):
        raise ValueError(
            "concurrent-indexes must contain exactly the allowed indexes: "
            f"{sorted(names)}"
        )
    return tuple(names)


def remove_concurrent_index_creates(script: str) -> str:
    remaining = script
    for index_name in concurrent_index_names():
        pattern = re.compile(
            rf"--\s*CreateIndex\s*\n"
            rf"CREATE\s+INDEX\s+"
            rf'(?:(?:"?public"?)\s*\.\s*)?"?{re.escape(index_name)}"?\s+'
            rf"ON\s+.*?;\s*\n?",
            re.IGNORECASE | re.DOTALL,
        )
        matches = pattern.findall(remaining)
        if len(matches) != 1:
            raise ValueError(
                f"expected exactly one CreateIndex for {index_name}, "
                f"found {len(matches)}"
            )
        remaining = pattern.sub("", remaining, count=1)
    return remaining


def main() -> int:
    shadow_url = os.environ.get("SHADOW_DATABASE_URL", "").strip()
    if not shadow_url:
        print("SHADOW_DATABASE_URL is required", file=sys.stderr)
        return 1

    npx = shutil.which("npx.cmd") or shutil.which("npx")
    if not npx:
        print("npx was not found on PATH", file=sys.stderr)
        return 1

    command = [
        npx,
        "prisma",
        "migrate",
        "diff",
        "--from-migrations",
        "prisma/migrations",
        "--to-schema-datamodel",
        "prisma/schema.prisma",
        "--shadow-database-url",
        shadow_url,
        "--script",
    ]
    result = subprocess.run(command, text=True, capture_output=True, check=False)
    if result.returncode != 0:
        print(result.stdout, end="", file=sys.stderr)
        print(result.stderr, end="", file=sys.stderr)
        return result.returncode

    remaining = result.stdout
    for index_name in ALLOWED_UNMODELLED_INDEX_DROPS:
        pattern = re.compile(
            rf'--\s*DropIndex\s*\n'
            rf'DROP\s+INDEX(?:\s+IF\s+EXISTS)?\s+'
            rf'(?:(?:"?public"?)\s*\.\s*)?"?{re.escape(index_name)}"?\s*;\s*\n?',
            re.IGNORECASE,
        )
        remaining = pattern.sub("", remaining)

    try:
        remaining = remove_concurrent_index_creates(remaining)
    except ValueError as error:
        print(f"Concurrent index drift check failed: {error}", file=sys.stderr)
        return 1

    remaining = "\n".join(
        line.rstrip() for line in remaining.splitlines()
    ).strip()
    if remaining:
        print(
            "Unexpected Prisma schema drift remains after allowing known "
            "pg_trgm indexes:\n",
            file=sys.stderr,
        )
        print(remaining, file=sys.stderr)
        return 1

    print("No unexpected Prisma schema drift.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
