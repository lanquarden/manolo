// Imported only by the disposable browser test. No prompt, model or worker process.
import { BACKGROUND_CONTEXT as context, Workspace, withTicks } from '@earendil-works/pi-roam/v1';
import { owner } from '@earendil-works/pi-roam/v1/testing';
import { Feedback } from './plugin/requests.ts';

export async function ask(server, session) {
  const principal = await owner(server, context);
  const { thing } = await server.host.root(
    async (ctx) => {
      const place = await ctx.get(Workspace, { workspace: session });
      return withTicks(place, 'make').makeThing({ kind: Feedback.name, name: 'Feedback', input: {} }, ctx);
    },
    context,
    { principal },
  );
  const asAgent = (fn) =>
    server.host.root(
      async (ctx) => {
        const ref = await ctx.get(Feedback.contract, { workspace: session, thing });
        return fn(withTicks(ref, 'askFeedback'), ctx);
      },
      context,
      { principal: { kind: 'worker', session } },
    );
  const ticket = await asAgent((access, ctx) =>
    access.ask(
      {
        question: 'Which draft should we discuss?',
        choices: ['Short', 'Detailed'],
      },
      ctx,
    ),
  );
  return () => asAgent((access, ctx) => access.readDecision(ticket, ctx));
}
