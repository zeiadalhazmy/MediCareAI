"""P26-G4 / P26-R01 Safe SQLite Online Backup, Integrity Verification & Offline Restoration Utility.

- Backups remain online and WAL-safe using SQLite's official `Connection.backup()` API,
  refusing accidental overwrites unless `--overwrite` is explicitly passed.
- Restoration strictly enforces an offline maintenance boundary:
  1. Verifies backup SHA-256 manifest, `PRAGMA integrity_check`, and `PRAGMA foreign_key_check`.
  2. When replacing an existing target database, acquires an exclusive SQLite lock
     (`PRAGMA busy_timeout = 0`, `PRAGMA locking_mode = EXCLUSIVE`, `BEGIN EXCLUSIVE`,
     `PRAGMA wal_checkpoint(TRUNCATE)` with `busy == 0`, and `PRAGMA journal_mode = DELETE`).
  3. Refuses unsafe restoration immediately if ANY active SQLite connection or WAL/SHM lock
     exists — NEVER manually unlinking active WAL/SHM sidecar files or replacing an open inode.
  4. Saves a collision-proof pre-restore safety snapshot (microsecond UTC + random hex suffix).
  5. Restores in-place via `Connection.backup()` while holding the exclusive lock, then
     verifies post-restore integrity, foreign keys, and restored table row counts.
"""
import argparse
import hashlib
import json
import os
import secrets
import sqlite3
from datetime import datetime, timezone
from pathlib import Path


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def inspect_connection_integrity(conn: sqlite3.Connection) -> dict:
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


def verify_sqlite_integrity(db_path: Path) -> dict:
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        return inspect_connection_integrity(conn)
    finally:
        conn.close()


def _unique_temp_path(base: Path, tag: str) -> Path:
    rand = secrets.token_hex(6)
    return base.with_name(f"{base.name}.{tag}.{os.getpid()}.{rand}.tmp")


def _unique_safety_snapshot_path(target: Path) -> Path:
    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S_%fZ")
    rand = secrets.token_hex(4)
    return target.with_name(f"{target.stem}.pre-restore-{ts}-{rand}{target.suffix}")


def backup_database(source: Path, destination: Path, overwrite: bool = False) -> dict:
    source = source.resolve()
    destination = destination.resolve()
    if not source.is_file():
        raise FileNotFoundError(f"Source database does not exist: {source}")
    if source == destination:
        raise ValueError("Destination path must differ from source database path.")
    if destination.exists() and not overwrite:
        raise FileExistsError(
            f"Backup destination already exists ({destination}). Choose a new filename or pass --overwrite."
        )

    destination.parent.mkdir(parents=True, exist_ok=True)
    tmp_dest = _unique_temp_path(destination, "backup")
    try:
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
    except Exception:
        if tmp_dest.exists():
            try:
                tmp_dest.unlink()
            except OSError:
                pass
        raise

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


def _acquire_offline_exclusive_connection(target: Path) -> tuple[sqlite3.Connection, str]:
    """Establishes exclusive offline ownership of an existing SQLite database.

    Raises RuntimeError immediately if ANY other connection holds a WAL/SHM lock or transaction.
    NEVER manually unlinks WAL/SHM sidecar files; SQLite removes them cleanly only when
    exclusive ownership is proven and journal_mode transitions to DELETE.
    """
    conn = sqlite3.connect(str(target), timeout=0.0, isolation_level=None)
    try:
        conn.execute("PRAGMA busy_timeout = 0;")
        prev_journal = str(conn.execute("PRAGMA journal_mode;").fetchone()[0]).lower()
        conn.execute("PRAGMA locking_mode = EXCLUSIVE;")
        conn.execute("BEGIN EXCLUSIVE;")
        conn.execute("COMMIT;")

        if prev_journal == "wal":
            busy, _log_frames, _checkpointed = conn.execute("PRAGMA wal_checkpoint(TRUNCATE);").fetchone()
            if busy != 0:
                raise RuntimeError(
                    "Refusing unsafe restore: target database WAL checkpoint is busy (active SQLite connection detected). "
                    "Stop Yaraani and close all database connections before restoring."
                )
            # Switching out of WAL mode requires exclusive SHM ownership; fails immediately with
            # OperationalError if ANY other connection has the WAL database open.
            mode_after = str(conn.execute("PRAGMA journal_mode = DELETE;").fetchone()[0]).lower()
            if mode_after == "wal":
                raise RuntimeError(
                    "Refusing unsafe restore: target database could not exit WAL mode (another connection is active). "
                    "Stop Yaraani before restoring."
                )

        # Confirm exclusive write lock is still held cleanly.
        conn.execute("BEGIN EXCLUSIVE;")
        conn.execute("COMMIT;")
        return conn, prev_journal
    except sqlite3.OperationalError as exc:
        conn.close()
        raise RuntimeError(
            f"Refusing unsafe restore: could not acquire exclusive offline ownership of target database ({exc}). "
            "Stop Yaraani and close all active database connections before restoring."
        ) from exc
    except Exception:
        conn.close()
        raise


