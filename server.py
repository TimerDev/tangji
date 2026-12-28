#!/usr/bin/env python3
"""糖迹 · 血糖手记 —— 单用户后端（只用 Python 标准库 + SQLite）。

环境变量：
  PORT            监听端口，默认 8000
  DATA_DIR        数据目录，默认 ./data（数据库为 glucose.db）
  APP_PASSWORD     固定访问密码；不设置时，首次打开网页会让你自己设置
  COOKIE_SECURE   设为 1 时强制 Session Cookie 带 Secure（HTTPS 反代后开启）
"""

from __future__ import annotations

import hashlib
import hmac
import json
import mimetypes
import os
import re
import secrets
import signal
import sqlite3
import sys
import threading
import time
import traceback
from contextlib import contextmanager
from datetime import datetime, timezone
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.realpath(os.path.join(BASE_DIR, "static"))
DATA_DIR = os.path.abspath(os.environ.get("DATA_DIR", os.path.join(BASE_DIR, "data")))
DB_PATH = os.path.join(DATA_DIR, "glucose.db")
HOST = os.environ.get("HOST", "0.0.0.0")
PORT = int(os.environ.get("PORT", "8000"))
ENV_PASSWORD = os.environ.get("APP_PASSWORD", "")
COOKIE_NAME = "tj_session"
COOKIE_SECURE = os.environ.get("COOKIE_SECURE", "").lower() in ("1", "true", "yes")

SESSION_TTL = 30 * 24 * 3600
MAX_BODY = 96 * 1024
MAX_IMPORT = 1024 * 1024
PW_ITERS = 210_000

DEFAULT_SETTINGS = {"fastingMin": 3.9, "fastingMax": 6.1, "postMin": 4.4, "postMax": 7.8}
SLOTS = ("fasting", "breakfast", "lunch", "dinner")
DT_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$")

MIME = {
    ".html": "text/html",
    ".css": "text/css",
    ".js": "text/javascript",
    ".webmanifest": "application/manifest+json",
    ".json": "application/json",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".txt": "text/plain",
    ".csv": "text/csv",
}

CSP = (
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; "
    "base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
)


class ApiError(Exception):
    def __init__(self, status: int, message: str, **extra):
        super().__init__(message)
        self.status = status
        self.message = message
        self.extra = extra


# --------------------------------------------------------------------- database


