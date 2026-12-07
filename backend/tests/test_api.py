"""HTTP-level tests for auth, settings, jobs and exports (no engine / Ollama needed)."""

import base64

import pytest
from fastapi.testclient import TestClient

import db
import main


@pytest.fixture(autouse=True)
def fresh_db():
    db.DB_PATH = db._DATA_DIR / "test_api.db"
    if db.DB_PATH.exists():
        db.DB_PATH.unlink()
    db.init_db()
    main._reload_settings()
    yield
    if db.DB_PATH.exists():
        db.DB_PATH.unlink()


@pytest.fixture
def client():
    # No context manager → lifespan (engine load, worker, feed monitor) doesn't run.
    return TestClient(main.app)


def _set(**settings):
    db.update_settings({k: str(v) for k, v in settings.items()})
    main._reload_settings()


def _basic(user, pwd):
    return {"Authorization": "Basic " + base64.b64encode(f"{user}:{pwd}".encode()).decode()}


# ── Auth ─────────────────────────────────────────────────────────────────────

def test_api_key_works_with_basic_auth_enabled(client):
    _set(auth_enabled="true", auth_username="admin", auth_password="pw", api_key="secret-key")
    assert client.get("/api/jobs").status_code == 401
    assert client.get("/api/jobs", headers={"X-API-Key": "secret-key"}).status_code == 200
    assert client.get("/api/jobs", headers={"Authorization": "Bearer secret-key"}).status_code == 200
    assert client.get("/api/jobs", headers={"X-API-Key": "wrong"}).status_code == 401
    assert client.get("/api/jobs", headers=_basic("admin", "pw")).status_code == 200


# ── Settings ─────────────────────────────────────────────────────────────────

def test_settings_mask_secrets_and_keep_them_on_save(client):
    _set(api_key="abc123", hf_token="")
    data = client.get("/api/settings").json()
    assert data["api_key"] == main._SECRET_MASK
    assert data["hf_token"] == ""  # unset secrets stay empty

    # Saving the masked draft back must not overwrite the real value.
    r = client.put("/api/settings", json={"api_key": main._SECRET_MASK, "app_name": "Lumina"})
    assert r.status_code == 200
    assert db.get_setting("api_key") == "abc123"


def test_invalid_setting_is_400(client):
    r = client.put("/api/settings", json={"ollama_output_budget": "12"})
    assert r.status_code == 400


def test_old_context_settings_are_retired():
    keys = db.get_all_settings()
    assert "ollama_context_size" not in keys and "ollama_token_budget" not in keys
    assert keys["ollama_output_budget"] == "32768"


# ── Jobs ─────────────────────────────────────────────────────────────────────

def test_retry_resets_and_requeues(client, monkeypatch):
    import jobs

    queued = []

    class FakeWorker:
        def enqueue(self, job_id):
            queued.append(job_id)

    monkeypatch.setattr(jobs, "get_worker", lambda: FakeWorker())
    job = db.create_job(job_type="summarize", source_type="youtube", source_ref="u")
    db.fail_job(job["id"], "boom")

    r = client.post(f"/api/jobs/{job['id']}/retry")
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "pending" and body["error"] is None
    assert queued == [job["id"]]


def test_unknown_job_type_rejected(client):
    r = client.post("/api/jobs", json={"job_type": "nope", "source_type": "url", "source_ref": "x"})
    assert r.status_code == 400


def test_job_list_returns_previews(client):
    job = db.create_job(job_type="summarize")
    db.update_job_status(job["id"], "running")
    db.complete_job(job["id"], result="x" * 5000, result_meta={"extracted_text": "huge", "mode": "summary"})
    listed = client.get("/api/jobs").json()["jobs"][0]
    assert len(listed["result"]) == 2000 and listed["result_truncated"] is True
    assert "extracted_text" not in listed["result_meta"] and listed["result_meta"]["mode"] == "summary"
    full = client.get(f"/api/jobs/{job['id']}").json()
    assert len(full["result"]) == 5000


def test_cancelled_job_is_not_resurrected():
    job = db.create_job(job_type="summarize")
    db.update_job_status(job["id"], "running")
    db.cancel_job(job["id"])
    db.update_job_status(job["id"], "running", "late progress")
    db.complete_job(job["id"], result="late")
    assert db.update_job_progress(job["id"], "x") == "cancelled"
    assert db.get_job(job["id"])["status"] == "cancelled"


# ── Exports from queued transcriptions ───────────────────────────────────────

def test_export_reads_db_transcription_jobs(client):
    job = db.create_job(job_type="transcribe", source_title="talk.mp3")
    db.update_job_status(job["id"], "running")
    db.complete_job(job["id"], result="hello world", result_meta={
        "segments": [{"start": 0.0, "end": 1.5, "text": "hello world"}],
    })
    r = client.get(f"/api/export/{job['id']}")
    assert r.status_code == 200 and r.text == "hello world"
    srt = client.get(f"/api/export/{job['id']}/srt")
    assert srt.status_code == 200 and "00:00:00,000 --> 00:00:01,500" in srt.text


