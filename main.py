"""Why Labz backend: serves the single-page app and stores sessions locally."""
import base64
import json
import logging
import os
import re
import secrets
import time
from datetime import datetime, timezone
from pathlib import Path

import httpx
from dotenv import dotenv_values, load_dotenv
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

ROOT = Path(__file__).resolve().parent
load_dotenv(ROOT / ".env")

import ai  # noqa: E402  (imported after .env is loaded so MODEL applies)
import export  # noqa: E402
import mock  # noqa: E402

SESSIONS = ROOT / "sessions"
MOCK = os.getenv("MOCK", "0") == "1"
MODEL = ai.MODEL
VOICE_ID = os.getenv("ELEVENLABS_VOICE_ID") or "EXAVITQu4vr4xnSDxMaL"  # "Sarah", a built-in voice
VOICE_MODEL = os.getenv("ELEVENLABS_MODEL") or "eleven_flash_v2_5"  # low delay
log = logging.getLogger("uvicorn.error")
last_analyze = {}

SESSION_ID = re.compile(r"^\d{8}-\d{6}-[0-9a-f]{6}$")
FRAME_NAME = re.compile(r"^f_\d{6}\.\d{2}\.jpg$")

app = FastAPI(title="Why Labz")


def refresh_keys():
    """Pick up keys saved to .env while the server is running."""
    values = dotenv_values(ROOT / ".env")
    for name in ("ANTHROPIC_API_KEY", "ELEVENLABS_API_KEY"):
        if values.get(name) and values[name] != os.environ.get(name):
            os.environ[name] = values[name]
            ai.reset()


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def session_dir(session_id: str) -> Path:
    if not SESSION_ID.match(session_id):
        raise HTTPException(400, "Bad session id")
    path = SESSIONS / session_id
    if not path.is_dir():
        raise HTTPException(404, "Unknown session")
    return path


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path: Path, data):
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")


class SessionIn(BaseModel):
    task: str = Field(min_length=1, max_length=200)
    expert_role: str = Field(min_length=1, max_length=200)
    experience_years: float = Field(ge=0, le=80)
    consent: bool


class FrameIn(BaseModel):
    t: float = Field(ge=0, lt=100000)
    image: str = Field(max_length=2_000_000)


class AnalyzeIn(BaseModel):
    session_id: str
    event_type: str = Field(max_length=60)
    frames: list[str] = Field(default_factory=list, max_length=4)
    transcript: str = Field(default="", max_length=20000)
    stats: dict = Field(default_factory=dict)
    asked: list[str] = Field(default_factory=list, max_length=200)
    knowledge_map: list[dict] = Field(default_factory=list, max_length=200)
    history: list[dict] = Field(default_factory=list, max_length=20)


class AnswerIn(BaseModel):
    session_id: str
    question: str = Field(max_length=500)
    answer: str = Field(max_length=10000)
    knowledge_map: list[dict] = Field(default_factory=list, max_length=200)


class ReplayIn(BaseModel):
    session_id: str
    moments: list[dict] = Field(default_factory=list, max_length=2000)
    knowledge_map: list[dict] = Field(default_factory=list, max_length=500)


class FinishIn(BaseModel):
    moments: list[dict] = Field(default_factory=list, max_length=2000)
    knowledge_map: list[dict] = Field(default_factory=list, max_length=500)
    transcript: list[dict] = Field(default_factory=list, max_length=20000)


class ChatIn(BaseModel):
    session_id: str
    message: str = Field(min_length=1, max_length=6000)
    history: list[dict] = Field(default_factory=list, max_length=30)
    frames: list[str] = Field(default_factory=list, max_length=2)
    knowledge_map: list[dict] = Field(default_factory=list, max_length=500)


def ask_claude(fn, *args):
    """Run a Claude call and turn any failure into a short message for the UI."""
    refresh_keys()
    if not (os.getenv("ANTHROPIC_API_KEY") or os.getenv("ANTHROPIC_AUTH_TOKEN")):
        raise HTTPException(502, "Claude key missing: add ANTHROPIC_API_KEY to .env")
    try:
        return fn(*args)
    except Exception as error:  # the session must keep recording whatever happens
        log.warning("Claude call failed: %s", type(error).__name__)
        status = getattr(error, "status_code", None)
        detail = f"AI unavailable ({type(error).__name__}{f' {status}' if status else ''})"
        raise HTTPException(502, detail) from None


def frame_files(session: Path, names):
    files = [session / "frames" / n.split("/")[-1] for n in names]
    return [f for f in files if FRAME_NAME.match(f.name) and f.is_file()]


@app.post("/analyze")
def analyze(body: AnalyzeIn):
    path = session_dir(body.session_id)
    if time.monotonic() - last_analyze.get(body.session_id, -10) < 4:
        raise HTTPException(429, "Analyze is limited to one call every 4 seconds")
    last_analyze[body.session_id] = time.monotonic()
    payload = body.model_dump()
    if MOCK:
        return mock.analyze(payload)
    session = read_json(path / "session.json")
    return ask_claude(ai.analyze, session, frame_files(path, body.frames), payload)


@app.post("/answer_check")
def answer_check(body: AnswerIn):
    path = session_dir(body.session_id)
    payload = body.model_dump()
    if MOCK:
        return mock.review_answer(payload)
    return ask_claude(ai.review_answer, read_json(path / "session.json"), payload)


