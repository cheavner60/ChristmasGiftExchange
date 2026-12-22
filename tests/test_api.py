"""API tests for the Favorite Things Draft backend (pytest + Flask test client).

Each Flask test client is a separate "phone" with its own cookie jar.
Templates are throwaway placeholders in a temp dir (never the project's templates/).
"""

from __future__ import annotations

import json
import os
import random
import sqlite3
import sys
import threading
import xml.etree.ElementTree as ET
from collections import defaultdict

import pytest

PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, PROJECT_DIR)

import app as ftd  # noqa: E402
import draft_logic  # noqa: E402


# ---------------------------------------------------------------------------
# Fixtures and helpers
# ---------------------------------------------------------------------------

@pytest.fixture
def tmp_env(tmp_path):
    tpl = tmp_path / "templates"
    tpl.mkdir()
    for page in ("guest", "admin", "tv"):
        (tpl / (page + ".html")).write_text("<!doctype html><title>%s page</title>" % page)
    return {"db": str(tmp_path / "draft.db"), "pin": str(tmp_path / ".admin_pin"),
            "tpl": str(tpl)}


def make_app(env):
    application = ftd.create_app(db_path=env["db"], pin_file=env["pin"],
                                 template_folder=env["tpl"])
    application.config["TESTING"] = True
    return application


@pytest.fixture
def app(tmp_env):
    return make_app(tmp_env)


def read_pin(app):
    with open(app.config["FTD_PIN_FILE"]) as fh:
        return fh.read().strip()


def db_rows(app, sql, args=()):
    conn = sqlite3.connect(app.config["FTD_DB"])
    try:
        return conn.execute(sql, args).fetchall()
    finally:
        conn.close()


@pytest.fixture
def admin(app):
    c = app.test_client()
    r = c.post("/api/admin/login", json={"pin": read_pin(app)})
    assert r.status_code == 200
    return c


def join(app, name, reclaim=False, client=None):
    c = client or app.test_client()
    r = c.post("/api/join", json={"name": name, "reclaim": reclaim})
    assert r.status_code == 200, r.get_json()
    return c


def checkin(app, name, description=None):
    """A phone that joined and checked in a gift; returns (client, gift_number)."""
    c = join(app, name)
    r = c.post("/api/gift", json={"description": description or ("thing of " + name.lower())})
    assert r.status_code == 200, r.get_json()
    return c, r.get_json()["number"]


def act(admin, action):
    return admin.post("/api/admin/action", json={"action": action})


def act_ok(admin, action):
    r = act(admin, action)
    assert r.status_code == 200, (action, r.get_json())


def state(c):
    r = c.get("/api/state")
    assert r.status_code == 200
    return r.get_json()


def admin_state(admin):
    r = admin.get("/api/admin/state")
    assert r.status_code == 200
    return r.get_json()


def version(app):
    return state(app.test_client())["version"]


def rank_all(c, submit=True, rng=None):
    """Rank every gift except own (random order if rng given) and save."""
    s = state(c)
    own = s["me"]["gift"]["number"]
    order = [g["number"] for g in s["gifts"] if g["number"] != own]
    if rng is not None:
        rng.shuffle(order)
    r = c.put("/api/ranking", json={"order": order, "submit": submit})
    assert r.status_code == 200, r.get_json()
    return order


def party(app, admin, names):
    """Check everyone in, start ranking; returns {name: (client, gift_number)}."""
    phones = {n: checkin(app, n) for n in names}
    act_ok(admin, "start_ranking")
    return phones


# ---------------------------------------------------------------------------
# Pages, assets, health
# ---------------------------------------------------------------------------

def test_pages_render_templates_and_healthz(app):
    c = app.test_client()
    for path, page in (("/", "guest"), ("/admin", "admin"), ("/tv", "tv")):
        r = c.get(path)
        assert r.status_code == 200
        assert (page + " page").encode() in r.data
    r = c.get("/healthz")
    assert r.status_code == 200 and r.get_json() == {"ok": True}


def test_api_responses_are_not_cached_and_unknown_api_is_json(app):
    c = app.test_client()
    assert c.get("/api/state").headers["Cache-Control"] == "no-store"
    r = c.get("/api/nope")
    assert r.status_code == 404 and r.get_json() == {"error": "not_found"}


def test_qr_svg(app):
    c = app.test_client()
    r = c.get("/qr.svg", query_string={"u": "https://test-words-here.trycloudflare.com"})
    assert r.status_code == 200
    assert r.mimetype == "image/svg+xml"
    assert r.headers["Cache-Control"] == "no-store"
    root = ET.fromstring(r.data)        # parses as XML
    assert root.tag.endswith("svg")
    assert root.get("viewBox") and root.get("width") and root.get("height")
    text = r.data.decode()
    assert "#000" in text and "#fff" in text
    assert c.get("/qr.svg", query_string={"u": "http://192.168.1.20:8000"}).status_code == 200
    for bad in ("javascript:alert(1)", "", "ftp://x.com", "//evil.com"):
        r = c.get("/qr.svg", query_string={"u": bad})
        assert r.status_code == 400, bad
        assert r.get_json()["error"] == "bad_url"
    assert c.get("/qr.svg").status_code == 400


# ---------------------------------------------------------------------------
# Joining and identity
# ---------------------------------------------------------------------------

def test_join_sets_guest_cookie_with_required_attributes(app):
    c = app.test_client()
    r = c.post("/api/join", json={"name": "Ann"})
    assert r.status_code == 200 and r.get_json() == {"ok": True}
    cookie = [h for h in r.headers.getlist("Set-Cookie") if h.startswith("ftd_token=")][0]
    value = cookie.split(";")[0].split("=", 1)[1]
    assert len(value) == 32 and int(value, 16) >= 0
    lower = cookie.lower()
    assert "httponly" in lower and "samesite=lax" in lower and "max-age=86400" in lower
    assert "secure" not in lower.replace("samesite", "")
    me = state(c)["me"]
    assert me["name"] == "Ann" and me["gift"] is None and me["ranking"] == []
    assert me["submitted"] is False and me["ranking_changed"] is False


