// Single disposable fork per synthetic session. Never reconstruct missing proof.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
export function evidence(path, target, ownerId) {
  const read = () => JSON.parse(readFileSync(path,'utf8'));
  const claims = new Set();
  return {
    claim(session, first, person, request, generation) {
      const file = path + '.pending';
      if (target !== session || !existsSync(file)) return false;
      const approved = JSON.parse(readFileSync(file, 'utf8'));
      if (!person || person !== ownerId || !request?.startsWith(`sessions:${ownerId}:`) || approved.session !== target || approved.owner !== person ||
          approved.generation !== generation || approved.conversation !== 1 || approved.request !== request ||
          approved.kind !== 'synthetic-new-task' || read().completed.includes(first)) return false;
      const consumed = path + '.consumed-' + createHash('sha256').update(request).digest('hex');
      try { writeFileSync(consumed, '', { flag:'wx', mode:0o400, flush:true }); }
      catch { return false; }
      renameSync(file, path + '.claimed');
      claims.add(first);
      return true;
    },
    end(session, conversationId, first, rejected) {
      if (target !== session || conversationId !== 1) return;
      const state = read();
      if (state.session !== session || !Number.isSafeInteger(first)) throw Error('Lead history unavailable');
      if (!state.completed.includes(first)) state.completed.push(first);
      if (claims.delete(first) && rejected && !state.refused.includes(first)) state.refused.push(first);
      state.sequence++;
      writeFileSync(path + '.new', JSON.stringify(state));
      renameSync(path + '.new', path);
    },
    recovery(session, conversationId, generation) {
      const scope = state => ({session: state.session, conversationId, revision: `${generation}:${state.sequence}`});
      const state = read();
      if (target !== session || state.session !== session || conversationId !== 1) throw Error('Lead unavailable');
      return { evidence: { ...scope(state), completed:state.completed, refused:state.refused, superseded:[], settled:[] },
        current: () => scope(read()) };
    },
  };
}
