import { defineFacet } from '@earendil-works/pi-roam/v1';
import { Http } from '@earendil-works/pi-roam/v1/server';
import { answers, request } from './decisions.ts';

// The updater's loopback probe exercises the codec only, without credentials or inference.
export default defineFacet((_host, self) => {
  self.contribute(Http, { routes: {
    'GET /__manolo/health/manolo.decisions': { public: true, handler: async () => {
      const args = { state: {}, questions: { ok: { type: 'bool' as const, instructions: 'Test', criteria: { true: '', false: '' } } } };
      const [question] = JSON.parse(request(args)).questions;
      const result = answers(args, { answers: [{ ...question, probability: 1 }] });
      return { kind: 'json', value: { ok: result.ok.type === 'bool' && result.ok.probability === 1 } };
    } },
  } });
});
