// Installed only in the child HTTP server used by generation tests. No outbound requests.
let calls = 0;
globalThis.fetch = async (url, init) => {
  const request = JSON.parse(init.body);
  if (String(url) !== 'https://openrouter.ai/api/v1/chat/completions' || init.headers.Authorization !== 'Bearer fixture-only' || request.model !== 'fixture-model') throw new Error('Wrong server configuration');
  const encoder = new TextEncoder();
  const frame = data => encoder.encode(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
  calls++;
  process.send?.({calls});
  return new Response(new ReadableStream({start(controller) {
    const text = content => controller.enqueue(frame({choices:[{delta:{content}}]}));
    const prompt = request.messages.at(-1)?.content;
    if (prompt === 'Report usage' || prompt === 'Report zeros') {
      const reports = prompt === 'Report usage' ? [
        {prompt_tokens:12, completion_tokens:1, prompt_tokens_details:{cached_tokens:4,cache_write_tokens:1}},
        {completion_tokens:3, total_tokens:19, cost:0.02},
      ] : [{prompt_tokens:0, completion_tokens:0}];
      for (const usage of reports) controller.enqueue(frame({choices:[], usage}));
      controller.enqueue(frame('[DONE]')); controller.close(); return;
    }
    if (prompt === 'Say hello' || prompt === 'Inspect request') {
      if (prompt === 'Say hello') { text('Hel'); text('lo!'); }
      else text(JSON.stringify({messages: request.messages, limit: request.max_completion_tokens}));
      controller.enqueue(frame('[DONE]')); controller.close(); return;
    }
    text('Hel');
    const control = action => {
      if (action === 'echo') { text('fixture-'); text('only'); controller.enqueue(frame('[DONE]')); }
      else if (action === 'finish') { text('lo!'); controller.enqueue(frame('[DONE]')); }
      else controller.enqueue(frame({error:{message:'private upstream details'}}));
      controller.close();
    };
    process.once('message',control);
    init.signal.addEventListener('abort', () => {
      process.removeListener('message',control);
      controller.error(new Error('aborted')); process.send?.({aborted:true});
    },{once:true});
  }}));
};
