import {
  experimental_fileReadPresentation as fileReadPresentation,
  experimental_planStepsPresentation as planStepsPresentation,
  experimental_toolPresentation as toolPresentation,
  experimental_webSearchPresentation as webSearchPresentation,
  type AvailableModel,
  type DeltaPresentation,
} from "@get-bb/plugin-sdk/provider-bridge";
import type {
  AcpClassifiedToolCall,
  AcpDialect,
  AcpToolCallUpdateEvent,
  AcpToolIdentity,
  AcpToolKind,
} from "@get-bb/plugin-sdk/provider-bridge/acp";
import { ANTIGRAVITY_DIALECT_ID } from "./contract.js";
import { readAntigravityUsage } from "./usage.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonBlankString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

const TOOL_KINDS: Readonly<Record<string, AcpToolKind>> = {
  run_command: "execute",
  manage_task: "execute",
  read_file: "read",
  edit_file: "edit",
  write_file: "edit",
  search_web: "fetch",
  invoke_subagent: "other",
  update_steps: "other",
};

const MODEL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  "gemini-4-neon": "Флагманская модель Gemini 4 для сложных инженерных задач",
  "gemini-4-carbon": "Сбалансированная основная модель Gemini 4",
  "gemini-4-argon": "Быстрая модель Gemini 4 для повседневной разработки",
  "gemini-4-hydrogen": "Универсальная модель семейства Gemini 4",
  "gemini-pro-orchestrator-neon": "Оркестратор с планированием и субагентами (Neon)",
  "gemini-pro-orchestrator": "Оркестратор с планированием и субагентами (Carbon)",
  "gemini-pro-orchestrator-argon": "Оркестратор с планированием и субагентами (Argon)",
  "gemini-3.8-flash": "Лёгкая и быстрая модель для потоковых и рутинных задач",
  "claude-opus-5-5": "Anthropic Claude Opus 5.5 в подписке Antigravity",
  "claude-sonnet-5-5": "Anthropic Claude Sonnet 5.5 в подписке Antigravity",
  "gpt-oss-120b-medium": "Открытая модель GPT-OSS 120B (Medium)",
};

export function inferAntigravityToolIdentity(event: AcpToolCallUpdateEvent): AcpToolIdentity | undefined {
  const explicitName = nonBlankString(event.name);
  const input = isRecord(event.rawInput) ? event.rawInput : undefined;

  let name = explicitName;
  if (!name && input) {
    if (typeof input["CommandLine"] === "string") name = "run_command";
    else if (typeof input["Target"] === "string" && typeof input["Path"] === "string") name = "edit_file";
    else if (typeof input["Content"] === "string" && typeof input["Path"] === "string") name = "write_file";
    else if (typeof input["Path"] === "string") name = "read_file";
    else if (typeof input["TypeName"] === "string" && typeof input["Prompt"] === "string") name = "invoke_subagent";
    else if (Array.isArray(input["steps"])) name = "update_steps";
    else if (typeof input["query"] === "string" && Object.keys(input).every((k) => k === "query" || k === "domain")) {
      name = "search_web";
    }
  }

  if (!name) return undefined;
  const kind = event.kind ?? TOOL_KINDS[name];
  return { name, ...(kind ? { kind } : {}) };
}

function normalizeRawInput(rawInput: unknown): Record<string, unknown> | undefined {
  if (!isRecord(rawInput)) return undefined;
  const out: Record<string, unknown> = { ...rawInput };
  let changed = false;

  if (out["command"] === undefined && typeof out["CommandLine"] === "string") {
    out["command"] = out["CommandLine"];
    changed = true;
  }
  if (out["path"] === undefined && typeof out["Path"] === "string") {
    out["path"] = out["Path"];
    changed = true;
  }
  if (out["description"] === undefined && typeof out["toolSummary"] === "string") {
    out["description"] = out["toolSummary"];
    changed = true;
  }
  return changed ? out : undefined;
}

export function normalizeAntigravityCommandEvent(
  event: AcpToolCallUpdateEvent,
  call: AcpToolCallUpdateEvent,
): AcpToolCallUpdateEvent {
  const mergedInput = normalizeRawInput(event.rawInput ?? call.rawInput);
  const identity = inferAntigravityToolIdentity(call) ?? inferAntigravityToolIdentity(event);
  if (!mergedInput && identity?.kind === undefined) return event;
  return {
    ...event,
    ...(event.kind === undefined && identity?.kind ? { kind: identity.kind } : {}),
    ...(mergedInput ? { rawInput: mergedInput } : {}),
  };
}

