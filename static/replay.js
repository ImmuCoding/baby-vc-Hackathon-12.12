// End of session: replay interview, export and summary page.
"use strict";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function replayInterview() {
  const state = W.state;
  W.show("replay");
  W.$("replayImage").hidden = true;
  W.$("replayProgress").textContent = "Choosing the moments worth asking about...";
  W.setBanner("One moment.", false, "replayQuestion");

  let items = [];
  try {
    const moments = state.moments.map((m) => ({
      id: m.id, t_seconds: m.t_seconds, event_type: m.event_type, action_label: m.action_label,
      observation: m.observation, question: m.question, question_type: m.question_type,
      importance: m.importance, answered: Boolean(m.answer_transcript),
    }));
    if (moments.some((m) => !m.answered)) {
      ({ items } = await W.api("/replay_plan", { session_id: state.session.id, moments, knowledge_map: state.knowledge }));
    }
  } catch (error) {
    W.warn(`${error.message}. Using the queued questions instead.`);
    items = W.replayQueue().sort((a, b) => b.importance - a.importance).slice(0, 5)
      .map((m) => ({ moment_id: m.id, question: `At ${W.clock(m.t_seconds)}: ${m.question}`, question_type: m.question_type, importance: m.importance }));
  }

  const chosen = items.map((item) => ({ item, moment: state.moments.find((m) => m.id === item.moment_id && !m.answer_transcript) }))
    .filter((c) => c.moment);

  for (const [index, { item, moment }] of chosen.entries()) {
    W.$("replayProgress").textContent = `Question ${index + 1} of ${chosen.length}. Press Next when you are done answering.`;
    W.$("replayAnswer").textContent = "";
    const frame = moment.frame_paths[moment.frame_paths.length - 1];
    W.$("replayImage").hidden = !frame;
    if (frame) W.$("replayImage").src = W.frameUrl(frame);
    moment.question = item.question;
    moment.question_type = item.question_type;
    moment.importance = item.importance;
    moment.asked_replay = true;
    state.asked.push(item.question);
    const answer = await W.askAloud(item.question, "replayQuestion");
    if (answer) {
      moment.answer_transcript = answer;
      await W.followUp(moment, "replayQuestion");
    }
    await sleep(300);
  }
}

async function exportAndSummarize() {
  const state = W.state;
  W.$("replayImage").hidden = true;
  W.$("replayProgress").textContent = "Writing your Skill Card and dataset. This can take a minute.";
  W.setBanner("Saving.", false, "replayQuestion");
  let result;
  try {
    result = await W.api(`/session/${state.session.id}/finish`, {
      moments: state.moments, knowledge_map: state.knowledge, transcript: state.transcript,
    });
  } catch (error) {
    W.warn(`Export failed: ${error.message}. Press Next to try again.`);
    W.$("replayNext").onclick = () => { W.$("replayNext").onclick = null; exportAndSummarize(); };
    return;
  }
  if (result.warning) W.warn(result.warning);
  W.releaseMedia();

  const live = state.moments.filter((m) => m.asked_live).length;
  const inReplay = state.moments.filter((m) => m.asked_replay).length;
  W.$("summaryTitle").textContent = `Session summary: ${state.session.task}`;
  W.$("counts").textContent = "";
  [`asked live ${live}`, `asked in replay ${inReplay}`, `tacit cues captured ${state.knowledge.length}`, `saved in ${result.folder}`]
    .forEach((text) => W.$("counts").append(W.el("span", "chip", text)));

  W.$("downloads").textContent = "";
  ["skill_card.md", "dataset.json"].forEach((name) => {
    const link = W.el("a", "button primary", `Download ${name}`);
    link.href = `/session/${state.session.id}/download/${name}`;
    link.download = name;
    W.$("downloads").append(link);
  });

  W.$("summaryTimeline").textContent = "";
  state.moments.forEach((m) => W.$("summaryTimeline").append(W.momentNode(m)));
  if (!state.moments.length) W.$("summaryTimeline").append(W.el("p", "empty", "No moments were captured."));
  W.$("skillCard").textContent = result.skill_card;
  W.show("summary");
}

W.endSession = async () => {
  if (W.state.replaying) return;
  W.state.replaying = true;
  W.cancelTurn();
  W.skipQuestion();
  W.stopCapture();
  if (W.state.paused) W.setPaused(false); // the microphone is needed for replay answers
  // Let any live question or analysis wind down first.
  for (let i = 0; i < 40 && (W.state.mode !== "idle" || W.interview.analyzing); i++) await sleep(250);
  await replayInterview();
  await exportAndSummarize();
};

W.bus.on("speech", (segment) => {
  if (W.state.replaying) W.$("replayAnswer").append(W.el("div", "", segment.text));
});

W.$("replayNext").addEventListener("click", () => {
  if (W.state.speaking) W.stopVoice();
  if (W.interview.cancel) W.interview.cancel();
});
W.$("replaySkip").addEventListener("click", () => W.skipQuestion());
W.$("replayTypeForm").addEventListener("submit", (e) => {
  e.preventDefault();
  W.addTranscript(W.$("replayTyped").value);
  W.$("replayTyped").value = "";
});

// Typing counts as talking, so the app waits for you to finish.
["typed", "replayTyped"].forEach((id) => W.$(id).addEventListener("input", () => { W.state.lastSpeechAt = W.now(); }));

window.addEventListener("beforeunload", (e) => {
  if (W.state.session && W.$("summary").hidden) e.preventDefault();
});
