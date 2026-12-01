"""Local photo library with separate name-based profiles and text search."""

from __future__ import annotations

import hashlib
import json
import logging
import mimetypes
import os
import re
import secrets
import sqlite3
import sys
import time
import uuid
from datetime import datetime, timezone
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

FROZEN = bool(getattr(sys, "frozen", False))
ROOT = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
if FROZEN:
    DATA_DIR = Path(sys.executable).resolve().parent / "data"
else:
    DATA_DIR = Path(__file__).resolve().parent / "data"
PHOTO_DIR = DATA_DIR / "photos"
DB_PATH = DATA_DIR / "photos.db"
LOCAL_APP_DATA = Path(os.environ.get("LOCALAPPDATA") or (Path.home() / "AppData" / "Local"))
PROFILE_PREFERENCE = LOCAL_APP_DATA / "TextLens" / "active-profile.json"
MAX_UPLOAD_BYTES = 15 * 1024 * 1024
PORT = int(os.environ.get("PORT", "8000"))
SESSION_SECONDS = 60 * 60 * 24 * 14
PBKDF2_ROUNDS = 310_000
ALLOWED_TYPES = {"image/jpeg", "image/png", "image/webp", "image/gif"}
IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".gif"}


def connect_db() -> sqlite3.Connection:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(DB_PATH)
    db.row_factory = sqlite3.Row
    db.execute("""CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        username_key TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
    )""")
    db.execute("""CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL
    )""")
    db.execute("""CREATE TABLE IF NOT EXISTS photos (
        id TEXT PRIMARY KEY,
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        original_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        caption TEXT NOT NULL DEFAULT '',
        owner TEXT NOT NULL DEFAULT 'Community member',
        ocr_text TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        source_path TEXT,
        ocr_indexed INTEGER NOT NULL DEFAULT 1
    )""")
    columns = {row["name"] for row in db.execute("PRAGMA table_info(photos)")}
    if "user_id" not in columns:
        db.execute("ALTER TABLE photos ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE")
    db.execute("CREATE INDEX IF NOT EXISTS photos_user_created ON photos(user_id, created_at DESC)")
    db.execute("CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at)")
    db.execute("""CREATE TABLE IF NOT EXISTS screenshot_settings (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        folder_path TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 0
    )""")
    photo_columns = {row["name"] for row in db.execute("PRAGMA table_info(photos)")}
    if "source_path" not in photo_columns:
        db.execute("ALTER TABLE photos ADD COLUMN source_path TEXT")
    if "ocr_indexed" not in photo_columns:
        db.execute("ALTER TABLE photos ADD COLUMN ocr_indexed INTEGER NOT NULL DEFAULT 1")
        db.execute("UPDATE photos SET ocr_indexed = 0 WHERE source_path IS NOT NULL AND length(trim(ocr_text)) = 0")
    db.execute("CREATE UNIQUE INDEX IF NOT EXISTS photos_source_path ON photos(user_id, source_path) WHERE source_path IS NOT NULL")
    db.execute("DELETE FROM sessions WHERE expires_at < ?", (int(time.time()),))
    db.commit()
    return db


def cleanup_folder_photo_copies() -> int:
    """Remove legacy app copies when their original folder images still exist."""
    db = connect_db()
    rows = db.execute("SELECT filename, source_path FROM photos WHERE source_path IS NOT NULL").fetchall()
    db.close()
    removed = 0
    for row in rows:
        filename = row["filename"]
        if not re.fullmatch(r"[a-f0-9]{32}\.(jpg|png|webp|gif)", filename):
            continue
        try:
            original = Path(row["source_path"])
            duplicate = PHOTO_DIR / filename
            if original.is_file() and duplicate.is_file():
                duplicate.unlink()
                removed += 1
        except OSError:
            logging.warning("Could not remove the duplicate app copy for %s", filename)
    return removed


def clean_text(value: object, limit: int) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()[:limit]


def password_digest(password: str, salt: bytes) -> bytes:
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PBKDF2_ROUNDS)


def save_active_profile(username: str | None) -> None:
    if username is None:
        PROFILE_PREFERENCE.unlink(missing_ok=True)
        return
    PROFILE_PREFERENCE.parent.mkdir(parents=True, exist_ok=True)
    temporary = PROFILE_PREFERENCE.with_suffix(".tmp")
    temporary.write_text(json.dumps({"username": username}), encoding="utf-8")
    os.replace(temporary, PROFILE_PREFERENCE)


