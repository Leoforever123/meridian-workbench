// Preloaded only in the isolated dsh child. A network attempt or advertised tool fails the test.
import assert from 'node:assert/strict';
import { Socket } from 'node:net';

Socket.prototype.connect = () => assert.fail('Unexpected network access from dsh');
globalThis.fetch = async (url, options) => {
  const { pathname } = new URL(url);
  if (pathname.endsWith('/models')) {
    return Response.json({
      data: [{ id: 'deepseek-flash', api_capabilities: { anthropic_messages: {} } }],
    });
  }
  assert.ok(pathname.endsWith('/messages'));
  const request = JSON.parse(options.body);
  assert.deepEqual(request.tools ?? [], []);
  for (const message of request.messages) {
    if (Array.isArray(message.content)) {
      assert.ok(message.content.every((block) => block.type !== 'tool_addition'));
    }
  }

  const events = [
    {
      type: 'message_start',
      message: {
        id: 'offline', type: 'message', role: 'assistant', content: [], model: request.model,
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'No tools' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ];
  return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
};
