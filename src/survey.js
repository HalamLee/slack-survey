import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const template = JSON.parse(readFileSync(new URL('../questions.json', import.meta.url), 'utf8'));
export const DEFAULT_SURVEY = {
  title: '팀 점심 모임 설문',
  visibility: 'creator',
  questions: template
};
export const OTHER = '__other';
export const newSurveyId = () => randomUUID();
export const definitionOf = survey => survey.definition ? JSON.parse(survey.definition) : DEFAULT_SURVEY;

export function respondentKey(secret, team, survey, user) {
  return createHmac('sha256', secret).update(JSON.stringify([team, survey, user])).digest('hex');
}

export function summarize(rows, definition = DEFAULT_SURVEY) {
  return definition.questions.map((q, i) => {
    const counts = new Map(q.o.map((label, n) => [String(n), { label, count: 0 }]));
    if (q.other) counts.set(OTHER, { label: '기타', count: 0 });
    const comments = [];
    for (const row of rows) {
      const answer = row[i];
      if (!answer) continue;
      for (const v of answer.values) if (counts.has(v)) counts.get(v).count++;
      if (answer.other) comments.push(answer.other);
    }
    return { question: q.q, counts: [...counts.values()], comments };
  });
}
