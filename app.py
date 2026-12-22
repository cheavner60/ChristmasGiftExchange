"""Favorite Things Draft - phone edition: Flask backend.

Implements the HTTP API, phases and data model described in SPEC.md.
Run with `python app.py` (waitress on 0.0.0.0:8000, PORT env overrides).
Tests use `create_app(db_path=..., pin_file=..., template_folder=...)`.
"""

from __future__ import annotations

import functools
import hmac
import io
import logging
import math
import os
import random
import re
import secrets
import socket
import sqlite3
import threading
import time
from collections import deque
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Callable, Deque, Dict, Iterator, List, Optional

import segno
from flask import (Blueprint, Flask, Response, current_app, jsonify,
                   render_template, request)

import draft_logic

APP_DIR = os.path.dirname(os.path.abspath(__file__))
WRITE_LOCK = threading.Lock()   # serializes every write transaction
COOKIE_MAX_AGE = 24 * 60 * 60   # 1 day
GUEST_COOKIE = "ftd_token"
ADMIN_COOKIE = "ftd_admin"
TEST_GUEST_RE = re.compile(r"^Test Guest (\d+)$")

SCHEMA = """
CREATE TABLE IF NOT EXISTS event (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    phase TEXT NOT NULL DEFAULT 'checkin',
    reveal_step INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    admin_pin TEXT NOT NULL,
    admin_token TEXT NOT NULL,
    results_text TEXT
);
CREATE TABLE IF NOT EXISTS person (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE,
    token TEXT UNIQUE,
    added_by_admin INTEGER NOT NULL DEFAULT 0,
    is_test INTEGER NOT NULL DEFAULT 0,
    submitted_at TEXT,
    ranking_changed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
-- AUTOINCREMENT: a deleted gift's number is never handed out again (until reset).
CREATE TABLE IF NOT EXISTS gift (
    number INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL UNIQUE REFERENCES person(id),
    description TEXT NOT NULL,
    added_after_ranking INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS ranking (
    person_id INTEGER NOT NULL,
    gift_number INTEGER NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (person_id, gift_number)
);
CREATE TABLE IF NOT EXISTS result (
    pick INTEGER PRIMARY KEY,
    person_id INTEGER NOT NULL,
    gift_number INTEGER NOT NULL,
    got_own INTEGER NOT NULL,
    own_gift_number INTEGER NOT NULL,
    own_avg_rank REAL,
    own_first_votes INTEGER
);
"""


# --------------------------------------------------------------------------
# Errors and small helpers
# --------------------------------------------------------------------------

class ApiError(Exception):
    """An expected failure, returned to the client as {"error": code, ...}."""

    def __init__(self, status: int, code: str, **extra: Any) -> None:
        super().__init__(code)
        self.status = status
        self.payload = {"error": code}
        self.payload.update(extra)


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def body() -> Dict[str, Any]:
    """The request's JSON object, or {} if missing/invalid."""
    data = request.get_json(silent=True)
    return data if isinstance(data, dict) else {}


def clean_name(raw: Any):
    """Return (display_name, name_key); 1-30 chars after trimming/collapsing."""
    if not isinstance(raw, str):
        raise ApiError(400, "invalid_name")
    display = " ".join(raw.split())
    if not 1 <= len(display) <= 30:
        raise ApiError(400, "invalid_name")
    return display, display.lower()


def clean_description(raw: Any) -> str:
    if not isinstance(raw, str):
        raise ApiError(400, "invalid_description")
    text = raw.strip()
    if not 1 <= len(text) <= 40:
        raise ApiError(400, "invalid_description")
    return text


def as_int(value: Any) -> Optional[int]:
    """Accept a JSON int or a digit string; anything else (bools too) is None."""
    if type(value) is int:
        return value
    if isinstance(value, str) and value.strip().isdigit():
        return int(value.strip())
    return None


def require_phase(ev: sqlite3.Row, *phases: str) -> None:
    if ev["phase"] not in phases:
        raise ApiError(409, "wrong_phase", phase=ev["phase"])


