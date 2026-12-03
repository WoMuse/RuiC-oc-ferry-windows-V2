import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMajor, isV2, runtimePackageFor, tarballPathFor, VERSION_RE } from '../src/version.js';
import { BackendV2, nativePermissionsV2, finderPermissionsV2, isolatedConfigV2, v2FreeModels, v2Cost } from '../src/backend-v2.js';
import { prepare } from '../src/protocol.js';

test('版本判断：V1 与 V2 的大版本正确识别', () => {
  assert.equal(parseMajor('1.19.6'), 1);
  assert.equal(parseMajor('2.4.3'), 2);
  assert.equal(parseMajor('v2.4.3'), null);
  assert.equal(isV2('2.4.3'), true);
  assert.equal(isV2('1.19.6'), false);
  assert.equal(VERSION_RE.test('2.4.3'), true);
  assert.equal(VERSION_RE.test('opencode v2.4.3'), false);
});

test('V2 运行时包名是 scoped，V1 是普通包', () => {
  const v2 = runtimePackageFor(2, 'win32', 'x64');
  assert.deepEqual(v2, { name: '@opencode/cli-windows-x64', binary: 'opencode.exe', major: 2, member: 'package/bin/opencode.exe' });
  const v1 = runtimePackageFor(1, 'win32', 'x64');
  assert.equal(v1.name, 'opencode-windows-x64');
  assert.equal(tarballPathFor(v2, '2.4.3'), '/@opencode/cli-windows-x64/-/cli-windows-x64-2.4.3.tgz');
  assert.equal(tarballPathFor(v1, '1.19.6'), '/opencode-windows-x64/-/opencode-windows-x64-1.19.6.tgz');
});

test('V2 权限规则是有序数组，本机动作 ask、其余 deny', () => {
  const rules = nativePermissionsV2();
  assert.ok(Array.isArray(rules));
  assert.ok(rules.every(r => r.resource === '*' && ['ask', 'deny'].includes(r.effect)));
  const shell = rules.find(r => r.action === 'shell');
  const edit = rules.find(r => r.action === 'edit');
  const websearch = rules.find(r => r.action === 'websearch');
  assert.equal(shell.effect, 'ask');
  assert.equal(edit.effect, 'ask');
  assert.equal(websearch.effect, 'deny');
  // V1 的 bash 已改名为 shell；这里两个都列以兼容不同 V2 小版本
  assert.equal(rules.find(r => r.action === 'bash').effect, 'ask');
  assert.equal(rules.find(r => r.action === 'subagent').effect, 'ask');
});

test('查找配置的权限只允许 glob/list/external_directory', () => {
  const rules = finderPermissionsV2();
  const allow = rules.filter(r => r.effect === 'allow').map(r => r.action);
  assert.deepEqual(allow, ['glob', 'list', 'external_directory']);
  assert.ok(rules.some(r => r.action === 'read' && r.effect === 'ask') === false);
});

test('V2 隔离配置用 agents/system/permissions 的新 schema', () => {
  const config = isolatedConfigV2({
    finderAgentPrompt: 'find',
    ocFerryPrompt: 'reason',
    chatPrompt: 'chat',
  });
  assert.ok(config.agents, 'V2 用复数 agents');
  assert.equal(config.agent, undefined, 'V2 不再有单数 agent');
  assert.ok(Array.isArray(config.permissions), 'V2 用有序 permissions 数组');
  assert.equal(config.permission, undefined, 'V2 不再有单数 permission');
  assert.equal(config.agents['oc-ferry'].system, 'reason');
  assert.equal(config.agents['oc-ferry'].prompt, undefined, 'V2 用 system 而非 prompt');
  assert.equal(config.agents['oc-ferry-finder'].disabled, false);
});

test('V2 免费模型判定：cost 为数组时全部 tier 为零才算免费', () => {
  const free = { cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] };
  const paid = { cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }, { input: 1, output: 0, cache: { read: 0, write: 0 } }] };
  assert.equal(v2Cost(free).input, 0);
  assert.equal(v2Cost(paid).input, 1);
});

test('V2 模型目录映射：字段改名后仍能筛出免费模型', () => {
  const models = [
    { modelID: 'free-chat', name: 'Free Chat', providerID: 'opencode', cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }], capabilities: { tools: true, input: ['text'], output: ['text'] }, variants: [], time: {}, status: 'active', enabled: true, limit: { context: 128000, output: 32000 } },
    { modelID: 'paid', name: 'Paid', providerID: 'opencode', cost: [{ input: 1, output: 1, cache: { read: 0, write: 0 } }], capabilities: { tools: true, input: ['text'], output: ['text'] }, variants: [], time: {}, status: 'active', enabled: true, limit: { context: 128000, output: 32000 } },
    { modelID: 'image-only', name: 'Image', providerID: 'opencode', cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }], capabilities: { tools: false, input: ['image'], output: ['image'] }, variants: [], time: {}, status: 'active', enabled: true, limit: { context: 128000, output: 32000 } },
  ];
  const result = v2FreeModels(models);
  assert.equal(result.length, 1);
  assert.equal(result[0].id, 'opencode/free-chat');
  assert.equal(result[0].toolcall, true);
  assert.equal(result[0].images, false);
  assert.equal(result[0].context, 128000);
});

test('V2 后端暴露 apiVersion=2，与 V1 接口形状一致', () => {
  const backend = new BackendV2('http://127.0.0.1:1', 'pw', undefined, () => {});
  assert.equal(backend.apiVersion, 2);
  assert.equal(typeof backend.request, 'function');
  assert.equal(typeof backend.models, 'function');
  assert.equal(typeof backend.complete, 'function');
  assert.equal(typeof backend.watchEvents, 'function');
  assert.equal(typeof backend.stopEvents, 'function');
  assert.ok(backend.headers().Authorization.startsWith('Basic '));
  assert.ok(backend.headers().Authorization.includes(Buffer.from('opencode:pw').toString('base64')));
});

