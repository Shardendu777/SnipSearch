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
        created_at TEXT NOT NULL
    )""")
    columns = {row["name"] for row in db.execute("PRAGMA table_info(photos)")}
    if "user_id" not in columns:
        db.execute("ALTER TABLE photos ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE")
    db.execute("CREATE INDEX IF NOT EXISTS photos_user_created ON photos(user_id, created_at DESC)")
    db.execute("CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at)")
    db.execute("DELETE FROM sessions WHERE expires_at < ?", (int(time.time()),))
    db.commit()
    return db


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
                self.list_photos(user["id"], parse_qs(parsed.query).get("q", [""])[0])
        elif parsed.path.startswith("/photos/"):
            self.serve_photo(unquote(parsed.path.removeprefix("/photos/")))
        else:
            self.serve_static(parsed.path)

    def list_photos(self, user_id: str, query: str) -> None:
        db = connect_db()
        query = clean_text(query, 160)
        if query:
            terms = [term for term in re.findall(r"[\w'-]+", query) if term]
            clauses = ["(ocr_text LIKE ? OR caption LIKE ? OR original_name LIKE ?)" for _ in terms]
            params: list[str] = [user_id]
            for term in terms:
                pattern = f"%{term}%"
                params.extend([pattern, pattern, pattern])
            rows = db.execute(
                f"SELECT * FROM photos WHERE user_id = ? AND {' AND '.join(clauses)} ORDER BY created_at DESC LIMIT 100",
                params,
            ).fetchall() if clauses else []
        else:
            rows = db.execute("SELECT * FROM photos WHERE user_id = ? ORDER BY created_at DESC LIMIT 100",
                              (user_id,)).fetchall()
        db.close()
        self.send_json({"photos": [self.photo_json(row, query) for row in rows]})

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

    def update_photo_ocr(self, photo_id: str, user_id: str) -> None:
        try:
            payload = self.read_json(30_000)
            text = clean_text(payload.get("text"), 20_000)
            db = connect_db()
            cursor = db.execute("UPDATE photos SET ocr_text = ? WHERE id = ? AND user_id = ?",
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
        owned = db.execute("SELECT 1 FROM photos WHERE filename = ? AND user_id = ?", (filename, user["id"])).fetchone()
        db.close()
        if not owned:
            self.send_error(404)
            return
        path = PHOTO_DIR / filename
        if not path.is_file():
            self.send_error(404)
            return
        data = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", mimetypes.guess_type(filename)[0] or "application/octet-stream")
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
    print(f"TextLens is running at http://localhost:{PORT}")
    TextLensHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
