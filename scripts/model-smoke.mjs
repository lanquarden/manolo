import { addAbortSignal } from 'node:stream';

const endpoint = 'http://model-proxy.ai.svc.cluster.local:8317/v1/chat/completions';
const model = 'opencode-go/deepseek-v4.1-flash';

async function boundedText(stream, limit) {
  const chunks = [];
  for await (const chunk of stream) {
    limit -= chunk.byteLength;
    if (limit < 0) throw Error('size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// The operator must provision a disposable, model-restricted key with a proxy-side
// budget. The client cannot verify the scope of an opaque token.
export async function smoke(argv, { stdin, transport }) {
  if (argv.length !== 3 || argv[0] !== '--live' || argv[1] !== '--scoped-nonproduction' ||
      argv[2] !== model || stdin.isTTY) return 'REFUSED';

  const signal = AbortSignal.timeout(15_000);
  let key;
  try {
    key = (await boundedText(addAbortSignal(signal, stdin), 4096)).replace(/\r?\n$/, '');
    if (!/^[A-Za-z0-9._~+/-]+=*$/.test(key)) return 'REFUSED';
  } catch {
    return 'REFUSED';
  }

  try {
    signal.throwIfAborted();
    const response = await transport(endpoint, {
      method: 'POST', redirect: 'error', signal,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model, stream: false, max_completion_tokens: 64,
        messages: [{ role: 'user', content: 'Reply with exactly OK.' }],
      }),
    });
    if (response.status !== 200 || response.redirected) {
      await response.body?.cancel();
      return 'FAIL';
    }
    const result = JSON.parse(await boundedText(response.body, 16 * 1024));
    const choice = result.choices?.[0];
    return result.model === model && Array.isArray(result.choices) && result.choices.length === 1 &&
      choice?.finish_reason === 'stop' && choice.message?.role === 'assistant' &&
      choice.message.content?.trim() === 'OK' && !choice.message.tool_calls && !choice.message.function_call
      ? 'PASS' : 'FAIL';
  } catch {
    // Never print transport errors, headers, body or credentials.
    return 'FAIL';
  }
}

if (import.meta.main) {
  const watchdog = setTimeout(() => { console.log('FAIL'); process.exit(1); }, 15_000);
  const status = await smoke(process.argv.slice(2), { stdin: process.stdin, transport: fetch });
  clearTimeout(watchdog);
  console.log(status);
  process.exitCode = status === 'PASS' ? 0 : status === 'REFUSED' ? 2 : 1;
}
