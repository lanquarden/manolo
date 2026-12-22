import { createServer } from 'node:http';
import assert from 'node:assert/strict';

// OpenAI-compatible streaming endpoint. Each step must consume the actual preceding result.
export async function serve(step, meter) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    requests.push(request);
    assert.equal(req.url, '/v1/chat/completions');
    const model = request.model;
    const usage = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 };
    await meter?.({ request: requests.length, model, usage });
    const { command, text } = await step(request, requests.length);
    const id = `call${requests.length}`;
    const tool_calls = [
      { index: 0, id, type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command }) } },
    ];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta, finish_reason = null) =>
      res.write(
        `data: ${JSON.stringify({ id, model, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), choices: [{ index: 0, delta, finish_reason }], ...(finish_reason ? { usage } : {}) })}\n\n`,
      );
    send({ role: 'assistant', ...(command ? { tool_calls } : { content: text }) });
    send({}, command ? 'tool_calls' : 'stop');
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(8888, '127.0.0.1', resolve));
  return { requests, close: () => server.close() };
}
