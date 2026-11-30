// Installed only in the child HTTP server used by generation tests. No outbound requests.
let calls = 0;
globalThis.fetch = async (url, init) => {
  if (String(url) !== 'https://openrouter.ai/api/v1/chat/completions' || init.headers.Authorization !== 'Bearer fixture-only' || JSON.parse(init.body).model !== 'fixture-model') throw new Error('Wrong server configuration');
  const encoder = new TextEncoder();
  const frame = data => encoder.encode(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
  calls++;
  process.send?.({calls});
  return new Response(new ReadableStream({start(controller) {
    const text = content => controller.enqueue(frame({choices:[{delta:{content}}]}));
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