def test_join_name_taken_then_reclaim(app):
    phone1 = join(app, "Ann")
    phone2 = app.test_client()
    r = phone2.post("/api/join", json={"name": "  ann  "})
    assert r.status_code == 409
    assert r.get_json() == {"error": "name_taken", "name": "Ann"}
    assert state(phone2)["me"] is None
    r = phone2.post("/api/join", json={"name": "ANN", "reclaim": True})
    assert r.status_code == 200
    assert state(phone2)["me"]["name"] == "Ann"
    assert state(phone1)["me"] is None          # old phone lost access
    assert len(db_rows(app, "SELECT * FROM person")) == 1


def test_join_name_rules_and_identity_switch(app):
    c = app.test_client()
    for bad in ("", "   ", "x" * 31, None, 42):
        r = c.post("/api/join", json={"name": bad})
        assert r.status_code == 400 and r.get_json()["error"] == "invalid_name"
    join(app, "  Mary   Ann  ", client=c)
    assert state(c)["me"]["name"] == "Mary Ann"
    assert db_rows(app, "SELECT name_key FROM person") == [("mary ann",)]
    join(app, "x" * 30, client=c)               # switches identity
    assert state(c)["me"]["name"] == "x" * 30
    join(app, "X" * 30, client=c)               # own name again: fine, no new person
    assert len(db_rows(app, "SELECT * FROM person")) == 2


def test_join_allowed_in_any_phase(app, admin):
    party(app, admin, ["Ann", "Ben"])
    late = join(app, "Late Larry")
    assert state(late)["me"]["gift"] is None


def test_guest_endpoints_require_cookie(app):
    c = app.test_client()
    r = c.post("/api/gift", json={"description": "socks"})
    assert r.status_code == 401 and r.get_json()["error"] == "not_joined"
    r = c.put("/api/ranking", json={"order": [], "submit": False})
    assert r.status_code == 401 and r.get_json()["error"] == "not_joined"


# ---------------------------------------------------------------------------
# Gifts
# ---------------------------------------------------------------------------

def test_gift_numbering_sequential_and_never_reused(app, admin):
    a, n_a = checkin(app, "Ann")
    b, n_b = checkin(app, "Ben")
    c, n_c = checkin(app, "Cal")
    assert (n_a, n_b, n_c) == (1, 2, 3)
    r = b.post("/api/gift", json={"description": "  new words  "})
    assert r.get_json() == {"ok": True, "number": 2}
    assert state(b)["me"]["gift"] == {"number": 2, "description": "new words"}
    ben_id = state(b)["me"]["id"]
    assert admin.post("/api/admin/person", json={"op": "remove", "id": ben_id}).status_code == 200
    assert [g["number"] for g in state(a)["gifts"]] == [1, 3]   # gap kept
    d, n_d = checkin(app, "Dee")
    assert n_d == 4
    dee_id = state(d)["me"]["id"]
    admin.post("/api/admin/person", json={"op": "remove", "id": dee_id})
    _, n_e = checkin(app, "Eve")
    assert n_e == 5                                             # highest number not reused either


def test_gift_description_rules(app):
    c = join(app, "Ann")
    for bad in ("", "    ", "y" * 41, None, 5):
        r = c.post("/api/gift", json={"description": bad})
        assert r.status_code == 400 and r.get_json()["error"] == "invalid_description"
    assert c.post("/api/gift", json={"description": "y" * 40}).status_code == 200


def test_concurrent_checkins_never_collide(app):
    n = 40
    numbers, errors = [], []
    barrier = threading.Barrier(n)

    def worker(i):
        try:
            c = app.test_client()
            c.post("/api/join", json={"name": "Guest %d" % i})
            barrier.wait()
            r = c.post("/api/gift", json={"description": "gift %d" % i})
            assert r.status_code == 200, r.get_json()
            numbers.append(r.get_json()["number"])
        except Exception as exc:  # pragma: no cover - surfaced below
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(n)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors
    assert sorted(numbers) == list(range(1, n + 1))


def test_gift_only_during_checkin(app, admin):
    phones = party(app, admin, ["Ann", "Ben"])
    r = phones["Ann"][0].post("/api/gift", json={"description": "changed"})
    assert r.status_code == 409 and r.get_json()["error"] == "checkin_closed"
    late = join(app, "Late")
    r = late.post("/api/gift", json={"description": "late gift"})
    assert r.status_code == 409 and r.get_json()["error"] == "checkin_closed"


# ---------------------------------------------------------------------------
# Phase transitions
# ---------------------------------------------------------------------------

def expect_wrong_phase(admin, action, phase):
    r = act(admin, action)
    assert r.status_code == 409, (action, r.get_json())
    assert r.get_json() == {"error": "wrong_phase", "phase": phase}


def test_every_phase_transition_and_wrong_phase_errors(app, admin):
    assert act(admin, "bogus").get_json()["error"] == "unknown_action"
    assert act(admin, "bogus").status_code == 400

    # checkin
    for a in ("reopen_checkin", "lock", "unlock", "run_draft", "reveal_next",
              "reveal_back", "fill_test_rankings"):
        expect_wrong_phase(admin, a, "checkin")
    a_phone, _ = checkin(app, "Ann")
    v = version(app)
    r = act(admin, "start_ranking")
    assert r.status_code == 400 and r.get_json() == {"error": "need_two_gifts"}
    assert version(app) == v                     # failed actions do not write
    b_phone, _ = checkin(app, "Ben")
    act_ok(admin, "start_ranking")
    assert admin_state(admin)["phase"] == "ranking"
    assert version(app) > v

    # ranking
    for a in ("start_ranking", "unlock", "run_draft", "reveal_next", "reveal_back",
              "add_test_guests"):
        expect_wrong_phase(admin, a, "ranking")
    act_ok(admin, "reopen_checkin")
    assert state(a_phone)["phase"] == "checkin"
    act_ok(admin, "start_ranking")
    rank_all(a_phone)
    rank_all(b_phone)
    act_ok(admin, "lock")

    # locked
    for a in ("start_ranking", "reopen_checkin", "lock", "reveal_next", "reveal_back",
              "add_test_guests", "fill_test_rankings"):
        expect_wrong_phase(admin, a, "locked")
    r = a_phone.put("/api/ranking", json={"order": [2], "submit": True})
    assert r.status_code == 409 and r.get_json()["error"] == "ranking_closed"
    act_ok(admin, "unlock")
    assert state(a_phone)["phase"] == "ranking"
    act_ok(admin, "lock")
    act_ok(admin, "run_draft")

    # reveal
    s = admin_state(admin)
    assert s["phase"] == "reveal" and s["reveal_step"] == 0
    for a in ("start_ranking", "reopen_checkin", "lock", "unlock", "run_draft",
              "add_test_guests", "fill_test_rankings"):
        expect_wrong_phase(admin, a, "reveal")
    act_ok(admin, "reset")
    assert admin_state(admin)["phase"] == "checkin"


