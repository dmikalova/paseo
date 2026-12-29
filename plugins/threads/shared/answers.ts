import type { Question } from "./contracts.ts";

/** What the user did with one question on the card. */
export interface Draft {
  pick?: string;
  note?: string;
}

/** The options of a question. The recommendation is one of them. */
export function options({ choices, recommended }: Question): string[] {
  return choices.includes(recommended) ? choices : [recommended, ...choices];
}

/** The marked option. A note alone replaces the recommendation, so nothing is marked. */
export function marked(question: Question, draft: Draft = {}): string | null {
  return draft.pick ?? (draft.note?.trim() ? null : question.recommended);
}

/** The answer to send. Null accepts the recommendation. */
export function answerOf(question: Question, draft: Draft = {}): string | null {
  const note = draft.note?.trim();
  const pick = marked(question, draft);
  if (!note) return pick === question.recommended ? null : pick;
  return pick ? `${pick} (note: ${note})` : note;
}

/** Makes "B" the full text of the choice "B. Use a queue". */
export function matchChoice(question: Question): Question {
  const wanted = question.recommended.toLowerCase();
  const found = question.choices.find((choice) => {
    const rest = choice.slice(wanted.length);
    return choice.toLowerCase().startsWith(wanted) && (rest === "" || /^\W/.test(rest));
  });
  return found ? { ...question, recommended: found } : question;
}

/** The message that brings the answers to the agent. */
export function answerText(questions: Question[], answers: (string | null)[]): string {
  if (answers.length !== questions.length) throw new Error("Each question needs an answer");
  const lines = questions.map(({ title, recommended }, index) => {
    const answer = answers[index];
    return `${index + 1}. ${title}: ${answer ?? `${recommended} (your recommendation)`}`;
  });
  return `My answers to your questions:\n\n${lines.join("\n")}`;
}