class LoginThrottle:
    """Global admin-PIN limiter: after MAX_FAILS failed logins within WINDOW seconds,
    every login (right PIN too) gets 429 until the oldest of them ages out (<= 30 s)."""

    MAX_FAILS = 5
    WINDOW = 30.0

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self.clock = clock
        self._fails: Deque[float] = deque()
        self._lock = threading.Lock()

    def attempt(self, check: Callable[[], bool]) -> None:
        """Run `check` (the PIN comparison) atomically; raise 429 or 401 bad_pin."""
        with self._lock:
            now = self.clock()
            while self._fails and now - self._fails[0] >= self.WINDOW:
                self._fails.popleft()
            if len(self._fails) >= self.MAX_FAILS:
                wait = self.WINDOW - (now - self._fails[0])
                raise ApiError(429, "too_many_tries", retry_after=max(1, int(math.ceil(wait))))
            if check():
                self._fails.clear()
                return
            self._fails.append(now)
        raise ApiError(401, "bad_pin")


# --------------------------------------------------------------------------
# Database access
# --------------------------------------------------------------------------

def connect(db_path: str) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path, timeout=15, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA synchronous = NORMAL")   # safe and fast with WAL
    return conn


@contextmanager
def read_tx() -> Iterator[sqlite3.Connection]:
    """A consistent read-only snapshot (no lock needed in WAL mode)."""
    conn = connect(current_app.config["FTD_DB"])
    try:
        conn.execute("BEGIN")
        yield conn
    finally:
        conn.close()   # closing ends the read transaction


@contextmanager
def write_tx() -> Iterator[sqlite3.Connection]:
    """One serialized write transaction; bumps event.version on success."""
    with WRITE_LOCK:
        conn = connect(current_app.config["FTD_DB"])
        try:
            conn.execute("BEGIN IMMEDIATE")
            yield conn
            conn.execute("UPDATE event SET version = version + 1 WHERE id = 1")
            conn.execute("COMMIT")
        except BaseException:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()


def init_db(db_path: str, pin_file: str) -> str:
    """Create tables and the event row (with PIN/token) if needed; write .admin_pin."""
    with WRITE_LOCK:
        conn = connect(db_path)
        try:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.executescript(SCHEMA)
            pin = str(secrets.randbelow(900000) + 100000)   # 6 digits, no leading 0
            conn.execute(
                "INSERT OR IGNORE INTO event (id, phase, reveal_step, version, admin_pin, admin_token)"
                " VALUES (1, 'checkin', 0, 1, ?, ?)", (pin, secrets.token_hex(16)))
            pin = conn.execute("SELECT admin_pin FROM event WHERE id = 1").fetchone()[0]
        finally:
            conn.close()
    with open(pin_file, "w") as fh:
        fh.write(pin + "\n")
    try:
        os.chmod(pin_file, 0o600)
    except OSError:
        pass
    return pin


def get_event(conn: sqlite3.Connection) -> sqlite3.Row:
    return conn.execute("SELECT * FROM event WHERE id = 1").fetchone()


def person_by_id(conn: sqlite3.Connection, pid: Any) -> sqlite3.Row:
    num = as_int(pid)
    row = None if num is None else conn.execute(
        "SELECT * FROM person WHERE id = ?", (num,)).fetchone()
    if row is None:
        raise ApiError(404, "not_found")
    return row


def person_by_key(conn: sqlite3.Connection, key: str) -> Optional[sqlite3.Row]:
    return conn.execute("SELECT * FROM person WHERE name_key = ?", (key,)).fetchone()


def current_guest(conn: sqlite3.Connection) -> Optional[sqlite3.Row]:
    token = request.cookies.get(GUEST_COOKIE)
    if not token:
        return None
    return conn.execute("SELECT * FROM person WHERE token = ?", (token,)).fetchone()


def require_guest(conn: sqlite3.Connection) -> sqlite3.Row:
    me = current_guest(conn)
    if me is None:
        raise ApiError(401, "not_joined")
    return me


def gift_numbers(conn: sqlite3.Connection) -> List[int]:
    return [r[0] for r in conn.execute("SELECT number FROM gift ORDER BY number")]


def own_gift(conn: sqlite3.Connection, pid: int) -> Optional[int]:
    row = conn.execute("SELECT number FROM gift WHERE owner_id = ?", (pid,)).fetchone()
    return row[0] if row else None


def ranking_of(conn: sqlite3.Connection, pid: int) -> List[int]:
    return [r[0] for r in conn.execute(
        "SELECT gift_number FROM ranking WHERE person_id = ? ORDER BY position", (pid,))]


def all_rankings(conn: sqlite3.Connection) -> Dict[int, List[int]]:
    out: Dict[int, List[int]] = {}
    for r in conn.execute("SELECT person_id, gift_number FROM ranking ORDER BY person_id, position"):
        out.setdefault(r[0], []).append(r[1])
    return out


