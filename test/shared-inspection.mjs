// Offline model only. The harness owns the read-only fixture connection and
// supplies a synchronous, current inspection decision, never request claims.
const agents = new Set(['Family', 'Voice']);
const channels = new Set(['room', 'call']);
const positive = n => Number.isSafeInteger(n) && n > 0;
const exact = (object, keys) => object && Object.getPrototypeOf(object) === Object.prototype &&
  Reflect.ownKeys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key));

// Closed vocabulary: never echo a payload, identifier string, tool argument,
// result, author label or new record kind. Unknown evidence hides the detail.
const descriptions = new Map([
  ['message', 'Message received'], ['reply', 'Reply sent'],
  ['tool_call', 'Tool requested'], ['tool_result', 'Tool returned'],
  ['admission', 'Admission recorded'], ['task', 'Task event recorded'],
]);

export function syntheticInspection(db, prove = () => false) {
  const groups = db.prepare(`SELECT DISTINCT channel, conversation, session
    FROM fixture_events WHERE agent = ? ORDER BY channel, conversation, session`);
  const events = db.prepare(`SELECT kind FROM fixture_events
    WHERE agent = ? AND channel = ? AND conversation = ? AND session = ? ORDER BY sequence`);

  // Principal is a harness-owned identity object, never a request parameter.
  return function read(principal, request) {
    try {
      const { operation, agent } = request;
      if (!principal || typeof principal !== 'object' || !agents.has(agent)) return null;
      const list = operation === 'list';
      if (list ? !exact(request, ['operation', 'agent']) : operation !== 'detail' ||
          !exact(request, ['operation', 'agent', 'channel', 'conversation', 'session'])) return null;
      const allowed = () => {
        const decision = prove(principal, agent);
        if (decision === true) return true;
        // Never await an unsupported proof or expose its rejection reason.
        if (decision && typeof decision.then === 'function') void Promise.resolve(decision).catch(() => {});
        return false;
      };
      if (!allowed()) return null;
      let result;
      if (list) {
        result = [];
        for (const { channel, conversation, session } of groups.iterate(agent)) {
          if (!channels.has(channel) || !positive(conversation) || !positive(session)) return null;
          result.push({ channel, conversation, session });
        }
      } else {
        const { channel, conversation, session } = request;
        if (!channels.has(channel) || !positive(conversation) || !positive(session)) return null;
        result = [];
        for (const { kind } of events.iterate(agent, channel, conversation, session)) {
          const activity = descriptions.get(kind);
          if (!activity) return null;
          result.push(activity);
        }
        if (!result.length) return null;
      }
      return allowed() ? result : null;
    } catch {
      return null;
    }
  };
}
