import { Type } from "typebox";
import { Check } from "typebox/value";
import { result, type Result } from "./result.ts";
import type { Question } from "./schema.ts";
import { QuestionnaireState } from "./state.ts";

export interface RemoteQuestionnaire {
  questions: Question[];
  respond(response: unknown): boolean;
}

const strict = { additionalProperties: false };
const text = Type.String({ pattern: "\\S", maxLength: 4096 });
const responseSchema = Type.Union([
  Type.Object({ cancelled: Type.Literal(true) }, strict),
  Type.Object({
    answers: Type.Array(Type.Object({
      selected: Type.Array(Type.Integer({ minimum: 0, maximum: 7 }), { uniqueItems: true, maxItems: 8 }),
      custom: Type.Optional(text), notes: Type.Optional(text),
    }, strict), { minItems: 1, maxItems: 8 }),
    globalNote: Type.Optional(text),
  }, strict),
]);

// Never merge a phone response into partially edited desk answers. Only the
// original questionnaire supplies labels, order and selection rules.
export function remoteResult(questions: Question[], response: unknown): Result | undefined {
  if (!Check(responseSchema, response)) return;
  const state = new QuestionnaireState(questions);
  if ("cancelled" in response) return result(state, true);
  if (response.answers.length !== questions.length) return;
  const valid = (value?: string) => value === undefined || !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(value);
  if (!valid(response.globalNote)) return;
  for (const [i, question] of questions.entries()) {
    const { selected, custom, notes } = response.answers[i];
    if (!valid(custom) || !valid(notes) || selected.some(index => index >= question.options.length)) return;
    if (!question.multiSelect && selected.length + Number(!!custom) !== 1) return;
    for (const index of selected) state.select(i, index);
    if (custom) state.saveCustom(i, custom);
    if (notes) state.saveNote(i, notes);
  }
  if (response.globalNote) state.saveNote(questions.length, response.globalNote);
  if (state.complete()) return result(state);
}
