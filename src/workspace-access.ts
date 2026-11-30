import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

export interface WorkspaceConfig {responsesAgentId?: string; repository?: string; image?: string; permissions?: string[]}
interface Client {tokenSha256: string; workspaces: string[]}
interface Config {workspaces: Record<string,WorkspaceConfig>; clients: Client[]}

export function workspaceDirectory(root:string, name:string) { return join(root,'workspaces',`ws-${name}`); }

export function loadAccess(path:string | undefined) {
  if (!path) throw new Error('TAKUTO_ACCESS_FILE is required');
  try {
    const config:Config = JSON.parse(readFileSync(path,'utf8'));
    if (!config.workspaces || typeof config.workspaces !== 'object' || Array.isArray(config.workspaces) || !Array.isArray(config.clients)) throw new Error();
    const workspaces = new Map(Object.entries(config.workspaces));
    for (const [name, ws] of workspaces) {
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name) || !ws || typeof ws !== 'object' || Array.isArray(ws)) throw new Error();
      if (ws.responsesAgentId !== undefined && (typeof ws.responsesAgentId !== 'string' || !ws.responsesAgentId.trim())) throw new Error();
      if (ws.repository !== undefined && (typeof ws.repository !== 'string' || !ws.repository)) throw new Error();
      if (ws.image !== undefined && (typeof ws.image !== 'string' || !/^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/.test(ws.image))) throw new Error();
      if (ws.permissions !== undefined && (!Array.isArray(ws.permissions) || !ws.permissions.every(p=>typeof p==='string'))) throw new Error();
    }
    const clients = new Map<string,Set<string>>();
    for (const client of config.clients) {
      if (!/^[a-f0-9]{64}$/.test(client.tokenSha256) || clients.has(client.tokenSha256) || !Array.isArray(client.workspaces) || !client.workspaces.every(name=>workspaces.has(name))) throw new Error();
      clients.set(client.tokenSha256,new Set(client.workspaces));
    }
    return {workspaces, authenticate(header:string | null) {
      const token = /^Bearer ([A-Za-z0-9._~+\/-]+=*)$/i.exec(header ?? '')?.[1];
      return token ? clients.get(createHash('sha256').update(token).digest('hex')) : undefined;
    }};
  } catch { throw new Error('Invalid or unreadable TAKUTO_ACCESS_FILE'); }
}