# ── Feeds ────────────────────────────────────────────────────────────────────

def test_feed_timestamp_parsing():
    from feed_monitor import parse_timestamp
    for value in ("2026-11-05T10:00:00+00:00", "2026-11-05T10:00:00Z", "2026-11-05 10:00:00"):
        ts = parse_timestamp(value)
        assert ts is not None and ts.tzinfo is not None and ts.hour == 10
    assert parse_timestamp("garbage") is None and parse_timestamp(None) is None


def test_feed_url_must_be_http(client):
    r = client.post("/api/feeds", json={"url": "/etc/passwd"})
    assert r.status_code in (400, 503)  # 503 when feed deps are missing


# ── Jobs: file uploads ───────────────────────────────────────────────────────

def test_upload_jobs_store_files_in_cache(client):
    files = [
        ("files", ("talk.mp3", b"ID3fake", "audio/mpeg")),
        ("files", ("paper.pdf", b"%PDF-1.4", "application/pdf")),
        ("files", ("notes.md", b"# Notes\nhello", "text/markdown")),
    ]
    r = client.post("/api/jobs/upload", files=files, data={"job_type": "summarize", "config": '{"mode": "key_points"}'})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["job_count"] == 3 and body["batch_id"]
    by_title = {j["source_title"]: j for j in body["jobs"]}

    audio = by_title["talk.mp3"]
    assert audio["source_type"] == "audio" and audio["config"]["mode"] == "key_points"
    assert audio["input_file"].startswith("uploads/")
    assert (main.AUDIO_CACHE / audio["input_file"]).read_bytes() == b"ID3fake"
    assert by_title["paper.pdf"]["source_type"] == "pdf"

    text = by_title["notes.md"]
    assert text["source_type"] == "text" and text["input_file"] is None
    assert text["config"]["extracted_text"] == "# Notes\nhello"


def test_upload_jobs_reject_wrong_kind_and_missing_options(client):
    pdf = [("files", ("paper.pdf", b"%PDF", "application/pdf"))]
    assert client.post("/api/jobs/upload", files=pdf, data={"job_type": "transcribe"}).status_code == 400
    assert client.post("/api/jobs/upload", files=pdf, data={"job_type": "download"}).status_code == 400
    mp3 = [("files", ("a.mp3", b"x", "audio/mpeg"))]
    r = client.post("/api/jobs/upload", files=mp3, data={"job_type": "enhance", "config": '{"enhancement": {}}'})
    assert r.status_code == 400
    r = client.post("/api/jobs/upload", files=mp3,
                    data={"job_type": "enhance", "config": '{"enhancement": {"denoise": true}}'})
    assert r.status_code == 200 and r.json()["jobs"][0]["input_file"].startswith("uploads/")


def test_upload_jobs_enforce_size_limit(client):
    _set(max_upload_size_mb=1)
    big = [("files", ("big.wav", b"0" * (1024 * 1024 + 1), "audio/wav"))]
    assert client.post("/api/jobs/upload", files=big, data={"job_type": "transcribe"}).status_code == 413
    assert not any((main.AUDIO_CACHE / "uploads").glob("*/big.wav"))


def test_job_output_download(client):
    job = db.create_job(job_type="enhance", source_title="interview.m4a")
    out = main.AUDIO_CACHE / f"{job['id']}_enhanced.wav"
    out.write_bytes(b"RIFF")
    db.update_job_status(job["id"], "running")
    db.complete_job(job["id"], result="ok", output_file=out.name)
    r = client.get(f"/api/jobs/{job['id']}/output")
    assert r.status_code == 200 and r.content == b"RIFF"
    assert "interview_enhanced.wav" in r.headers["content-disposition"]

    sneaky = db.create_job(job_type="download")
    db.update_job_status(sneaky["id"], "running")
    db.complete_job(sneaky["id"], result="ok", output_file="../../etc/passwd")
    assert client.get(f"/api/jobs/{sneaky['id']}/output").status_code == 404


def test_purge_sweeps_stale_upload_dirs_but_keeps_active_ones(client):
    import os, time
    _set(audio_cache_ttl_hours=1)
    old = time.time() - 7200
    stale = main.AUDIO_CACHE / "uploads" / "stale"
    active = main.AUDIO_CACHE / "uploads" / "active"
    for d in (stale, active):
        d.mkdir(parents=True, exist_ok=True)
        (d / "a.mp3").write_bytes(b"x")
        os.utime(d, (old, old))
    job = db.create_job(job_type="transcribe", input_file="uploads/active/a.mp3")
    db.update_job_status(job["id"], "queued")
    main._purge_old_audio()
    assert not stale.exists() and active.exists()
