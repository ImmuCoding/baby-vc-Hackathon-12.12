// Core: state, camera/mic, frame capture, speech recognition, transcript, timeline.
"use strict";

const W = {};
W.$ = (id) => document.getElementById(id);

W.bus = {
  handlers: {},
  on(name, fn) { (this.handlers[name] = this.handlers[name] || []).push(fn); },
  emit(name, data) { (this.handlers[name] || []).forEach((fn) => fn(data)); },
};

W.freshState = () => ({
  session: null, startedAt: 0, stream: null, recognition: null, timers: [],
  paused: false, ended: false, speaking: false, mode: "idle",
  frames: [], transcript: [], moments: [], knowledge: [], asked: [],
  lastSpeechAt: 0, interim: "",
});
W.state = W.freshState();

W.now = () => (performance.now() - W.state.startedAt) / 1000;
W.clock = (t) => `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

W.el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};

W.warn = (message) => {
  const box = W.$("warning");
  box.textContent = message;
  box.hidden = false;
  clearTimeout(W.warnTimer);
  W.warnTimer = setTimeout(() => { box.hidden = true; }, 8000);
};

W.api = async (url, body) => {
  const res = await fetch(url, body === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof data.detail === "string" ? data.detail : `Request failed (${res.status})`);
  return data;
};

W.show = (screen) => {
  const screens = ["start", "live", "replay", "summary"];
  screens.forEach((id) => { W.$(id).hidden = id !== screen; });
  document.body.dataset.screen = screen; // highlights the stage in the side rail
  W.$("page").textContent = String(screens.indexOf(screen) + 1).padStart(3, "0");
};

// ---- transcript ----
W.addTranscript = (text) => {
  text = (text || "").trim();
  if (!text || W.state.paused) return;
  const segment = { t: Math.round(W.now() * 10) / 10, text };
  W.state.transcript.push(segment);
  W.state.lastSpeechAt = W.now();
  const line = W.el("div");
  line.append(W.el("span", "time", W.clock(segment.t)), document.createTextNode(text));
  W.$("transcript").append(line);
  W.$("transcript").scrollTop = W.$("transcript").scrollHeight;
  W.bus.emit("speech", segment);
};

W.transcriptSince = (seconds, until = W.now()) =>
  W.state.transcript.filter((s) => s.t >= until - seconds && s.t <= until)
    .map((s) => `[${W.clock(s.t)}] ${s.text}`).join("\n");

function startRecognition() {
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Recognition) {
    W.warn("Speech recognition is not available in this browser. Use Chrome, or type in the box.");
    return;
  }
  const rec = new Recognition();
  rec.continuous = true;
  rec.interimResults = true;
  rec.lang = "en-US";
  rec.onresult = (event) => {
    if (W.state.paused) return;
    if (W.state.speaking) {
      // Talking over the app stops it, like a normal conversation.
      const said = [...event.results].slice(event.resultIndex).map((r) => r[0].transcript).join(" ");
      if (!W.isInterruption(said)) return;
      W.stopVoice();
      W.state.speaking = false;
      W.state.spokenText = "";
    }
    let interim = "";
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const text = event.results[i][0].transcript;
      if (event.results[i].isFinal) { if (!W.isEcho(text)) W.addTranscript(text); }
      else interim += text;
    }
    W.state.interim = interim;
    if (interim) W.state.lastSpeechAt = W.now();
  };
  rec.onerror = (event) => {
    if (!["no-speech", "aborted"].includes(event.error)) W.warn(`Speech recognition: ${event.error}. You can type instead.`);
    if (["not-allowed", "service-not-allowed"].includes(event.error)) rec.dead = true;
  };
  // Chrome stops recognition now and then; restart it unless paused or finished.
  rec.onend = () => {
    if (!rec.dead && !W.state.paused && W.state.recognition === rec) setTimeout(() => { try { rec.start(); } catch (e) { /* already running */ } }, 300);
  };
  W.state.recognition = rec;
  rec.start();
}

function stopRecognition() {
  const rec = W.state.recognition;
  W.state.recognition = null;
  W.state.interim = "";
  if (rec) rec.abort();
}

// The microphone also hears the app's own voice from the speakers.
const words = (text) => (text || "").toLowerCase().match(/[a-z0-9']+/g) || [];
const newWords = (text) => { const own = new Set(words(W.state.spokenText)); return words(text).filter((w) => !own.has(w)); };
W.isInterruption = (text) => newWords(text).length >= 4 && newWords(text).length > words(text).length * 0.6;
W.isEcho = (text) => W.now() - (W.state.spokeAt ?? -10) < 2 && words(text).length > 2 && newWords(text).length <= words(text).length * 0.2;

// ---- frames ----
const canvas = document.createElement("canvas");

async function captureFrame() {
  const video = W.$("preview");
  if (W.state.paused || W.state.ended || !video.videoWidth) return;
  const width = Math.min(512, video.videoWidth);
  canvas.width = width;
  canvas.height = Math.round(video.videoHeight * (width / video.videoWidth));
  canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
  const t = W.now();
  try {
    const { path } = await W.api(`/session/${W.state.session.id}/frame`, { t, image: canvas.toDataURL("image/jpeg", 0.7) });
    W.state.frames.push({ t, path });
    if (W.state.frames.length > 30) W.state.frames.shift();
  } catch (error) {
    W.warn(`Could not save a frame: ${error.message}`);
  }
}

W.frameUrl = (path) => `/session/${W.state.session.id}/${path}`;

// ---- timeline ----
W.momentNode = (m) => {
  const node = W.el("div", "moment");
  const img = W.el("img");
  img.alt = "";
  if (m.frame_paths.length) img.src = W.frameUrl(m.frame_paths[m.frame_paths.length - 1]);
  const body = W.el("div");
  const head = W.el("div");
  head.append(W.el("span", "time", W.clock(m.t_seconds)), document.createTextNode(m.action_label || m.event_type));
  if (m.question) head.append(W.el("span", "tag", m.asked_live ? "asked live" : m.answer_transcript ? "replay" : "queued"));
  body.append(head);
  if (m.question) body.append(W.el("div", "q", m.question));
  if (m.answer_transcript) body.append(W.el("div", "a", m.answer_transcript));
  if (m.followup_question) body.append(W.el("div", "q", m.followup_question));
  if (m.followup_answer) body.append(W.el("div", "a", m.followup_answer));
  node.append(img, body);
  return node;
};

W.renderTimeline = () => {
  const box = W.$("timeline");
  box.textContent = "";
  if (!W.state.moments.length) { box.append(W.el("p", "empty", "No moments captured yet.")); return; }
  [...W.state.moments].reverse().forEach((m) => box.append(W.momentNode(m)));
};

// ---- session lifecycle ----
async function startSession(form) {
  const data = new FormData(form);
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 } },
      audio: { echoCancellation: true },
    });
  } catch (error) {
    W.warn(`Camera and microphone are needed: ${error.message}`);
    return;
  }
  let session;
  try {
    session = await W.api("/session", {
      task: data.get("task"),
      expert_role: data.get("expert_role"),
      experience_years: Number(data.get("experience_years")),
      consent: data.get("consent") === "on",
    });
  } catch (error) {
    stream.getTracks().forEach((track) => track.stop());
    W.warn(`Could not start: ${error.message}`);
    return;
  }
  W.state = W.freshState();
  W.state.session = session;
  W.state.stream = stream;
  W.state.startedAt = performance.now();
  W.$("preview").srcObject = stream;
  W.$("transcript").textContent = "";
  W.renderTimeline();
  W.show("live");
  startRecognition();
  W.state.timers.push(setInterval(captureFrame, 2000));
  W.bus.emit("start", session);
}

W.setPaused = (paused) => {
  W.state.paused = paused;
  W.state.stream.getTracks().forEach((track) => { track.enabled = !paused; });
  if (paused) stopRecognition(); else startRecognition();
  W.$("pauseBtn").textContent = paused ? "Resume capture" : "Pause capture";
  W.bus.emit("pause", paused);
};

W.stopCapture = () => {
  W.state.ended = true;
  W.state.timers.forEach(clearInterval);
  W.state.timers = [];
};

W.releaseMedia = () => {
  stopRecognition();
  if (W.state.stream) W.state.stream.getTracks().forEach((track) => track.stop());
};

// Replaced by replay.js with the replay interview and export.
W.endSession = () => {
  W.stopCapture();
  W.releaseMedia();
  W.show("start");
};

W.$("startForm").addEventListener("submit", (e) => { e.preventDefault(); startSession(e.target); });
W.$("typeForm").addEventListener("submit", (e) => { e.preventDefault(); W.addTranscript(W.$("typed").value); W.$("typed").value = ""; });
W.$("pauseBtn").addEventListener("click", () => W.setPaused(!W.state.paused));
W.$("endBtn").addEventListener("click", () => W.endSession());
W.$("newBtn").addEventListener("click", () => location.reload());

W.$("weekday").textContent = new Date().toLocaleDateString("en-GB", { weekday: "short" });
W.$("today").textContent = new Date().toLocaleDateString("en-GB", { day: "numeric", month: "long" });
W.$("page").textContent = "001";
W.$("startForm").elements.experience_years.addEventListener("input", (e) => { W.$("years").textContent = e.target.value || "0"; });

W.api("/api/config").then((config) => {
  W.config = config;
  W.$("status").textContent = `${config.mock ? "MOCK mode (no Claude calls)" : config.model} · ${config.voice === "elevenlabs" ? "ElevenLabs voice" : "browser voice"}`;
  if (!config.mock && !config.has_key) W.warn("Claude key missing. Paste it after ANTHROPIC_API_KEY= in .env, save, then reload this page.");
}).catch(() => W.warn("Cannot reach the server."));