def save_ranking(conn: sqlite3.Connection, pid: int, order: List[int]) -> None:
    """Replace all of a person's ranking rows with `order` (positions 1..n)."""
    conn.execute("DELETE FROM ranking WHERE person_id = ?", (pid,))
    conn.executemany(
        "INSERT INTO ranking (person_id, gift_number, position) VALUES (?, ?, ?)",
        [(pid, g, i) for i, g in enumerate(order, start=1)])


def is_complete(order: List[int], own: Optional[int], gifts: List[int]) -> bool:
    if own is None:
        return False
    wanted = [g for g in gifts if g != own]
    return len(order) == len(wanted) and set(order) == set(wanted)


def validate_order(raw: Any, own: int, gifts: List[int], complete: bool) -> List[int]:
    """Check a ranking order; raises invalid_ranking / incomplete_ranking."""
    if not isinstance(raw, list):
        raise ApiError(400, "invalid_ranking")
    order = [as_int(x) for x in raw]
    allowed = set(gifts) - {own}
    if any(g is None or g not in allowed for g in order) or len(set(order)) != len(order):
        raise ApiError(400, "invalid_ranking")
    if complete and set(order) != allowed:
        raise ApiError(400, "incomplete_ranking")
    return order   # type: ignore[return-value]


def create_person(conn: sqlite3.Connection, name: str, key: str, token: Optional[str] = None,
                  added_by_admin: bool = False, is_test: bool = False) -> int:
    cur = conn.execute(
        "INSERT INTO person (name, name_key, token, added_by_admin, is_test, created_at)"
        " VALUES (?, ?, ?, ?, ?, ?)",
        (name, key, token, int(added_by_admin), int(is_test), now_iso()))
    return cur.lastrowid


def create_gift(conn: sqlite3.Connection, pid: int, description: str) -> int:
    """Assign the next gift number (caller holds the write lock)."""
    ranked_before = conn.execute("SELECT 1 FROM ranking LIMIT 1").fetchone() is not None
    cur = conn.execute(
        "INSERT INTO gift (owner_id, description, added_after_ranking) VALUES (?, ?, ?)",
        (pid, description, int(ranked_before)))
    return cur.lastrowid


def participants(conn: sqlite3.Connection) -> List[sqlite3.Row]:
    """People who have a gift, in gift-number order."""
    return conn.execute(
        "SELECT p.id, p.name, p.submitted_at, g.number AS gift_number"
        " FROM person p JOIN gift g ON g.owner_id = p.id ORDER BY g.number").fetchall()


def counts(conn: sqlite3.Connection) -> Dict[str, int]:
    row = conn.execute(
        "SELECT COUNT(*), SUM(CASE WHEN p.submitted_at IS NOT NULL THEN 1 ELSE 0 END)"
        " FROM gift g JOIN person p ON p.id = g.owner_id").fetchone()
    return {"participants": row[0], "submitted": row[1] or 0}


def public_gifts(conn: sqlite3.Connection) -> List[Dict[str, Any]]:
    return [{"number": r[0], "description": r[1]}
            for r in conn.execute("SELECT number, description FROM gift ORDER BY number")]


def result_rows(conn: sqlite3.Connection, upto: Optional[int] = None) -> List[Dict[str, Any]]:
    """Stored draft picks (optionally only picks <= upto), with names looked up."""
    sql = ("SELECT r.*, p.name AS name, g.description AS description, o.name AS brought_by"
           " FROM result r LEFT JOIN person p ON p.id = r.person_id"
           " LEFT JOIN gift g ON g.number = r.gift_number"
           " LEFT JOIN person o ON o.id = g.owner_id")
    args: tuple = ()
    if upto is not None:
        sql += " WHERE r.pick <= ?"
        args = (upto,)
    rows = conn.execute(sql + " ORDER BY r.pick", args).fetchall()
    return [{"pick": r["pick"], "person_id": r["person_id"], "name": r["name"],
             "gift_number": r["gift_number"], "description": r["description"],
             "brought_by": r["brought_by"], "got_own": bool(r["got_own"]),
             "own_gift_number": r["own_gift_number"], "own_avg_rank": r["own_avg_rank"],
             "own_first_votes": r["own_first_votes"]} for r in rows]


