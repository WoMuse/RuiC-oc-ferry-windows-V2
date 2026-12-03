import { request as httpRequest } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { BridgeError, decode, completion, plainTextAnswer } from './protocol.js';
import { buildHandoff, handoffInput, rejectFeedback, validateAction } from './handoff.js';
import { rawMaterial, repair, resendPrompt } from './repair.js';
import { isV2 } from './version.js';

// OpenCode V2 的 server API 是一套全新契约（路由加 /api/、prompt 取代 message、
// 权限作用域到 session、事件 payload 改名）。本模块把 V2 包装成与 Backend 相同的
// 对外接口（request / models / complete / watchEvents / stopEvents），让上层探测、
// 信封协议、审批围栏、翻译兜底全部原样复用。
//
// V2 关键点（对照 src/backend.js 的 V1 实现）：
//   - 鉴权：Basic auth 用户名固定 opencode；密码用 OPENCODE_PASSWORD 或 OPENCODE_SERVER_PASSWORD。
//   - 模型目录：GET /api/model -> { location, data: Model.Info[] }；cost 可能是数组（按 tier）。
//   - 会话创建：POST /api/session，同时带 agent/model/permissions（有序数组）。
//   - 发消息：POST /api/session/{id}/prompt（只带 text/files），assistant 响应不再同步返回。
//   - 取响应：GET /api/session/{id}/message（含 assistant 消息与 parts）。
//   - 权限：GET/POST /api/session/{id}/permission；回复 POST /permission/{reqID}/reply { decision }。
//   - 事件：GET /api/event，SSE 每行 data 是 { id?, event, data }，data 是 JSON 字符串。
//   - 就绪：GET /api/info 返回 { version, ... }。

// V2 权限规则：一维有序数组，逐条匹配，先匹配先生效。
// 把所有本机动作设为 ask，其余能力 deny，等价于 V1 的 nativePermissions。
export function nativePermissionsV2() {
  const ask = ['bash', 'shell', 'read', 'write', 'edit', 'patch', 'multiedit', 'glob', 'grep', 'external_directory', 'skill', 'list', 'task', 'subagent'];
  const deny = ['question', 'websearch', 'webfetch', 'codesearch', 'plan_enter', 'plan_exit', 'todowrite'];
  return [
    ...ask.map(action => ({ action, resource: '*', effect: 'ask' })),
    ...deny.map(action => ({ action, resource: '*', effect: 'deny' })),
  ];
}

export function finderPermissionsV2() {
  return [
    { action: 'glob', resource: '*', effect: 'allow' },
    { action: 'list', resource: '*', effect: 'allow' },
    { action: 'external_directory', resource: '*', effect: 'allow' },
    { action: 'question', resource: '*', effect: 'deny' },
    { action: 'task', resource: '*', effect: 'deny' },
    { action: 'subagent', resource: '*', effect: 'deny' },
    { action: 'websearch', resource: '*', effect: 'deny' },
    { action: 'webfetch', resource: '*', effect: 'deny' },
    { action: 'codesearch', resource: '*', effect: 'deny' },
    { action: 'plan_enter', resource: '*', effect: 'deny' },
    { action: 'plan_exit', resource: '*', effect: 'deny' },
    { action: 'todowrite', resource: '*', effect: 'deny' },
  ];
}

// V2 的 agent 定义：prompt -> system，permission -> permissions，disable -> disabled。
export function isolatedConfigV2({ finderAgentPrompt, ocFerryPrompt, chatPrompt }) {
  const wrap = (system, permissions, description) => ({
    mode: 'primary', description, system, disabled: false, permissions,
  });
  return {
    permissions: nativePermissionsV2(),
    autoupdate: false,
    share: 'disabled',
    agents: {
      'oc-ferry-finder': wrap(finderAgentPrompt, finderPermissionsV2(), 'Locate WorkBuddy configuration paths without reading their contents'),
      'oc-ferry-chat': wrap(chatPrompt, nativePermissionsV2(), 'Text-only external conversation'),
      'oc-ferry': wrap(ocFerryPrompt, nativePermissionsV2(), 'External client inference only'),
    },
  };
}