def test_version_increments_on_every_write(app, admin):
    v0 = version(app)
    c = join(app, "Ann")
    v1 = version(app)
    c.post("/api/gift", json={"description": "socks"})
    v2 = version(app)
    admin.post("/api/admin/person", json={"op": "add", "name": "Ben", "description": "hat"})
    v3 = version(app)
    assert v0 < v1 < v2 < v3
    c.post("/api/gift", json={"description": ""})         # rejected: no write
    assert version(app) == v3
    assert admin_state(admin)["version"] == v3
    assert app.test_client().get("/api/tv/state").get_json()["version"] == v3


# ---------------------------------------------------------------------------
# Ranking
# ---------------------------------------------------------------------------

def test_ranking_validation(app, admin):
    phones = party(app, admin, ["Ann", "Ben", "Cal", "Dee"])
    ann, own = phones["Ann"]
    assert own == 1
    bad_orders = [[1, 2], [2, 2], [2, 99], "2,3,4", [2, True], [2.0], [None]]
    for order in bad_orders:
        r = ann.put("/api/ranking", json={"order": order, "submit": False})
        assert r.status_code == 400, order
        assert r.get_json()["error"] == "invalid_ranking"
    # partial autosave
    assert ann.put("/api/ranking", json={"order": [3], "submit": False}).status_code == 200
    me = state(ann)["me"]
    assert me["ranking"] == [3] and me["submitted"] is False
    # submit incomplete
    r = ann.put("/api/ranking", json={"order": [3, 2], "submit": True})
    assert r.status_code == 400 and r.get_json()["error"] == "incomplete_ranking"
    assert state(ann)["me"]["ranking"] == [3]       # failed submit changes nothing
    # submit complete
    assert ann.put("/api/ranking", json={"order": [4, 2, 3], "submit": True}).status_code == 200
    me = state(ann)["me"]
    assert me["ranking"] == [4, 2, 3] and me["submitted"] is True
    assert state(ann)["counts"] == {"participants": 4, "submitted": 1}
    # editing again (autosave) clears submitted
    ann.put("/api/ranking", json={"order": [2, 4], "submit": False})
    me = state(ann)["me"]
    assert me["ranking"] == [2, 4] and me["submitted"] is False
    # empty autosave allowed
    assert ann.put("/api/ranking", json={"order": [], "submit": False}).status_code == 200
    # person without a gift
    nogift = join(app, "Nobody")
    r = nogift.put("/api/ranking", json={"order": [2], "submit": False})
    assert r.status_code == 409 and r.get_json()["error"] == "no_gift"


def test_ranking_closed_outside_ranking_phase(app):
    c, _ = checkin(app, "Ann")
    checkin(app, "Ben")
    r = c.put("/api/ranking", json={"order": [2], "submit": False})
    assert r.status_code == 409 and r.get_json()["error"] == "ranking_closed"


def test_lock_refuses_and_lists_missing_names(app, admin):
    phones = party(app, admin, ["Ann", "Ben", "Cal", "Dee"])
    join(app, "No Gift Nell")                     # not a participant: ignored by lock
    rank_all(phones["Ann"][0])
    rank_all(phones["Cal"][0], submit=False)      # complete but not submitted
    r = act(admin, "lock")
    assert r.status_code == 400
    assert r.get_json() == {"error": "not_all_ranked", "missing": ["Ben", "Cal", "Dee"]}
    for n in ("Ben", "Cal", "Dee"):
        rank_all(phones[n][0])
    act_ok(admin, "lock")
    assert admin_state(admin)["phase"] == "locked"


def test_reopen_checkin_appends_late_gift(app, admin):
    phones = party(app, admin, ["Ann", "Ben", "Cal"])
    ann, ben, cal = phones["Ann"][0], phones["Ben"][0], phones["Cal"][0]
    ann.put("/api/ranking", json={"order": [3, 2], "submit": True})
    ben.put("/api/ranking", json={"order": [3], "submit": False})    # partial
    act_ok(admin, "reopen_checkin")
    dee, n_dee = checkin(app, "Dee")
    assert n_dee == 4
    assert db_rows(app, "SELECT added_after_ranking FROM gift WHERE number = 4") == [(1,)]
    assert db_rows(app, "SELECT added_after_ranking FROM gift WHERE number = 1") == [(0,)]
    act_ok(admin, "start_ranking")

    me = state(ann)["me"]
    assert me["ranking"] == [3, 2, 4]
    assert me["submitted"] is False and me["ranking_changed"] is True
    me = state(ben)["me"]
    assert me["ranking"] == [3, 1, 4]                 # unranked gifts appended in number order
    assert me["ranking_changed"] is True
    me = state(cal)["me"]                             # had no rows: untouched
    assert me["ranking"] == [] and me["ranking_changed"] is False
    assert state(dee)["me"]["ranking"] == []

    # submitting clears ranking_changed
    ann.put("/api/ranking", json={"order": [4, 3, 2], "submit": True})
    me = state(ann)["me"]
    assert me["submitted"] is True and me["ranking_changed"] is False