@app.post("/replay_plan")
def replay_plan(body: ReplayIn):
    path = session_dir(body.session_id)
    payload = body.model_dump()
    if MOCK:
        return mock.replay_plan(payload)
    plan = ask_claude(ai.replay_plan, read_json(path / "session.json"), payload)
    return {"items": plan["items"][:5]}


@app.post("/session/{session_id}/finish")
def finish(session_id: str, body: FinishIn):
    path = session_dir(session_id)
    session = read_json(path / "session.json")
    session["ended_at"] = now_iso()
    write_json(path / "session.json", session)
    # Save the raw data first so nothing is lost if the AI call fails.
    data = export.dataset(session, body.moments, body.knowledge_map)
    write_json(path / "dataset.json", data)
    write_json(path / "transcript.json", body.transcript)

    warning = None
    if MOCK:
        card = export.basic_skill_card(data, "Mock mode: assembled from your answers without AI.")
    else:
        try:
            card = ask_claude(ai.skill_card, data, body.transcript)
        except HTTPException as error:
            warning = f"{error.detail}. Saved a basic Skill Card instead."
            card = export.basic_skill_card(data, "AI summary unavailable: assembled directly from the answers.")
    card = export.with_header(card)
    (path / "skill_card.md").write_text(card, encoding="utf-8")
    return {"skill_card": card, "warning": warning, "folder": f"sessions/{session_id}"}


@app.get("/session/{session_id}/download/{name}")
def download(session_id: str, name: str):
    path = session_dir(session_id) / name
    if name not in ("skill_card.md", "dataset.json") or not path.is_file():
        raise HTTPException(404, "Not available yet")
    return FileResponse(path, filename=name)


@app.post("/chat")
def chat(body: ChatIn):
    path = session_dir(body.session_id)
    payload = body.model_dump()
    if MOCK:
        return StreamingResponse(iter([mock.chat(payload)]), media_type="text/plain")
    session = read_json(path / "session.json")
    chunks = ai.chat_stream(session, frame_files(path, body.frames), payload)
    # Wait for the first words here, so failures become a proper error message.
    first = ask_claude(next, chunks, "")

    def reply():
        yield first
        try:
            yield from chunks
        except Exception as error:
            log.warning("Chat stream stopped: %s", type(error).__name__)

    return StreamingResponse(reply(), media_type="text/plain; charset=utf-8")


@app.get("/")
def index():
    return FileResponse(ROOT / "static" / "index.html")


@app.get("/api/config")
def config():
    refresh_keys()
    has_key = bool(os.getenv("ANTHROPIC_API_KEY") or os.getenv("ANTHROPIC_AUTH_TOKEN"))
    voice = "elevenlabs" if os.getenv("ELEVENLABS_API_KEY") else "browser"
    return {"mock": MOCK, "model": "mock" if MOCK else MODEL, "has_key": has_key, "voice": voice}


class SpeechIn(BaseModel):
    text: str = Field(min_length=1, max_length=400)


@app.post("/tts")
def tts(body: SpeechIn):
    refresh_keys()
    key = os.getenv("ELEVENLABS_API_KEY")
    if not key:
        raise HTTPException(404, "ElevenLabs is not set up")
    try:
        res = httpx.post(
            f"https://api.elevenlabs.io/v1/text-to-speech/{VOICE_ID}",
            params={"output_format": "mp3_44100_128"},
            headers={"xi-api-key": key},
            json={"text": body.text, "model_id": VOICE_MODEL},
            timeout=7.0,
        )
        res.raise_for_status()
    except httpx.HTTPStatusError as error:
        log.warning("ElevenLabs returned %s", error.response.status_code)
        raise HTTPException(502, f"ElevenLabs voice failed ({error.response.status_code})") from None
    except httpx.HTTPError as error:
        log.warning("ElevenLabs unreachable: %s", type(error).__name__)
        raise HTTPException(502, "ElevenLabs voice unreachable") from None
    return Response(res.content, media_type="audio/mpeg")


@app.post("/session")
def create_session(body: SessionIn):
    if not body.consent:
        raise HTTPException(400, "Consent is required")
    session_id = datetime.now().strftime("%Y%m%d-%H%M%S-") + secrets.token_hex(3)
    path = SESSIONS / session_id
    (path / "frames").mkdir(parents=True)
    session = {
        "id": session_id,
        "source": "Why Labz",
        "task": body.task,
        "expert_role": body.expert_role,
        "experience_years": body.experience_years,
        "started_at": now_iso(),
        "ended_at": None,
        "consent": True,
        "model": "mock" if MOCK else MODEL,
    }
    write_json(path / "session.json", session)
    return session


@app.post("/session/{session_id}/frame")
def save_frame(session_id: str, body: FrameIn):
    path = session_dir(session_id)
    prefix = "data:image/jpeg;base64,"
    if not body.image.startswith(prefix):
        raise HTTPException(400, "Expected a JPEG data URL")
    name = f"f_{body.t:09.2f}.jpg"
    (path / "frames" / name).write_bytes(base64.b64decode(body.image[len(prefix):]))
    return {"path": f"frames/{name}"}


@app.get("/session/{session_id}/frames/{name}")
def get_frame(session_id: str, name: str):
    path = session_dir(session_id) / "frames" / name
    if not FRAME_NAME.match(name) or not path.is_file():
        raise HTTPException(404, "Unknown frame")
    return FileResponse(path, media_type="image/jpeg")


app.mount("/static", StaticFiles(directory=ROOT / "static"), name="static")
