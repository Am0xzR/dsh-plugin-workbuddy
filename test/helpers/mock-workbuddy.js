import http from 'node:http';

/**
 * Local stand-in for the WorkBuddy OpenAPI + ACP gateway. No network or real
 * credentials are used. Each test creates one server and closes it at the end.
 */
export async function createMockWorkBuddy(options = {}) {
  const opts = {
    sendPermission: true,
    chunks: ['Hello ', 'world'],
    stopReason: 'end_turn',
    createStatuses: [],
    promptFirst401: false,
    dropOnFirstPrompt: false,
    neverRespondToPrompt: false,
    taskStatusAfterPrompt: null,
    overviewText: undefined,
    nextAccessToken: 'access-2',
    ...options,
  };
  const state = {
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    currentAcpToken: 'acp-1',
    taskId: 'task-1',
    taskStatus: 'working',
    needAcpRefresh: false,
    promptFirst401Pending: opts.promptFirst401,
    promptPosts: 0,
    promptCount: 0,
    cancelCount: 0,
    initializeCount: 0,
    sessionLoadCount: 0,
    refreshCount: 0,
    createPosts: 0,
    createRequests: [],
    permissionResponses: [],
    permissionWaiters: [],
    connections: new Map(),
    connectionSeq: 0,
    promptFirst401Sent: 0,
  };

  const sendSse = (connId, message) => {
    const res = state.connections.get(connId);
    if (!res || res.destroyed || res.writableEnded) return false;
    res.write(`data: ${JSON.stringify(message)}\n\n`);
    return true;
  };

  const readBody = (req) => new Promise((resolve, reject) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { text += chunk; });
    req.on('end', () => resolve(text));
    req.on('error', reject);
  });

  const json = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };

  const originOf = (req) => `http://${req.headers.host}`;

  const taskPayload = () => ({
    task_id: state.taskId,
    status: state.taskStatus,
    name: 'mock task',
    link: `${state.origin}/acp`,
    token: state.currentAcpToken,
    expire_at: Math.floor(Date.now() / 1000) + 3600,
  });

  const runPrompt = async (connId, rpcId) => {
    if (opts.neverRespondToPrompt) return;
    if (opts.dropOnFirstPrompt) {
      state.taskStatus = opts.taskStatusAfterPrompt ?? 'completed';
      for (const res of state.connections.values()) res.destroy();
      state.connections.clear();
      return;
    }
    if (opts.taskStatusAfterPrompt === 'failed' || opts.taskStatusAfterPrompt === 'archived' || opts.taskStatusAfterPrompt === 'deleted') {
      // Remote task ends without an ACP prompt response.
      state.taskStatus = opts.taskStatusAfterPrompt;
      return;
    }
    const chunks = [...opts.chunks];
    const first = chunks.shift();
    if (first && !sendSse(connId, {
      jsonrpc: '2.0', method: 'session/update',
      params: { sessionId: state.taskId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: first } } },
    })) return;
    if (opts.sendPermission) {
      sendSse(connId, {
        jsonrpc: '2.0', id: 'perm-1', method: 'session/request_permission',
        params: {
          sessionId: state.taskId,
          toolCall: { toolCallId: 'tool-1', title: 'Run a tool', kind: 'execute' },
          options: [
            { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-1', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
      await new Promise((resolve) => state.permissionWaiters.push(resolve));
    }
    for (const text of chunks) {
      if (!sendSse(connId, {
        jsonrpc: '2.0', method: 'session/update',
        params: { sessionId: state.taskId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
      })) return;
    }
    sendSse(connId, { jsonrpc: '2.0', id: rpcId, result: { stopReason: opts.stopReason, usage: { inputTokens: 1, outputTokens: 1 } } });
    state.taskStatus = opts.taskStatusAfterPrompt ?? 'completed';
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, originOf(req));
    const auth = req.headers.authorization ?? '';

    // ---- ACP channel ----
    if (url.pathname === '/acp' && req.method === 'GET') {
      if (auth !== `Bearer ${state.currentAcpToken}`) return json(res, 401, { code: 'invalid_token' });
      const connId = `conn-${++state.connectionSeq}`;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Acp-Connection-Id': connId,
      });
      res.flushHeaders();
      res.write(': connected\n\n');
      state.connections.set(connId, res);
      req.on('close', () => state.connections.delete(connId));
      return;
    }

    if (url.pathname === '/acp' && req.method === 'POST') {
      const connId = String(req.headers['acp-connection-id'] ?? '');
      if (auth !== `Bearer ${state.currentAcpToken}`) return json(res, 401, { code: 'invalid_token' });
      if (!state.connections.has(connId)) return json(res, 400, { code: 'bad_connection_id' });
      let message;
      try { message = JSON.parse(await readBody(req)); } catch { return json(res, 400, { code: 'bad_json' }); }

      if (message.method === 'initialize') {
        state.initializeCount += 1;
        json(res, 202, { accepted: true });
        sendSse(connId, { jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        return;
      }
      if (message.method === 'session/load') {
        state.sessionLoadCount += 1;
        json(res, 202, { accepted: true });
        sendSse(connId, { jsonrpc: '2.0', id: message.id, result: {} });
        return;
      }
      if (message.method === 'session/prompt') {
        state.promptPosts += 1;
        if (state.promptFirst401Pending) {
          state.promptFirst401Pending = false;
          state.promptFirst401Sent += 1;
          state.needAcpRefresh = true;
          return json(res, 401, { code: 'invalid_token' });
        }
        state.promptCount += 1;
        json(res, 202, { accepted: true });
        setImmediate(() => { void runPrompt(connId, message.id); });
        return;
      }
      if (message.method === 'session/cancel') {
        state.cancelCount += 1;
        return json(res, 202, { accepted: true });
      }
      if (!('method' in message) && 'id' in message) {
        state.permissionResponses.push(message);
        const waiter = state.permissionWaiters.shift();
        if (waiter) waiter();
        return json(res, 202, { accepted: true });
      }
      return json(res, 202, { accepted: true });
    }

    // ---- OpenAPI ----
    if (url.pathname === '/openapi/v2/token' && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req));
      const valid = form.get('grant_type') === 'refresh_token'
        && form.get('refresh_token') === state.refreshToken
        && form.get('client_id') === 'client-1'
        && form.get('client_secret') === 'client-secret-1';
      if (!valid) return json(res, 401, { error: 'invalid_grant' });
      state.refreshCount += 1;
      state.accessToken = opts.nextAccessToken;
      state.refreshToken = 'refresh-2';
      return json(res, 200, { access_token: state.accessToken, token_type: 'Bearer', expires_in: 3600, refresh_token: state.refreshToken });
    }

    if (url.pathname === '/openapi/v2/tasks' && req.method === 'POST') {
      state.createPosts += 1;
      let body = {};
      try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { code: 'bad_json' }); }
      state.createRequests.push(body);
      const forced = opts.createStatuses.shift();
      if (forced !== undefined && forced !== 201) return json(res, forced, { code: `forced_${forced}` });
      if (auth !== `Bearer ${state.accessToken}`) return json(res, 401, { code: 'invalid_token' });
      state.taskStatus = 'working';
      return json(res, 201, taskPayload());
    }

    if (url.pathname === `/openapi/v2/tasks/${state.taskId}` && req.method === 'GET') {
      if (auth !== `Bearer ${state.accessToken}`) return json(res, 401, { code: 'invalid_token' });
      if (state.needAcpRefresh) {
        state.needAcpRefresh = false;
        state.currentAcpToken = 'acp-2';
      }
      return json(res, 200, taskPayload());
    }

    if (url.pathname === '/api/session/artifacts' && req.method === 'GET') {
      if (auth !== `Bearer ${state.currentAcpToken}`) return json(res, 401, { code: 'invalid_token' });
      if (url.searchParams.get('type') !== 'overview') return json(res, 200, { code: 0, data: { artifacts: [] } });
      const artifacts = opts.overviewText === undefined ? [] : [{
        sessionId: state.taskId,
        event: 'created',
        artifact: { type: 'overview', uri: 'agent:///artifacts/overview.md', text: opts.overviewText, updatedAt: 1 },
      }];
      return json(res, 200, { code: 0, msg: 'success', data: { sessionId: state.taskId, artifacts } });
    }

    json(res, 404, { code: 'not_found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  state.origin = `http://127.0.0.1:${port}`;

  return {
    state,
    options: opts,
    apiBaseUrl: `${state.origin}/openapi/v2`,
    acpLink: `${state.origin}/acp`,
    async close() {
      for (const res of state.connections.values()) res.destroy();
      state.connections.clear();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 10, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