def gift_stats(conn: sqlite3.Connection) -> List[Dict[str, Any]]:
    """Admin only: everyone by how well the gift they brought ranked, best first.

    Same rule as the draft (average rank, then first-place votes); exact ties share a place.
    `choice` is where the gift they received was on their own list (None = kept their own).
    """
    descriptions = {g["number"]: g["description"] for g in public_gifts(conn)}
    rankings = all_rankings(conn)

    def score(r):
        return (r["own_avg_rank"], -r["own_first_votes"])

    rows = sorted(result_rows(conn), key=lambda r: score(r) + (r["own_gift_number"],))
    scores = [score(r) for r in rows]
    return [{"place": scores.index(score(r)) + 1, "tied": scores.count(score(r)) > 1,
             "name": r["name"], "own_gift_number": r["own_gift_number"],
             "own_description": descriptions.get(r["own_gift_number"]),
             "own_avg_rank": r["own_avg_rank"], "own_first_votes": r["own_first_votes"],
             "received_number": r["gift_number"], "received_description": r["description"],
             "choice": None if r["got_own"]
             else rankings[r["person_id"]].index(r["gift_number"]) + 1} for r in rows]


PUBLIC_PICK_KEYS = ("pick", "name", "gift_number", "description", "brought_by", "got_own")


def reveal_payload(conn: sqlite3.Connection, ev: sqlite3.Row) -> Optional[Dict[str, Any]]:
    """Guest/TV reveal block: only picks already revealed (no owners otherwise)."""
    if ev["phase"] != "reveal":
        return None
    total = conn.execute("SELECT COUNT(*) FROM result").fetchone()[0]
    step = ev["reveal_step"]
    picks = [{k: r[k] for k in PUBLIC_PICK_KEYS} for r in result_rows(conn, upto=step)]
    return {"step": step, "total": total, "picks": picks}


# --------------------------------------------------------------------------
# Routes
# --------------------------------------------------------------------------

bp = Blueprint("ftd", __name__)


def set_cookie(resp: Response, name: str, value: str) -> Response:
    resp.set_cookie(name, value, max_age=COOKIE_MAX_AGE, httponly=True,
                    samesite="Lax", secure=False, path="/")
    return resp


def ok(**extra: Any) -> Response:
    payload: Dict[str, Any] = {"ok": True}
    payload.update(extra)
    return jsonify(payload)


# ---- pages and assets ----------------------------------------------------

@bp.route("/")
def guest_page():
    return render_template("guest.html")


@bp.route("/admin")
def admin_page():
    return render_template("admin.html")


@bp.route("/tv")
def tv_page():
    return render_template("tv.html")


@bp.route("/healthz")
def healthz():
    return jsonify({"ok": True})


@bp.route("/qr.svg")
def qr_svg():
    """SVG QR code for an http(s) URL; has both width/height and a viewBox so it scales."""
    url = request.args.get("u", "")
    if not url.lower().startswith(("http://", "https://")) or len(url) > 500:
        raise ApiError(400, "bad_url")
    buf = io.BytesIO()
    segno.make_qr(url, error="m").save(buf, kind="svg", dark="black", light="white",
                                        border=2, scale=10, omitsize=True)
    svg = buf.getvalue().decode("utf-8")
    svg = re.sub(r'viewBox="0 0 (\d+) (\d+)"',
                 r'width="\1" height="\2" viewBox="0 0 \1 \2"', svg, count=1)
    resp = Response(svg, mimetype="image/svg+xml")
    resp.headers["Cache-Control"] = "no-store"
    return resp


# ---- guest API -------------------------------------------------------------

@bp.route("/api/state")
def guest_state():
    with read_tx() as conn:
        ev = get_event(conn)
        me_row = current_guest(conn)
        me = None
        my_result = None
        if me_row is not None:
            gift = conn.execute("SELECT number, description FROM gift WHERE owner_id = ?",
                                (me_row["id"],)).fetchone()
            me = {"id": me_row["id"], "name": me_row["name"],
                  "gift": {"number": gift[0], "description": gift[1]} if gift else None,
                  "submitted": me_row["submitted_at"] is not None,
                  "ranking": ranking_of(conn, me_row["id"]),
                  "ranking_changed": bool(me_row["ranking_changed"])}
            if ev["phase"] == "reveal":
                for r in result_rows(conn, upto=ev["reveal_step"]):
                    if r["person_id"] == me_row["id"]:
                        my_result = {k: r[k] for k in PUBLIC_PICK_KEYS if k != "name"}
        return jsonify({"version": ev["version"], "phase": ev["phase"], "me": me,
                        "gifts": public_gifts(conn), "counts": counts(conn),
                        "reveal": reveal_payload(conn, ev), "my_result": my_result})


