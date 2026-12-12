# Why Labz

A live AI interviewer that watches an expert do a physical task and asks "why" at natural moments. It produces a human-readable Skill Card and a structured dataset.

## Setup

Needs Python 3.9+ and Google Chrome.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
```

Put your key in `.env` as `ANTHROPIC_API_KEY=...`. Get one at https://platform.claude.com. Never commit `.env`.

## Run

```bash
uvicorn main:app --reload
```

Open Chrome at http://localhost:8000 and allow the camera and microphone.

Offline demo with canned questions (no API calls):

```bash
MOCK=1 uvicorn main:app --reload
```

Add `ELEVENLABS_API_KEY` to `.env` for a natural voice (uses ElevenLabs credits); otherwise the browser voice is used.

`MODEL` in `.env` changes the model (default `claude-sonnet-5-5`).

## How it works

1. A frame is saved every 2 seconds and speech is transcribed by Chrome.
2. Motion and loudness detect events such as a sudden pause or a sharp sound.
3. Each event sends the last 4 frames and recent transcript to Claude (at most once every 4 seconds).
4. It is a two-way conversation: speak, pause, and it replies out loud; talk over it to interrupt (headphones recommended). In quiet stretches it starts topics itself from what it saw. Every question is spoken aloud. It waits until you stop talking and ideally until your hands are still; if it is not safe to interrupt, it waits for stillness. Anything left unanswered goes to the replay interview.
5. **End session** replays up to 5 moments, then writes `skill_card.md` and `dataset.json`.

Thresholds are at the top of `static/detect.js` and `static/interview.js`.

## Privacy

Sessions are saved in `sessions/` on this machine and are not committed to git. In live mode, frames and transcript text are sent to Anthropic. Chrome's speech recognition sends audio to Google, so transcription needs an internet connection even in mock mode (you can type instead).