export function normalizeAntigravityToolCallEvent(
  event: AcpToolCallUpdateEvent,
  call: AcpToolCallUpdateEvent,
): AcpToolCallUpdateEvent {
  const mergedInput = normalizeRawInput(event.rawInput ?? call.rawInput);
  const identity = inferAntigravityToolIdentity(call) ?? inferAntigravityToolIdentity(event);
  if (!mergedInput && !identity) return event;

  // Для edit_file превращаем Target/Replacement в нативный ACP diff-блок, если агент его ещё не прислал
  const srcInput = isRecord(event.rawInput) ? event.rawInput : isRecord(call.rawInput) ? call.rawInput : undefined;
  const hasDiff = (event.content ?? []).some((c) => c.type === "diff");
  const filePath = nonBlankString(srcInput?.["Path"] ?? srcInput?.["path"]);
  const oldText = typeof srcInput?.["Target"] === "string" ? srcInput["Target"] : undefined;
  const newText =
    typeof srcInput?.["Replacement"] === "string"
      ? srcInput["Replacement"]
      : typeof srcInput?.["Content"] === "string"
        ? srcInput["Content"]
        : undefined;

  const extraDiff =
    !hasDiff && filePath && newText !== undefined && (identity?.name === "edit_file" || identity?.name === "write_file")
      ? [
          {
            type: "diff" as const,
            path: filePath,
            ...(oldText !== undefined ? { oldText } : {}),
            newText,
          },
        ]
      : undefined;

  return {
    ...event,
    ...(event.name === undefined && identity?.name ? { name: identity.name } : {}),
    ...(event.kind === undefined && identity?.kind ? { kind: identity.kind } : {}),
    ...(mergedInput ? { rawInput: mergedInput } : {}),
    ...(extraDiff ? { content: [...(event.content ?? []), ...extraDiff] } : {}),
  };
}

const AGY_COMMAND_HEADER_RE =
  /^(?:Created At:[^\n]*\n)?(?:Completed At:[^\n]*\n)?Command exited with code (-?\d+)\.\s*(?:\n+Command output:\n|\n+No output from the command\.\s*$)/;

function extractEventText(event: AcpToolCallUpdateEvent): string | undefined {
  for (const item of event.content ?? []) {
    if (item.type === "content" && item.content.type === "text" && typeof item.content.text === "string") {
      return item.content.text;
    }
  }
  if (typeof event.rawOutput === "string") return event.rawOutput;
  if (isRecord(event.rawOutput) && typeof event.rawOutput["output"] === "string") {
    return event.rawOutput["output"];
  }
  return undefined;
}

export function parseAntigravityCommandResult(
  event: AcpToolCallUpdateEvent,
): { exitCode?: number; output?: string } | undefined {
  const text = extractEventText(event);
  if (!text) return undefined;
  const match = AGY_COMMAND_HEADER_RE.exec(text);
  if (!match) return undefined;
  const exitCode = Number.parseInt(match[1]!, 10);
  const noOutput = text.trimEnd().endsWith("No output from the command.");
  const output = noOutput ? "" : text.slice(match[0].length);
  return {
    ...(Number.isFinite(exitCode) ? { exitCode } : {}),
    output,
  };
}

function mapStepStatus(status: unknown): "pending" | "active" | "completed" | "failed" | undefined {
  switch (status) {
    case "done":
      return "completed";
    case "in_progress":
      return "active";
    case "failed":
      return "failed";
    case "pending":
    case "skipped":
      return "pending";
    default:
      return undefined;
  }
}

function delegationPresentation(label: string, detail?: string): DeltaPresentation {
  return {
    icon: { glyph: "GitBranch" },
    label: {
      pending: `Субагент: ${label}`.slice(0, 80),
      completed: `Субагент завершил: ${label}`.slice(0, 80),
    },
    title: label,
    ...(detail ? { detail } : {}),
  };
}