@bp.route("/api/join", methods=["POST"])
def join():
    data = body()
    name, key = clean_name(data.get("name"))
    reclaim = bool(data.get("reclaim"))
    with write_tx() as conn:
        existing = person_by_key(conn, key)
        me = current_guest(conn)
        if existing is None:
            token = secrets.token_hex(16)
            create_person(conn, name, key, token=token)
        elif me is not None and me["id"] == existing["id"]:
            token = me["token"]          # already this person: just refresh the cookie
        elif reclaim:
            token = secrets.token_hex(16)  # old phone loses access
            conn.execute("UPDATE person SET token = ? WHERE id = ?", (token, existing["id"]))
        else:
            raise ApiError(409, "name_taken", name=existing["name"])
    return set_cookie(ok(), GUEST_COOKIE, token)


@bp.route("/api/gift", methods=["POST"])
def guest_gift():
    data = body()
    with write_tx() as conn:
        me = require_guest(conn)
        if get_event(conn)["phase"] != "checkin":
            raise ApiError(409, "checkin_closed")
        description = clean_description(data.get("description"))
        number = own_gift(conn, me["id"])
        if number is None:
            number = create_gift(conn, me["id"], description)
        else:
            conn.execute("UPDATE gift SET description = ? WHERE number = ?", (description, number))
    return ok(number=number)


@bp.route("/api/ranking", methods=["PUT"])
def guest_ranking():
    data = body()
    submit = bool(data.get("submit"))
    with write_tx() as conn:
        me = require_guest(conn)
        if get_event(conn)["phase"] != "ranking":
            raise ApiError(409, "ranking_closed")
        own = own_gift(conn, me["id"])
        if own is None:
            raise ApiError(409, "no_gift")
        order = validate_order(data.get("order"), own, gift_numbers(conn), complete=submit)
        save_ranking(conn, me["id"], order)
        if submit:
            conn.execute("UPDATE person SET submitted_at = ?, ranking_changed = 0 WHERE id = ?",
                         (now_iso(), me["id"]))
        else:
            conn.execute("UPDATE person SET submitted_at = NULL WHERE id = ?", (me["id"],))
    return ok()


# ---- TV API ------------------------------------------------------------------

@bp.route("/api/tv/state")
def tv_state():
    with read_tx() as conn:
        ev = get_event(conn)
        people = []
        # Empty during check-in: diffing has_gift between polls would reveal who
        # just checked in which new gift number. The TV doesn't use it then.
        if ev["phase"] != "checkin":
            people = [{"name": r["name"], "has_gift": r["number"] is not None,
                       "submitted": r["submitted_at"] is not None}
                      for r in conn.execute(
                          "SELECT p.name, p.submitted_at, g.number FROM person p"
                          " LEFT JOIN gift g ON g.owner_id = p.id ORDER BY p.name_key, p.id")]
        return jsonify({"version": ev["version"], "phase": ev["phase"],
                        "gifts": public_gifts(conn), "people": people,
                        "counts": counts(conn), "reveal": reveal_payload(conn, ev)})


# ---- admin API -------------------------------------------------------------

def admin_required(view):
    """401 not_admin unless the ftd_admin cookie matches event.admin_token."""
    @functools.wraps(view)
    def wrapper(*args, **kwargs):
        cookie = request.cookies.get(ADMIN_COOKIE, "")
        with read_tx() as conn:
            token = get_event(conn)["admin_token"]
        if not cookie or not hmac.compare_digest(cookie.encode(), token.encode()):
            raise ApiError(401, "not_admin")
        return view(*args, **kwargs)
    return wrapper


@bp.route("/api/admin/login", methods=["POST"])
def admin_login():
    pin = body().get("pin")
    pin = str(pin).strip() if isinstance(pin, (str, int)) and type(pin) is not bool else ""
    with read_tx() as conn:
        ev = get_event(conn)
    throttle: LoginThrottle = current_app.extensions["ftd_login_throttle"]
    throttle.attempt(lambda: bool(pin) and hmac.compare_digest(
        pin.encode(), ev["admin_pin"].encode()))
    return set_cookie(ok(), ADMIN_COOKIE, ev["admin_token"])


