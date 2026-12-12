"""Why Labz backend: serves the single-page app and stores sessions locally."""
import base64
import json
import os
import re
import secrets
from datetime import datetime, timezone
from pathlib import Path

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

ROOT = Path(__file__).resolve().parent
load_dotenv(ROOT / ".env")

SESSIONS = ROOT / "sessions"
MOCK = os.getenv("MOCK", "0") == "1"
MODEL = os.getenv("MODEL") or "claude-sonnet-5-5"

SESSION_ID = re.compile(r"^\d{8}-\d{6}-[0-9a-f]{6}$")
FRAME_NAME = re.compile(r"^f_\d{6}\.\d{2}\.jpg$")

app = FastAPI(title="Why Labz")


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


@app.get("/")
def index():
    return FileResponse(ROOT / "static" / "index.html")


@app.get("/api/config")
def config():
    has_key = bool(os.getenv("ANTHROPIC_API_KEY") or os.getenv("ANTHROPIC_AUTH_TOKEN"))
    return {"mock": MOCK, "model": "mock" if MOCK else MODEL, "has_key": has_key}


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
