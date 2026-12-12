"""Canned responses so the demo runs without the API (MOCK=1)."""

QUESTIONS = {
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