@bp.route("/api/admin/state")
@admin_required
def admin_state():
    with read_tx() as conn:
        ev = get_event(conn)
        gifts = gift_numbers(conn)
        rankings = all_rankings(conn)
        people = []
        for r in conn.execute(
                "SELECT p.*, g.number AS gift_number, g.description AS description"
                " FROM person p LEFT JOIN gift g ON g.owner_id = p.id"
                " ORDER BY g.number IS NULL, g.number, p.id"):
            order = rankings.get(r["id"], [])
            people.append({
                "id": r["id"], "name": r["name"], "gift_number": r["gift_number"],
                "description": r["description"], "submitted": r["submitted_at"] is not None,
                "ranking": order, "ranking_complete": is_complete(order, r["gift_number"], gifts),
                "added_by_admin": bool(r["added_by_admin"]), "is_test": bool(r["is_test"])})
        gift_list = [{"number": r[0], "description": r[1], "owner": r[2]} for r in conn.execute(
            "SELECT g.number, g.description, p.name FROM gift g"
            " JOIN person p ON p.id = g.owner_id ORDER BY g.number")]
        results = stats = None
        if ev["phase"] == "reveal":
            stats = gift_stats(conn)
            results = [{k: v for k, v in r.items() if k != "person_id"}
                       for r in result_rows(conn)]
        return jsonify({
            "version": ev["version"], "phase": ev["phase"], "reveal_step": ev["reveal_step"],
            "local_url": current_app.config["LOCAL_URL"],
            "local_ip_url": current_app.config["LOCAL_IP_URL"],
            "people": people, "gifts": gift_list, "counts": counts(conn), "results": results,
            "stats": stats})


# Admin actions: each takes (conn, event_row) inside a write transaction.

def act_start_ranking(conn, ev):
    require_phase(ev, "checkin")
    gifts = gift_numbers(conn)
    if len(gifts) < 2:
        raise ApiError(400, "need_two_gifts")
    # Re-opened check-in: append late gifts to the bottom of existing rankings.
    for pid, order in all_rankings(conn).items():
        own = own_gift(conn, pid)
        late = [g for g in gifts if g != own and g not in order]
        if late:
            save_ranking(conn, pid, order + late)
            conn.execute("UPDATE person SET submitted_at = NULL, ranking_changed = 1"
                         " WHERE id = ?", (pid,))
    conn.execute("UPDATE event SET phase = 'ranking' WHERE id = 1")


def act_reopen_checkin(conn, ev):
    require_phase(ev, "ranking")
    conn.execute("UPDATE event SET phase = 'checkin' WHERE id = 1")


def draft_participants(conn) -> List[Dict[str, Any]]:
    """Participants for compute_draft; raises if fewer than 2 or not all ranked."""
    gifts = gift_numbers(conn)
    rankings = all_rankings(conn)
    parts = participants(conn)
    if len(parts) < 2:
        raise ApiError(400, "need_two_gifts")
    missing = [p["name"] for p in parts if p["submitted_at"] is None
               or not is_complete(rankings.get(p["id"], []), p["gift_number"], gifts)]
    if missing:
        raise ApiError(400, "not_all_ranked", missing=missing)
    return [{"id": p["id"], "name": p["name"], "gift_num": p["gift_number"],
             "rankings": rankings[p["id"]]} for p in parts]


def act_lock(conn, ev):
    require_phase(ev, "ranking")
    draft_participants(conn)
    conn.execute("UPDATE event SET phase = 'locked' WHERE id = 1")


def act_unlock(conn, ev):
    require_phase(ev, "locked")
    conn.execute("UPDATE event SET phase = 'ranking' WHERE id = 1")


def shuffle_reveal(pairs: List[Any]) -> None:
    """Randomize the reveal in place, so its order says nothing about whose gift ranked where."""
    random.shuffle(pairs)


def act_run_draft(conn, ev):
    require_phase(ev, "locked")
    parts = draft_participants(conn)
    scores, first_votes, order, allocations, gift_to_owner = draft_logic.compute_draft(parts)
    conn.execute("DELETE FROM result")
    reveal = list(zip(order, allocations))   # draft order: best-ranked gift's owner first
    shuffle_reveal(reveal)                   # stored once, so the reveal order never changes
    for pick, (person, alloc) in enumerate(reveal, start=1):
        own = person["gift_num"]
        conn.execute(
            "INSERT INTO result (pick, person_id, gift_number, got_own, own_gift_number,"
            " own_avg_rank, own_first_votes) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (pick, person["id"], alloc["receives"], int(alloc["got_own"]), own,
             scores.get(own), first_votes.get(own, 0)))
    text = draft_logic.format_results(scores, first_votes, order, allocations, gift_to_owner)
    conn.execute("UPDATE event SET phase = 'reveal', reveal_step = 0, results_text = ?"
                 " WHERE id = 1", (text,))


