import { arr, checkValue, lit, map, num, obj, type Static, str, union, unknown } from '@earendil-works/pi-roam/v1';

const text = str({ min: 1, max: 4096 });
const Question = union([
  obj({ type: lit('choice'), instructions: text, criteria: map(str()) }),
  obj({ type: lit('score'), instructions: text, criteria: arr(text, { min: 2 }) }),
  obj({ type: lit('bool'), instructions: text, criteria: obj({ true: str(), false: str() }) }),
]);
export const Input = obj({ state: map(unknown()), questions: map(Question) });
type Input = Static<typeof Input>;
const probability = num({ min: 0, max: 1 });
export const Answers = map(union([
  obj({ type: lit('choice'), choice: str(), probabilities: map(probability), confidence: probability }),
  obj({ type: lit('score'), score: num({ min: 0 }), confidence: probability }),
  obj({ type: lit('bool'), probability }),
]));

// Chord map schemas use ^.*$; reject line breaks in keys rather than skip validation.
const validName = (s: string) => s.trim() && !/[\r\n\u2028\u2029]/.test(s);

// Match pinned pi-ai's openai-decisions wire format, without its retries or provider error text.
export function request(args: Input) {
  if (checkValue(Input, args) || !Object.keys(args.questions).length) throw Error('Invalid questions');
  const questions = Object.entries(args.questions).map(([name, q]) => {
    if (!validName(name)) throw Error('Missing question name');
    const instructions = q.instructions;
    if (q.type === 'choice') {
      const choices = Object.entries(q.criteria).map(([value, description]) => description ? { value, description } : { value });
      if (choices.length < 2 || choices.some(c => !validName(c.value))) throw Error('Missing choices');
      return { name, type: 'choice', instructions, choices };
    }
    if (q.type === 'score') return { name, type: 'score', instructions, levels: q.criteria.map(label => ({ label })) };
    const meanings = [q.criteria.true && `True means: ${q.criteria.true}`, q.criteria.false && `False means: ${q.criteria.false}`];
    return { name, type: 'predicate', instructions: [instructions, meanings.filter(Boolean).join('\n')].filter(Boolean).join('\n\n') };
  });
  return JSON.stringify({ model: 'opencode-go/jev-1.16', input: JSON.stringify(args.state), questions });
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

// Return only requested, validated fields. A refusal or partial result fails the whole call.
export function answers({ questions }: Input, body: unknown): Static<typeof Answers> {
  if (!record(body) || !Array.isArray(body.answers) || body.answers.length !== Object.keys(questions).length) throw Error('Invalid response');
  const parsed = Object.fromEntries(body.answers.map(a => {
    if (!record(a) || typeof a.name !== 'string' || !Object.hasOwn(questions, a.name)) throw Error('Unknown answer');
    const q = questions[a.name];
    if (q.type === 'bool' && a.type === 'predicate') return [a.name, { type: 'bool', probability: a.probability }];
    if (q.type === 'score' && a.type === 'score' && typeof a.score === 'number' && a.score <= q.criteria.length - 1) {
      return [a.name, { type: 'score', score: a.score, confidence: a.confidence }];
    }
    if (q.type === 'choice' && a.type === 'choice' && typeof a.choice === 'string' && Object.hasOwn(q.criteria, a.choice) && Array.isArray(a.probabilities)) {
      const probabilities = Object.fromEntries(a.probabilities.map(p => {
        if (!record(p) || typeof p.value !== 'string' || !Object.hasOwn(q.criteria, p.value)) throw Error('Unknown choice');
        return [p.value, p.probability];
      }));
      const count = a.probabilities.length;
      if (Object.keys(probabilities).length !== count || count !== Object.keys(q.criteria).length) {
        throw Error('Invalid probabilities');
      }
      return [a.name, { type: 'choice', choice: a.choice, probabilities, confidence: a.confidence }];
    }
    throw Error('Invalid answer');
  }));
  if (Object.keys(parsed).length !== body.answers.length || checkValue(Answers, parsed)) throw Error('Invalid answers');
  return parsed;
}
