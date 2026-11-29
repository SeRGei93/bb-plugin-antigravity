// Основной цикл ACP-прокси между BB и agy acp.

export const PROXY_MJS = `// ACP-прокси между клиентом (bb) и агентом (agy acp).
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { busyReasons, rootOf, stepCount } from './activity.mjs';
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
const CONTINUE_PROMPT = [
  {
    type: 'text',
    text: 'Continue the interrupted turn from where you left off without repeating text already sent.',
  },
];

export function startProxy(opts) {
  const {
    command, args, brainDir, logFile, pollMs = 2000, quietMs = 5000,
    idleHoldMs = 15 * 60_000, stepIdleHoldMs = 60_000, maxHoldMs = 4 * 60 * 60_000, settleMs = 1000,
    defaultMode = 'auto', initialPermissionMode = 'auto', liveModesDir = '', bbThreadId = '',
    maxAuthRetries = 2, authRetryMs = 2000, sockDir, extraEnv = {},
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
  const agent = spawn(command, args, { env: childEnv, stdio: ['pipe', 'pipe', 'inherit'] });
  const toClient = (msg) => output.write(JSON.stringify(msg) + '\\n');
  const toAgent = (msg) => agent.stdin.write(JSON.stringify(msg) + '\\n');

  const promptSession = new Map();
  const turns = new Map();
  const sessionOpen = new Map();
  const sessionCwds = new Map();
  const sessionMcpTools = new Map();
  const sessionAvailableModes = new Map();
  const sessionAppliedMode = new Map();
  const ownIds = new Set();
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

  function desiredAgyModeForPermission() {
    if (!defaultMode) return '';
    if (defaultMode === 'plan') return 'plan';
    const perm = currentPermissionMode();
    // В режиме Full access agy запущен с --dangerously-skip-permissions (или всё авто-одобряет прокси):
    // отправка session/set_mode('auto') сбила бы турбо-режим и вернула песочницу Seatbelt.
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

  function trackUpdate(msg) {
    const params = msg.params;
    const sid = params?.sessionId;
    const u = params?.update;
    if (!sid || !u) return true;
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

  function applyDefaultMode(msg) {
    const opened = sessionOpen.get(msg.id);
    sessionOpen.delete(msg.id);
    const sid = msg.result?.sessionId ?? opened?.sid;
    if (sid && !msg.error) {
      if (opened?.cwd) sessionCwds.set(sid, opened.cwd);
      if (opened?.mcpTools?.length) sessionMcpTools.set(sid, opened.mcpTools);
      sessions.add(sid);
      onSessionActive?.(sid);
    }
    if (!sid || msg.error) return msg;

    const modes = msg.result?.modes;
    const modeOpt = Array.isArray(msg.result?.configOptions)
      ? msg.result.configOptions.find((opt) => opt?.id === 'mode' || opt?.category === 'mode')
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
      return sanitizeSessionResult(msg);
    }

    const currentMode = modes?.currentModeId ?? modeOpt?.currentValue;
    sessionAppliedMode.set(sid, targetMode);
    if (currentMode !== targetMode) {
      const id = \`agy-acp-proxy-\${++ownSeq}\`;
      ownIds.add(id);
      toAgent({ jsonrpc: '2.0', id, method: 'session/set_mode', params: { sessionId: sid, modeId: targetMode } });
      log(\`сессия \${sid}: режим \${currentMode ?? '?'} → \${targetMode}\`);
    }

    return sanitizeSessionResult(msg);
  }

  function onAgentResponse(msg) {
    if (ownIds.delete(msg.id)) {
      if (msg.error) log(\`ошибка set_mode: \${JSON.stringify(msg.error)}\`);
      return;
    }
    if (sessionOpen.has(msg.id)) return toClient(applyDefaultMode(msg));
    const sid = promptSession.get(msg.id);
    if (!sid) return toClient(msg);
    promptSession.delete(msg.id);
    const turn = turns.get(sid);
    if (!turn) return toClient(msg);
    turn.activeReqId = null;
    const clientMsg = { ...msg, id: turn.clientId };

    if (msg.result?.stopReason !== 'end_turn') {
      if (turn.lastAuthChunk && msg.error) toClient(turn.lastAuthChunk);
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
    if (msg.method === 'session/update' && !trackUpdate(msg)) return;
    if (msg.method === undefined && msg.id !== undefined) return onAgentResponse(msg);
    toClient(msg);
  });

  createInterface({ input }).on('line', (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      agent.stdin.write(line + '\\n');
      return;
    }
    const sid = msg.params?.sessionId;
    if (
      msg.method === 'session/new' ||
      msg.method === 'session/load' ||
      msg.method === 'session/resume' ||
      msg.method === 'session/fork'
    ) {
      const mcpTools = extractBbBridgeToolNames(msg.params?.mcpServers);
      const isExistingTarget = msg.method === 'session/load' || msg.method === 'session/resume';
      if (isExistingTarget && sid) {
        if (msg.params?.cwd) sessionCwds.set(sid, msg.params.cwd);
        if (mcpTools.length) sessionMcpTools.set(sid, mcpTools);
      }
      sessionOpen.set(msg.id, {
        sid: isExistingTarget ? sid : undefined,
        cwd: msg.params?.cwd,
        mcpTools,
      });
    }
    if (msg.method === 'session/prompt') {
      syncLiveModeToAgent();
      const normalizedPrompt = normalizePrompt(msg.params?.prompt, sessionCwds.get(sid), log);
      msg = { ...msg, params: { ...msg.params, prompt: normalizedPrompt } };
      if (holds.has(sid)) release(sid, 'новый ход клиента');
      else if (turns.has(sid)) clearTurnTimers(turns.get(sid));
      turns.set(sid, {
        clientId: msg.id,
        activeReqId: msg.id,
        origPrompt: normalizedPrompt,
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
      if (sid) {
        sessions.add(sid);
        onSessionActive?.(sid);
      }
    }
    if (msg.method === undefined && asks.has(msg.id)) {
      asks.get(msg.id)(msg);
      asks.delete(msg.id);
      return;
    }
    if (msg.method === 'session/cancel') {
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