def act_reveal_next(conn, ev):
    require_phase(ev, "reveal")
    total = conn.execute("SELECT COUNT(*) FROM result").fetchone()[0]
    conn.execute("UPDATE event SET reveal_step = ? WHERE id = 1",
                 (min(ev["reveal_step"] + 1, total),))


def act_reveal_back(conn, ev):
    require_phase(ev, "reveal")
    conn.execute("UPDATE event SET reveal_step = ? WHERE id = 1",
                 (max(ev["reveal_step"] - 1, 0),))


def act_reset(conn, ev):
    for table in ("result", "ranking", "gift", "person"):
        conn.execute("DELETE FROM " + table)
    conn.execute("DELETE FROM sqlite_sequence WHERE name = 'gift'")   # numbering restarts at 1
    conn.execute("UPDATE event SET phase = 'checkin', reveal_step = 0, results_text = NULL"
                 " WHERE id = 1")


def act_add_test_guests(conn, ev):
    require_phase(ev, "checkin")
    nums = [int(m.group(1)) for m in (TEST_GUEST_RE.match(r[0]) for r in conn.execute(
        "SELECT name FROM person WHERE is_test = 1")) if m]
    n = max(nums) if nums else 0
    created = 0
    while created < 5:
        n += 1
        name, key = clean_name("Test Guest %d" % n)
        if person_by_key(conn, key) is not None:
            continue
        pid = create_person(conn, name, key, is_test=True)
        create_gift(conn, pid, "Test gift %d" % n)
        created += 1


def act_fill_test_rankings(conn, ev):
    require_phase(ev, "ranking")
    gifts = gift_numbers(conn)
    for r in conn.execute("SELECT p.id, g.number FROM person p JOIN gift g ON g.owner_id = p.id"
                          " WHERE p.is_test = 1").fetchall():
        order = [g for g in gifts if g != r[1]]
        random.shuffle(order)
        save_ranking(conn, r[0], order)
        conn.execute("UPDATE person SET submitted_at = ?, ranking_changed = 0 WHERE id = ?",
                     (now_iso(), r[0]))


ACTIONS = {
    "start_ranking": act_start_ranking, "reopen_checkin": act_reopen_checkin,
    "lock": act_lock, "unlock": act_unlock, "run_draft": act_run_draft,
    "reveal_next": act_reveal_next, "reveal_back": act_reveal_back, "reset": act_reset,
    "add_test_guests": act_add_test_guests, "fill_test_rankings": act_fill_test_rankings,
}


@bp.route("/api/admin/action", methods=["POST"])
@admin_required
def admin_action():
    fn = ACTIONS.get(body().get("action"))  # type: ignore[arg-type]
    if fn is None:
        raise ApiError(400, "unknown_action")
    with write_tx() as conn:
        fn(conn, get_event(conn))
    return ok()


# Admin person operations: each takes (conn, event_row, data) and returns extra JSON.

def op_add(conn, ev, data):
    name, key = clean_name(data.get("name"))
    existing = person_by_key(conn, key)
    if existing is not None:
        raise ApiError(409, "name_taken", name=existing["name"])
    if ev["phase"] != "checkin":
        pid = create_person(conn, name, key, added_by_admin=True)
        return {"id": pid, "gift": False}
    description = clean_description(data.get("description"))
    pid = create_person(conn, name, key, added_by_admin=True)
    return {"id": pid, "gift": True, "number": create_gift(conn, pid, description)}


def op_edit(conn, ev, data):
    person = person_by_id(conn, data.get("id"))
    require_phase(ev, "checkin", "ranking", "locked")
    if data.get("name") is not None:
        name, key = clean_name(data.get("name"))
        clash = person_by_key(conn, key)
        if clash is not None and clash["id"] != person["id"]:
            raise ApiError(409, "name_taken", name=clash["name"])
        conn.execute("UPDATE person SET name = ?, name_key = ? WHERE id = ?",
                     (name, key, person["id"]))
    number = own_gift(conn, person["id"])
    raw = data.get("description")
    if raw is not None:
        if number is not None:
            conn.execute("UPDATE gift SET description = ? WHERE number = ?",
                         (clean_description(raw), number))
        elif isinstance(raw, str) and raw.strip():
            # No gift yet: same rule as guests - only during check-in.
            if ev["phase"] != "checkin":
                raise ApiError(409, "checkin_closed")
            number = create_gift(conn, person["id"], clean_description(raw))
    return {"number": number}


