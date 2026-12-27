"""P26-G4 Safe SQLite Online Backup, Integrity Verification & Restoration Utility.

Uses Python's built-in sqlite3 online backup API (`Connection.backup`), which safely
copies live WAL-mode databases without corrupting active transactions or requiring file locks.
Writes a SHA-256 verification manifest alongside each backup and NEVER overwrites an existing
target database during restore unless `--force-overwrite` is explicitly passed (and still
creates an automatic pre-restore safety snapshot first).
"""
import argparse
import hashlib
import json
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_sqlite_integrity(db_path: Path) -> dict:
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        integrity = [row[0] for row in conn.execute("PRAGMA integrity_check;").fetchall()]
        if integrity != ["ok"]:
            raise RuntimeError(f"SQLite integrity_check failed: {integrity}")
        fk_violations = conn.execute("PRAGMA foreign_key_check;").fetchall()
        if fk_violations:
            raise RuntimeError(f"SQLite foreign_key_check failed ({len(fk_violations)} violation(s))")
        tables = [
            row[0]
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;"
            ).fetchall()
        ]
        counts = {}
        for t in tables:
            counts[t] = conn.execute(f'SELECT COUNT(*) FROM "{t}";').fetchone()[0]
        return {"integrity": "ok", "foreignKeyViolations": 0, "tableCounts": counts}
    finally:
        conn.close()


def backup_database(source: Path, destination: Path) -> dict:
    source = source.resolve()
    destination = destination.resolve()
    if not source.is_file():
        raise FileNotFoundError(f"Source database does not exist: {source}")
    if source == destination:
        raise ValueError("Destination path must differ from source database path.")

    destination.parent.mkdir(parents=True, exist_ok=True)
    tmp_dest = destination.with_suffix(destination.suffix + ".tmp")
    if tmp_dest.exists():
        tmp_dest.unlink()

    src_conn = sqlite3.connect(str(source), timeout=10.0)
    dst_conn = sqlite3.connect(str(tmp_dest))
    try:
        src_conn.backup(dst_conn)
        dst_conn.commit()
    finally:
        dst_conn.close()
        src_conn.close()

    checks = verify_sqlite_integrity(tmp_dest)
    tmp_dest.replace(destination)

    manifest = {
        "createdAtUtc": datetime.now(timezone.utc).isoformat(),
        "backupFile": destination.name,
        "sizeBytes": destination.stat().st_size,
        "sha256": sha256_file(destination),
        "integrity": checks["integrity"],
        "foreignKeyViolations": checks["foreignKeyViolations"],
        "tableCounts": checks["tableCounts"],
    }
    manifest_path = destination.with_suffix(destination.suffix + ".manifest.json")
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")
    return manifest


def restore_database(backup: Path, target: Path, force_overwrite: bool = False) -> dict:
    backup = backup.resolve()
    target = target.resolve()
    if not backup.is_file():
        raise FileNotFoundError(f"Backup file does not exist: {backup}")
    if backup == target:
        raise ValueError("Target path must differ from backup path.")

    manifest_path = backup.with_suffix(backup.suffix + ".manifest.json")
    if manifest_path.is_file():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        actual_sha = sha256_file(backup)
        if manifest.get("sha256") and actual_sha != manifest["sha256"]:
            raise RuntimeError(f"Backup SHA-256 mismatch! expected={manifest['sha256']} actual={actual_sha}")

    checks = verify_sqlite_integrity(backup)

    safety_snapshot = None
    if target.exists():
        if not force_overwrite:
            raise FileExistsError(
                f"Target database already exists ({target}). Pass --force-overwrite to replace it (a pre-restore snapshot will be saved automatically)."
            )
        ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        safety_snapshot = target.with_suffix(f".pre-restore-{ts}.db")
        backup_database(target, safety_snapshot)

    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_target = target.with_suffix(target.suffix + ".restore.tmp")
    if tmp_target.exists():
        tmp_target.unlink()

    src_conn = sqlite3.connect(str(backup))
    dst_conn = sqlite3.connect(str(tmp_target))
    try:
        src_conn.backup(dst_conn)
        dst_conn.commit()
    finally:
        dst_conn.close()
        src_conn.close()

    # Remove stale WAL/SHM sidecars if replacing an existing DB so restored state is clean.
    for sidecar in (Path(str(target) + "-wal"), Path(str(target) + "-shm")):
        if sidecar.exists():
            sidecar.unlink()

    tmp_target.replace(target)
    post_checks = verify_sqlite_integrity(target)
    return {
        "restoredTo": str(target),
        "preRestoreSnapshot": str(safety_snapshot) if safety_snapshot else None,
        "tableCounts": post_checks["tableCounts"],
        "integrity": post_checks["integrity"],
        "verified": checks["integrity"] == "ok" and post_checks["integrity"] == "ok",
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Safe SQLite online backup, verification & restore for MediCareAI/Yaraani.")
    sub = parser.add_subparsers(dest="command", required=True)

    p_bak = sub.add_parser("backup", help="Create an online verified backup with SHA-256 manifest.")
    p_bak.add_argument("--source", required=True, type=Path)
    p_bak.add_argument("--dest", required=True, type=Path)

    p_ver = sub.add_parser("verify", help="Verify SQLite integrity and optional SHA-256 manifest.")
    p_ver.add_argument("--db", required=True, type=Path)

    p_res = sub.add_parser("restore", help="Restore a verified backup to a target database path.")
    p_res.add_argument("--backup", required=True, type=Path)
    p_res.add_argument("--target", required=True, type=Path)
    p_res.add_argument("--force-overwrite", action="store_true")

    args = parser.parse_args()
    if args.command == "backup":
        res = backup_database(args.source, args.dest)
    elif args.command == "verify":
        res = verify_sqlite_integrity(args.db)
        manifest_path = args.db.with_suffix(args.db.suffix + ".manifest.json")
        if manifest_path.is_file():
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            actual_sha = sha256_file(args.db)
            if manifest.get("sha256") != actual_sha:
                raise RuntimeError("SHA-256 manifest verification failed!")
            res["sha256Verified"] = True
    else:
        res = restore_database(args.backup, args.target, force_overwrite=args.force_overwrite)

    print(json.dumps(res, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