def test_reopen_without_new_gift_keeps_submitted(app, admin):
    phones = party(app, admin, ["Ann", "Ben"])
    rank_all(phones["Ann"][0])
    act_ok(admin, "reopen_checkin")
    act_ok(admin, "start_ranking")
    me = state(phones["Ann"][0])["me"]
    assert me["submitted"] is True and me["ranking_changed"] is False


# ---------------------------------------------------------------------------
# Admin auth
# ---------------------------------------------------------------------------

def test_admin_auth(app):
    c = app.test_client()
    calls = [("get", "/api/admin/state", None),
             ("post", "/api/admin/action", {"action": "reset"}),
             ("post", "/api/admin/person", {"op": "add", "name": "X", "description": "y"}),
             ("get", "/api/admin/results.txt", None)]
    for method, path, payload in calls:
        r = getattr(c, method)(path, json=payload) if payload else getattr(c, method)(path)
        assert r.status_code == 401, path
        assert r.get_json() == {"error": "not_admin"}

    c.set_cookie("ftd_admin", "0" * 32)
    assert c.get("/api/admin/state").status_code == 401

    pin = read_pin(app)
    assert len(pin) == 6 and pin.isdigit()
    wrong = "000000" if pin != "000000" else "111111"
    for bad in (wrong, "", None, 123):
        r = c.post("/api/admin/login", json={"pin": bad})
        assert r.status_code == 401 and r.get_json() == {"error": "bad_pin"}

    r = c.post("/api/admin/login", json={"pin": pin})
    assert r.status_code == 200
    cookie = [h for h in r.headers.getlist("Set-Cookie") if h.startswith("ftd_admin=")][0]
    token = db_rows(app, "SELECT admin_token FROM event")[0][0]
    assert cookie.startswith("ftd_admin=" + token) and len(token) == 32
    assert c.get("/api/admin/state").status_code == 200
    # numeric PIN also accepted
    assert app.test_client().post("/api/admin/login", json={"pin": int(pin)}).status_code == 200


# ---------------------------------------------------------------------------
# Admin person operations
# ---------------------------------------------------------------------------

def person_op(admin, **payload):
    return admin.post("/api/admin/person", json=payload)


def test_admin_person_add(app, admin):
    r = person_op(admin, op="add", name="Grandma", description="knitted scarf")
    body = r.get_json()
    assert r.status_code == 200 and body["ok"] and body["gift"] is True and body["number"] == 1
    p = admin_state(admin)["people"][0]
    assert p["name"] == "Grandma" and p["added_by_admin"] is True and p["gift_number"] == 1
    r = person_op(admin, op="add", name=" grandma ", description="x")
    assert r.status_code == 409 and r.get_json() == {"error": "name_taken", "name": "Grandma"}
    r = person_op(admin, op="add", name="Pop", description="")
    assert r.status_code == 400 and r.get_json()["error"] == "invalid_description"
    assert r.status_code == 400 and len(admin_state(admin)["people"]) == 1
    assert person_op(admin, op="bogus").get_json()["error"] == "unknown_op"

    checkin(app, "Ann")
    act_ok(admin, "start_ranking")
    r = person_op(admin, op="add", name="Uncle Ed", description="ignored now")
    assert r.status_code == 200 and r.get_json()["gift"] is False
    people = admin_state(admin)["people"]
    assert people[-1]["name"] == "Uncle Ed" and people[-1]["gift_number"] is None


def test_admin_person_edit(app, admin):
    ann, _ = checkin(app, "Ann")
    checkin(app, "Ben")
    nogift = join(app, "Cal")
    ann_id = state(ann)["me"]["id"]
    cal_id = state(nogift)["me"]["id"]

    r = person_op(admin, op="edit", id=ann_id, name="Annie  B", description=" fuzzy socks ")
    assert r.status_code == 200
    me = state(ann)["me"]
    assert me["name"] == "Annie B" and me["gift"] == {"number": 1, "description": "fuzzy socks"}
    r = person_op(admin, op="edit", id=ann_id, name="ben")
    assert r.status_code == 409 and r.get_json() == {"error": "name_taken", "name": "Ben"}
    assert person_op(admin, op="edit", id=ann_id, name="ANNIE B").status_code == 200  # own name
    assert person_op(admin, op="edit", id=ann_id, description="").status_code == 400
    assert person_op(admin, op="edit", id=9999, name="Zed").status_code == 404
    assert person_op(admin, op="edit", id=str(ann_id), name="Ann").status_code == 200

    # a no-gift person gets a gift via edit during check-in
    r = person_op(admin, op="edit", id=cal_id, description="board game")
    assert r.get_json()["number"] == 3

    act_ok(admin, "start_ranking")
    assert person_op(admin, op="edit", id=ann_id, description="wool socks").status_code == 200
    assert state(ann)["me"]["gift"]["description"] == "wool socks"
    late = join(app, "Late")
    r = person_op(admin, op="edit", id=state(late)["me"]["id"], description="cookies")
    assert r.status_code == 409 and r.get_json()["error"] == "checkin_closed"

    rank_all(ann)
    for p in admin_state(admin)["people"]:
        if p["name"] in ("Ben", "Cal"):
            order = [g for g in (1, 2, 3) if g != p["gift_number"]]
            assert person_op(admin, op="set_ranking", id=p["id"], order=order).status_code == 200
    act_ok(admin, "lock")
    act_ok(admin, "run_draft")
    r = person_op(admin, op="edit", id=ann_id, name="Renamed")
    assert r.status_code == 409 and r.get_json() == {"error": "wrong_phase", "phase": "reveal"}


