// A single verified event, not a room database. All inputs except the bounded
// selector's output come from a server-resolved policy and native parent edge.
// A replay gets no fresh budget: only a newly claimed event enters this step.
export async function participation({ fresh, event, participants, decide }) {
  if (
    fresh !== true ||
    !event?.id ||
    !event.author ||
    !event.audience ||
    event.current !== true ||
    event.parent !== null ||
    event.kind !== 'message'
  )
    return [];
  if (
    !Array.isArray(participants) ||
    participants.length > 16 ||
    new Set(participants.map((p) => p.id)).size !== participants.length
  )
    return [];
  const actions = [];
  let considered = false;
  for (const p of participants) {
    if (!p.id || p.id === event.author || p.audience !== event.audience || p.read !== true || p.send !== true)
      continue;
    if (event.privateTo !== undefined && (event.privateTo !== p.id || event.group !== false)) continue;
    const mention = event.mention === p.id,
      reply = event.directReply === p.id;
    if (event.quiet && !mention) continue;
    let action = 'reply';
    switch (p.mode) {
      case 'always':
        break;
      case 'mention':
        if (!mention) continue;
        break;
      case 'direct-reply':
        if (!reply) continue;
        break;
      case 'decide': {
        if (considered || typeof decide !== 'function') continue;
        considered = true;
        // Never pass message, instructions, membership list, or evidence to a selector.
        try {
          action = await decide(Object.freeze({ mention, reply }));
        } catch {
          continue;
        }
        if (!['react', 'reply', 'request-help'].includes(action)) continue;
        break;
      }
      default:
        continue; // disabled, listen-only, or unknown
    }
    if (action === 'request-help' && p.requestHelp !== true) continue;
    // One responder per event. Selection is a proposal, never a work grant.
    actions.push({ participant: p.id, action });
    break;
  }
  return actions;
}