export function classifyAntigravityToolCall(
  event: AcpToolCallUpdateEvent,
): AcpClassifiedToolCall | undefined {
  const identity = inferAntigravityToolIdentity(event);
  const input = isRecord(event.rawInput) ? event.rawInput : undefined;

  if (identity?.name === "invoke_subagent") {
    const role = nonBlankString(input?.["Role"]);
    const typeName = nonBlankString(input?.["TypeName"]);
    const prompt = nonBlankString(input?.["Prompt"]);
    const label = role ?? typeName ?? nonBlankString(event.title) ?? "Subagent";
    return {
      item: {
        type: "delegation",
        childRef: event.toolCallId,
        label,
        ...(prompt ? { summary: prompt.slice(0, 280) } : {}),
        background: true,
      },
      presentation: delegationPresentation(label, typeName && role ? typeName : undefined),
    };
  }

  if (identity?.name === "update_steps" && Array.isArray(input?.["steps"])) {
    const steps = input["steps"]
      .filter(isRecord)
      .map((s) => {
        const step = nonBlankString(s["title"]);
        const status = mapStepStatus(s["status"]);
        return step ? { step, ...(status ? { status } : {}) } : null;
      })
      .filter((s): s is { step: string; status?: "pending" | "active" | "completed" | "failed" } => s !== null);

    if (steps.length > 0) {
      return {
        item: { type: "planSteps", steps },
        presentation: planStepsPresentation(steps),
      };
    }
  }

  if (identity?.name === "search_web") {
    const query = nonBlankString(input?.["query"]);
    if (query) {
      return {
        item: { type: "webSearch", queries: [query] },
        presentation: webSearchPresentation(query),
      };
    }
  }

  if (identity?.name === "read_file") {
    const path = nonBlankString(input?.["Path"] ?? input?.["path"]);
    if (path) {
      return {
        item: { type: "fileRead", path },
        presentation: fileReadPresentation(path),
      };
    }
  }

  if (identity?.name === "send_message") {
    const recipient = nonBlankString(input?.["Recipient"]);
    return {
      item: {
        type: "tool",
        tool: "send_message",
        ...(input ? { args: input } : {}),
      },
      presentation: {
        ...toolPresentation("send_message"),
        label: {
          pending: recipient ? `Сообщение агенту ${recipient.slice(0, 8)}` : "Отправка сообщения агенту",
          completed: recipient ? `Отправлено агенту ${recipient.slice(0, 8)}` : "Сообщение агенту отправлено",
        },
      },
    };
  }

  return undefined;
}

export function presentAntigravityModel(model: AvailableModel): AvailableModel {
  const description =
    model.description.trim() !== ""
      ? model.description
      : (MODEL_DESCRIPTIONS[model.id] ?? "");

  const supportedReasoningEfforts = model.supportedReasoningEfforts.map((entry) =>
    entry.reasoningEffort === "xhigh" && (!entry.label || entry.label === "Extra")
      ? { ...entry, label: "XHigh", description: "Повышенный бюджет рассуждений (XHigh)" }
      : entry,
  );

  return {
    ...model,
    description,
    supportedReasoningEfforts,
  };
}

export function createAntigravityDialect(
  getAgyExecutable?: () => string | undefined,
  getContributedEnv?: () => Record<string, string> | undefined,
): AcpDialect {
  return {
    id: ANTIGRAVITY_DIALECT_ID,
    toolIdentity: inferAntigravityToolIdentity,
    normalizeCommandEvent: normalizeAntigravityCommandEvent,
    normalizeToolCallEvent: normalizeAntigravityToolCallEvent,
    commandResult: parseAntigravityCommandResult,
    classifyToolCall: classifyAntigravityToolCall,
    presentModel: presentAntigravityModel,
    maintenance: {
      loginCommand: "agy acp --login",
      installer: () => ({
        command: getAgyExecutable?.() ?? "agy",
        args: ["update"],
        displayCommand: "agy update",
      }),
      readAccount: async () => {
        const env = getContributedEnv?.();
        if (process.env.GEMINI_API_KEY?.trim() || env?.["GEMINI_API_KEY"]?.trim()) {
          return { email: null };
        }
        const usage = await readAntigravityUsage({
          agyExecutable: getAgyExecutable?.(),
          env,
        });
        if (usage.supported && usage.usage.status === "unauthenticated") {
          return null;
        }
        return {
          email:
            usage.supported && usage.usage.status === "ok"
              ? usage.usage.accountEmail
              : null,
        };
      },
      readUsage: async () =>
        readAntigravityUsage({
          agyExecutable: getAgyExecutable?.(),
          env: getContributedEnv?.(),
        }),
    },
  };
}
