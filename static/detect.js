// Motion score, audio loudness, and the events that may deserve a question.
"use strict";

// Tune these if your camera or microphone behaves differently.
const TUNE = {
  activeMotion: 2.5,   // average motion above this = hands are busy
  stillMotion: 1.2,    // below this = a pause
  spikeFactor: 3,      // loudness this many times the usual level = sudden sound
  spikeFloor: 0.08,    // and at least this loud (0..1)
  silenceSeconds: 20,  // busy but not talking for this long
  eventCooldown: 15,   // seconds before the same event can fire again
};

const sensors = { motion: [], audio: [], level: 0, baseline: 0.01, audioContext: null, analyser: null, previous: null, lastFired: {}, lastEvent: "", warmupUntil: 4 };
W.sensors = sensors;

const small = document.createElement("canvas");
small.width = 64;
small.height = 48;

function sampleMotion() {
  const video = W.$("preview");
  if (W.state.paused || !video.videoWidth) return;
  const context = small.getContext("2d", { willReadFrequently: true });
  context.drawImage(video, 0, 0, 64, 48);
  const pixels = context.getImageData(0, 0, 64, 48).data;
  const gray = new Uint8Array(64 * 48);
  for (let i = 0; i < gray.length; i++) gray[i] = (pixels[i * 4] + pixels[i * 4 + 1] + pixels[i * 4 + 2]) / 3;
  if (sensors.previous) {
    let sum = 0;
    for (let i = 0; i < gray.length; i++) sum += Math.abs(gray[i] - sensors.previous[i]);
    sensors.motion.push({ t: W.now(), v: (sum / gray.length / 255) * 100 });
  }
  sensors.previous = gray;
}

function sampleAudio() {
  if (W.state.paused || !sensors.analyser) return;
  const data = new Float32Array(sensors.analyser.fftSize);
  sensors.analyser.getFloatTimeDomainData(data);
  const rms = Math.sqrt(data.reduce((s, x) => s + x * x, 0) / data.length);
  sensors.level = rms;
  W.$("level").style.width = `${Math.min(100, rms * 400)}%`;
  const spike = rms > TUNE.spikeFloor && rms > TUNE.spikeFactor * sensors.baseline;
  // Ignore speech (people are louder than tools) and the app's own voice.
  if (spike && !W.state.speaking && !W.state.interim && W.now() - W.state.lastSpeechAt > 2) fire("sound_spike");
  sensors.baseline = sensors.baseline * 0.98 + rms * 0.02;
  sensors.audio.push({ t: W.now(), v: rms });
}

const windowOf = (list, from, to) => list.filter((s) => s.t > W.now() - from && s.t <= W.now() - to).map((s) => s.v);
const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);

W.motionNow = () => mean(windowOf(sensors.motion, 1.5, 0));
W.isStill = () => W.motionNow() < TUNE.stillMotion;

W.stats = () => ({
  motion_score: Number(W.motionNow().toFixed(2)),
  motion_10s: Number(mean(windowOf(sensors.motion, 10, 0)).toFixed(2)),
  audio_level: Number(mean(windowOf(sensors.audio, 1.5, 0)).toFixed(3)),
  audio_peak_5s: Number(Math.max(0, ...windowOf(sensors.audio, 5, 0)).toFixed(3)),
  silence_seconds: Math.round(W.now() - W.state.lastSpeechAt),
});

function fire(type) {
  const t = W.now();
  if (t < sensors.warmupUntil || W.state.paused || W.state.ended) return;
  if (t - (sensors.lastFired[type] ?? -Infinity) < TUNE.eventCooldown) return;
  sensors.lastFired[type] = t;
  sensors.lastEvent = `${type} @ ${W.clock(t)}`;
  W.bus.emit("event", { type, t });
}
W.fireEvent = fire;

function detect() {
  if (W.state.paused) return;
  const before = mean(windowOf(sensors.motion, 6, 2));
  const recent = mean(windowOf(sensors.motion, 2, 0));
  if (before > TUNE.activeMotion && recent < TUNE.stillMotion) fire("sudden_pause");

  const earlier = mean(windowOf(sensors.motion, 9, 4));
  const held = windowOf(sensors.motion, 4, 0);
  if (earlier > TUNE.activeMotion && held.length >= 6 && Math.max(...held) < TUNE.stillMotion) fire("stop_mid_action");

  if (W.now() - W.state.lastSpeechAt > TUNE.silenceSeconds && mean(windowOf(sensors.motion, 10, 0)) > TUNE.activeMotion) fire("silent_busy");

  // Three or more separate bursts in 12 s looks like redoing something.
  let bursts = 0;
  let inBurst = false;
  for (const v of windowOf(sensors.motion, 12, 0)) {
    if (!inBurst && v > TUNE.activeMotion) { bursts++; inBurst = true; }
    else if (inBurst && v < TUNE.stillMotion) inBurst = false;
  }
  if (bursts >= 3) fire("repeat_or_correction");

  const cutoff = W.now() - 70;
  sensors.motion = sensors.motion.filter((s) => s.t > cutoff);
  sensors.audio = sensors.audio.filter((s) => s.t > cutoff);
}

W.chip = (id, text, hot) => {
  let chip = W.$(`chip-${id}`);
  if (!chip) {
    chip = W.el("span", "chip");
    chip.id = `chip-${id}`;
    W.$("chips").append(chip);
  }
  chip.textContent = text;
  chip.classList.toggle("hot", Boolean(hot));
};

function drawChips() {
  const s = W.stats();
  W.chip("motion", `motion ${s.motion_score.toFixed(1)}`, s.motion_score > TUNE.activeMotion);
  W.chip("audio", `audio ${s.audio_level.toFixed(3)}`, s.audio_level > TUNE.spikeFloor);
  W.chip("silence", `silent ${s.silence_seconds}s`, s.silence_seconds > TUNE.silenceSeconds);
  W.chip("event", `event: ${sensors.lastEvent || "none"}`, Boolean(sensors.lastEvent));
}

W.bus.on("speech", (segment) => {
  if (W.state.mode !== "idle") return;
  if (/\b(again|no wait|actually|redo|oops|let me try|one more time|hang on)\b/i.test(segment.text)) fire("repeat_or_correction");
});

W.bus.on("start", () => {
  Object.assign(sensors, { motion: [], audio: [], baseline: 0.01, previous: null, lastFired: {}, lastEvent: "" });
  W.$("chips").textContent = "";
  try {
    sensors.audioContext = new AudioContext();
    sensors.analyser = sensors.audioContext.createAnalyser();
    sensors.analyser.fftSize = 2048;
    sensors.audioContext.createMediaStreamSource(W.state.stream).connect(sensors.analyser);
    sensors.audioContext.resume();
  } catch (error) {
    W.warn(`Audio level meter unavailable: ${error.message}`);
  }
  W.state.timers.push(setInterval(sampleMotion, 500), setInterval(sampleAudio, 100), setInterval(() => { detect(); drawChips(); }, 500));
});

W.bus.on("pause", () => { sensors.previous = null; sensors.motion = []; sensors.audio = []; });