def test_admin_remove_closes_up_rankings(app, admin):
    phones = party(app, admin, ["Ann", "Ben", "Cal", "Dee"])
    ann, ben, cal = phones["Ann"][0], phones["Ben"][0], phones["Cal"][0]
    ann.put("/api/ranking", json={"order": [3, 2, 4], "submit": True})
    ben.put("/api/ranking", json={"order": [4, 3, 1], "submit": True})
    cal.put("/api/ranking", json={"order": [2], "submit": False})
    ben_id = state(ben)["me"]["id"]

    assert person_op(admin, op="remove", id=ben_id).status_code == 200
    assert state(ben)["me"] is None
    assert [g["number"] for g in state(ann)["gifts"]] == [1, 3, 4]
    me = state(ann)["me"]
    assert me["ranking"] == [3, 4] and me["submitted"] is True    # still complete
    assert state(cal)["me"]["ranking"] == []
    assert db_rows(app, "SELECT person_id, gift_number, position FROM ranking"
                        " WHERE person_id = ? ORDER BY position", (me["id"],)) == \
        [(me["id"], 3, 1), (me["id"], 4, 2)]
    assert db_rows(app, "SELECT COUNT(*) FROM ranking WHERE gift_number = 2 OR person_id = ?",
                   (ben_id,)) == [(0,)]
    assert person_op(admin, op="remove", id=ben_id).status_code == 404


def test_remove_makes_incomplete_ranking_unsubmitted(app, admin):
    phones = party(app, admin, ["Ann", "Ben", "Cal"])
    ann = phones["Ann"][0]
    ann.put("/api/ranking", json={"order": [2, 3], "submit": True})
    act_ok(admin, "reopen_checkin")
    checkin(app, "Dee")                           # gift 4, not in Ann's ranking yet
    ben_id = state(phones["Ben"][0])["me"]["id"]
    person_op(admin, op="remove", id=ben_id)
    me = state(ann)["me"]
    assert me["ranking"] == [3] and me["submitted"] is False


def test_admin_set_ranking(app, admin):
    phones = party(app, admin, ["Ann", "Ben", "Cal"])
    ann_id = state(phones["Ann"][0])["me"]["id"]
    r = person_op(admin, op="set_ranking", id=ann_id, order=[2])
    assert r.status_code == 400 and r.get_json()["error"] == "incomplete_ranking"
    r = person_op(admin, op="set_ranking", id=ann_id, order=[1, 2, 3])
    assert r.status_code == 400 and r.get_json()["error"] == "invalid_ranking"
    assert person_op(admin, op="set_ranking", id=ann_id, order=[3, 2]).status_code == 200
    me = state(phones["Ann"][0])["me"]
    assert me["ranking"] == [3, 2] and me["submitted"] is True
    p = [p for p in admin_state(admin)["people"] if p["id"] == ann_id][0]
    assert p["ranking_complete"] is True and p["submitted"] is True
    nogift_id = state(join(app, "Nell"))["me"]["id"]
    r = person_op(admin, op="set_ranking", id=nogift_id, order=[])
    assert r.status_code == 409 and r.get_json()["error"] == "no_gift"
    act_ok(admin, "reopen_checkin")
    r = person_op(admin, op="set_ranking", id=ann_id, order=[3, 2])
    assert r.status_code == 409 and r.get_json() == {"error": "wrong_phase", "phase": "checkin"}


def test_admin_state_shape_and_order(app, admin):
    join(app, "Zed")                     # no gift: listed last
    checkin(app, "Bob")
    checkin(app, "Amy")
    s = admin_state(admin)
    assert [p["name"] for p in s["people"]] == ["Bob", "Amy", "Zed"]
    assert s["people"][2]["gift_number"] is None and s["people"][2]["ranking_complete"] is False
    assert s["gifts"] == [{"number": 1, "description": "thing of bob", "owner": "Bob"},
                          {"number": 2, "description": "thing of amy", "owner": "Amy"}]
    assert s["counts"] == {"participants": 2, "submitted": 0}
    assert s["results"] is None and s["reveal_step"] == 0
    assert s["local_url"].startswith("http://") and "local_ip_url" in s
    keys = {"id", "name", "gift_number", "description", "submitted", "ranking",
            "ranking_complete", "added_by_admin", "is_test"}
    assert set(s["people"][0]) == keys


def test_local_urls_from_env(tmp_env, monkeypatch):
    monkeypatch.setenv("LOCAL_URL", "http://Hosts-Mac.local:8000")
    monkeypatch.setenv("LOCAL_IP_URL", "http://192.168.1.20:8000")
    application = make_app(tmp_env)
    c = application.test_client()
    c.post("/api/admin/login", json={"pin": read_pin(application)})
    s = admin_state(c)
    assert s["local_url"] == "http://Hosts-Mac.local:8000"
    assert s["local_ip_url"] == "http://192.168.1.20:8000"
    monkeypatch.delenv("LOCAL_IP_URL")
    application = make_app(tmp_env)
    c = application.test_client()
    c.post("/api/admin/login", json={"pin": read_pin(application)})
    assert admin_state(c)["local_ip_url"] is None


def test_tv_state_people_sorted_by_name(app, admin):
    tv = app.test_client()
    checkin(app, "cal")
    join(app, "Ben")
    before = tv.get("/api/tv/state").get_json()
    checkin(app, "Ann")
    after = tv.get("/api/tv/state").get_json()
    # check-in: no people list, so diffing two polls can't tie a new gift to a person
    assert before["people"] == [] and after["people"] == []
    assert [g["number"] for g in after["gifts"]] == [1, 2]
    act_ok(admin, "start_ranking")
    s = tv.get("/api/tv/state").get_json()
    assert s["people"] == [{"name": "Ann", "has_gift": True, "submitted": False},
                           {"name": "Ben", "has_gift": False, "submitted": False},
                           {"name": "cal", "has_gift": True, "submitted": False}]
    assert set(s) == {"version", "phase", "gifts", "people", "counts", "reveal"}
    assert s["reveal"] is None and s["counts"] == {"participants": 2, "submitted": 0}
    act_ok(admin, "reopen_checkin")
    assert tv.get("/api/tv/state").get_json()["people"] == []


