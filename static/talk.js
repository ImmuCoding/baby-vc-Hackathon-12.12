// The two-way conversation: you speak, pause, and it answers out loud, sentence by sentence.
"use strict";

const TURN_PAUSE = 0.9; // seconds of quiet before it replies

const talk = { buffer: [], turn: 0, busy: false, abort: null };
W.openQuestion = null;
W.talkBusy = () => talk.busy || talk.buffer.length > 0;

W.logLine = (role, text) => {
  W.state.dialog = W.state.dialog || [];
  W.state.dialog.push({ role, text });
  if (role !== "why_labz") return null; // the expert's lines are already on screen
  const line = W.el("div", "line ai");
  line.append(W.el("span", "time", "Why Labz"), document.createTextNode(text));
  W.$("transcript").append(line);
  W.$("transcript").scrollTop = W.$("transcript").scrollHeight;
  return line;
};

W.cancelTurn = () => {
  talk.turn++;
  if (talk.abort) talk.abort.abort();
  talk.abort = null;
  talk.busy = false;
  talk.buffer = [];
};

// Talking over the reply drops the rest of it.
W.bus.on("voicestop", () => {
  if (!talk.busy) return;
  talk.turn++;
  if (talk.abort) talk.abort.abort();
  talk.busy = false;
});

function newMoment(question) {
  const moment = {
    id: W.state.moments.length + 1, t_seconds: Math.round(W.now() * 10) / 10, event_type: "conversation",
    frame_paths: W.state.frames.slice(-4).map((f) => f.path), motion_score: W.stats().motion_10s,
    audio_level: W.stats().audio_peak_5s, transcript_window: W.transcriptSince(30),
    action_label: "", observation: "", question, question_type: "why_this_way", importance: 7,
    asked_live: true, answer_transcript: "", followup_question: "", followup_answer: "",
  };
  W.state.moments.push(moment);
  return moment;
}

// Records what was said as the answer to the open question, and pulls out cues in the background.
function recordAnswer(open, text) {
  const { moment, field } = open;
  moment[field] = `${moment[field]} ${text}`.trim();
  const question = field === "answer_transcript" ? moment.question : moment.followup_question;
  const session = W.state.session;
  W.api("/answer_check", { session_id: session.id, question, answer: text, knowledge_map: W.state.knowledge })
    .then((result) => {
      if (W.state.session !== session) return;
      result.knowledge.forEach((item) => W.state.knowledge.push({ ...item, t_seconds: moment.t_seconds }));
      W.chip("knowledge", `knowledge ${W.state.knowledge.length}`, false);
    })
    .catch(() => { /* the answer itself is already saved */ });
}

// If the reply ends in a question, the next thing the expert says answers it.
function openNextQuestion(reply, answered) {
  const question = (reply.match(/[^.!?]*\?/g) || []).pop();
  W.openQuestion = null;
  if (!question) return;
  const q = question.trim();
  W.state.asked.push(q);
  if (answered && answered.field === "answer_transcript" && !answered.moment.followup_question) {
    answered.moment.followup_question = q;
    W.openQuestion = { moment: answered.moment, field: "followup_answer" };
  } else {
    W.openQuestion = { moment: newMoment(q), field: "answer_transcript" };
  }
}

async function reply() {
  const id = ++talk.turn;
  const current = () => id === talk.turn;
  const message = talk.buffer.join(" ");
  const controller = new AbortController();
  talk.abort = controller;
  talk.busy = true;

  let said = "";
  let line = null;
  let answered = null;
  let playing = Promise.resolve();

  const say = (sentence) => {
    if (!current()) return;
    if (!said) { // first words: the expert's turn is now over
      talk.buffer = [];
      answered = W.openQuestion;
      if (answered) recordAnswer(answered, message);
      W.state.speaking = true;
      W.state.spokenText = "";
      W.$("why").textContent = "";
      line = W.logLine("why_labz", "");
    }
    said = `${said} ${sentence}`.trim();
    W.state.spokenText = said;
    W.state.dialog[W.state.dialog.length - 1].text = said;
    line.lastChild.textContent = said;
    W.setBanner(said, true);
    W.$("transcript").scrollTop = W.$("transcript").scrollHeight;
    // Fetch the audio right away so sentences follow each other without gaps.
    const audio = W.config.voice === "elevenlabs" ? W.voice.fetch(sentence).catch(() => null) : null;
    playing = playing.then(async () => {
      if (!current()) return;
      const url = await audio;
      if (!current()) return;
      if (url) await W.voice.playUrl(url).catch(() => W.voice.playBrowser(sentence));
      else await W.voice.playBrowser(sentence);
    });
  };

  try {
    const res = await fetch("/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        session_id: W.state.session.id,
        message,
        history: (W.state.dialog || []).slice(-14),
        frames: W.state.frames.slice(-1).map((f) => f.path),
        knowledge_map: W.state.knowledge,
      }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || `Reply failed (${res.status})`);
    W.logLine("expert", message);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    for (;;) {
      const { value, done } = await reader.read();
      pending += done ? "" : decoder.decode(value, { stream: true });
      let match;
      while ((match = pending.match(/^([\s\S]*?[.!?])\s+/))) {
        say(match[1].trim());
        pending = pending.slice(match[0].length);
      }
      if (done) break;
    }
    if (pending.trim()) say(pending.trim());
    if (current() && said) openNextQuestion(said, answered);
    W.renderTimeline();
    await playing;
  } catch (error) {
    if (current()) {
      talk.buffer = [];
      W.warn(`${error.message}. Still recording.`);
    }
  } finally {
    if (current()) {
      await new Promise((resolve) => setTimeout(resolve, 250)); // let the speaker fall silent
      W.state.speaking = false;
      W.state.spokeAt = W.now();
      talk.busy = false;
    }
  }
}

function tick() {
  const s = W.state;
  W.$("voiceState").textContent = s.paused ? "Paused" : s.speaking ? "Speaking" : talk.busy ? "Thinking" : "Listening";
  if (!talk.buffer.length || talk.busy || s.speaking || s.mode !== "idle" || s.paused || s.ended || s.interim) return;
  if (W.now() - s.lastSpeechAt >= TURN_PAUSE) reply();
}

W.bus.on("speech", (segment) => {
  if (W.state.replaying) return;
  if (W.state.speaking) { W.stopVoice(); W.state.speaking = false; }
  // Still thinking and you kept going: drop that reply and answer the whole thing.
  else if (talk.busy) { talk.turn++; talk.abort.abort(); talk.busy = false; }
  talk.buffer.push(segment.text);
});

W.bus.on("start", () => {
  W.cancelTurn();
  W.openQuestion = null;
  W.$("why").textContent = "";
  W.state.timers.push(setInterval(tick, 150));
});
W.bus.on("pause", (paused) => { if (paused) { W.cancelTurn(); tick(); } });
