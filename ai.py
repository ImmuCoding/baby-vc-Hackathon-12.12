"""All Claude calls. Never log the API key."""
import base64
import json
import os
from pathlib import Path

import anthropic

import prompts

MODEL = os.getenv("MODEL") or "claude-sonnet-5-5"
# Models that support server-side retry when a safety filter declines a request.
FALLBACK_MODELS = {"claude-sonnet-5-5", "claude-opus-5-5"}

_client = None


def client():
    global _client
    if _client is None:
        _client = anthropic.Anthropic(max_retries=1)
    return _client


def reset():
    global _client
    _client = None


def call(system, content, schema=None, max_tokens=4000, effort="low", timeout=45.0, fast=False):
    output_config = {}
    if "haiku-4-5" not in MODEL:
        output_config["effort"] = effort
    if schema:
        output_config["format"] = {"type": "json_schema", "schema": schema}
    extra = {}
    if output_config:
        extra["output_config"] = output_config
    # Spoken conversation needs quick answers: Sonnet 5.5 can skip thinking.
    quick = fast and MODEL == "claude-sonnet-5-5"
    if quick:
        extra["thinking"] = {"type": "between_tools"}
    elif MODEL in FALLBACK_MODELS:
        extra["betas"] = ["server-side-fallback-2026-07-01"]
        extra["fallbacks"] = "default"
    try:
        with client().with_options(timeout=timeout).beta.messages.stream(
            model=MODEL, max_tokens=max_tokens, system=system,
            messages=[{"role": "user", "content": content}], **extra,
        ) as stream:
            message = stream.get_final_message()
    except anthropic.BadRequestError:
        if not quick:
            raise
        return call(system, content, schema, max_tokens, effort, timeout)
    if message.stop_reason in ("refusal", "max_tokens"):
        raise RuntimeError(f"Model stopped early: {message.stop_reason}")
    text = "".join(block.text for block in message.content if block.type == "text")
    return json.loads(text) if schema else text


def image_block(path: Path):
    data = base64.standard_b64encode(path.read_bytes()).decode("ascii")
    return {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": data}}


def analyze(session, frame_paths, payload):
    content = [image_block(p) for p in frame_paths]
    content.append({"type": "text", "text": (
        f"Task: {session['task']}\nExpert: {session['expert_role']}, {session['experience_years']} years\n"
        f"The images above are the last {len(frame_paths)} frames, 2 seconds apart, oldest first.\n"
        f"Event that triggered this analysis: {payload['event_type']}\n"
        f"Recent motion/audio stats: {json.dumps(payload['stats'])}\n"
        f"Transcript of the last 60 seconds:\n<transcript>\n{payload['transcript'] or '(silence)'}\n</transcript>\n"
        f"Questions already asked: {json.dumps(payload['asked'])}\n"
        f"Knowledge map (already explained): {json.dumps(payload['knowledge_map'])}\n"
        f"Conversation so far: {json.dumps(payload.get('history', []))}\n"
        "importance is 1-10. Set should_ask=false if there is nothing worth interrupting for."
    )})
    return call(prompts.INTERVIEWER, content, schema=prompts.ANALYSIS_SCHEMA, timeout=30.0, fast=True)


def review_answer(session, payload):
    content = (
        f"Task: {session['task']}\nQuestion: {payload['question']}\n"
        f"<answer>\n{payload['answer']}\n</answer>\n"
        f"Already in the knowledge map: {json.dumps(payload['knowledge_map'])}"
    )
    return call(prompts.ANSWER_REVIEW, content, schema=prompts.ANSWER_SCHEMA, timeout=30.0, fast=True)


def chat_stream(session, frame_paths, payload):
    """Yields the spoken reply as it is written, so the voice can start early."""
    content = [image_block(p) for p in frame_paths]
    content.append({"type": "text", "text": (
        f"Task: {session['task']}\nExpert: {session['expert_role']}, {session['experience_years']} years\n"
        f"Already captured: {json.dumps(payload['knowledge_map'])}\n"
        f"Conversation so far (oldest first): {json.dumps(payload['history'])}\n"
        f"The expert just said:\n<expert>\n{payload['message']}\n</expert>\nReply out loud."
    )})
    extra = {"output_config": {"effort": "low"}} if "haiku-4-5" not in MODEL else {}
    if MODEL == "claude-sonnet-5-5":
        extra["thinking"] = {"type": "between_tools"}  # no thinking pause before speaking
    with client().with_options(timeout=30.0).beta.messages.stream(
        model=MODEL, max_tokens=600, system=prompts.CHAT,
        messages=[{"role": "user", "content": content}], **extra,
    ) as stream:
        yield from stream.text_stream


def replay_plan(session, payload):
    content = (
        f"Task: {session['task']}\nLogged moments:\n{json.dumps(payload['moments'])}\n"
        f"Knowledge map: {json.dumps(payload['knowledge_map'])}"
    )
    return call(prompts.REPLAY, content, schema=prompts.REPLAY_SCHEMA, effort="medium", max_tokens=8000, timeout=60.0)


def skill_card(dataset, transcript):
    spoken = "\n".join(f"[{s['t']}s] {s['text']}" for s in transcript)
    content = f"<session_data>\n{json.dumps(dataset)}\n</session_data>\n<transcript>\n{spoken}\n</transcript>"
    return call(prompts.SKILL_CARD, content, effort="medium", max_tokens=16000, timeout=180.0)