def restore_database(backup: Path, target: Path, force_overwrite: bool = False) -> dict:
    backup = backup.resolve()
    target = target.resolve()
    if not backup.is_file():
        raise FileNotFoundError(f"Backup file does not exist: {backup}")
    if backup == target:
        raise ValueError("Target path must differ from backup path.")

    manifest = None
    manifest_path = backup.with_suffix(backup.suffix + ".manifest.json")
    if manifest_path.is_file():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        actual_sha = sha256_file(backup)
        if manifest.get("sha256") and actual_sha != manifest["sha256"]:
            raise RuntimeError(f"Backup SHA-256 mismatch! expected={manifest['sha256']} actual={actual_sha}")

    checks = verify_sqlite_integrity(backup)
    if manifest and isinstance(manifest.get("tableCounts"), dict):
        if manifest["tableCounts"] != checks["tableCounts"]:
            raise RuntimeError(
                f"Backup tableCounts mismatch vs manifest! expected={manifest['tableCounts']} actual={checks['tableCounts']}"
            )

    safety_snapshot = None
    if target.exists():
        if not force_overwrite:
            raise FileExistsError(
                f"Target database already exists ({target}). Stop Yaraani and pass --force-overwrite to replace it "
                "(a unique pre-restore safety snapshot will be saved automatically)."
            )

        # Enforce offline exclusive ownership BEFORE saving snapshot or mutating target.
        target_conn, prev_journal = _acquire_offline_exclusive_connection(target)
        try:
            # Create collision-proof safety snapshot directly from our exclusive connection.
            safety_snapshot = _unique_safety_snapshot_path(target)
            snap_tmp = _unique_temp_path(safety_snapshot, "snapshot")
            try:
                snap_conn = sqlite3.connect(str(snap_tmp))
                try:
                    target_conn.backup(snap_conn)
                    snap_conn.commit()
                finally:
                    snap_conn.close()
                snap_checks = verify_sqlite_integrity(snap_tmp)
                snap_tmp.replace(safety_snapshot)
                snap_manifest = {
                    "createdAtUtc": datetime.now(timezone.utc).isoformat(),
                    "backupFile": safety_snapshot.name,
                    "sizeBytes": safety_snapshot.stat().st_size,
                    "sha256": sha256_file(safety_snapshot),
                    "integrity": snap_checks["integrity"],
                    "foreignKeyViolations": snap_checks["foreignKeyViolations"],
                    "tableCounts": snap_checks["tableCounts"],
                }
                safety_snapshot.with_suffix(safety_snapshot.suffix + ".manifest.json").write_text(
                    json.dumps(snap_manifest, indent=2, ensure_ascii=False), encoding="utf-8"
                )
            except Exception:
                if snap_tmp.exists():
                    try:
                        snap_tmp.unlink()
                    except OSError:
                        pass
                raise

            # Restore IN-PLACE while holding the EXCLUSIVE lock (never unlinks active WAL/SHM or swaps inodes).
            src_conn = sqlite3.connect(f"file:{backup}?mode=ro", uri=True)
            try:
                src_conn.backup(target_conn)
            finally:
                src_conn.close()

            if prev_journal == "wal":
                target_conn.execute("PRAGMA journal_mode = WAL;")

            in_lock_checks = inspect_connection_integrity(target_conn)
            if in_lock_checks["tableCounts"] != checks["tableCounts"]:
                raise RuntimeError(
                    f"Restored tableCounts mismatch! expected={checks['tableCounts']} actual={in_lock_checks['tableCounts']}"
                )

            # Release exclusive lock cleanly before closing.
            target_conn.execute("PRAGMA locking_mode = NORMAL;")
            target_conn.execute("SELECT 1;").fetchone()
        finally:
            target_conn.close()
    else:
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp_target = _unique_temp_path(target, "restore")
        try:
            src_conn = sqlite3.connect(f"file:{backup}?mode=ro", uri=True)
            dst_conn = sqlite3.connect(str(tmp_target))
            try:
                src_conn.backup(dst_conn)
                dst_conn.commit()
            finally:
                dst_conn.close()
                src_conn.close()
            pre_swap_checks = verify_sqlite_integrity(tmp_target)
            if pre_swap_checks["tableCounts"] != checks["tableCounts"]:
                raise RuntimeError("Restored tableCounts mismatch vs backup.")
            tmp_target.replace(target)
        except Exception:
            if tmp_target.exists():
                try:
                    tmp_target.unlink()
                except OSError:
                    pass
            raise

    post_checks = verify_sqlite_integrity(target)
    if post_checks["tableCounts"] != checks["tableCounts"]:
        raise RuntimeError(
            f"Post-restore verification tableCounts mismatch! expected={checks['tableCounts']} actual={post_checks['tableCounts']}"
        )

    return {
        "restoredTo": str(target),
        "preRestoreSnapshot": str(safety_snapshot) if safety_snapshot else None,
        "tableCounts": post_checks["tableCounts"],
        "integrity": post_checks["integrity"],
        "manifestVerified": manifest is not None,
        "verified": checks["integrity"] == "ok" and post_checks["integrity"] == "ok",
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Safe SQLite online backup, verification & offline restore for MediCareAI/Yaraani.")
    sub = parser.add_subparsers(dest="command", required=True)

    p_bak = sub.add_parser("backup", help="Create an online verified backup with SHA-256 manifest.")
    p_bak.add_argument("--source", required=True, type=Path)
    p_bak.add_argument("--dest", required=True, type=Path)
    p_bak.add_argument("--overwrite", action="store_true", help="Explicitly allow overwriting an existing backup file.")

    p_ver = sub.add_parser("verify", help="Verify SQLite integrity and optional SHA-256 manifest.")
    p_ver.add_argument("--db", required=True, type=Path)

    p_res = sub.add_parser("restore", help="Restore a verified backup to an offline target database path.")
    p_res.add_argument("--backup", required=True, type=Path)
    p_res.add_argument("--target", required=True, type=Path)
    p_res.add_argument("--force-overwrite", action="store_true")

    args = parser.parse_args()
    if args.command == "backup":
        res = backup_database(args.source, args.dest, overwrite=args.overwrite)
    elif args.command == "verify":
        res = verify_sqlite_integrity(args.db)
        manifest_path = args.db.with_suffix(args.db.suffix + ".manifest.json")
        if manifest_path.is_file():
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            actual_sha = sha256_file(args.db)
            if manifest.get("sha256") != actual_sha:
                raise RuntimeError("SHA-256 manifest verification failed!")
            if isinstance(manifest.get("tableCounts"), dict) and manifest["tableCounts"] != res["tableCounts"]:
                raise RuntimeError("Table counts manifest verification failed!")
            res["sha256Verified"] = True
    else:
        res = restore_database(args.backup, args.target, force_overwrite=args.force_overwrite)

    print(json.dumps(res, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
