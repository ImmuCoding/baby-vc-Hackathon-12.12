// Knowledge map and one follow-up for vague answers.
"use strict";

async function review(moment, question, answer) {
  try {
    const result = await W.api("/answer_check", {
      session_id: W.state.session.id, question, answer, knowledge_map: W.state.knowledge,
    });
    result.knowledge.forEach((item) => W.state.knowledge.push({ ...item, t_seconds: moment.t_seconds }));
    W.chip("knowledge", `knowledge ${W.state.knowledge.length}`, false);
    return result;
  } catch (error) {
    W.warn(`${error.message}. Answer saved without review.`);
    return { reply: "", followup_question: "" };
  }
}

// bannerId lets the replay screen reuse this.
W.followUp = async (moment, bannerId = "banner") => {
  const first = await review(moment, moment.question, moment.answer_transcript);
  if (!first.followup_question || moment.followup_question) {
    if (first.reply) await W.speak(first.reply);
    return;
  }
  moment.followup_question = first.followup_question;
  W.state.asked.push(first.followup_question);
  W.renderTimeline();
  const answer = await W.askAloud(`${first.reply} ${first.followup_question}`.trim(), bannerId);
  if (!answer) return;
  moment.followup_answer = answer;
  W.renderTimeline();
  const second = await review(moment, first.followup_question, answer);
  if (second.reply) await W.speak(second.reply);
};

W.bus.afterAnswer = (moment) => W.followUp(moment);