// V2 的 Model.Info.cost 可能是数组（每个 tier 一份）。免费判定沿用 V1 的"四列为 0"，
// 这里把数组合并成一份：所有 tier 都免费才算免费。
export function v2Cost(model) {
  // 只认「明确给出且非空的 cost 数组」：缺失或 [] 都无法证明免费，一律当非免费。
  // 以前把 undefined 包成 [undefined] 再求和，等于把「没标价」当成「全零」，会漏出付费模型。
  if (!Array.isArray(model.cost) || !model.cost.length) return null;
  const costs = model.cost;
  const sum = key => costs.reduce((acc, c) => acc + (Number(c?.[key]) || 0), 0);
  const cache = key => costs.reduce((acc, c) => acc + (Number(c?.cache?.[key]) || 0), 0);
  return { input: sum('input'), output: sum('output'), cache: { read: cache('read'), write: cache('write') } };
}

// V2 的 capabilities.tools 是 boolean；input/output 是数组（含 'text'/'image'）。
export function v2FreeModels(models) {
  return models.filter(m => {
    const c = v2Cost(m);
    return c && c.input === 0 && c.output === 0 && c.cache.read === 0 && c.cache.write === 0
      && Array.isArray(m.capabilities?.output) && m.capabilities.output.includes('text')
      && m.enabled !== false && !m.disabled && m.status !== 'deprecated';
  }).map(m => ({
    id: `${m.providerID || 'opencode'}/${m.modelID || m.id}`,
    // 会话创建要的是 Model.Ref：id 用裸 modelID，provider 单独给。
    // 传成 "opencode/xxx" 或字符串都会被 400 立即拒绝。
    modelID: m.modelID || m.id,
    providerID: m.providerID || 'opencode',
    name: m.name || m.modelID || m.id,
    context: m.limit?.context,
    input: m.limit?.input,
    output: m.limit?.output,
    images: Array.isArray(m.capabilities?.input) && m.capabilities.input.includes('image'),
    toolcall: m.capabilities?.tools === true,
    reasoning: v2Reasoning(m),
    variants: v2Variants(m),
  })).sort((a, b) => a.id.localeCompare(b.id));
}

function v2Reasoning(m) {
  if (Array.isArray(m.capabilities?.reasoning)) return true;
  if (typeof m.capabilities?.reasoning === 'boolean') return m.capabilities.reasoning;
  return (m.variants ?? []).some(v => v.settings?.reasoningEffort || v.body?.reasoning_effort);
}

function v2Variants(m) {
  const out = {};
  for (const v of m.variants ?? []) {
    const effort = v.settings?.reasoningEffort ?? v.body?.reasoning_effort;
    if (effort && !v.disabled) out[v.id] = { reasoningEffort: effort, disabled: false };
  }
  return out;
}

function shrinkPermission(value, limit = 400) {
  if (typeof value === 'string') return value.length > limit ? `${value.slice(0, limit)}…[${value.length} chars]` : value;
  if (Array.isArray(value)) return value.map(item => shrinkPermission(item, limit));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shrinkPermission(item, limit)]));
  return value;
}

function allowedTools(request) {
  return request.choice === 'none' ? [] : request.tools.filter(t => !request.forced || t.function.name === request.forced);
}

// 从 V2 消息列表里找出本会话最新的 assistant 消息，转成 V1 风格的 response 对象，
// 让 decode / 完成判定原样复用。
function assistantResponse(messages, sessionID) {
  const list = Array.isArray(messages?.data) ? messages.data : (Array.isArray(messages) ? messages : []);
  const assistant = [...list].reverse().find(m => m?.type === 'assistant');
  if (!assistant) return null;
  const parts = (assistant.content ?? []).map(part => {
    if (part.type === 'text' || part.type === 'reasoning') return { type: part.type, text: part.text };
    if (part.type === 'tool') return {
      type: 'tool', tool: part.name, callID: part.id,
      state: { status: part.state?.status, input: part.state?.input },
    };
    return part;
  });
  return {
    info: {
      role: 'assistant', sessionID,
      tokens: assistant.tokens,
      finish: assistant.finish,
      error: assistant.error,
      structured: assistant.structured ?? assistant.native?.structured,
    },
    parts,
  };
}

