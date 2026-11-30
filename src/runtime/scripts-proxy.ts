// Основной цикл ACP-прокси между BB и agy acp.

export const PROXY_MJS = `// ACP-прокси между клиентом (bb) и агентом (agy acp).
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { busyReasons, rootOf, stepCount } from './activity.mjs';
import {
  extractSystemInstructions,
  repointBridgeMcpServers,
  withSystemPrompt,
} from './fork.mjs';
import { listen } from './permission.mjs';
import {
  decidePermissionRequest,
  extractBbBridgeToolNames,
  pickAllowOptionId,
  readLivePermissionMode,
} from './policy.mjs';
import { normalizePrompt } from './prompt-images.mjs';

const AUTH_401_RE = /^\\s*⚠\\s*UNAUTHENTICATED\\s*\\(code\\s+401\\):/;
const AGENT_ERROR_RE = /^\\s*⚠\\s*[A-Z_]+\\s*\\(code\\s+\\d+\\):/;
const EXECUTOR_BUSY_RE = /executor has not processed the previous input yet/i;
const ACP_SESSION_BUSY_CODE = -32003;
const CONTINUE_PROMPT = [
  {
    type: 'text',
    text: 'Continue the interrupted turn from where you left off without repeating text already sent.',
  },
];

function isCompactPrompt(prompt) {
  return (
    Array.isArray(prompt) &&
    prompt.length === 1 &&
    prompt[0]?.type === 'text' &&
    String(prompt[0].text ?? '').trim() === '/compact'
  );
}

function isExecutorBusyError(err) {
  if (!err || typeof err !== 'object') return false;
  if (typeof err.message === 'string' && EXECUTOR_BUSY_RE.test(err.message)) return true;
  if (typeof err.data === 'string' && EXECUTOR_BUSY_RE.test(err.data)) return true;
  if (err.data && typeof err.data === 'object') {
    try {
      return EXECUTOR_BUSY_RE.test(JSON.stringify(err.data));
    } catch {}
  }
  return false;
}

function advertiseFork(msg) {
  const result = msg.result ?? {};
  const capabilities = result.agentCapabilities ?? {};
  if (capabilities.sessionCapabilities?.fork !== undefined) return msg;
  const sessionCapabilities = { ...(capabilities.sessionCapabilities ?? {}), fork: {} };
  return {
    ...msg,
    result: {
      ...result,
      agentCapabilities: { ...capabilities, sessionCapabilities },
    },
  };
}

export function startProxy(opts) {
  const {
    command, args, brainDir, logFile, pollMs = 2000, quietMs = 5000,
    idleHoldMs = 15 * 60_000, stepIdleHoldMs = 60_000, maxHoldMs = 4 * 60 * 60_000, settleMs = 1000,
    defaultMode = 'auto', initialPermissionMode = 'auto', liveModesDir = '', bbThreadId = '',
    maxAuthRetries = 2, authRetryMs = 2000, sockDir, extraEnv = {},
    instructionStore = null, initialLaunchInstructions = undefined, forkConversation = null,
    stableHostFile = '',
    onSessionActive, onExit, input = process.stdin, output = process.stdout,
  } = opts;
  const since = Math.floor(Date.now() / 1000) * 1000;
  if (logFile) {
    try { mkdirSync(dirname(logFile), { recursive: true }); } catch {}
  }
  const log = (text) => {
    if (!logFile) return;
    try {
      appendFileSync(logFile, \`\${new Date().toISOString()} [\${process.pid}] \${text}\\n\`);
    } catch {}
  };

  const childEnv = { ...process.env, ...extraEnv };
  delete childEnv.BB_AGY_HUB_TOKEN;
  delete childEnv.ELECTRON_RUN_AS_NODE;
  const agent = spawn(command, args, { env: childEnv, stdio: ['pipe', 'pipe', 'inherit'] });
  const toClient = (msg) => output.write(JSON.stringify(msg) + '\\n');
  const toAgent = (msg) => agent.stdin.write(JSON.stringify(msg) + '\\n');

  let pendingLaunchInstructions = initialLaunchInstructions;
  let nativeForkSupported = false;
  const initializeRequests = new Set();
  const promptSession = new Map();
  const turns = new Map();
  const compactions = new Map();
  const sessionOpen = new Map();
  const sessionCwds = new Map();
  const sessionMcpServers = new Map();
  const sessionMcpTools = new Map();
  const sessionAvailableModes = new Map();
  const sessionAppliedMode = new Map();
  const cancelledSessions = new Set();
  const ownIds = new Set();
  const internalCallbacks = new Map();
  const clientQueue = [];
  let internalBlocked = 0;
  let ownSeq = 0;
  const sessions = new Set();
  const asks = new Map();
  const decided = new Map();
  const openTools = new Map();
  const toolMeta = new Map();
  const holds = new Map();

  const toolsOf = (sid) => openTools.get(sid) ?? openTools.set(sid, new Map()).get(sid);
  const metaOf = (sid) => toolMeta.get(sid) ?? toolMeta.set(sid, new Map()).get(sid);
  const currentPermissionMode = () => readLivePermissionMode(liveModesDir, bbThreadId, initialPermissionMode);

  function takeLaunchInstructions() {
    const val = pendingLaunchInstructions;
    pendingLaunchInstructions = undefined;
    return val;
  }

  function sendInternalRequest(method, params, onReply) {
    const id = \`agy-acp-proxy-int-\${++ownSeq}\`;
    internalBlocked += 1;
    internalCallbacks.set(id, (resp) => {
      try {
        onReply(resp);
      } finally {
        internalBlocked -= 1;
        drainClientQueue();
      }
    });
    toAgent({ jsonrpc: '2.0', id, method, params });
  }

  function drainClientQueue() {
    while (internalBlocked === 0 && clientQueue.length > 0) {
      handleClientLine(clientQueue.shift());
    }
  }

  function desiredAgyModeForPermission() {
    if (!defaultMode) return '';
    if (defaultMode === 'plan') return 'plan';
    const perm = currentPermissionMode();
    if (perm === 'full') return '';
    if (perm === 'accept-edits') return 'accept-edits';
    return defaultMode;
  }

  function stripModeConfigOptions(configOptions) {
    if (!Array.isArray(configOptions)) return configOptions;
    return configOptions.filter((opt) => !(opt?.id === 'mode' || opt?.category === 'mode'));
  }

  function syncLiveModeToAgent() {
    const targetMode = desiredAgyModeForPermission();
    if (!targetMode || targetMode === 'plan') return;
    for (const sid of sessions) {
      const avail = sessionAvailableModes.get(sid);
      if (avail && !avail.some((m) => m.id === targetMode)) continue;
      if (sessionAppliedMode.get(sid) === targetMode) continue;
      sessionAppliedMode.set(sid, targetMode);
      const id = \`agy-acp-proxy-\${++ownSeq}\`;
      ownIds.add(id);
      toAgent({ jsonrpc: '2.0', id, method: 'session/set_mode', params: { sessionId: sid, modeId: targetMode } });
      log(\`сессия \${sid}: живое переключение режима агента → \${targetMode}\`);
    }
  }

  const liveModeTimer = liveModesDir && bbThreadId ? setInterval(syncLiveModeToAgent, 750) : null;
  liveModeTimer?.unref?.();

  function clearTurnTimers(turn) {
    if (!turn) return;
    if (turn.retryTimer) clearTimeout(turn.retryTimer);
    if (turn.settleTimer) clearTimeout(turn.settleTimer);
    turn.retryTimer = null;
    turn.settleTimer = null;
  }

  function finishTurn(sid, response) {
    const turn = turns.get(sid);
    clearTurnTimers(turn);
    turns.delete(sid);
    openTools.delete(sid);
    toolMeta.delete(sid);
    if (response) toClient(response);
  }

  function scheduleAuthRetry(sid, fallbackResponse) {
    const turn = turns.get(sid);
    if (!turn) return;
    clearTurnTimers(turn);
    turn.retries += 1;
    turn.stashed401 = false;
    turn.fatalError = null;
    turn.pendingResponse = fallbackResponse;
    log(\`сессия \${sid}: 401 UNAUTHENTICATED, авто-повтор хода (\${turn.retries}/\${maxAuthRetries}) через \${Math.round(authRetryMs / 1000)} с\`);
    turn.retryTimer = setTimeout(() => {
      turn.retryTimer = null;
      if (turns.get(sid) !== turn) return;
      turn.pendingResponse = null;
      const retryId = \`agy-acp-proxy-\${++ownSeq}\`;
      turn.activeReqId = retryId;
      promptSession.set(retryId, sid);
      const prompt = stepCount(brainDir, sid) > turn.stepsBefore ? CONTINUE_PROMPT : (turn.origPrompt ?? CONTINUE_PROMPT);
      toAgent({ jsonrpc: '2.0', id: retryId, method: 'session/prompt', params: { sessionId: sid, prompt } });
    }, authRetryMs);
  }

  function hasActiveCompaction(sid) {
    for (const c of compactions.values()) {
      if (c.sessionId === sid) return true;
    }
    return false;
  }

  function recordCompactionActivity(sid, u) {
    if (!compactions.size) return;
    const kind = u.sessionUpdate;
    if (kind !== 'agent_message_chunk' && kind !== 'agent_thought_chunk' && kind !== 'tool_call') return;
    for (const c of compactions.values()) {
      if (c.sessionId !== sid) continue;
      c.modelActed = true;
      if (kind === 'agent_message_chunk' && u.content?.type === 'text') {
        c.text += String(u.content.text ?? '');
      }
    }
  }

  function trackUpdate(msg) {
    const params = msg.params;
    const sid = params?.sessionId;
    const u = params?.update;
    if (!sid || !u) return true;
    recordCompactionActivity(sid, u);
    const holdState = holds.get(sid);
    if (holdState) holdState.lastActivity = Date.now();
    const turn = turns.get(sid);

    if (u.sessionUpdate === 'agent_message_chunk') {
      const text = String(u.content?.text ?? '');
      if (AUTH_401_RE.test(text) && turn && turn.retries < maxAuthRetries) {
        turn.stashed401 = true;
        turn.lastAuthChunk = msg;
        turn.fatalError = '401 UNAUTHENTICATED';
        if (turn.activeReqId === null) {
          const fallback = holdState?.response ?? turn.pendingResponse;
          if (holdState) {
            clearInterval(holdState.timer);
            holds.delete(sid);
          }
          scheduleAuthRetry(sid, fallback);
        }
        return false;
      }
      if (AGENT_ERROR_RE.test(text)) {
        const errLabel = text.trim().split('\\n')[0].slice(0, 80);
        if (turn) {
          turn.stashed401 = false;
          turn.lastAuthChunk = null;
          turn.fatalError = errLabel;
          if (turn.activeReqId === null) {
            toClient(msg);
            if (holdState) release(sid, \`ошибка агента (\${errLabel})\`);
            else finishTurn(sid, turn.pendingResponse);
            return false;
          }
        }
        return true;
      }
      if (turn) {
        turn.retries = 0;
        turn.stashed401 = false;
        turn.lastAuthChunk = null;
        turn.fatalError = null;
      }
      return true;
    }

    if (turn && (u.sessionUpdate === 'agent_thought_chunk' || u.sessionUpdate === 'tool_call')) {
      turn.retries = 0;
      turn.stashed401 = false;
      turn.lastAuthChunk = null;
      turn.fatalError = null;
    }

    if (u.sessionUpdate === 'current_mode_update') return false;
    if (u.sessionUpdate === 'config_option_update' && Array.isArray(u.configOptions)) {
      msg.params = {
        ...params,
        update: { ...u, configOptions: stripModeConfigOptions(u.configOptions) },
      };
      return true;
    }

    if (u.sessionUpdate !== 'tool_call' && u.sessionUpdate !== 'tool_call_update') return true;
    if (u.toolCallId) {
      const prev = metaOf(sid).get(u.toolCallId);
      metaOf(sid).set(u.toolCallId, {
        title: u.title ?? prev?.title,
        name: u.name ?? prev?.name,
        kind: u.kind ?? prev?.kind,
        rawKind: u.rawKind ?? prev?.rawKind,
        rawInput: u.rawInput ?? u.args ?? prev?.rawInput,
      });
    }
    const tools = toolsOf(sid);
    const title = String(u.title ?? u.toolCallId ?? '');
    const daemon = (u.rawInput ?? u.args)?.IsDaemon === true || title.includes('mcp_bb-bridge_bb_workflow_result');
    if ((u.status === 'in_progress' || u.status === 'pending') && !daemon) tools.set(u.toolCallId, title);
    else tools.delete(u.toolCallId);
    return true;
  }

  function reasonsFor(sid) {
    let brain = [];
    try {
      brain = busyReasons(brainDir, sid, since);
    } catch (e) {
      log(\`ошибка чтения brain: \${e.message}\`);
    }
    const tools = toolsOf(sid);
    if (!brain.length && stepCount(brainDir, sid) > 0) {
      tools.clear();
      return [];
    }
    const acp = [...tools.values()].map((t) => \`команда «\${t}»\`);
    return [...acp, ...brain];
  }

  function release(sid, why, override) {
    const holdState = holds.get(sid);
    if (!holdState) return;
    clearInterval(holdState.timer);
    holds.delete(sid);
    const response = override ? { ...holdState.response, result: { ...holdState.response.result, ...override } } : holdState.response;
    log(\`сессия \${sid}: ход закрыт (\${why}), держали \${Math.round((Date.now() - holdState.startedAt) / 1000)} с\`);
    finishTurn(sid, response);
  }

  function hold(sid, response) {
    const now = Date.now();
    const h = { response, startedAt: now, lastActivity: now, lastReasons: '', lastSteps: stepCount(brainDir, sid) };
    holds.set(sid, h);
    h.timer = setInterval(() => {
      const reasons = reasonsFor(sid);
      const text = reasons.join('; ');
      const steps = stepCount(brainDir, sid);
      if (steps !== h.lastSteps || text !== h.lastReasons) {
        h.lastActivity = Date.now();
        h.lastSteps = steps;
      }
      if (text !== h.lastReasons) log(\`сессия \${sid}: ждём — \${text || 'тишины'}\`);
      h.lastReasons = text;
      const onlyUnsettledStep =
        reasons.length > 0 && reasons.every((r) => r.endsWith(': шаг не завершён'));
      if (Date.now() - h.startedAt > maxHoldMs) return release(sid, 'предел ожидания');
      if (onlyUnsettledStep && Date.now() - h.lastActivity > stepIdleHoldMs) {
        return release(sid, 'шаг без фоновых задач замер');
      }
      if (Date.now() - h.lastActivity > idleHoldMs) return release(sid, 'простой в ожидании');
      if (!reasons.length && Date.now() - h.lastActivity >= quietMs) release(sid, 'фоновая работа закончена');
    }, pollMs);
  }

  function sanitizeSessionResult(msg) {
    if (!msg?.result || typeof msg.result !== 'object') return msg;
    const { modes: _modes, ...restResult } = msg.result;
    const nextConfigOptions = stripModeConfigOptions(restResult.configOptions);
    return {
      ...msg,
      result: {
        ...restResult,
        ...(nextConfigOptions !== undefined ? { configOptions: nextConfigOptions } : {}),
      },
    };
  }

  function registerOpenedSession(sid, opened, resultObj) {
    if (!sid) return;
    if (opened?.cwd !== undefined) sessionCwds.set(sid, opened.cwd);
    if (opened?.mcpServers !== undefined) sessionMcpServers.set(sid, opened.mcpServers);
    if (opened?.mcpTools?.length) sessionMcpTools.set(sid, opened.mcpTools);
    sessions.add(sid);
    onSessionActive?.(sid);

    const modes = resultObj?.modes;
    const modeOpt = Array.isArray(resultObj?.configOptions)
      ? resultObj.configOptions.find((opt) => opt?.id === 'mode' || opt?.category === 'mode')
      : undefined;
    const availFromModes = Array.isArray(modes?.availableModes)
      ? modes.availableModes.map((m) => m?.id).filter(Boolean)
      : null;
    const availFromConfig = Array.isArray(modeOpt?.options)
      ? modeOpt.options.map((o) => o?.value ?? o?.id).filter(Boolean)
      : null;
    const availIds = availFromModes ?? availFromConfig;
    if (availIds) {
      sessionAvailableModes.set(sid, availIds.map((id) => ({ id })));
    }

    const targetMode = desiredAgyModeForPermission();
    if (!targetMode || (availIds && !availIds.includes(targetMode))) {
      return;
    }
    const currentMode = modes?.currentModeId ?? modeOpt?.currentValue;
    sessionAppliedMode.set(sid, targetMode);
    if (currentMode !== targetMode) {
      const id = \`agy-acp-proxy-\${++ownSeq}\`;
      ownIds.add(id);
      toAgent({ jsonrpc: '2.0', id, method: 'session/set_mode', params: { sessionId: sid, modeId: targetMode } });
      log(\`сессия \${sid}: режим \${currentMode ?? '?'} → \${targetMode}\`);
    }
  }

  function applyDefaultMode(msg) {
    const opened = sessionOpen.get(msg.id);
    sessionOpen.delete(msg.id);
    const sid = msg.result?.sessionId ?? opened?.sid;
    if (!sid || msg.error) return msg;
    registerOpenedSession(sid, opened, msg.result);
    return sanitizeSessionResult(msg);
  }

  function rewriteBusyPromptError(msg) {
    if (!msg?.error || !isExecutorBusyError(msg.error)) return msg;
    const existingData = msg.error.data && typeof msg.error.data === 'object' && !Array.isArray(msg.error.data)
      ? msg.error.data
      : {};
    const details = typeof msg.error.data === 'string'
      ? msg.error.data
      : (existingData.details ?? msg.error.message);
    return {
      ...msg,
      error: {
        ...msg.error,
        code: ACP_SESSION_BUSY_CODE,
        data: {
          ...existingData,
          ...(typeof details === 'string' ? { details } : {}),
          reason: 'session_busy',
        },
      },
    };
  }

  function onAgentResponse(msg) {
    if (internalCallbacks.has(msg.id)) {
      const cb = internalCallbacks.get(msg.id);
      internalCallbacks.delete(msg.id);
      cb(msg);
      return;
    }
    if (ownIds.delete(msg.id)) {
      if (msg.error) log(\`ошибка set_mode: \${JSON.stringify(msg.error)}\`);
      return;
    }
    if (initializeRequests.delete(msg.id) && msg.result) {
      if (msg.result?.agentCapabilities?.sessionCapabilities?.fork !== undefined) {
        nativeForkSupported = true;
        return toClient(msg);
      }
      return toClient(forkConversation ? advertiseFork(msg) : msg);
    }
    if (sessionOpen.has(msg.id)) return toClient(applyDefaultMode(msg));

    const compaction = compactions.get(msg.id);
    if (compaction) {
      compactions.delete(msg.id);
      if (compaction.modelActed && msg.result?.stopReason === 'end_turn') {
        const reply = compaction.text.trim();
        const reason = reply
          ? \`Antigravity не выполнил сжатие контекста: \${reply.slice(0, 500)}\`
          : 'Antigravity не выполнил сжатие контекста: команда /compact была передана модели как обычный текст.';
        toClient({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: compaction.sessionId,
            update: {
              sessionUpdate: 'compaction_update',
              compactionId: \`agy-acp-proxy-compact-\${++ownSeq}\`,
              status: 'failed',
              error: reason,
            },
          },
        });
      }
    }

    const sid = promptSession.get(msg.id);
    if (!sid) return toClient(msg);
    promptSession.delete(msg.id);
    const turn = turns.get(sid);
    if (!turn) return toClient(rewriteBusyPromptError(msg));
    turn.activeReqId = null;
    const clientMsg = rewriteBusyPromptError({ ...msg, id: turn.clientId });

    if (clientMsg.result?.stopReason !== 'end_turn' || turn.isCompact) {
      if (turn.lastAuthChunk && clientMsg.error) toClient(turn.lastAuthChunk);
      return finishTurn(sid, clientMsg);
    }
    if (turn.stashed401) return scheduleAuthRetry(sid, clientMsg);
    if (turn.fatalError) {
      if (turn.lastAuthChunk) toClient(turn.lastAuthChunk);
      log(\`сессия \${sid}: ход закрыт из-за ошибки агента (\${turn.fatalError})\`);
      return finishTurn(sid, clientMsg);
    }

    turn.pendingResponse = clientMsg;
    turn.settleTimer = setTimeout(() => {
      turn.settleTimer = null;
      if (turns.get(sid) !== turn || turn.activeReqId !== null || turn.retryTimer) return;
      turn.pendingResponse = null;
      const reasons = reasonsFor(sid);
      if (!reasons.length) return finishTurn(sid, clientMsg);
      log(\`сессия \${sid}: агент закрыл ход, но работает — \${reasons.join('; ')}\`);
      hold(sid, clientMsg);
    }, settleMs);
  }

  function maybeAutoApprovePermission(msg) {
    const sid = msg.params?.sessionId;
    if (sid && (cancelledSessions.has(sid) || hasActiveCompaction(sid))) {
      return false;
    }
    const tcId = msg.params?.toolCall?.toolCallId;
    const storedTool = sid && tcId ? metaOf(sid).get(tcId) : undefined;
    const mode = currentPermissionMode();
    const verdict = decidePermissionRequest({
      mode,
      params: msg.params,
      storedTool,
      sessionCwd: sid ? sessionCwds.get(sid) : undefined,
      trustedMcpTools: sid ? sessionMcpTools.get(sid) : undefined,
    });
    if (!verdict.autoApprove) {
      log(
        \`сессия \${sid ?? '?'}: запрос разрешения проброшен в bb (\${mode}/\${verdict.reason}): \${msg.params?.toolCall?.title ?? storedTool?.title ?? tcId ?? '?'}\`,
      );
      return false;
    }
    const optionId = pickAllowOptionId(msg.params?.options, verdict.preferAlways);
    if (!optionId) return false;
    log(\`сессия \${sid ?? '?'}: авто-одобрение (\${mode}/\${verdict.reason}) → \${optionId}\`);
    toAgent({ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'selected', optionId } } });
    return true;
  }

  createInterface({ input: agent.stdout }).on('line', (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      output.write(line + '\\n');
      return;
    }
    if (msg.method === 'session/request_permission' && msg.id !== undefined && maybeAutoApprovePermission(msg)) {
      return;
    }
    if (
      msg.method === 'elicitation/create' &&
      msg.id !== undefined &&
      msg.params?.mode === 'form' &&
      msg.params?.message === 'The agent has a question.'
    ) {
      const { message: _preamble, ...restParams } = msg.params;
      toClient({ ...msg, params: restParams });
      return;
    }
    if (msg.method === 'session/update' && !trackUpdate(msg)) return;
    if (msg.method === undefined && msg.id !== undefined) return onAgentResponse(msg);
    toClient(msg);
  });

  function startTurnAndSendPrompt(msg, sid, normalizedPrompt, isCompact) {
    if (holds.has(sid)) release(sid, 'новый ход клиента');
    else if (turns.has(sid)) clearTurnTimers(turns.get(sid));
    turns.set(sid, {
      clientId: msg.id,
      activeReqId: msg.id,
      origPrompt: normalizedPrompt,
      isCompact,
      stepsBefore: stepCount(brainDir, sid),
      retries: 0,
      stashed401: false,
      lastAuthChunk: null,
      fatalError: null,
      retryTimer: null,
      settleTimer: null,
      pendingResponse: null,
    });
    promptSession.set(msg.id, sid);
    if (isCompact && sid) {
      compactions.set(msg.id, { sessionId: sid, text: '', modelActed: false });
    }
    if (sid) {
      cancelledSessions.delete(sid);
      sessions.add(sid);
      onSessionActive?.(sid);
    }
    toAgent({ ...msg, params: { ...msg.params, prompt: normalizedPrompt } });
  }

  function handleForkSession(msg) {
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
    const sourceId = params.sessionId;
    if (typeof sourceId !== 'string' || !sourceId) {
      toClient({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'session/fork требует sessionId' } });
      return;
    }
    let forkedId;
    try {
      forkedId = forkConversation(sourceId);
    } catch (err) {
      toClient({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message: \`Не удалось форкнуть сессию Antigravity: \${err?.message ?? err}\` },
      });
      return;
    }
    const fresh = takeLaunchInstructions();
    const instructions = fresh ?? instructionStore?.get(sourceId);
    if (instructions !== undefined) instructionStore?.set(forkedId, instructions);
    const mcpServers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
    const mcpTools = extractBbBridgeToolNames(mcpServers);
    const { sessionId: _src, _meta, ...restParams } = params;
    const resumeParams = {
      ...restParams,
      sessionId: forkedId,
      mcpServers,
      ...(instructions !== undefined ? { _meta: withSystemPrompt(_meta, instructions) } : _meta !== undefined ? { _meta } : {}),
    };
    sendInternalRequest('session/resume', resumeParams, (resp) => {
      if (resp.error) {
        toClient({
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: -32603,
            message: \`Сессия скопирована, но не удалось открыть форк: \${resp.error.message ?? JSON.stringify(resp.error)}\`,
          },
        });
        return;
      }
      registerOpenedSession(forkedId, { cwd: params.cwd, mcpServers, mcpTools }, resp.result);
      const sanitized = sanitizeSessionResult({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          ...(resp.result && typeof resp.result === 'object' ? resp.result : {}),
          sessionId: forkedId,
        },
      });
      toClient(sanitized);
    });
  }

  function handleClientLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      agent.stdin.write(line + '\\n');
      return;
    }
    if (stableHostFile) {
      msg = repointBridgeMcpServers(msg, stableHostFile);
    }
    const sid = msg.params?.sessionId;

    if (msg.method === 'initialize' && msg.id !== undefined) {
      if (forkConversation) initializeRequests.add(msg.id);
      toAgent(msg);
      return;
    }

    if (msg.method === 'session/close' && typeof sid === 'string') {
      sessions.delete(sid);
      sessionCwds.delete(sid);
      sessionMcpServers.delete(sid);
      sessionMcpTools.delete(sid);
      cancelledSessions.delete(sid);
      toAgent(msg);
      return;
    }

    if (msg.method === 'session/fork' && msg.id !== undefined && forkConversation && !nativeForkSupported) {
      handleForkSession(msg);
      return;
    }

    if (
      msg.method === 'session/new' ||
      msg.method === 'session/load' ||
      msg.method === 'session/resume' ||
      msg.method === 'session/fork'
    ) {
      const mcpServers = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : [];
      const mcpTools = extractBbBridgeToolNames(mcpServers);
      const isExistingTarget = msg.method === 'session/load' || msg.method === 'session/resume';
      if (isExistingTarget && sid) {
        if (msg.params?.cwd) sessionCwds.set(sid, msg.params.cwd);
        sessionMcpServers.set(sid, mcpServers);
        if (mcpTools.length) sessionMcpTools.set(sid, mcpTools);
        const fresh = takeLaunchInstructions();
        const stored = fresh ?? instructionStore?.get(sid);
        if (stored !== undefined) {
          if (fresh !== undefined) instructionStore?.set(sid, fresh);
          msg = {
            ...msg,
            params: {
              ...msg.params,
              _meta: withSystemPrompt(msg.params?._meta, stored),
            },
          };
        }
      }
      sessionOpen.set(msg.id, {
        sid: isExistingTarget ? sid : undefined,
        cwd: msg.params?.cwd,
        mcpServers,
        mcpTools,
      });
      toAgent(msg);
      return;
    }

    if (msg.method === 'session/prompt') {
      syncLiveModeToAgent();
      const rawPrompt = msg.params?.prompt;
      const isCompact = isCompactPrompt(rawPrompt);

      if (
        sid &&
        sessions.has(sid) &&
        Array.isArray(rawPrompt) &&
        rawPrompt.length >= 2 &&
        rawPrompt[0]?.type === 'text'
      ) {
        const extracted = extractSystemInstructions(rawPrompt[0].text);
        if (extracted !== undefined) {
          instructionStore?.set(sid, extracted);
          const strippedRaw = rawPrompt.slice(1);
          const resumeParams = repointBridgeMcpServers(
            {
              params: {
                sessionId: sid,
                cwd: sessionCwds.get(sid),
                mcpServers: sessionMcpServers.get(sid) ?? [],
                _meta: withSystemPrompt(undefined, extracted),
              },
            },
            stableHostFile,
          ).params;
          sendInternalRequest('session/resume', resumeParams, (resp) => {
            if (resp.error) {
              log(\`session/resume с systemPrompt не удался, отправляем инструкции в промпте: \${JSON.stringify(resp.error)}\`);
              const fallbackPrompt = normalizePrompt(rawPrompt, sessionCwds.get(sid), log);
              startTurnAndSendPrompt(msg, sid, fallbackPrompt, isCompact);
            } else {
              log(\`сессия \${sid}: <system_instructions> перенесены в _meta.antigravity.systemPrompt.append\`);
              const strippedNormalized = normalizePrompt(strippedRaw, sessionCwds.get(sid), log);
              startTurnAndSendPrompt(msg, sid, strippedNormalized, isCompact);
            }
          });
          return;
        }
      }

      const normalizedPrompt = normalizePrompt(rawPrompt, sessionCwds.get(sid), log);
      startTurnAndSendPrompt(msg, sid, normalizedPrompt, isCompact);
      return;
    }

    if (msg.method === undefined && asks.has(msg.id)) {
      asks.get(msg.id)(msg);
      asks.delete(msg.id);
      return;
    }

    if (msg.method === 'session/cancel') {
      if (typeof sid === 'string') cancelledSessions.add(sid);
      if (holds.has(sid)) {
        release(sid, 'отмена клиентом', { stopReason: 'cancelled' });
      } else {
        const turn = turns.get(sid);
        if (turn && turn.activeReqId === null) {
          log(\`сессия \${sid}: ход закрыт (отмена клиентом)\`);
          finishTurn(sid, { jsonrpc: '2.0', id: turn.clientId, result: { stopReason: 'cancelled' } });
        }
      }
    }
    toAgent(msg);
  }

  createInterface({ input }).on('line', (line) => {
    if (internalBlocked > 0) {
      clientQueue.push(line);
      return;
    }
    handleClientLine(line);
  });

  async function onHook({ conversationId, toolCall, danger }) {
    const root = rootOf(brainDir, sessions, conversationId);
    if (!root) return { mine: false };
    if (currentPermissionMode() === 'full') {
      return { mine: true, decision: { decision: 'allow', reason: 'Режим Full access в bb' } };
    }
    if (root === conversationId) return { mine: true, decision: { decision: 'ask' } };
    const key = \`\${conversationId}/\${toolCall?.id}\`;
    if (decided.has(key)) return { mine: true, decision: await decided.get(key) };
    const turnOpen = turns.has(root);
    if (!turnOpen) {
      log(\`сессия \${root}: субагент \${conversationId.slice(0, 8)} просит «\${toolCall?.args?.CommandLine}», но ход закрыт — решает agy\`);
      return { mine: true, decision: { decision: 'ask' } };
    }
    const decision = askClient(root, conversationId, toolCall, danger);
    decided.set(key, decision);
    return { mine: true, decision: await decision };
  }

  async function askClient(root, conversationId, toolCall, danger) {
    const cmd = String(toolCall?.args?.CommandLine ?? '');
    const id = \`agy-acp-proxy-\${++ownSeq}\`;
    const answer = new Promise((resolve) => asks.set(id, resolve));
    log(\`сессия \${root}: спрашиваем про команду субагента \${conversationId.slice(0, 8)} (\${danger}): \${cmd}\`);
    toClient({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: {
        sessionId: root,
        toolCall: {
          toolCallId: \`subagent-\${toolCall?.id ?? id}\`,
          title: \`Субагент \${conversationId.slice(0, 8)}: \${cmd}\`,
          kind: 'execute',
          status: 'pending',
          rawInput: { command: cmd, cwd: toolCall?.args?.Cwd, reason: danger },
        },
        options: [
          { optionId: 'allow', name: 'Разрешить', kind: 'allow_once' },
          { optionId: 'reject', name: 'Запретить', kind: 'reject_once' },
        ],
      },
    });
    const msg = await answer;
    const allowed = msg.result?.outcome?.outcome === 'selected' && msg.result.outcome.optionId === 'allow';
    log(\`сессия \${root}: команда субагента \${allowed ? 'разрешена' : 'запрещена'}: \${cmd}\`);
    return allowed
      ? { decision: 'allow', reason: 'Разрешено пользователем в bb' }
      : { decision: 'deny', reason: 'Пользователь запретил эту команду. Не повторяй её; предложи другой путь или спроси родительского агента.' };
  }

  function dropAsks() {
    for (const resolve of asks.values()) resolve({ result: { outcome: { outcome: 'cancelled' } } });
    asks.clear();
  }

  const sock = sockDir ? listen(sockDir, onHook) : null;
  input.on('end', () => {
    if (liveModeTimer) clearInterval(liveModeTimer);
    dropAsks();
    agent.kill('SIGTERM');
  });
  agent.on('exit', (code, signal) => {
    if (liveModeTimer) clearInterval(liveModeTimer);
    log(\`агент завершился: code=\${code} signal=\${signal}\`);
    for (const sid of [...holds.keys()]) release(sid, 'агент завершился');
    for (const [sid, turn] of [...turns.entries()]) {
      if (turn.stashed401 && turn.lastAuthChunk) toClient(turn.lastAuthChunk);
      finishTurn(sid, turn.pendingResponse);
    }
    dropAsks();
    sock?.close();
    onExit?.();
    process.exitCode = code ?? 1;
    setImmediate(() => process.exit());
  });
  log(\`старт: \${command} \${args.join(' ')}\`);
  return { agent };
}
`;
