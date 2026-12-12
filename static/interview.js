// Events -> /analyze -> question gate -> spoken question -> captured answer.
"use strict";

const GATE = { minImportance: 7, minGap: 25, quietSeconds: 2, answerSilence: 3, noAnswerAfter: 12 };

const interview = { analyzing: false, lastAnalyze: -Infinity, lastQuestion: -Infinity, cancel: null, gate: "waiting" };
W.interview = interview;

const IDLE_BANNER = "Watching. Work as you normally would and talk if you like.";

W.setBanner = (text, asking, id = "banner") => {
  W.$(id).textContent = text;
  W.$(id).classList.toggle("asking", Boolean(asking));
};

W.speak = (text) => new Promise((resolve) => {
  if (!window.speechSynthesis) return resolve();
  W.state.speaking = true;
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    // A short tail so the microphone does not pick up the end of the question.
    setTimeout(() => { W.state.speaking = false; resolve(); }, 400);
  };
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.onend = done;
  utterance.onerror = done;
  setTimeout(done, 2000 + text.length * 90); // some browsers never fire onend
  speechSynthesis.cancel();
  speechSynthesis.speak(utterance);
});

// Collects speech until 3 s of silence. Resolves with "" if nothing is said.
W.listen = (noAnswerAfter = GATE.noAnswerAfter, from = W.state.transcript.length) => new Promise((resolve) => {
  const startedAt = W.now();
  const heard = () => W.state.transcript.slice(from).map((s) => s.text).join(" ");
  const finish = () => {
    clearInterval(timer);
    interview.cancel = null;
    resolve(heard());
  };
  const timer = setInterval(() => {
    const quiet = W.now() - Math.max(W.state.lastSpeechAt, startedAt);
    if (heard() && !W.state.interim && quiet >= GATE.answerSilence) finish();
    else if (!heard() && !W.state.interim && quiet >= noAnswerAfter) finish();
    else if (W.state.ended && !W.state.replaying) finish();
  }, 250);
  interview.cancel = finish;
});

// Speak one question and return the spoken answer (null if skipped).
W.askAloud = async (question, bannerId = "banner") => {
  interview.skipped = false;
  W.setBanner(question, true, bannerId);
  W.$("skipBtn").disabled = false;
  // Count anything typed while the question is still being spoken.
  const from = W.state.transcript.length;
  await W.speak(question);
  if (interview.skipped) return null;
  const answer = await W.listen(W.state.replaying ? 30 : GATE.noAnswerAfter, from);
  W.$("skipBtn").disabled = true;
  return interview.skipped ? null : answer;
};

W.skipQuestion = () => {
  interview.skipped = true;
  speechSynthesis.cancel();
  if (interview.cancel) interview.cancel();
  W.$("skipBtn").disabled = true;
};

function gateReason(result) {
  if (result.importance < GATE.minImportance) return `importance ${result.importance}`;
  if (!result.safe_to_interrupt) return "not safe to interrupt";
  if (W.now() - interview.lastQuestion < GATE.minGap) return "asked too recently";
  if (W.state.interim || W.now() - W.state.lastSpeechAt < GATE.quietSeconds) return "expert is talking";
  if (!W.isStill()) return "expert is moving";
  return "";
}

W.askMoment = async (moment) => {
  W.state.mode = "asking";
  W.state.asked.push(moment.question);
  moment.asked_live = true;
  interview.lastQuestion = W.now();
  W.renderTimeline();
  const answer = await W.askAloud(moment.question);
  // Unanswered or skipped questions stay open for the replay interview.
  if (answer) moment.answer_transcript = answer;
  W.renderTimeline();
  if (answer) await W.bus.afterAnswer(moment);
  interview.lastQuestion = W.now();
  W.state.mode = "idle";
  W.setBanner(IDLE_BANNER, false);
};

// Replaced by the follow-up step.
W.bus.afterAnswer = async () => {};

async function onEvent(event) {
  if (W.state.mode !== "idle" || interview.analyzing || W.state.speaking) return;
  if (W.now() - interview.lastAnalyze < 4) return;
  interview.analyzing = true;
  interview.lastAnalyze = W.now();

  const session = W.state.session;
  const stats = W.stats();
  const moment = {
    id: W.state.moments.length + 1,
    t_seconds: Math.round(event.t * 10) / 10,
    event_type: event.type,
    frame_paths: W.state.frames.slice(-4).map((f) => f.path),
    motion_score: stats.motion_10s,
    audio_level: stats.audio_peak_5s,
    transcript_window: W.transcriptSince(30),
    action_label: "", observation: "", question: "", question_type: "", importance: 0,
    asked_live: false, answer_transcript: "", followup_question: "", followup_answer: "",
  };
  W.state.moments.push(moment);

  try {
    const result = await W.api("/analyze", {
      session_id: session.id,
      event_type: event.type,
      frames: moment.frame_paths,
      transcript: W.transcriptSince(60),
      stats,
      asked: W.state.asked,
      knowledge_map: W.state.knowledge,
    });
    if (W.state.session !== session) return;
    moment.action_label = result.action_label;
    moment.observation = result.observation;
    if (result.should_ask && result.question) {
      moment.question = result.question;
      moment.question_type = result.question_type;
      moment.importance = result.importance;
    }
    W.renderTimeline();
    if (moment.question && !W.state.ended && !W.state.paused) {
      const reason = gateReason(result);
      interview.gate = reason ? `queued: ${reason}` : "asked";
      W.chip("gate", `gate: ${interview.gate}`, !reason);
      if (!reason) await W.askMoment(moment);
    }
  } catch (error) {
    W.warn(`${error.message}. Still recording.`);
    W.renderTimeline();
  } finally {
    interview.analyzing = false;
  }
}

// Questions that were never answered; the replay interview picks from these.
W.replayQueue = () => W.state.moments.filter((m) => m.question && !m.answer_transcript);

W.bus.on("event", onEvent);
W.bus.on("start", () => {
  Object.assign(interview, { analyzing: false, lastAnalyze: -Infinity, lastQuestion: -Infinity, gate: "waiting" });
  W.setBanner(IDLE_BANNER, false);
});
W.bus.on("pause", (paused) => { if (paused) W.skipQuestion(); });
W.$("skipBtn").addEventListener("click", W.skipQuestion);
