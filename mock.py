"""Canned responses so the demo runs without the API (MOCK=1)."""
import re

QUESTIONS = {
    "expert_spoke": [
        ("Why do you do it that way?", "why_this_way", 8),
        ("How can you tell when that is right?", "decision_threshold", 8),
    ],
    "sudden_pause": [
        ("You just stopped. What were you checking?", "sensory_cue", 9),
        ("How did you know that was enough?", "decision_threshold", 9),
    ],
    "sound_spike": [
        ("What did that sound tell you?", "sensory_cue", 8),
        ("Which sound here would mean something is wrong?", "error_or_anomaly", 8),
    ],
    "silent_busy": [
        ("What are your hands feeling for right now?", "sensory_cue", 8),
        ("Why do it in this order?", "why_this_way", 7),
    ],
    "stop_mid_action": [
        ("What made you hesitate there?", "decision_threshold", 9),
        ("What would you do if it had not moved?", "alternative", 8),
    ],
    "repeat_or_correction": [
        ("What told you to redo that?", "error_or_anomaly", 9),
        ("What do beginners get wrong at this step?", "error_or_anomaly", 8),
    ],
}
FALLBACK = [
    ("Why that tool and not another one?", "tool_choice", 7),
    ("What could hurt you here, and how do you avoid it?", "safety", 7),
]
LABELS = {
    "expert_spoke": "explains a step",
    "sudden_pause": "pauses to check",
    "sound_spike": "reacts to a sound",
    "silent_busy": "works quietly",
    "stop_mid_action": "hesitates mid-action",
    "repeat_or_correction": "redoes a step",
}


def analyze(payload):
    event = payload["event_type"]
    label = LABELS.get(event, "works")
    for question, question_type, importance in QUESTIONS.get(event, []) + FALLBACK:
        if question not in payload["asked"]:
            return {
                "observation": f"The expert {label} (mock observation).",
                "action_label": label,
                "should_ask": True,
                "question": question,
                "question_type": question_type,
                "importance": importance,
                "safe_to_interrupt": True,
                "rationale": "Mock: surfaces a cue the camera cannot show.",
            }
    return {
        "observation": f"The expert {label} (mock observation).", "action_label": label,
        "should_ask": False, "question": "", "question_type": "why_this_way",
        "importance": 1, "safe_to_interrupt": True, "rationale": "Nothing new to ask (mock).",
    }


VAGUE = re.compile(r"feels? right|get used to|used to it|experience|just know|hard to (say|explain)|you just", re.I)


def review_answer(payload):
    answer = payload["answer"].strip()
    if VAGUE.search(answer) or len(answer.split()) < 4:
        return {"reply": "Okay.", "vague": True, "followup_question": "What exactly would sound or feel different if it were wrong?", "knowledge": []}
    cue = "hear" if re.search(r"sound|hear|click|noise", answer, re.I) else \
          "feel" if re.search(r"feel|tight|loose|resist|soft|hard", answer, re.I) else \
          "see" if re.search(r"see|look|colou?r", answer, re.I) else "rule"
    return {"reply": "Got it.", "vague": False, "followup_question": "", "knowledge": [{"topic": payload["question"], "summary": answer, "cue_type": cue}]}


PAST = {
    "expert_spoke": "explained a step",
    "sudden_pause": "paused", "sound_spike": "reacted to a sound", "silent_busy": "went quiet",
    "stop_mid_action": "hesitated", "repeat_or_correction": "redid a step",
}


def chat(payload):
    return f"I heard you say: {payload['message'][:80]}. How can you tell when that is right?"


def clock(seconds):
    return f"{int(seconds // 60):02d}:{int(seconds % 60):02d}"


def replay_plan(payload):
    open_moments = [m for m in payload["moments"] if not m.get("answered")]
    open_moments.sort(key=lambda m: (bool(m.get("question")), m.get("importance", 0)), reverse=True)
    items = []
    for m in sorted(open_moments[:5], key=lambda m: m["t_seconds"]):
        items.append({
            "moment_id": m["id"],
            "question": f"At {clock(m['t_seconds'])} you {PAST.get(m['event_type'], 'changed pace')}. What did you notice?",
            "question_type": m.get("question_type") or "sensory_cue",
            "importance": m.get("importance") or 7,
        })
    return {"items": items}