@contextmanager
def open_db():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA busy_timeout = 8000")
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db() -> None:
    os.makedirs(DATA_DIR, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=10)
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS meta (
                key   TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS records (
                id          TEXT PRIMARY KEY,
                date        TEXT NOT NULL,
                slot        TEXT NOT NULL,
                glucose     REAL NOT NULL,
                measured_at TEXT NOT NULL,
                meal        TEXT NOT NULL DEFAULT '',
                note        TEXT NOT NULL DEFAULT '',
                created_at  TEXT NOT NULL,
                updated_at  TEXT NOT NULL,
                UNIQUE (date, slot)
            );
            CREATE TABLE IF NOT EXISTS sessions (
                token_hash TEXT PRIMARY KEY,
                created_at INTEGER NOT NULL,
                expires_at INTEGER NOT NULL
            );
            """
        )
        conn.commit()
    finally:
        conn.close()
    for p in (DB_PATH, DB_PATH + "-wal", DB_PATH + "-shm"):
        try:
            if os.path.exists(p):
                os.chmod(p, 0o600)
        except OSError:
            pass


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def row_to_record(row) -> dict:
    return {
        "id": row["id"],
        "date": row["date"],
        "slot": row["slot"],
        "glucose": row["glucose"],
        "measuredAt": row["measured_at"],
        "meal": row["meal"],
        "note": row["note"],
        "updatedAt": row["updated_at"],
    }


def get_settings(conn) -> dict:
    out = dict(DEFAULT_SETTINGS)
    row = conn.execute("SELECT value FROM meta WHERE key='settings'").fetchone()
    if row:
        try:
            stored = json.loads(row["value"])
            for k in DEFAULT_SETTINGS:
                if k in stored:
                    out[k] = float(stored[k])
        except Exception:
            pass
    return out


def get_data(conn) -> dict:
    rows = conn.execute("SELECT * FROM records ORDER BY measured_at ASC, id ASC").fetchall()
    return {"records": [row_to_record(r) for r in rows], "settings": get_settings(conn)}


# --------------------------------------------------------------------- passwords


def make_password_record(password: str) -> dict:
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PW_ITERS)
    return {"algo": "pbkdf2_sha256", "iter": PW_ITERS, "salt": salt.hex(), "hash": dk.hex()}


def verify_password_record(password: str, rec: dict) -> bool:
    try:
        dk = hashlib.pbkdf2_hmac(
            "sha256", password.encode("utf-8"), bytes.fromhex(rec["salt"]), int(rec["iter"])
        )
        return hmac.compare_digest(dk.hex(), rec["hash"])
    except Exception:
        return False


def password_configured() -> bool:
    if ENV_PASSWORD:
        return True
    with open_db() as conn:
        return conn.execute("SELECT 1 FROM meta WHERE key='password'").fetchone() is not None


def check_password(password: str) -> bool:
    if ENV_PASSWORD:
        return hmac.compare_digest(password.encode("utf-8"), ENV_PASSWORD.encode("utf-8"))
    with open_db() as conn:
        row = conn.execute("SELECT value FROM meta WHERE key='password'").fetchone()
    if not row:
        return False
    try:
        rec = json.loads(row["value"])
    except Exception:
        return False
    return verify_password_record(password, rec)


def token_hash(tok: str) -> str:
    return hashlib.sha256(tok.encode("utf-8")).hexdigest()


def create_session(conn) -> str:
    tok = secrets.token_urlsafe(32)
    now = int(time.time())
    conn.execute(
        "INSERT INTO sessions(token_hash, created_at, expires_at) VALUES(?,?,?)",
        (token_hash(tok), now, now + SESSION_TTL),
    )
    conn.execute("DELETE FROM sessions WHERE expires_at <= ?", (now,))
    return tok


def valid_session(token: str) -> bool:
    if not token or len(token) > 128:
        return False
    with open_db() as conn:
        row = conn.execute(
            "SELECT expires_at FROM sessions WHERE token_hash=?", (token_hash(token),)
        ).fetchone()
    return bool(row) and row["expires_at"] > time.time()


# ---------------------------------------------------------------- login throttling

_fails: dict = {}
_fails_lock = threading.Lock()
MAX_FAILS = 8
FAIL_WINDOW = 600


def login_blocked(ip: str) -> bool:
    now = time.time()
    with _fails_lock:
        lst = [t for t in _fails.get(ip, []) if now - t < FAIL_WINDOW]
        if lst:
            _fails[ip] = lst
        else:
            _fails.pop(ip, None)
        return len(lst) >= MAX_FAILS


def login_failed(ip: str) -> None:
    with _fails_lock:
        _fails.setdefault(ip, []).append(time.time())


def login_succeeded(ip: str) -> None:
    with _fails_lock:
        _fails.pop(ip, None)


# --------------------------------------------------------------------- validation


def clean_text(value, max_len: int, field_name: str) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ApiError(400, f"{field_name}格式不正确")
    value = value.replace("\x00", "").strip()
    return value[:max_len]


def validate_record(raw) -> dict:
    if not isinstance(raw, dict):
        raise ApiError(400, "记录格式不正确")
    slot = raw.get("slot")
    if slot not in SLOTS:
        raise ApiError(400, "时点不正确")
    measured = raw.get("measuredAt")
    if not isinstance(measured, str) or not DT_RE.match(measured):
        raise ApiError(400, "测量时间格式不正确")
    try:
        datetime.strptime(measured, "%Y-%m-%dT%H:%M")
    except ValueError:
        raise ApiError(400, "测量时间无效")
    try:
        glucose = float(raw.get("glucose"))
    except (TypeError, ValueError):
        raise ApiError(400, "请输入血糖值")
    if not (0.5 <= glucose <= 40):
        raise ApiError(400, "血糖值应在 0.5–40 mmol/L 之间")
    return {
        "slot": slot,
        "date": measured[:10],
        "glucose": round(glucose, 1),
        "measuredAt": measured,
        "meal": clean_text(raw.get("meal"), 360, "餐食"),
        "note": clean_text(raw.get("note"), 600, "备注"),
    }


def validate_settings(raw) -> dict:
    if not isinstance(raw, dict):
        raise ApiError(400, "目标范围格式不正确")
    out = {}
    for k in DEFAULT_SETTINGS:
        try:
            v = float(raw.get(k))
        except (TypeError, ValueError):
            raise ApiError(400, "目标范围请输入数字")
        if not (0.5 <= v <= 30):
            raise ApiError(400, "目标范围应在 0.5–30 mmol/L 之间")
        out[k] = round(v, 1)
    if out["fastingMin"] >= out["fastingMax"]:
        raise ApiError(400, "空腹下限要小于上限")
    if out["postMin"] >= out["postMax"]:
        raise ApiError(400, "餐后下限要小于上限")
    return out


# ------------------------------------------------------------------------ handler


class Handler(BaseHTTPRequestHandler):
    server_version = "Tangji"
    sys_version = ""
    protocol_version = "HTTP/1.1"
    timeout = 60

    # -- plumbing ---------------------------------------------------------

    def log_message(self, fmt, *args):
        sys.stdout.write("[%s] %s %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), self.address_string(), fmt % args))
        sys.stdout.flush()

    def _dispatch(self, method: str) -> None:
        self._cookies: list[str] = []
        self._head_only = method == "HEAD"
        try:
            path = urlparse(self.path).path
            if path.startswith("/api/"):
                self._route_api(method, path)
            elif method in ("GET", "HEAD"):
                self._serve_static(path)
            else:
                self._json(404, {"error": "Not found"})
        except ApiError as exc:
            self._json(exc.status, {"error": exc.message, **exc.extra})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception:
            traceback.print_exc()
            try:
                self._json(500, {"error": "服务器内部错误，请稍后重试"})
            except Exception:
                pass

    def do_GET(self):
        self._dispatch("GET")

    def do_HEAD(self):
        self._dispatch("HEAD")

    def do_POST(self):
        self._dispatch("POST")

    def do_PUT(self):
        self._dispatch("PUT")

    def do_DELETE(self):
        self._dispatch("DELETE")

    def _security_headers(self) -> dict:
        return {
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY",
            "Referrer-Policy": "no-referrer",
            "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
            "Content-Security-Policy": CSP,
            "Cross-Origin-Opener-Policy": "same-origin",
        }

    def _send_bytes(self, status: int, body: bytes, content_type: str, cache: str = "no-store") -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        for k, v in self._security_headers().items():
            self.send_header(k, v)
        for ck in self._cookies:
            self.send_header("Set-Cookie", ck)
        self.end_headers()
        if not self._head_only and body:
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True

    def _json(self, status: int, obj: dict) -> None:
        body = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self._send_bytes(status, body, "application/json; charset=utf-8", cache="no-store")

    def _cookie_token(self) -> str:
        raw = self.headers.get("Cookie", "")
        if not raw:
            return ""
        try:
            jar = SimpleCookie()
            jar.load(raw)
            morsel = jar.get(COOKIE_NAME)
            return morsel.value if morsel else ""
        except Exception:
            return ""

    def _is_https(self) -> bool:
        if COOKIE_SECURE:
            return True
        proto = (self.headers.get("X-Forwarded-Proto") or "").split(",")[0].strip().lower()
        return proto == "https"

    def _add_session_cookie(self, token: str) -> None:
        parts = [f"{COOKIE_NAME}={token}", "Path=/", "HttpOnly", "SameSite=Lax", f"Max-Age={SESSION_TTL}"]
        if self._is_https():
            parts.append("Secure")
        self._cookies.append("; ".join(parts))

    def _clear_session_cookie(self) -> None:
        parts = [f"{COOKIE_NAME}=", "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"]
        if self._is_https():
            parts.append("Secure")
        self._cookies.append("; ".join(parts))

    def _require_auth(self) -> str:
        token = self._cookie_token()
        if not valid_session(token):
            raise ApiError(401, "请先登录", needsSetup=not password_configured())
        return token

    def _check_origin(self) -> None:
        origin = self.headers.get("Origin")
        if not origin:
            return
        allowed = set()
        host = self.headers.get("Host")
        if host:
            allowed.add(host.strip())
        xfh = self.headers.get("X-Forwarded-Host")
        if xfh:
            allowed.add(xfh.split(",")[0].strip())
        netloc = urlparse(origin).netloc
        if netloc and netloc in allowed:
            return
        raise ApiError(403, "请求来源不被允许")

    def _read_json(self, max_size: int = MAX_BODY) -> dict:
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            raise ApiError(400, "请求格式不正确")
        if length <= 0:
            return {}
        if length > max_size:
            self.close_connection = True
            raise ApiError(413, "请求内容过大")
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
        except Exception:
            raise ApiError(400, "请求格式不正确（需要 JSON）")
        if not isinstance(data, dict):
            raise ApiError(400, "请求格式不正确")
        return data

    # -- static -----------------------------------------------------------

    def _serve_static(self, path: str) -> None:
        rel = unquote(path).lstrip("/")
        if not rel:
            rel = "index.html"
        parts = rel.split("/")
        if any(p in ("", ".", "..") or p.startswith(".") for p in parts):
            raise ApiError(404, "Not found")
        full = os.path.realpath(os.path.join(STATIC_DIR, rel))
        if not (full == STATIC_DIR or full.startswith(STATIC_DIR + os.sep)):
            raise ApiError(404, "Not found")
        if os.path.isdir(full):
            full = os.path.join(full, "index.html")
        if not os.path.isfile(full):
            raise ApiError(404, "Not found")
        try:
            with open(full, "rb") as f:
                body = f.read()
        except OSError:
            raise ApiError(404, "Not found")
        ext = os.path.splitext(full)[1].lower()
        ctype = MIME.get(ext) or mimetypes.guess_type(full)[0] or "application/octet-stream"
        if ext in (".html", ".css", ".js", ".webmanifest", ".json", ".svg", ".txt"):
            ctype += "; charset=utf-8"
        self._send_bytes(200, body, ctype, cache="no-cache")

    # -- routing ----------------------------------------------------------

    def _route_api(self, method: str, path: str) -> None:
        if method == "GET":
            if path == "/api/health":
                self._json(200, {"ok": True})
                return
            if path == "/api/me":
                token = self._cookie_token()
                configured = password_configured()
                authed = bool(configured and token and valid_session(token))
                self._json(200, {
                    "authenticated": authed,
                    "needsSetup": not configured,
                    "passwordManaged": bool(ENV_PASSWORD),
                })
                return
            if path == "/api/data":
                self._require_auth()
                with open_db() as conn:
                    data = get_data(conn)
                self._json(200, data)
                return
            raise ApiError(404, "接口不存在")

        if method == "POST":
            self._check_origin()
            routes = {
                "/api/setup": self._api_setup,
                "/api/login": self._api_login,
                "/api/logout": self._api_logout,
                "/api/password": self._api_password,
                "/api/records": self._api_save_record,
                "/api/import": self._api_import,
            }
            fn = routes.get(path)
            if fn:
                fn()
                return
            raise ApiError(404, "接口不存在")

        if method == "PUT":
            self._check_origin()
            if path == "/api/settings":
                self._api_put_settings()
                return
            raise ApiError(404, "接口不存在")

        if method == "DELETE":
            self._check_origin()
            if path == "/api/records":
                self._api_clear_records()
                return
            prefix = "/api/records/"
            if path.startswith(prefix):
                rid = unquote(path[len(prefix):])
                if not rid or "/" in rid or len(rid) > 64:
                    raise ApiError(404, "接口不存在")
                self._api_delete_record(rid)
                return
            raise ApiError(404, "接口不存在")

        raise ApiError(405, "不支持的请求方法")

    # -- API handlers -----------------------------------------------------

    def _api_setup(self) -> None:
        if password_configured():
            raise ApiError(409, "访问密码已经设置过了，请直接登录")
        body = self._read_json()
        pw = body.get("password")
        if not isinstance(pw, str) or len(pw) < 6:
            raise ApiError(400, "密码至少 6 位")
        if len(pw) > 128:
            raise ApiError(400, "密码最长 128 位")
        rec = make_password_record(pw)
        with open_db() as conn:
            cur = conn.execute(
                "INSERT INTO meta(key, value) VALUES('password', ?) ON CONFLICT(key) DO NOTHING",
                (json.dumps(rec),),
            )
            if cur.rowcount == 0:
                raise ApiError(409, "访问密码已经设置过了，请直接登录")
            token = create_session(conn)
        self._add_session_cookie(token)
        self._json(200, {"ok": True})

    def _api_login(self) -> None:
        if not password_configured():
            raise ApiError(409, "尚未设置访问密码", needsSetup=True)
        ip = self.client_address[0]
        if login_blocked(ip):
            raise ApiError(429, "尝试次数太多，请 10 分钟后再试")
        body = self._read_json()
        pw = body.get("password")
        if not isinstance(pw, str) or not pw or len(pw) > 256:
            raise ApiError(400, "请输入密码")
        if not check_password(pw):
            login_failed(ip)
            raise ApiError(401, "密码不正确")
        login_succeeded(ip)
        with open_db() as conn:
            token = create_session(conn)
        self._add_session_cookie(token)
        self._json(200, {"ok": True})

    def _api_logout(self) -> None:
        try:
            self._read_json()
        except ApiError:
            pass
        token = self._cookie_token()
        if token:
            with open_db() as conn:
                conn.execute("DELETE FROM sessions WHERE token_hash=?", (token_hash(token),))
        self._clear_session_cookie()
        self._json(200, {"ok": True})

    def _api_password(self) -> None:
        token = self._require_auth()
        if ENV_PASSWORD:
            raise ApiError(403, "访问密码由服务器环境变量 APP_PASSWORD 管理，不能在这里修改")
        body = self._read_json()
        current = body.get("current")
        nxt = body.get("next")
        if not isinstance(current, str) or not current:
            raise ApiError(400, "请输入当前密码")
        if not isinstance(nxt, str) or len(nxt) < 6:
            raise ApiError(400, "新密码至少 6 位")
        if len(nxt) > 128:
            raise ApiError(400, "新密码最长 128 位")
        if not check_password(current):
            raise ApiError(400, "当前密码不正确")
        rec = make_password_record(nxt)
        with open_db() as conn:
            conn.execute(
                "INSERT INTO meta(key, value) VALUES('password', ?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (json.dumps(rec),),
            )
            conn.execute("DELETE FROM sessions WHERE token_hash != ?", (token_hash(token),))
        self._json(200, {"ok": True})

    def _api_save_record(self) -> None:
        self._require_auth()
        body = self._read_json()
        rec = validate_record(body)
        replace_id = body.get("replaceId")
        if not isinstance(replace_id, str) or not replace_id or len(replace_id) > 64:
            replace_id = None
        now = now_iso()
        with open_db() as conn:
            existing = conn.execute(
                "SELECT id FROM records WHERE date=? AND slot=?", (rec["date"], rec["slot"])
            ).fetchone()
            if replace_id and (not existing or existing["id"] != replace_id):
                conn.execute("DELETE FROM records WHERE id=?", (replace_id,))
            if existing:
                rid = existing["id"]
                conn.execute(
                    "UPDATE records SET glucose=?, measured_at=?, meal=?, note=?, updated_at=? WHERE id=?",
                    (rec["glucose"], rec["measuredAt"], rec["meal"], rec["note"], now, rid),
                )
            else:
                rid = secrets.token_hex(8)
                conn.execute(
                    "INSERT INTO records(id, date, slot, glucose, measured_at, meal, note, created_at, updated_at) "
                    "VALUES(?,?,?,?,?,?,?,?,?)",
                    (rid, rec["date"], rec["slot"], rec["glucose"], rec["measuredAt"], rec["meal"], rec["note"], now, now),
                )
            row = conn.execute("SELECT * FROM records WHERE id=?", (rid,)).fetchone()
        self._json(200, {"record": row_to_record(row)})

    def _api_delete_record(self, rid: str) -> None:
        self._require_auth()
        with open_db() as conn:
            cur = conn.execute("DELETE FROM records WHERE id=?", (rid,))
            deleted = cur.rowcount > 0
        self._json(200, {"ok": True, "deleted": deleted})

    def _api_clear_records(self) -> None:
        self._require_auth()
        with open_db() as conn:
            conn.execute("DELETE FROM records")
        self._json(200, {"ok": True})

    def _api_put_settings(self) -> None:
        self._require_auth()
        body = self._read_json()
        settings = validate_settings(body)
        with open_db() as conn:
            conn.execute(
                "INSERT INTO meta(key, value) VALUES('settings', ?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (json.dumps(settings),),
            )
        self._json(200, {"settings": settings})

    def _api_import(self) -> None:
        self._require_auth()
        body = self._read_json(max_size=MAX_IMPORT)
        raw_records = body.get("records")
        if not isinstance(raw_records, list):
            raise ApiError(400, "导入内容缺少记录列表")
        if len(raw_records) > 5000:
            raise ApiError(400, "记录数量超过 5000 条上限")
        dedup: dict = {}
        for raw in raw_records:
            rec = validate_record(raw)
            dedup[(rec["date"], rec["slot"])] = rec
        settings = None
        if body.get("settings") is not None:
            settings = validate_settings(body["settings"])
        now = now_iso()
        with open_db() as conn:
            conn.execute("DELETE FROM records")
            for rec in dedup.values():
                conn.execute(
                    "INSERT INTO records(id, date, slot, glucose, measured_at, meal, note, created_at, updated_at) "
                    "VALUES(?,?,?,?,?,?,?,?,?)",
                    (secrets.token_hex(8), rec["date"], rec["slot"], rec["glucose"], rec["measuredAt"], rec["meal"], rec["note"], now, now),
                )
            if settings is not None:
                conn.execute(
                    "INSERT INTO meta(key, value) VALUES('settings', ?) "
                    "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    (json.dumps(settings),),
                )
            data = get_data(conn)
        self._json(200, data)


# --------------------------------------------------------------------------- main


def main() -> None:
    init_db()
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.daemon_threads = True

    def _stop(*_args):
        threading.Thread(target=server.shutdown, daemon=True).start()

    try:
        signal.signal(signal.SIGTERM, _stop)
        signal.signal(signal.SIGINT, _stop)
    except Exception:
        pass

    print(f"糖迹已启动 · http://{HOST}:{PORT} · 数据文件 {DB_PATH}", flush=True)
    try:
        server.serve_forever(poll_interval=0.5)
    finally:
        server.server_close()
        print("糖迹已停止", flush=True)


if __name__ == "__main__":
    main()