def op_remove(conn, ev, data):
    person = person_by_id(conn, data.get("id"))
    require_phase(ev, "checkin", "ranking", "locked")
    pid = person["id"]
    own = own_gift(conn, pid)
    conn.execute("DELETE FROM ranking WHERE person_id = ?", (pid,))
    conn.execute("DELETE FROM gift WHERE owner_id = ?", (pid,))
    conn.execute("DELETE FROM person WHERE id = ?", (pid,))
    if own is not None:
        gifts = gift_numbers(conn)
        for other, order in all_rankings(conn).items():
            if own not in order:
                continue
            order = [g for g in order if g != own]   # close up positions
            save_ranking(conn, other, order)
            if not is_complete(order, own_gift(conn, other), gifts):
                conn.execute("UPDATE person SET submitted_at = NULL WHERE id = ?", (other,))
    return {}


def op_set_ranking(conn, ev, data):
    person = person_by_id(conn, data.get("id"))
    require_phase(ev, "ranking")
    own = own_gift(conn, person["id"])
    if own is None:
        raise ApiError(409, "no_gift")
    order = validate_order(data.get("order"), own, gift_numbers(conn), complete=True)
    save_ranking(conn, person["id"], order)
    conn.execute("UPDATE person SET submitted_at = ?, ranking_changed = 0 WHERE id = ?",
                 (now_iso(), person["id"]))
    return {}


PERSON_OPS = {"add": op_add, "edit": op_edit, "remove": op_remove, "set_ranking": op_set_ranking}


@bp.route("/api/admin/person", methods=["POST"])
@admin_required
def admin_person():
    data = body()
    fn = PERSON_OPS.get(data.get("op"))  # type: ignore[arg-type]
    if fn is None:
        raise ApiError(400, "unknown_op")
    with write_tx() as conn:
        extra = fn(conn, get_event(conn), data)
    return ok(**extra)


@bp.route("/api/admin/results.txt")
@admin_required
def admin_results():
    with read_tx() as conn:
        text = get_event(conn)["results_text"]
    if not text:
        raise ApiError(404, "no_results")
    resp = Response(text, mimetype="text/plain")
    resp.headers["Content-Disposition"] = 'attachment; filename="favorite-things-draft-results.txt"'
    return resp


# --------------------------------------------------------------------------
# App factory and entry point
# --------------------------------------------------------------------------

def default_local_url(port: int) -> str:
    host = socket.gethostname() or "localhost"
    if "." not in host:
        host += ".local"
    return "http://%s:%d" % (host, port)


def create_app(db_path: Optional[str] = None, pin_file: Optional[str] = None,
               template_folder: Optional[str] = None) -> Flask:
    """Build the Flask app, creating/opening the DB and writing .admin_pin."""
    app = Flask(__name__, template_folder=template_folder or "templates")
    port = int(os.environ.get("PORT") or 8000)
    app.config.update(
        FTD_DB=db_path or os.environ.get("FTD_DB") or os.path.join(APP_DIR, "draft.db"),
        FTD_PIN_FILE=pin_file or os.environ.get("FTD_PIN_FILE") or os.path.join(APP_DIR, ".admin_pin"),
        LOCAL_URL=os.environ.get("LOCAL_URL") or default_local_url(port),
        LOCAL_IP_URL=os.environ.get("LOCAL_IP_URL") or None,
        MAX_CONTENT_LENGTH=64 * 1024,
    )
    app.json.sort_keys = False  # type: ignore[attr-defined]
    init_db(app.config["FTD_DB"], app.config["FTD_PIN_FILE"])
    app.extensions["ftd_login_throttle"] = LoginThrottle()
    app.register_blueprint(bp)

    @app.errorhandler(ApiError)
    def handle_api_error(err: ApiError):
        return jsonify(err.payload), err.status

    @app.errorhandler(404)
    @app.errorhandler(405)
    def handle_http_error(err):
        if request.path.startswith("/api/"):
            code = "not_found" if err.code == 404 else "method_not_allowed"
            return jsonify({"error": code}), err.code
        return err

    @app.after_request
    def no_cache(resp: Response) -> Response:
        if not request.path.startswith("/static/"):
            resp.headers["Cache-Control"] = "no-store"
        return resp

    return app


def main() -> None:
    from waitress import serve
    logging.getLogger("waitress.queue").setLevel(logging.ERROR)   # burst-load noise
    port = int(os.environ.get("PORT") or 8000)
    app = create_app()
    print("Favorite Things Draft serving on http://0.0.0.0:%d (admin PIN in %s)"
          % (port, app.config["FTD_PIN_FILE"]), flush=True)
    serve(app, host="0.0.0.0", port=port, threads=16)


if __name__ == "__main__":
    main()