test('V2 事件格式：SSE data 里的 JSON 字符串能解出权限请求', () => {
  const backend = new BackendV2('http://127.0.0.1:1', 'pw');
  const event = { event: 'permission.asked', data: JSON.stringify({ id: 'perm-1', sessionID: 's1', action: 'bash', resources: ['*'] }) };
  backend.handleEvent(event);
  assert.equal(backend.pendingApprovals.get('perm-1').action, 'bash');
  const replied = { event: 'permission.replied', data: JSON.stringify({ requestID: 'perm-1', sessionID: 's1' }) };
  backend.handleEvent(replied);
  assert.equal(backend.pendingApprovals.has('perm-1'), false);
});

test('V2 事件格式：工具调用事件带出被拦动作的名字与参数', () => {
  const backend = new BackendV2('http://127.0.0.1:1', 'pw');
  backend.handleEvent({ event: 'session.tool.called', data: JSON.stringify({ sessionID: 's1', id: 'call-1', input: { command: 'ls' }, executed: false }) });
  // V2 事件里工具名在 input 或 name 字段，这里验证参数被记住
  assert.ok(backend.toolParts.get('call-1'));
  assert.equal(backend.toolParts.get('call-1').input.command, 'ls');
});

test('V2 免费判定：cost 缺失或空数组不算免费', () => {
  const base = { modelID: 'x', capabilities: { input: ['text'], output: ['text'] } };
  assert.equal(v2Cost({ ...base }), null);
  assert.equal(v2Cost({ ...base, cost: [] }), null);
  assert.equal(v2FreeModels([{ ...base }, { ...base, modelID: 'y', cost: [] }]).length, 0);
  // enabled:false 也不该进列表
  assert.equal(v2FreeModels([{ ...base, cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }], enabled: false }]).length, 0);
});

test('V2 会话创建使用 Model.Ref（裸 id + providerID）', async () => {
  const backend = new BackendV2('http://127.0.0.1:1', 'pw');
  const seen = [];
  backend.request = async (route, method, body) => {
    seen.push({ route, body });
    if (route === '/api/session') return { data: { id: 's1' } };
    if (route.endsWith('/message')) return { data: [] };
    if (route.endsWith('/prompt')) return {};
    return {};
  };
  backend.watchEvents = () => {};
  backend.pendingPermissions = async () => [];
  const model = { id: 'opencode/big-pickle', modelID: 'big-pickle', providerID: 'opencode' };
  // 只检查第一跳请求；后续等待会超时，忽略。
  await backend.complete({ model, variant: 'high', text: '[]', tools: [], choice: 'none', system: '', chatOnly: true }, AbortSignal.timeout(50)).catch(() => {});
  const create = seen.find(s => s.route === '/api/session');
  assert.deepEqual(create.body.model, { id: 'big-pickle', providerID: 'opencode', variant: 'high' });
});

test('V2 模型目录异步加载：首次为空时会轮询重试', async () => {
  const backend = new BackendV2('http://127.0.0.1:1', 'pw');
  const free = { modelID: 'free-chat', cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }], capabilities: { input: ['text'], output: ['text'] } };
  let calls = 0;
  backend.request = async () => ({ data: ++calls >= 2 ? [free] : [] });
  const result = await backend.models();
  assert.equal(result.length, 1);
  assert.equal(result[0].id, 'opencode/free-chat');
  assert.equal(calls, 2);
});

test('V2：三轮拿不到信封时收下自然语言回答，探测仍严格', async () => {
  const answer = '我是 Hy4 flash free，擅长推理与图片理解。';
  const readTool = { type: 'function', function: { name: 'Read', description: 'read a file', parameters: { type: 'object' } } };
  const model = { id: 'opencode/hy4-flash-free', modelID: 'hy4-flash-free', providerID: 'opencode', images: false, reasoning: false, variants: {} };
  const request = prepare({ model: 'opencode/hy4-flash-free', messages: [{ role: 'user', content: '你是什么模型' }], tools: [readTool] }, [model]);

  const fake = (strict) => {
    const backend = new BackendV2('http://127.0.0.1:1', 'pw');
    backend.watchEvents = () => {};
    backend.translator = () => null;
    let prompts = 0;
    backend.request = async (route, method) => {
      if (route === '/api/session' && method === 'POST') return { data: { id: 's1' } };
      if (route.endsWith('/prompt') && method === 'POST') { prompts++; return { data: {} }; }
      if (route.endsWith('/permission')) return { data: [] };
      if (route.endsWith('/message') && method === 'GET') {
        const data = Array.from({ length: prompts }, () => ({ type: 'assistant', content: [{ type: 'text', text: answer }], tokens: { input: 1, output: 2 } }));
        return { data };
      }
      if (method === 'DELETE' || route.endsWith('/interrupt')) return {};
      throw new Error(`unexpected ${method} ${route}`);
    };
    return { backend, state: () => ({ prompts, strict }) };
  };

  const { backend, state } = fake(false);
  const result = await backend.complete(request, AbortSignal.timeout(10000), {});
  assert.equal(result.choices[0].message.content, answer);
  assert.equal(result.choices[0].message.tool_calls, undefined);
  assert.equal(state().prompts, 3);

  const probe = fake(true).backend;
  await assert.rejects(probe.complete(request, AbortSignal.timeout(10000), { probe: true }), /valid bridge response/);
});