# ---------------------------------------------------------------------------
# Admin PIN throttle
# ---------------------------------------------------------------------------

def login(app, pin):
    return app.test_client().post("/api/admin/login", json={"pin": pin})


def test_login_throttle_blocks_after_five_failures(app):
    throttle = app.extensions["ftd_login_throttle"]
    now = [1000.0]
    throttle.clock = lambda: now[0]
    pin = read_pin(app)
    wrong = "000000" if pin != "000000" else "111111"

    for _ in range(5):
        r = login(app, wrong)
        assert r.status_code == 401 and r.get_json() == {"error": "bad_pin"}
        now[0] += 1                                   # fails at t=1000..1004
    r = login(app, wrong)                             # t=1005
    assert r.status_code == 429
    assert r.get_json() == {"error": "too_many_tries", "retry_after": 25}
    r = login(app, pin)                               # right PIN is throttled too
    assert r.status_code == 429 and r.get_json()["error"] == "too_many_tries"
    assert "ftd_admin=" not in " ".join(r.headers.getlist("Set-Cookie"))
    for _ in range(10):                               # blocked tries don't extend the wait
        login(app, wrong)
    now[0] = 1029.5
    assert login(app, pin).get_json()["retry_after"] == 1
    now[0] = 1030.0                                   # oldest failure aged out (<= 30 s wait)
    assert login(app, pin).status_code == 200

    # success cleared the failures: 4 more typos are fine
    for _ in range(4):
        assert login(app, wrong).status_code == 401
    assert login(app, pin).status_code == 200


def test_login_throttle_is_a_sliding_window(app):
    throttle = app.extensions["ftd_login_throttle"]
    now = [0.0]
    throttle.clock = lambda: now[0]
    wrong = "000000" if read_pin(app) != "000000" else "111111"
    for t in range(5):                                # t=0..4
        now[0] = float(t)
        assert login(app, wrong).status_code == 401
    now[0] = 30.0                                     # t=0 aged out: one more try allowed
    assert login(app, wrong).status_code == 401
    r = login(app, wrong)                             # window now 1,2,3,4,30
    assert r.status_code == 429 and r.get_json()["retry_after"] == 1
    now[0] = 1000.0
    assert login(app, read_pin(app)).status_code == 200