export class BackendV2 {
  constructor(base, password, timeout, log = () => {}) {
    Object.assign(this, { apiVersion: 2, base, password, timeout, log, active: new Map(), events: null,
      toolParts: new Map(), pendingApprovals: new Map(), usageBySession: new Map(), translator: null });
  }

  headers() {
    return { 'Content-Type': 'application/json', Authorization: `Basic ${Buffer.from(`opencode:${this.password}`).toString('base64')}` };
  }

  async request(route, method = 'GET', body, signal, timeout = this.timeout) {
    const requestSignal = timeout == null ? signal : AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]);
    return new Promise((resolve, reject) => {
      const req = httpRequest(this.base + route, { method, signal: requestSignal, headers: this.headers() }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          if (response.statusCode < 200 || response.statusCode >= 300)
            return reject(new BridgeError(`OpenCode HTTP ${response.statusCode}: ${text.slice(0, 600)}`, response.statusCode >= 500 ? 502 : response.statusCode, 'upstream_error'));
          if (!text) return resolve(undefined);
          try { resolve(JSON.parse(text)); }
          catch { reject(new BridgeError('OpenCode returned non-JSON response', 502, 'upstream_error')); }
        });
      });
      req.on('error', reject);
      req.setTimeout(0);
      req.end(body !== undefined ? JSON.stringify(body) : undefined);
    });
  }

  // ---------- 事件流 ----------
  watchEvents() {
    if (this.events) return;
    const controller = new AbortController();
    this.events = controller;
    (async () => {
      while (!controller.signal.aborted) {
        try { await this.streamEvents(controller.signal); }
        catch (e) { if (controller.signal.aborted) return; this.log(`Event stream error: ${e.message}`); }
        await delay(1000, undefined, { signal: controller.signal, ref: false }).catch(() => {});
      }
    })().catch(() => {});
  }

  stopEvents() {
    this.events?.abort();
    this.events = null;
  }

  streamEvents(signal) {
    return new Promise((resolve, reject) => {
      const req = httpRequest(this.base + '/api/event', { method: 'GET', signal, headers: { ...this.headers(), Accept: 'text/event-stream' } }, response => {
        if (response.statusCode !== 200) { response.resume(); return reject(new BridgeError(`Event stream HTTP ${response.statusCode}`, 502, 'event_stream_error')); }
        let buffer = '';
        response.on('data', chunk => {
          buffer += chunk.toString();
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            try {
              const wrapper = JSON.parse(line.slice(5).trim());
              this.handleEvent(wrapper);
            } catch {}
          }
        });
        response.on('error', reject);
        response.on('end', resolve);
      });
      req.on('error', reject);
      req.end();
    });
  }

  // V2 事件：SSE data 是 { id?, event, data }，data 为 JSON 字符串（或已解析对象）。
  handleEvent(wrapper) {
    const name = wrapper?.event ?? wrapper?.type;
    let data = wrapper?.data;
    if (typeof data === 'string') { try { data = JSON.parse(data); } catch { return; } }
    const sessionID = data?.sessionID;
    // V2 权限请求事件：permission.asked / permission.replied
    if (name === 'permission.asked' && data?.id) this.pendingApprovals.set(data.id, data);
    if (name === 'permission.replied') this.pendingApprovals.delete(data?.requestID ?? data?.id);
    // V2 工具调用事件带名字与参数；它比审批先到。
    if (name === 'session.tool.called' && data?.id) {
      this.toolParts.set(data.id, { tool: data.tool ?? data.name ?? data.input?.tool, input: data.input ?? {} });
      if (this.toolParts.size > 50) this.toolParts.delete(this.toolParts.keys().next().value);
    }
    if (name === 'session.usage.updated' && sessionID && this.usageBySession.has(sessionID)) this.usageBySession.set(sessionID, data.tokens);
    const meta = sessionID ? this.active.get(sessionID) : undefined;
    if (!meta || typeof meta.activity !== 'function') return;
    const progress = { sessionID, model: meta.model, type: name, at: Date.now() };
    if (name === 'session.retry.scheduled') { progress.status = 'retry'; Object.assign(progress, { attempt: data.attempt, message: data.error?.data?.message, next: data.at }); }
    if (name === 'session.execution.failed' || name === 'session.step.failed') progress.error = data.error?.data?.message || data.error?.name || '上游错误';
    if (name === 'session.text.delta' || name === 'session.step.first-token') { progress.content = true; progress.status = 'receiving'; }
    if (name === 'session.reasoning.delta' || name === 'session.reasoning.started') { progress.content = true; progress.status = 'reasoning'; }
    if (name === 'permission.asked') progress.status = 'permission';
    if (progress.status) meta.stage = progress.status;
    meta.activity(progress);
  }

  progress(meta, status, extra = {}) {
    meta.stage = status;
    meta.activity?.({ sessionID: meta.sessionID, model: meta.model, type: 'bridge.phase', status, ...extra });
  }

  // ---------- 模型目录 ----------
  // V2 的 provider/模型目录是服务起来后异步拉取的：刚就绪时 /api/model 可能还是空的，
  // 十几秒后才填满（实测 6s 为空、15s 有 45 个）。不能把「还没加载完」误判成
  // 「没有免费模型」，否则启动第一轮读取必然失败。这里做有界轮询，等到目录非空
  // 或超时再下结论；超时仍抛原错误，保留已有列表。
  async models() {
    const deadline = Date.now() + 20000;
    let last = [];
    for (;;) {
      last = v2FreeModels((await this.request('/api/model')).data ?? []);
      if (last.length) return last;
      if (Date.now() >= deadline) break;
      await new Promise(r => setTimeout(r, 1500));
    }
    throw new Error('No free text models found; existing list preserved');
  }

  // ---------- 审批 ----------
  async reject(permission, message, signal) {
    const result = await this.request(`/api/session/${encodeURIComponent(permission.sessionID)}/permission/${encodeURIComponent(permission.id)}/reply`,
      'POST', { decision: 'reject', message }, signal, 5000);
    this.pendingApprovals.delete(permission.id);
    return result;
  }

  async blockedAction(callID, sessionID, signal) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const part = this.toolParts.get(callID);
      if (part?.tool) return part;
      await delay(120, undefined, { signal, ref: false }).catch(() => {});
    }
    // 事件流不保证带全工具 part（V2 的 session.tool.called 未必给这个 callID）。
    // 审批的 source.id 与消息里 tool part 的 id 是同一个，直接读会话消息补齐，
    // 否则拿不到工具名就建不出 handoff，模型的本机动作只能被无差别拒绝。
    if (sessionID) {
      try {
        const messages = await this.request(`/api/session/${encodeURIComponent(sessionID)}/message`, 'GET', undefined, signal, 5000);
        const list = Array.isArray(messages?.data) ? messages.data : [];
        for (const message of list) {
          const part = (message?.content ?? []).find(p => p?.type === 'tool' && p?.id === callID);
          if (part) return { tool: part.name, input: part.state?.input ?? {} };
        }
      } catch { /* 读不到就返回失败，交给上层按无工具名处理 */ }
    }
    return { failure: 'no event carried this call ID' };
  }

  async pendingPermissions(sessionID, signal) {
    const cached = () => [...this.pendingApprovals.values()].filter(p => p.sessionID === sessionID);
    let pending;
    try { pending = await this.request(`/api/session/${encodeURIComponent(sessionID)}/permission`, 'GET', undefined, signal, 5000); }
    catch (error) {
      if (!signal?.aborted) this.log(`Permission monitor query failed: ${error.code || error.name}${error.status ? ` (HTTP ${error.status})` : ''}: ${error.message}`);
      return cached();
    }
    const list = Array.isArray(pending?.data) ? pending.data : (Array.isArray(pending) ? pending : null);
    if (!list) { this.log('Permission monitor query failed: non-array response'); return cached(); }
    return list.filter(p => p.sessionID === sessionID);
  }

  async handoffUsage(sessionID, signal) {
    try {
      const messages = await this.request(`/api/session/${encodeURIComponent(sessionID)}/message`, 'GET', undefined, signal, 5000);
      const list = Array.isArray(messages?.data) ? messages.data : [];
      const assistant = [...list].reverse().find(m => m?.type === 'assistant');
      if (assistant?.tokens) return assistant.tokens;
    } catch (error) {
      if (!signal?.aborted) this.log(`Usage lookup failed: ${error.code || error.name}`);
    }
    return this.usageBySession.get(sessionID);
  }

  async handlePermission(p, request, signal, rejected, meta) {
    const callID = p.source?.id ?? p.tool?.callID;
    if (callID && rejected.has(callID)) return null;
    if (callID) rejected.add(callID);
    meta.nativeAttempts += 1;
    if (meta.permissions.length < 5) meta.permissions.push(shrinkPermission(p));
    const action = callID ? await this.blockedAction(callID, p.sessionID, signal) : null;
    const native = action?.tool ?? (p.metadata?.command ? 'bash' : null);
    const handoff = native ? buildHandoff({ native, input: handoffInput(action, p), tools: allowedTools(request) }) : null;
    if (!handoff) {
      meta.handoffCheck = { native: native ?? null, offeredTools: request.tools.length, detail: action?.failure ?? 'arguments incomplete for the external schema' };
      if (native) meta.handoffMiss = { native, input: handoffInput(action, p), offeredTools: request.tools.length };
    }
    if (handoff) {
      this.progress(meta, 'handoff');
      // 并发的审批监视器和主等待是赛跑关系：主路径可能先拿到 assistant 消息，
      // 这时 handoff 只存在于这里。记到 meta 上，主路径据此收尾，而不是误判成违规执行。
      meta.handoff = handoff.name;
      meta.handoffArguments = handoff.arguments;
      await this.reject(p, 'This native action is executed by the external client instead.', signal).catch(() => {});
      return { handoff };
    }
    const reason = !callID ? 'the approval request carries no call ID, so it cannot be matched to the external tool list'
      : action ? 'its arguments cannot be mapped onto an external tool schema supplied in this request'
        : 'the call could not be read back from the session';
    const label = native || (p.metadata?.filepath ? `a file operation on ${p.metadata.filepath}` : p.action || 'native tool');
    await this.reject(p, rejectFeedback(label, reason), signal).catch(() => {});
    return null;
  }

  // ---------- 翻译兜底（复用 V1 实现） ----------
  translate(request, shape, material, meta, blocked, signal) {
    const deadline = AbortSignal.timeout(20000);
    return repair({
      complete: inner => this.complete(inner, signal ? AbortSignal.any([deadline, signal]) : deadline, {
        model: inner.model.id,
        ...(meta.activity ? { activity: progress => {
          if (progress.type !== 'request.done') meta.activity({ sessionID: meta.sessionID, model: meta.model,
            type: 'bridge.repair', status: 'repair', repairModel: inner.model.id, ...(progress.content ? { content: true } : {}) });
        } } : {}),
      }),
      translator: (...args) => {
        const model = this.translator?.(...args);
        this.progress(meta, 'repair', { repairModel: model || null });
        return model;
      }, request: { ...request, tools: allowedTools(request) }, shape, material, blocked, meta, log: this.log,
      validate: shape === 'action'
        ? candidate => {
          const action = validateAction(candidate, allowedTools(request));
          decode(JSON.stringify({ content: '', calls: [action] }), request);
          return action;
        }
        : candidate => decode(JSON.stringify(candidate), request),
    });
  }

  // ---------- 完整推理 ----------
  async complete(request, signal, meta = {}) {
    meta.steps = 0; meta.nativeAttempts = 0; meta.permissions = [];
    // 会话创建时即带上 agent / model / permissions，替代 V1 在 message 里传的 permission 表。
    // model 必须是 Model.Ref（{ id, providerID }）：V2 对字符串/带前缀 id 直接 400。
    const session = await this.request('/api/session', 'POST', {
      title: 'OC Ferry',
      agent: request.chatOnly ? 'oc-ferry-chat' : 'oc-ferry',
      model: {
        id: request.model.modelID ?? request.model.id,
        providerID: request.model.providerID ?? 'opencode',
        ...(request.variant ? { variant: request.variant } : {}),
      },
      permissions: nativePermissionsV2(),
    }, signal);
    const sessionID = session?.data?.id ?? session?.id;
    const route = `/api/session/${encodeURIComponent(sessionID)}`;
    meta.sessionID = sessionID;
    this.usageBySession.set(sessionID, undefined);
    if (typeof meta.activity === 'function') this.active.set(sessionID, meta);
    this.watchEvents();
    this.progress(meta, 'waiting');
    const guard = new AbortController();
    const rejected = new Set();
    const guardSignal = AbortSignal.any([guard.signal, ...(signal ? [signal] : [])]);

    // 审批监视器：与推理并行，只拒绝或转交；查询失败绝不等于批准。
    const watch = (async () => {
      while (!guardSignal.aborted) {
        const pending = await this.pendingPermissions(sessionID, guardSignal);
        for (const p of pending ?? []) {
          if (request.chatOnly && p.action) throw new BridgeError('Chat-only model attempted native tool use; execution blocked', 502, 'native_tool_activity');
          const result = await this.handlePermission(p, request, guardSignal, rejected, meta);
          if (result?.handoff) return result;
        }
        await delay(250, undefined, { signal: guardSignal });
      }
    })();

    // 等待本轮的 assistant 消息落地：以已见的 assistant 数量为准。
    // V2 的失败不会伪装成 assistant：它落一条 idle(outcome=failed)，必须显式识别，
    // 否则这里会一直等到 300 秒超时，把「模型不可用」误报成「超时」。
    const waitForAssistant = async (baseline, waitSignal, since = 0) => {
      const deadline = Date.now() + 300000; // V2 执行较长，外层 signal 才是真正的取消源
      while (Date.now() < deadline) {
        if (waitSignal?.aborted) throw waitSignal.reason ?? new Error('aborted');
        const messages = await this.request(`${route}/message`, 'GET', undefined, waitSignal, 5000);
        const list = Array.isArray(messages?.data) ? messages.data : [];
        const failure = list.find(m => m?.type === 'idle' && m?.outcome === 'failed'
          && (m?.time?.created ?? 0) >= since);
        if (failure) {
          const error = failure.error ?? {};
          throw new BridgeError(error.message || error.name || 'OpenCode reported a failed run', error.statusCode || 502, 'model_error');
        }
        const assistants = list.filter(m => m?.type === 'assistant');
        if (assistants.length > baseline) return { response: assistantResponse(messages, sessionID), messages };
        await delay(300, undefined, { signal: waitSignal });
      }
      throw new BridgeError('Timed out waiting for OpenCode assistant message', 504, 'timeout');
    };

    let successful = false;
    try {
      const baseline = (await this.request(`${route}/message`, 'GET', undefined, signal, 5000)).data?.filter(m => m?.type === 'assistant').length ?? 0;
      const tools = allowedTools(request);
      const callsSchema = { type: 'array', ...(request.parallel ? {} : { maxItems: 1 }),
        ...(request.choice === 'required' || request.forced ? { minItems: 1 } : {}),
        ...(tools.length ? { items: { anyOf: tools.map(({ function: tool }) => ({
          type: 'object', properties: { name: { type: 'string', const: tool.name }, arguments: tool.parameters || { type: 'object' } },
          required: ['name', 'arguments'], additionalProperties: false,
        })) } } : { maxItems: 0, items: { type: 'object' } }) };
      const envelopeSchema = { type: 'object', properties: { content: { type: 'string' }, calls: callsSchema },
        required: ['content', 'calls'], additionalProperties: false };

      // V2 把 system / format / model 从 prompt 接口移走了：用 agent 的 system 承载约束，
      // 把信封 schema 与本次工具表写进 prompt 文本（模型被要求只回一个 JSON 信封）。
      const promptText = JSON.stringify({
        system: request.system,
        envelopeSchema,
        availableTools: request.choice === 'none' ? [] : tools.map(t => t.function),
        messages: JSON.parse(request.text),
      });

      let actionRetried = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        meta.steps += 1;
        this.progress(meta, attempt ? 'correcting' : 'waiting');
        this.usageBySession.set(sessionID, undefined);
        // 每轮都发一条 prompt：首轮是原始材料，后续轮是纠正/诊断说明。
        // 记下发送时刻：本轮新增的 idle(failed) 只认这个时间点之后的，避免把上一轮的失败当成本轮。
        const sentAt = Date.now() - 1000;
        await this.request(`${route}/prompt`, 'POST', { text: meta.promptText ?? promptText }, signal);
        const raced = await Promise.race([watch, waitForAssistant(baseline + attempt, guardSignal, sentAt)]);
        this.progress(meta, 'checking');
        let handoff = raced?.handoff ?? null;
        if (!handoff) {
          const late = await this.pendingPermissions(sessionID, guardSignal);
          for (const p of late ?? []) {
            if (request.chatOnly && p.action) throw new BridgeError('Chat-only model attempted native tool use; execution blocked', 502, 'native_tool_activity');
            const result = await this.handlePermission(p, request, guardSignal, rejected, meta);
            if (result?.handoff) { handoff = result.handoff; break; }
          }
        }
        // V2 的审批是异步的：assistant 消息常常先带着 running 的工具 part 落地，
        // permission 请求稍后才到。不能把"还没轮到审批"当成"已经违规执行"。
        // 给 running 的原生工具 part 一个有界窗口，等审批到达后走 handoff 转交。
        if (!handoff && raced?.response?.parts?.some(p => p.type === 'tool'
          && !['StructuredOutput', 'invalid'].includes(p.tool) && p.state?.status === 'running')) {
          const until = Date.now() + 3000;
          while (!handoff && Date.now() < until) {
            const waiting = await this.pendingPermissions(sessionID, guardSignal);
            for (const p of waiting ?? []) {
              if (request.chatOnly && p.action) throw new BridgeError('Chat-only model attempted native tool use; execution blocked', 502, 'native_tool_activity');
              const result = await this.handlePermission(p, request, guardSignal, rejected, meta);
              if (result?.handoff) { handoff = result.handoff; break; }
            }
            if (!handoff) await delay(250, undefined, { signal: guardSignal });
          }
        }
        // 主等待先赢、审批监视后完成的情况：handoff 已在 meta 上，直接按转交收尾。
        // 放在工具 part 检查之前，避免把「已经转交给外部」误报成「模型在本机执行」。
        if (!handoff && meta.handoffArguments) handoff = { name: meta.handoff, arguments: meta.handoffArguments };
        if (handoff) {
          await this.request(`${route}/interrupt`, 'POST', undefined, undefined, 5000).catch(() => {});
          meta.calls = 1;
          meta.handoff = handoff.name;
          successful = true;
          return completion(request.model.id, { role: 'assistant', content: null,
            tool_calls: [{ id: `call_${randomUUID().replaceAll('-', '')}`, type: 'function',
              function: { name: handoff.name, arguments: JSON.stringify(handoff.arguments) } }] }, await this.handoffUsage(sessionID, signal));
        }

        const response = raced?.response ?? assistantResponse(await this.request(`${route}/message`, 'GET', undefined, signal, 5000), sessionID);
        if (!response) throw new BridgeError('OpenCode returned no assistant message', 502, 'invalid_model_output');
        if (response.info?.error && (request.chatOnly || response.info.error.name !== 'StructuredOutputError')) {
          const error = response.info.error;
          throw new BridgeError(error.data?.message || error.message || error.name || 'Model request failed', error.data?.statusCode || 502, 'model_error');
        }
        if (response.parts?.some(p => p.type === 'tool' && (request.chatOnly || !['StructuredOutput', 'invalid'].includes(p.tool)) && !(rejected.has(p.callID) && p.state?.status === 'error'))) {
          throw new BridgeError('Unexpected native tool activity; response rejected', 502, 'native_tool_activity');
        }
        const structuredPart = (response.parts || []).find(p => p.type === 'tool' && p.tool === 'StructuredOutput' && p.state?.status === 'completed' && p.state?.input);
        const envelope = response.info?.structured ?? structuredPart?.state?.input;
        const text = envelope !== undefined ? JSON.stringify(envelope) : (response.parts || []).filter(p => p.type === 'text').map(p => p.text).join('');
        let message;
        try {
          if (response.info?.finish === 'length') throw new BridgeError('Model output was truncated', 502, 'output_truncated');
          if (!text.trim()) {
            const unparsed = (response.parts || []).find(p => p.type === 'tool' && p.tool === 'invalid');
            if (request.chatOnly) throw new BridgeError('Model returned no text', 502, 'empty_response');
            throw new BridgeError(unparsed
              ? `模型交的调用参数不是合法 JSON：${unparsed.state?.input?.error ?? 'no detail from the runtime'}`
              : '模型没有返回信封：structured、已完成的 StructuredOutput 调用、文本 part 三者都为空', 502, 'invalid_model_output');
          }
          message = request.chatOnly ? { role: 'assistant', content: text } : decode(text, request);
        } catch (error) {
          if (request.chatOnly || signal?.aborted || !['invalid_model_output', 'invalid_tool_call', 'output_truncated'].includes(error.code)) throw error;
          const cut = error.code === 'output_truncated';
          if (!attempt) {
            meta.promptText = cut
              ? 'Your previous response was cut off by the output limit. Send it again in a much more compact form: content holds the conclusion, calls hold only the essential arguments.'
              : 'Your previous response failed the adapter JSON format check. Return exactly {"content":"...","calls":[{"name":"an allowed external tool name","arguments":{}}]}. Do not invoke native tools or claim actions have completed.';
            continue;
          }
          if (attempt === 1) {
            if (!meta.probe) {
              const translated = await this.translate(request, 'envelope', rawMaterial(response, request, error), meta, null, signal);
              if (translated) { meta.calls = translated.tool_calls?.length ?? 0; successful = true; return completion(request.model.id, translated, response.info?.tokens); }
              meta.promptText = resendPrompt({ error, repair: meta.repaired?.envelope });
              continue;
            }
          }
          // 三轮都拿不到信封时，模型往往已经在用自然语言正常回答。
          // tool_choice 没有强制工具，不调用工具本身就是合法结果，按纯文本收下；
          // 探测必须严格（它要证明模型能按协议交调用），截断文本也不能当完整回答。
          const plain = meta.probe || error.code === 'output_truncated' ? null : plainTextAnswer(text, request);
          if (plain) {
            meta.calls = 0;
            successful = true;
            return completion(request.model.id, plain, response.info?.tokens);
          }
          throw error;
        }
        if (!message.tool_calls?.length && meta.handoffMiss && !meta.probe && !actionRetried) {
          const rescued = await this.translate(request, 'action', rawMaterial(response, request), meta, meta.handoffMiss, signal);
          if (rescued) {
            await this.request(`${route}/interrupt`, 'POST', undefined, undefined, 5000).catch(() => {});
            meta.calls = 1;
            meta.handoff = rescued.name;
            successful = true;
            return completion(request.model.id, { role: 'assistant', content: null,
              tool_calls: [{ id: `call_${randomUUID().replaceAll('-', '')}`, type: 'function',
                function: { name: rescued.name, arguments: JSON.stringify(rescued.arguments) } }] }, response.info?.tokens ?? await this.handoffUsage(sessionID, signal));
          }
          if (attempt < 2 && !signal?.aborted) {
            actionRetried = true;
            meta.promptText = resendPrompt({ repair: meta.repaired?.action, blocked: meta.handoffMiss });
            continue;
          }
        }
        meta.calls = message.tool_calls?.length ?? 0;
        successful = true;
        return completion(request.model.id, message, response.info?.tokens);
      }
    } finally {
      guard.abort();
      await watch.catch(() => {});
      this.usageBySession.delete(sessionID);
      if (!this.usageBySession.size) this.stopEvents();
      for (const [id, permission] of this.pendingApprovals)
        if (permission.sessionID === sessionID) this.pendingApprovals.delete(id);
      if (typeof meta.activity === 'function') {
        meta.activity({ sessionID, model: meta.model, type: 'request.done' });
        this.active.delete(sessionID);
      }
      if (!successful) await this.request(`${route}/interrupt`, 'POST', undefined, undefined, 5000).catch(() => {});
      await this.request(route, 'DELETE', undefined, undefined, 5000).catch(e => console.error('Session cleanup failed:', e.code || e.name));
    }
  }
}

// 版本探测：V2 的 /api/info 返回 version；旧服务没有该路由时回落到 V1。
export async function detectMajor(base, password, timeout = 3000) {
  const auth = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  try {
    const info = await new Promise((resolve, reject) => {
      const req = httpRequest(`${base}/api/info`, { headers: { Authorization: auth }, signal: AbortSignal.timeout(timeout) }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new BridgeError(`HTTP ${res.statusCode}`, res.statusCode));
          try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch (e) { reject(e); }
        });
      });
      req.on('error', reject);
      req.end();
    });
    return isV2(info.version) ? 2 : 1;
  } catch {
    return 1;
  }
}
