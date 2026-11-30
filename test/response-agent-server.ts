import {serveReference} from '../src/reference-server.js';

serveReference((workspace,agentId) => {
  if(workspace!=='red' || agentId!=='writer') throw new Error('Unexpected agent binding');
  return {systemPrompt:'Private policy',memoryContext:'Private notes'};
});
