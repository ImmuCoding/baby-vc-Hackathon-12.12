// Events -> /analyze -> question gate -> spoken question -> captured answer.
"use strict";

// Every question is spoken. These only decide the moment it is asked.
const GATE = { minGap: 3, quietSeconds: 1.2, maxStillWait: 8, unsafeWait: 5, answerSilence: 1.8, noAnswerAfter: 12, replyAfter: 1.4 };
const GREETING = "Hi, I'm ready. Work as usual and talk me through what you're doing.";

const interview = { pending: null, analyzing: false, lastAnalyze: -Infinity, lastQuestion: -Infinity, cancel: null, gate: "waiting" };
W.interview = interview;

const IDLE_BANNER = "Watching. Work as you normally would and talk if you like.";

W.setBanner = (text, asking, id = "banner") => {
  W.$(id).textContent = text;
  W.$(id).classList.toggle("asking", Boolean(asking));
};

const voice = { turn: 0, audio: null, stop: null };

// The most natural voice installed, used when ElevenLabs is not set up or fails.
function bestBrowserVoice() {
  const english = speechSynthesis.getVoices().filter((v) => v.lang.startsWith("en"));
  for (const wanted of [/premium/i, /enhanced|natural/i, /google us english/i, /google uk english female/i, /^samantha/i]) {
    const match = english.find((v) => wanted.test(v.name));
    if (match) return match;
  }
  return null;
}
if (window.speechSynthesis) speechSynthesis.getVoices(); // Chrome loads the list lazily

function playBrowser(text) {
  return new Promise((done) => {
    if (!window.speechSynthesis) return done();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.voice = bestBrowserVoice();
    utterance.onend = done;
    utterance.onerror = done;
    voice.stop = done;
    setTimeout(done, 2000 + text.length * 90); // some browsers never fire onend
    speechSynthesis.cancel();
    speechSynthesis.speak(utterance);
  });
}

async function fetchVoice(text) {
  const res = await fetch("/tts", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }), signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || `Voice request failed (${res.status})`);
  return URL.createObjectURL(await res.blob());
}

function playUrl(url) {
  return new Promise((done, fail) => {
    const audio = new Audio(url);
    voice.audio = audio;
    voice.stop = done;
    audio.onended = done;
    audio.onerror = () => fail(new Error("Could not play the voice"));
    audio.play().catch(fail);
  }).finally(() => URL.revokeObjectURL(url));
}

W.stopVoice = () => {
  voice.turn++;
  if (voice.audio) voice.audio.pause();
  if (window.speechSynthesis) speechSynthesis.cancel();
  if (voice.stop) voice.stop();
};

W.speak = async (text) => {
  W.state.speaking = true;
  W.state.spokenText = text;
  const turn = ++voice.turn;
  try {
    if (W.config && W.config.voice === "elevenlabs") {
      try {
        const url = await fetchVoice(text);
        if (turn === voice.turn) await playUrl(url);
      } catch (error) {
        W.warn(`${error.message}. Using the browser voice.`);
        if (turn === voice.turn) await playBrowser(text);
      }
    } else {
      await playBrowser(text);
    }
  } finally {
    // A short tail so the microphone does not pick up the end of the question.
    await new Promise((resolve) => setTimeout(resolve, 250));
    W.state.speaking = false;
    W.state.spokeAt = W.now();
  }
};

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
  W.stopVoice();
  if (interview.cancel) interview.cancel();
  W.$("skipBtn").disabled = true;
};

// Why a waiting question cannot be asked yet ("" means ask now).
function holdReason(pending) {
  const waited = W.now() - pending.since;
  if (W.state.interim || W.now() - W.state.lastSpeechAt < GATE.quietSeconds) return "expert is talking";
  if (W.now() - interview.lastQuestion < GATE.minGap) return "just asked one";
  // Never interrupt something delicate or dangerous: wait until the hands are still.
  if (!pending.safe) return W.isStill() && waited > GATE.unsafeWait ? "" : "not safe to interrupt";
  return W.isStill() || waited > GATE.maxStillWait ? "" : "expert is moving";
}

// The expert said something and stopped: react to it, like a conversation.
function respondToSpeech() {
  if (!interview.heard || interview.pending || interview.analyzing) return;
  if (W.state.mode !== "idle" || W.state.speaking || W.state.paused || W.state.ended || W.state.interim) return;
  if (W.now() - W.state.lastSpeechAt < GATE.replyAfter || W.now() - interview.lastAnalyze < 4) return;
  interview.heard = false;
  onEvent({ type: "expert_spoke", t: W.now() });
}

async function greet() {
  const session = W.state.session;
  W.state.mode = "asking";
  W.setBanner(GREETING, true);
  await W.speak(GREETING);
  if (W.state.session !== session) return;
  W.state.mode = "idle";
  W.setBanner(IDLE_BANNER, false);
}

async function askPending() {
  const pending = interview.pending;
  if (!pending || W.state.mode !== "idle" || W.state.speaking || W.state.paused || W.state.ended) return;
  const reason = holdReason(pending);
  W.chip("gate", reason ? `waiting: ${reason}` : "asking", !reason);
  if (reason) return;
  interview.pending = null;
  await W.askMoment(pending.moment);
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
  interview.heard = false; // the answer itself has been dealt with
  interview.lastQuestion = W.now();
  W.state.mode = "idle";
  W.setBanner(IDLE_BANNER, false);
};

// Replaced by the follow-up step.
W.bus.afterAnswer = async () => {};

async function onEvent(event) {
  // One question at a time: nothing new is analysed while one is waiting to be spoken.
  if (W.state.mode !== "idle" || interview.pending || interview.analyzing || W.state.speaking) return;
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
      history: W.state.moments.filter((m) => m.answer_transcript).slice(-6)
        .map((m) => ({ q: m.question, a: m.answer_transcript, followup: m.followup_question, followup_answer: m.followup_answer })),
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
    if (moment.question && !W.state.ended) {
      interview.pending = { moment, safe: result.safe_to_interrupt, since: W.now() };
      askPending();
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
  Object.assign(interview, { pending: null, analyzing: false, lastAnalyze: -Infinity, lastQuestion: -Infinity });
  interview.heard = false;
  W.state.timers.push(setInterval(() => { askPending(); respondToSpeech(); }, 250));
  W.setBanner(IDLE_BANNER, false);
  greet();
});
W.bus.on("speech", (segment) => {
  if (W.state.mode === "idle" && segment.text.split(/\s+/).length >= 3) interview.heard = true;
});
W.bus.on("pause", (paused) => { if (paused) W.skipQuestion(); });
W.$("skipBtn").addEventListener("click", W.skipQuestion);