def load_active_profile() -> str | None:
    try:
        value = json.loads(PROFILE_PREFERENCE.read_text(encoding="utf-8")).get("username")
    except (FileNotFoundError, OSError, json.JSONDecodeError, AttributeError):
        return None
    username = clean_text(value, 24)
    return username if re.fullmatch(r"[A-Za-z0-9_]{3,24}", username) else None


class Handler(BaseHTTPRequestHandler):
    server_version = "TextLens/2.0"

    def log_message(self, format_string: str, *args: object) -> None:
        logging.info("%s %s", self.address_string(), format_string % args)

    def send_json(self, data: object, status: int = 200, extra_headers: dict[str, str] | None = None) -> None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if extra_headers:
            for name, value in extra_headers.items():
                self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def read_json(self, max_bytes: int = 1_000_000) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > max_bytes:
            raise ValueError("Invalid request size")
        payload = json.loads(self.rfile.read(length))
        if not isinstance(payload, dict):
            raise ValueError("Invalid request")
        return payload

    def session_cookie(self, value: str, max_age: int) -> str:
        return f"textlens_session={value}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age}"

    def current_user(self) -> sqlite3.Row | None:
        cookie = SimpleCookie()
        try:
            cookie.load(self.headers.get("Cookie", ""))
            token = cookie.get("textlens_session").value if cookie.get("textlens_session") else ""
        except Exception:
            token = ""
        if not token:
            return None
        token_hash = hashlib.sha256(token.encode("ascii", errors="ignore")).hexdigest()
        db = connect_db()
        row = db.execute(
            "SELECT users.id, users.username FROM sessions JOIN users ON users.id = sessions.user_id "
            "WHERE sessions.token_hash = ? AND sessions.expires_at > ?",
            (token_hash, int(time.time())),
        ).fetchone()
        db.close()
        return row

    def require_user(self) -> sqlite3.Row | None:
        user = self.current_user()
        if not user:
            self.send_json({"error": "Choose a profile to continue."}, 401)
        return user

    def create_session(self, user_id: str) -> str:
        token = secrets.token_urlsafe(32)
        token_hash = hashlib.sha256(token.encode("ascii")).hexdigest()
        db = connect_db()
        db.execute("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)",
                   (token_hash, user_id, int(time.time()) + SESSION_SECONDS))
        db.commit()
        db.close()
        return token

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path == "/api/me":
            user = self.current_user()
            if user:
                self.send_json({"user": {"username": user["username"]}})
                return
            username = load_active_profile()
            if username:
                db = connect_db()
                user = db.execute("SELECT id, username FROM users WHERE username_key = ?",
                                  (username.lower(),)).fetchone()
                db.close()
                if user:
                    token = self.create_session(user["id"])
                    self.send_json({"user": {"username": user["username"]}},
                                   extra_headers={"Set-Cookie": self.session_cookie(token, SESSION_SECONDS)})
                    return
                save_active_profile(None)
            self.send_json({"user": None})
        elif parsed.path == "/api/photos":
            user = self.require_user()
            if user:
                params = parse_qs(parsed.query)
                self.list_photos(
                    user["id"],
                    params.get("q", [""])[0],
                    params.get("offset", ["0"])[0],
                    params.get("limit", ["100"])[0],
                )
        elif parsed.path == "/api/screenshot-folder":
            user = self.require_user()
            if user:
                self.get_screenshot_folder(user["id"])
        elif parsed.path.startswith("/photos/"):
            self.serve_photo(unquote(parsed.path.removeprefix("/photos/")))
        else:
            self.serve_static(parsed.path)

    def list_photos(self, user_id: str, query: str, offset_value: object = 0, limit_value: object = 100) -> None:
        db = connect_db()
        query = clean_text(query, 160)
        try:
            offset = max(0, int(offset_value))
        except (TypeError, ValueError):
            offset = 0
        try:
            limit = max(1, min(100, int(limit_value)))
        except (TypeError, ValueError):
            limit = 100
        if query:
            terms = [term for term in re.findall(r"[\w'-]+", query) if term]
            clauses = ["(ocr_text LIKE ? OR caption LIKE ? OR original_name LIKE ?)" for _ in terms]
            params: list[str] = [user_id]
            for term in terms:
                pattern = f"%{term}%"
                params.extend([pattern, pattern, pattern])
            candidates = db.execute(
                f"SELECT id, filename, source_path FROM photos WHERE user_id = ? AND (source_path IS NULL OR ocr_indexed = 1) AND {' AND '.join(clauses)} ORDER BY created_at DESC",
                params,
            ).fetchall() if clauses else []
        else:
            candidates = db.execute("SELECT id, filename, source_path FROM photos WHERE user_id = ? AND (source_path IS NULL OR ocr_indexed = 1) ORDER BY created_at DESC",
                                    (user_id,)).fetchall()
        setting = db.execute("SELECT folder_path FROM screenshot_settings WHERE user_id = ? AND enabled = 1",
                             (user_id,)).fetchone()
        try:
            active_root = Path(setting["folder_path"]).resolve(strict=True) if setting and setting["folder_path"] else None
        except OSError:
            active_root = None
        visible_ids = []
        for row in candidates:
            if not row["source_path"]:
                visible_ids.append(row["id"])
                continue
            try:
                source = Path(row["source_path"]).resolve(strict=True)
                allowed = bool(active_root and source.is_file() and (source == active_root or active_root in source.parents))
            except OSError:
                allowed = False
            if allowed or (PHOTO_DIR / row["filename"]).is_file():
                visible_ids.append(row["id"])
        total = len(visible_ids)
        page_ids = visible_ids[offset:offset + limit]
        page_rows = []
        if page_ids:
            placeholders = ",".join("?" for _ in page_ids)
            fetched = db.execute(f"SELECT * FROM photos WHERE user_id = ? AND id IN ({placeholders})",
                                 [user_id, *page_ids]).fetchall()
            rows_by_id = {row["id"]: row for row in fetched}
            page_rows = [rows_by_id[photo_id] for photo_id in page_ids if photo_id in rows_by_id]
        db.close()
        self.send_json({"photos": [self.photo_json(row, query) for row in page_rows],
                        "total": total, "offset": offset, "limit": limit})

    @staticmethod
    def photo_json(row: sqlite3.Row, query: str = "") -> dict[str, object]:
        text = row["ocr_text"]
        excerpt = text[:240] + ("…" if len(text) > 240 else "")
        match = ""
        if query:
            lower = text.lower()
            at = lower.find(query.lower())
            if at >= 0:
                match = text[max(0, at - 55): min(len(text), at + len(query) + 95)]
            elif row["caption"]:
                match = row["caption"]
        return {
            "id": row["id"], "url": f"/photos/{row['filename']}",
            "name": row["original_name"], "caption": row["caption"],
            "owner": row["owner"], "text": text, "excerpt": excerpt, "match": match,
            "createdAt": row["created_at"],
        }

    def do_POST(self) -> None:
        path = urlparse(self.path).path
        if path == "/api/profile":
            self.select_profile()
        elif path == "/api/logout":
            self.logout()
        elif path == "/api/screenshot-folder":
            user = self.require_user()
            if user:
                self.update_screenshot_folder(user["id"])
        elif re.fullmatch(r"/api/photos/[a-f0-9]{32}/ocr", path):
            user = self.require_user()
            if user:
                self.update_photo_ocr(path.split("/")[3], user["id"])
        elif path == "/api/photos":
            user = self.require_user()
            if user:
                self.upload_photo(user["id"])
        else:
            self.send_json({"error": "Not found"}, 404)

    def select_profile(self) -> None:
        """Open or create a local profile selected by its display name."""
        try:
            payload = self.read_json(10_000)
            username = clean_text(payload.get("username"), 24)
            if not re.fullmatch(r"[A-Za-z0-9_]{3,24}", username):
                self.send_json({"error": "Username must be 3–24 characters using letters, numbers, or underscores."}, 400)
                return
            db = connect_db()
            user = db.execute("SELECT id, username FROM users WHERE username_key = ?", (username.lower(),)).fetchone()
            if user is None:
                # Keep the legacy column populated for existing databases. This random
                # hash is not used for login; a profile is selected by name on this PC.
                salt = secrets.token_bytes(16)
                random_secret = secrets.token_urlsafe(32)
                encoded_hash = f"pbkdf2_sha256${PBKDF2_ROUNDS}${salt.hex()}${password_digest(random_secret, salt).hex()}"
                user_id = uuid.uuid4().hex
                db.execute("INSERT INTO users (id, username, username_key, password_hash, created_at) VALUES (?, ?, ?, ?, ?)",
                           (user_id, username, username.lower(), encoded_hash, datetime.now(timezone.utc).isoformat()))
                db.commit()
                user = {"id": user_id, "username": username}
            db.close()
            save_active_profile(user["username"])
            token = self.create_session(user["id"])
            self.send_json({"user": {"username": user["username"]}},
                           extra_headers={"Set-Cookie": self.session_cookie(token, SESSION_SECONDS)})
        except (ValueError, json.JSONDecodeError, TypeError):
            self.send_json({"error": "Please enter a name using 3–24 letters, numbers, or underscores."}, 400)
        except OSError:
            self.send_json({"error": "TextLens could not remember this profile on this Windows account."}, 500)

    def logout(self) -> None:
        cookie = SimpleCookie()
        cookie.load(self.headers.get("Cookie", ""))
        item = cookie.get("textlens_session")
        if item:
            token_hash = hashlib.sha256(item.value.encode("ascii", errors="ignore")).hexdigest()
            db = connect_db()
            db.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash,))
            db.commit()
            db.close()
        save_active_profile(None)
        self.send_json({"ok": True}, extra_headers={"Set-Cookie": self.session_cookie("", 0)})

    def upload_photo(self, user_id: str) -> None:
        try:
            payload = self.read_json((MAX_UPLOAD_BYTES * 4 // 3) + 200_000)
            mime_type = str(payload.get("mimeType", ""))
            if mime_type not in ALLOWED_TYPES:
                self.send_json({"error": "Use a JPG, PNG, WebP, or GIF screenshot."}, 415)
                return
            import base64

            raw = base64.b64decode(payload.get("image", ""), validate=True)
            if not raw or len(raw) > MAX_UPLOAD_BYTES:
                self.send_json({"error": "Screenshot is empty or larger than 15 MB."}, 413)
                return
            signatures = {
                "image/jpeg": raw.startswith(b"\xff\xd8\xff"),
                "image/png": raw.startswith(b"\x89PNG\r\n\x1a\n"),
                "image/webp": raw.startswith(b"RIFF") and raw[8:12] == b"WEBP",
                "image/gif": raw.startswith((b"GIF87a", b"GIF89a")),
            }
            if not signatures[mime_type]:
                self.send_json({"error": "The screenshot file does not match its image type."}, 400)
                return
            ext = mimetypes.guess_extension(mime_type) or ".img"
            photo_id = uuid.uuid4().hex
            filename = f"{photo_id}{ext}"
            PHOTO_DIR.mkdir(parents=True, exist_ok=True)
            (PHOTO_DIR / filename).write_bytes(raw)
            created_at = datetime.now(timezone.utc).isoformat()
            db = connect_db()
            db.execute(
                "INSERT INTO photos (id, user_id, filename, original_name, mime_type, caption, owner, ocr_text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (photo_id, user_id, filename, clean_text(payload.get("name"), 140) or "Untitled screenshot",
                 mime_type, clean_text(payload.get("caption"), 280), clean_text(payload.get("owner"), 60) or "My screenshot",
                 clean_text(payload.get("text"), 20_000), created_at),
            )
            db.commit()
            row = db.execute("SELECT * FROM photos WHERE id = ? AND user_id = ?", (photo_id, user_id)).fetchone()
            db.close()
            self.send_json({"photo": self.photo_json(row)}, 201)
        except (ValueError, json.JSONDecodeError, KeyError, TypeError):
            self.send_json({"error": "The screenshot could not be read. Please try again."}, 400)
        except OSError:
            self.send_json({"error": "The server could not save this screenshot."}, 500)

    def get_screenshot_folder(self, user_id: str) -> None:
        db = connect_db()
        row = db.execute("SELECT folder_path, enabled FROM screenshot_settings WHERE user_id = ?", (user_id,)).fetchone()
        db.close()
        path = Path(row["folder_path"]) if row and row["folder_path"] else None
        self.send_json({"enabled": bool(row and row["enabled"]), "folderName": path.name if path else ""})

    def update_screenshot_folder(self, user_id: str) -> None:
        try:
            payload = self.read_json(20_000)
            action = str(payload.get("action", ""))
            db = connect_db()
            row = db.execute("SELECT folder_path FROM screenshot_settings WHERE user_id = ?", (user_id,)).fetchone()
            folder = row["folder_path"] if row else ""
            if action in {"disable", "stop"}:
                root = Path(folder).expanduser().resolve(strict=False) if folder else None
                rows = db.execute(
                    "SELECT id, filename, source_path FROM photos WHERE user_id = ? AND source_path IS NOT NULL",
                    (user_id,),
                ).fetchall()
                remove_ids = []
                remove_files = []
                for photo in rows:
                    try:
                        source = Path(photo["source_path"]).resolve(strict=False)
                        if root and source != root and root not in source.parents:
                            continue
                        if root:
                            remove_ids.append(photo["id"])
                            remove_files.append(photo["filename"])
                    except (OSError, RuntimeError):
                        continue
                db.execute("UPDATE screenshot_settings SET enabled = 0 WHERE user_id = ?", (user_id,))
                if remove_ids:
                    db.executemany("DELETE FROM photos WHERE id = ? AND user_id = ?",
                                   [(photo_id, user_id) for photo_id in remove_ids])
                db.commit()
                state = db.execute(
                    "SELECT enabled FROM screenshot_settings WHERE user_id = ?", (user_id,)
                ).fetchone()
                db.close()
                for filename in remove_files:
                    if re.fullmatch(r"[a-f0-9]{32}\.(jpg|png|webp|gif)", filename):
                        try:
                            (PHOTO_DIR / filename).unlink(missing_ok=True)
                        except OSError:
                            logging.warning("Could not remove stopped folder photo %s", filename)
                self.send_json({"enabled": bool(state and state["enabled"]), "removedPhotos": len(remove_ids)})
                return
            if action == "select":
                selected = str(payload.get("folderPath", ""))
                candidate = Path(selected).expanduser().resolve(strict=True)
                if not candidate.is_dir():
                    raise ValueError("Choose a folder on this PC.")
                folder = str(candidate)
            elif action != "enable" and action != "scan":
                db.close()
                self.send_json({"error": "Unknown folder setting."}, 400)
                return
            if not folder:
                db.close()
                self.send_json({"error": "Choose a screenshot folder first."}, 400)
                return
            try:
                root = Path(folder).resolve(strict=True)
                if not root.is_dir():
                    raise OSError("not a directory")
            except OSError:
                db.execute("INSERT INTO screenshot_settings (user_id, folder_path, enabled) VALUES (?, '', 0) "
                           "ON CONFLICT(user_id) DO UPDATE SET folder_path = '', enabled = 0", (user_id,))
                db.commit()
                db.close()
                self.send_json({"error": "That folder is no longer available. Choose it again."}, 400)
                return
            db.execute("INSERT INTO screenshot_settings (user_id, folder_path, enabled) VALUES (?, ?, 1) "
                       "ON CONFLICT(user_id) DO UPDATE SET folder_path = excluded.folder_path, enabled = 1",
                       (user_id, str(root)))
            db.commit()
            added = []
            known_paths = {row["source_path"] for row in db.execute(
                "SELECT source_path FROM photos WHERE user_id = ? AND source_path IS NOT NULL", (user_id,)
            )}
            folder_file_count = 0
            for path in root.rglob("*"):
                if not path.is_file():
                    continue
                folder_file_count += 1
                if path.suffix.lower() not in IMAGE_EXTENSIONS:
                    continue
                try:
                    resolved = path.resolve(strict=True)
                    if root not in resolved.parents:
                        continue
                    source_path = str(resolved).casefold()
                    if source_path in known_paths:
                        continue
                    raw = resolved.read_bytes()
                except OSError:
                    continue
                if not raw or len(raw) > MAX_UPLOAD_BYTES:
                    continue
                mime = mimetypes.guess_type(resolved.name)[0]
                signatures = {
                    "image/jpeg": raw.startswith(b"\xff\xd8\xff"),
                    "image/png": raw.startswith(b"\x89PNG\r\n\x1a\n"),
                    "image/webp": raw.startswith(b"RIFF") and raw[8:12] == b"WEBP",
                    "image/gif": raw.startswith((b"GIF87a", b"GIF89a")),
                }
                if mime not in ALLOWED_TYPES or not signatures.get(mime):
                    continue
                photo_id = uuid.uuid4().hex
                ext = mimetypes.guess_extension(mime) or ".img"
                filename = f"{photo_id}{ext}"
                created_at = datetime.now(timezone.utc).isoformat()
                db.execute("INSERT INTO photos (id, user_id, filename, original_name, mime_type, caption, owner, ocr_text, created_at, source_path, ocr_indexed) "
                           "VALUES (?, ?, ?, ?, ?, '', ?, '', ?, ?, 0)",
                           (photo_id, user_id, filename, resolved.name[:140], mime, "Screenshot folder", created_at, source_path))
                known_paths.add(source_path)
                added.append({"id": photo_id, "url": f"/photos/{filename}", "name": resolved.name[:140]})
            pending_rows = db.execute(
                "SELECT id, filename, original_name, source_path FROM photos "
                "WHERE user_id = ? AND source_path IS NOT NULL AND ocr_indexed = 0 ORDER BY created_at ASC",
                (user_id,),
            ).fetchall()
            pending_ocr = []
            for row in pending_rows:
                try:
                    pending_path = Path(row["source_path"]).resolve(strict=True)
                    if pending_path.is_file() and (root == pending_path or root in pending_path.parents):
                        pending_ocr.append({"id": row["id"], "url": f"/photos/{row['filename']}",
                                            "name": row["original_name"]})
                except OSError:
                    continue
            db.commit()
            folder_rows = db.execute(
                "SELECT source_path FROM photos WHERE user_id = ? AND source_path IS NOT NULL", (user_id,)
            ).fetchall()
            folder_photo_count = 0
            for row in folder_rows:
                try:
                    source = Path(row["source_path"]).resolve(strict=True)
                    if source.is_file() and (source == root or root in source.parents):
                        folder_photo_count += 1
                except OSError:
                    continue
            db.close()
            removed_copies = cleanup_folder_photo_copies()
            self.send_json({"enabled": True, "added": added, "folderName": root.name,
                            "folderFileCount": folder_file_count, "folderPhotoCount": folder_photo_count,
                            "pendingOcr": pending_ocr, "cleanedCopies": removed_copies})
        except (ValueError, OSError, json.JSONDecodeError, TypeError):
            self.send_json({"error": "Could not access that folder. Choose a folder you can open."}, 400)

    def update_photo_ocr(self, photo_id: str, user_id: str) -> None:
        try:
            payload = self.read_json(30_000)
            text = clean_text(payload.get("text"), 20_000)
            db = connect_db()
            cursor = db.execute("UPDATE photos SET ocr_text = ?, ocr_indexed = 1 WHERE id = ? AND user_id = ?",
                                (text, photo_id, user_id))
            db.commit()
            row = db.execute("SELECT * FROM photos WHERE id = ? AND user_id = ?", (photo_id, user_id)).fetchone()
            db.close()
            if cursor.rowcount == 0 or not row:
                self.send_json({"error": "That photo was not found in your library."}, 404)
                return
            self.send_json({"photo": self.photo_json(row)})
        except (ValueError, json.JSONDecodeError, TypeError):
            self.send_json({"error": "The new text could not be saved."}, 400)

    def serve_photo(self, filename: str) -> None:
        user = self.require_user()
        if not user:
            return
        if not re.fullmatch(r"[a-f0-9]{32}\.(jpg|png|webp|gif)", filename):
            self.send_error(404)
            return
        db = connect_db()
        photo = db.execute("SELECT * FROM photos WHERE filename = ? AND user_id = ?", (filename, user["id"])).fetchone()
        setting = db.execute("SELECT folder_path FROM screenshot_settings WHERE user_id = ? AND enabled = 1",
                             (user["id"],)).fetchone()
        db.close()
        if not photo:
            self.send_error(404)
            return
        path = PHOTO_DIR / filename
        mime_type = photo["mime_type"]
        if photo["source_path"] and setting and setting["folder_path"]:
            try:
                root = Path(setting["folder_path"]).resolve(strict=True)
                source = Path(photo["source_path"]).resolve(strict=True)
                if source.is_file() and (source == root or root in source.parents):
                    path = source
            except OSError:
                pass
        if not path.is_file():
            self.send_error(404)
            return
        data = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", mime_type or mimetypes.guess_type(filename)[0] or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "private, no-store")
        self.end_headers()
        self.wfile.write(data)

    def serve_static(self, path: str) -> None:
        relative = "index.html" if path in ("/", "") else path.lstrip("/")
        target = (ROOT / relative).resolve()
        if ROOT.resolve() not in target.parents and target != ROOT.resolve():
            self.send_error(404)
            return
        if not target.is_file() or target.suffix.lower() not in {".html", ".css", ".js", ".svg", ".jpg", ".png", ".webp", ".gz", ".wasm"}:
            self.send_error(404)
            return
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", mimetypes.guess_type(target.name)[0] or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(data)


class TextLensHTTPServer(ThreadingHTTPServer):
    def handle_error(self, request, client_address) -> None:
        logging.exception("Request handler failed for %s", client_address)


if __name__ == "__main__":
    connect_db().close()
    cleanup_folder_photo_copies()
    print(f"TextLens is running at http://localhost:{PORT}")
    TextLensHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