def test_login_throttle_is_thread_safe(app):
    wrong = "000000" if read_pin(app) != "000000" else "111111"
    codes = []
    barrier = threading.Barrier(20)

    def worker():
        c = app.test_client()
        barrier.wait()
        codes.append(c.post("/api/admin/login", json={"pin": wrong}).status_code)

    threads = [threading.Thread(target=worker) for _ in range(20)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert sorted(codes) == [401] * 5 + [429] * 15


# ---------------------------------------------------------------------------
# Test tools
# ---------------------------------------------------------------------------

def test_add_test_guests_and_fill_test_rankings(app, admin):
    real, _ = checkin(app, "Ann")
    act_ok(admin, "add_test_guests")
    act_ok(admin, "add_test_guests")
    people = admin_state(admin)["people"]
    tests = [p for p in people if p["is_test"]]
    assert [p["name"] for p in tests] == ["Test Guest %d" % i for i in range(1, 11)]
    assert [p["description"] for p in tests] == ["Test gift %d" % i for i in range(1, 11)]
    assert [p["gift_number"] for p in tests] == list(range(2, 12))
    # numbering continues from the highest existing test guest
    tg3 = [p["id"] for p in tests if p["name"] == "Test Guest 3"][0]
    person_op(admin, op="remove", id=tg3)
    act_ok(admin, "add_test_guests")
    names = [p["name"] for p in admin_state(admin)["people"] if p["is_test"]]
    assert "Test Guest 3" not in names and names[-1] == "Test Guest 15" and len(names) == 14

    act_ok(admin, "start_ranking")
    act_ok(admin, "fill_test_rankings")
    s = admin_state(admin)
    for p in s["people"]:
        if p["is_test"]:
            assert p["submitted"] and p["ranking_complete"]
            assert sorted(p["ranking"]) == sorted(
                g["number"] for g in s["gifts"] if g["number"] != p["gift_number"])
    assert state(real)["me"]["submitted"] is False
    r = act(admin, "lock")
    assert r.get_json() == {"error": "not_all_ranked", "missing": ["Ann"]}


# ---------------------------------------------------------------------------
# Full party, draft, reveal
# ---------------------------------------------------------------------------

NAMES = ["Ann", "Ben", "Cal", "Dee", "Eli", "Fay", "Gus"]
DESCRIPTIONS = ["cozy throw blanket", "cast-iron skillet", "hot sauce trio", "board game",
                "wool socks", "coffee beans", "scented candle"]


def assert_draft_follows_rules(results, rankings, gift_of):
    """Check stored results against the draft rules, independently of draft_logic."""
    owner_of = {g: n for n, g in gift_of.items()}
    assert sorted(r["name"] for r in results) == sorted(rankings)      # everyone once
    assert sorted(r["gift_number"] for r in results) == sorted(owner_of)  # each gift once
    assert [r["pick"] for r in results] == list(range(1, len(results) + 1))

    positions = defaultdict(list)
    for order in rankings.values():
        for pos, g in enumerate(order, start=1):
            positions[g].append(pos)
    avg = {g: sum(p) / len(p) for g, p in positions.items()}
    firsts = defaultdict(int)
    for order in rankings.values():
        firsts[order[0]] += 1

    available = set(owner_of)
    for i, r in enumerate(results):
        own = gift_of[r["name"]]
        assert r["own_gift_number"] == own
        assert r["own_avg_rank"] == pytest.approx(avg[own])
        assert r["own_first_votes"] == firsts[own]
        expected = next((g for g in rankings[r["name"]] if g in available), own)
        assert r["gift_number"] == expected                 # best remaining choice
        assert r["got_own"] == (expected == own)
        assert r["brought_by"] == owner_of[r["gift_number"]]
        if i < len(results) - 1:
            assert not r["got_own"]                          # only the last picker
        available.discard(expected)
    keys = [(avg[gift_of[r["name"]]], -firsts[gift_of[r["name"]]]) for r in results]
    assert keys == sorted(keys)                              # draft order by score, then votes


@pytest.mark.parametrize("seed", [1, 2, 3, 4, 5])
def test_full_party(app, admin, seed, monkeypatch):
    # Reveal in draft order here, so the draft rules can be checked pick by pick.
    monkeypatch.setattr(ftd, "shuffle_reveal", lambda pairs: None)
    rng = random.Random(seed)
    names = (NAMES + ["Hal"])[: 6 + seed % 3]                # 6-8 guests
    phones, gift_of = {}, {}
    for name, desc in zip(names, DESCRIPTIONS + ["gift card"]):
        c, number = checkin(app, name, desc)
        phones[name], gift_of[name] = c, number
    join(app, "Spectator Sue")                               # no gift: not a participant
    tv = app.test_client()

    act_ok(admin, "start_ranking")
    rankings = {}
    for name in names:
        c = phones[name]
        order = rank_all(c, submit=False, rng=rng)
        c.put("/api/ranking", json={"order": order[:2], "submit": False})   # partial autosave
        assert state(c)["me"]["ranking"] == order[:2]
        c.put("/api/ranking", json={"order": order, "submit": True})
        rankings[name] = order
    assert state(phones["Ann"])["counts"] == {"participants": len(names),
                                              "submitted": len(names)}
    tv_people = tv.get("/api/tv/state").get_json()["people"]
    assert all(p["submitted"] for p in tv_people if p["has_gift"])

    act_ok(admin, "lock")
    act_ok(admin, "run_draft")

    # owners never leak to guests/TV before their pick is revealed
    def assert_no_owner_leak(step):
        for payload in [state(phones[n]) for n in names] + [tv.get("/api/tv/state").get_json()]:
            for g in payload["gifts"]:
                assert set(g) == {"number", "description"}
            assert payload["reveal"]["step"] == step
            assert len(payload["reveal"]["picks"]) == step
            assert "owner" not in json.dumps(payload)

    results = admin_state(admin)["results"]
    assert len(results) == len(names)
    assert_draft_follows_rules(results, rankings, gift_of)
    assert_no_owner_leak(0)
    pre = state(phones["Ann"])
    assert pre["my_result"] is None and pre["reveal"] == {"step": 0, "total": len(names),
                                                         "picks": []}
    act_ok(admin, "reveal_back")
    assert admin_state(admin)["reveal_step"] == 0            # min 0

    pick_of = {r["name"]: r["pick"] for r in results}
    for step in range(1, len(names) + 1):
        act_ok(admin, "reveal_next")
        assert admin_state(admin)["reveal_step"] == step
        assert_no_owner_leak(step)
        tv_picks = tv.get("/api/tv/state").get_json()["reveal"]["picks"]
        assert tv_picks == [{k: r[k] for k in ("pick", "name", "gift_number", "description",
                                               "brought_by", "got_own")}
                            for r in results[:step]]
        for name in names:
            mine = state(phones[name])["my_result"]
            if pick_of[name] <= step:
                r = results[pick_of[name] - 1]
                assert mine == {"pick": r["pick"], "gift_number": r["gift_number"],
                                "description": r["description"],
                                "brought_by": r["brought_by"], "got_own": r["got_own"]}
            else:
                assert mine is None
    act_ok(admin, "reveal_next")
    assert admin_state(admin)["reveal_step"] == len(names)   # max = number of picks
    act_ok(admin, "reveal_back")
    assert admin_state(admin)["reveal_step"] == len(names) - 1
    # results never change once stored
    assert admin_state(admin)["results"] == results

    r = admin.get("/api/admin/results.txt")
    assert r.status_code == 200 and r.mimetype == "text/plain"
    assert "attachment" in r.headers["Content-Disposition"]
    assert "favorite-things-draft-results.txt" in r.headers["Content-Disposition"]
    text = r.data.decode()
    assert "FINAL ALLOCATIONS" in text
    for res in results:
        assert "%s -> Gift #%d" % (res["name"], res["gift_number"]) in text


def test_guest_payload_hides_other_names_before_reveal(app, admin):
    phones = party(app, admin, ["Ann", "Ben", "Cal"])
    for name, (c, _) in phones.items():
        text = json.dumps(state(c))
        for other in phones:
            if other != name:
                assert other not in text


def test_run_draft_calls_compute_draft_once(app, admin, monkeypatch):
    calls = []
    real = draft_logic.compute_draft

    def spy(participants):
        calls.append(participants)
        return real(participants)

    monkeypatch.setattr(draft_logic, "compute_draft", spy)
    phones = party(app, admin, ["Ann", "Ben", "Cal"])
    for c, _ in phones.values():
        rank_all(c)
    act_ok(admin, "lock")
    act_ok(admin, "run_draft")
    assert len(calls) == 1
    p = calls[0][0]
    assert {"name", "gift_num", "rankings"} <= set(p)
    assert sorted(x["gift_num"] for x in calls[0]) == [1, 2, 3]
    stored = db_rows(app, "SELECT results_text FROM event")[0][0]
    assert stored.startswith("=" * 50)


def test_two_person_draft_and_removal_while_locked(app, admin):
    phones = party(app, admin, ["Ann", "Ben", "Cal"])
    for c, _ in phones.values():
        rank_all(c)
    act_ok(admin, "lock")
    cal_id = state(phones["Cal"][0])["me"]["id"]
    assert person_op(admin, op="remove", id=cal_id).status_code == 200
    act_ok(admin, "run_draft")
    results = admin_state(admin)["results"]
    assert [r["got_own"] for r in results] == [False, False]
    assert {r["gift_number"] for r in results} == {1, 2}


def run_with_orders(app, admin, orders):
    """Check in one guest per entry (gift numbers 1..n), submit their rankings, run the draft."""
    phones = party(app, admin, list(orders))
    assert [number for _, number in phones.values()] == list(range(1, len(orders) + 1))
    for name, order in orders.items():
        r = phones[name][0].put("/api/ranking", json={"order": order, "submit": True})
        assert r.status_code == 200
    act_ok(admin, "lock")
    act_ok(admin, "run_draft")
    return phones


# Gift 1 (Ann) is the clear favorite, gift 4 (Dee) is last for everyone.
CLEAR_ORDERS = {"Ann": [2, 3, 4], "Ben": [1, 3, 4], "Cal": [1, 2, 4], "Dee": [1, 2, 3]}


def test_reveal_order_is_shuffled_but_picks_are_unchanged(app, admin, monkeypatch):
    monkeypatch.setattr(ftd, "shuffle_reveal", lambda pairs: pairs.reverse())
    run_with_orders(app, admin, CLEAR_ORDERS)
    results = admin_state(admin)["results"]
    # Draft order is Ann, Ben, Cal, Dee; only the reveal order is different.
    assert [(r["pick"], r["name"], r["gift_number"]) for r in results] == [
        (1, "Dee", 3), (2, "Cal", 4), (3, "Ben", 1), (4, "Ann", 2)]
    act_ok(admin, "reveal_next")
    tv = app.test_client().get("/api/tv/state").get_json()["reveal"]["picks"]
    assert [p["name"] for p in tv] == ["Dee"]
    assert admin_state(admin)["results"] == results          # stored, not reshuffled


def test_shuffle_reveal_really_shuffles():
    seen = set()
    for _ in range(200):
        pairs = [1, 2, 3, 4]
        ftd.shuffle_reveal(pairs)
        assert sorted(pairs) == [1, 2, 3, 4]
        seen.add(pairs[0])
    assert seen == {1, 2, 3, 4}


def test_admin_stats_places_and_choices(app, admin):
    assert admin_state(admin)["stats"] is None
    run_with_orders(app, admin, CLEAR_ORDERS)
    stats = admin_state(admin)["stats"]
    assert [(s["place"], s["tied"], s["name"], s["own_gift_number"], s["own_first_votes"],
             s["received_number"], s["choice"]) for s in stats] == [
        (1, False, "Ann", 1, 3, 2, 1),
        (2, False, "Ben", 2, 1, 1, 1),
        (3, False, "Cal", 3, 0, 4, 3),
        (4, False, "Dee", 4, 0, 3, 3)]
    assert [s["own_avg_rank"] for s in stats] == pytest.approx([1, 5 / 3, 7 / 3, 3])


def test_admin_stats_when_someone_keeps_their_own_gift(app, admin):
    # Ann takes 2, Ben takes 3, Cal takes 1, so only Dee's own gift is left for Dee.
    run_with_orders(app, admin, {"Ann": [2, 3, 4], "Ben": [3, 1, 4],
                                 "Cal": [1, 2, 4], "Dee": [1, 2, 3]})
    stats = admin_state(admin)["stats"]
    assert [(s["place"], s["name"], s["received_number"], s["choice"]) for s in stats] == [
        (1, "Ann", 2, 1), (2, "Ben", 3, 1), (3, "Cal", 1, 1), (4, "Dee", 4, None)]


def test_admin_stats_ties_share_a_place(app, admin):
    run_with_orders(app, admin, {"Ann": [2, 3], "Ben": [3, 1], "Cal": [1, 2]})
    stats = admin_state(admin)["stats"]
    assert [(s["place"], s["tied"], s["own_avg_rank"]) for s in stats] == [(1, True, 1.5)] * 3


def test_stats_never_reach_guests_or_tv(app, admin):
    phones = run_with_orders(app, admin, CLEAR_ORDERS)
    for _ in range(5):
        for payload in [state(c) for c, _ in phones.values()] + [
                app.test_client().get("/api/tv/state").get_json()]:
            text = json.dumps(payload)
            for secret in ("stats", "avg", "votes", "place", "choice", "own_gift"):
                assert secret not in text
        act_ok(admin, "reveal_next")


def test_results_txt_404_before_draft(admin):
    r = admin.get("/api/admin/results.txt")
    assert r.status_code == 404 and r.get_json()["error"] == "no_results"


# ---------------------------------------------------------------------------
# Reset and restart
# ---------------------------------------------------------------------------

def test_reset_keeps_pin_and_wipes_everything(app, admin):
    pin = read_pin(app)
    phones = party(app, admin, ["Ann", "Ben"])
    for c, _ in phones.values():
        rank_all(c)
    act_ok(admin, "lock")
    act_ok(admin, "run_draft")
    v = version(app)
    act_ok(admin, "reset")
    s = admin_state(admin)                                   # admin cookie still valid
    assert s["phase"] == "checkin" and s["people"] == [] and s["gifts"] == []
    assert s["results"] is None and s["reveal_step"] == 0 and s["version"] > v
    assert state(phones["Ann"][0])["me"] is None
    for table in ("person", "gift", "ranking", "result"):
        assert db_rows(app, "SELECT COUNT(*) FROM " + table) == [(0,)]
    assert db_rows(app, "SELECT results_text FROM event") == [(None,)]
    assert read_pin(app) == pin
    assert app.test_client().post("/api/admin/login", json={"pin": pin}).status_code == 200
    _, number = checkin(app, "Cal")
    assert number == 1                                       # numbering restarts
    assert admin.get("/api/admin/results.txt").status_code == 404


def test_restart_keeps_pin_and_rewrites_pin_file(tmp_env):
    first = make_app(tmp_env)
    pin = read_pin(first)
    token = db_rows(first, "SELECT admin_token FROM event")[0][0]
    checkin(first, "Ann")
    os.remove(tmp_env["pin"])
    second = make_app(tmp_env)
    assert read_pin(second) == pin
    assert db_rows(second, "SELECT admin_token FROM event")[0][0] == token
    assert db_rows(second, "SELECT name FROM person") == [("Ann",)]
    assert db_rows(second, "PRAGMA journal_mode")[0][0] == "wal"
