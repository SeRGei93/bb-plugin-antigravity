import { describe, expect, it } from "vitest";
import type { AvailableModel } from "@get-bb/plugin-sdk/provider-bridge";
import type { AcpToolCallUpdateEvent } from "@get-bb/plugin-sdk/provider-bridge/acp";
import {
  classifyAntigravityToolCall,
  inferAntigravityToolIdentity,
  normalizeAntigravityCommandEvent,
  normalizeAntigravityToolCallEvent,
  parseAntigravityCommandResult,
  presentAntigravityModel,
} from "./dialect.js";

function makeEvent(partial: Partial<AcpToolCallUpdateEvent>): AcpToolCallUpdateEvent {
  return {
    sessionUpdate: "tool_call",
    toolCallId: "tc_1",
    ...partial,
  };
}

describe("Antigravity ACP Dialect", () => {
  it("определяет инструменты Antigravity по PascalCase-полям rawInput", () => {
    expect(
      inferAntigravityToolIdentity(
        makeEvent({ rawInput: { CommandLine: "git status", toolSummary: "Check git" } }),
      ),
    ).toEqual({ name: "run_command", kind: "execute" });

    expect(
      inferAntigravityToolIdentity(
        makeEvent({ rawInput: { Path: "/repo/a.ts", Target: "old", Replacement: "new" } }),
      ),
    ).toEqual({ name: "edit_file", kind: "edit" });

    expect(
      inferAntigravityToolIdentity(makeEvent({ rawInput: { Path: "/repo/a.ts" } })),
    ).toEqual({ name: "read_file", kind: "read" });
  });

  it("нормализует CommandLine -> command и Path/Target/Replacement -> diff", () => {
    const cmdCall = makeEvent({
      rawInput: { CommandLine: "yarn test", toolSummary: "Run unit tests" },
    });
    const normCmd = normalizeAntigravityCommandEvent(cmdCall, cmdCall);
    expect(normCmd.kind).toBe("execute");
    expect((normCmd.rawInput as Record<string, unknown>)["command"]).toBe("yarn test");

    const editCall = makeEvent({
      name: "edit_file",
      rawInput: { Path: "/repo/src/index.ts", Target: "const a = 1;", Replacement: "const a = 2;" },
    });
    const normEdit = normalizeAntigravityToolCallEvent(editCall, editCall);
    expect(normEdit.kind).toBe("edit");
    expect((normEdit.rawInput as Record<string, unknown>)["path"]).toBe("/repo/src/index.ts");
    expect(normEdit.content).toEqual([
      {
        type: "diff",
        path: "/repo/src/index.ts",
        oldText: "const a = 1;",
        newText: "const a = 2;",
      },
    ]);
  });

  it("извлекает exitCode и очищает заголовок Created At / Completed At в run_command", () => {
    const completed = makeEvent({
      sessionUpdate: "tool_call_update",
      kind: "execute",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text: "Created At: 2026-11-29T10:55:00+04:00\nCompleted At: 2026-11-29T10:55:02+04:00\nCommand exited with code 0.\n\nCommand output:\nall green\n",
          },
        },
      ],
    });
    expect(parseAntigravityCommandResult(completed)).toEqual({
      exitCode: 0,
      output: "all green\n",
    });

    const emptyOut = makeEvent({
      sessionUpdate: "tool_call_update",
      kind: "execute",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text: "Created At: 2026-11-29T10:55:00+04:00\nCompleted At: 2026-11-29T10:55:01+04:00\nCommand exited with code 2.\n\nNo output from the command.",
          },
        },
      ],
    });
    expect(parseAntigravityCommandResult(emptyOut)).toEqual({
      exitCode: 2,
      output: "",
    });
  });

  it("классифицирует invoke_subagent, update_steps и search_web в нативные карточки BB", () => {
    const subagent = classifyAntigravityToolCall(
      makeEvent({
        name: "invoke_subagent",
        toolCallId: "sub_42",
        rawInput: {
          TypeName: "research",
          Role: "Codebase Researcher",
          Prompt: "Find all usages of ProvidersArea",
        },
      }),
    );
    expect(subagent?.item).toEqual({
      type: "delegation",
      childRef: "sub_42",
      label: "Codebase Researcher",
      summary: "Find all usages of ProvidersArea",
      background: true,
    });

    const steps = classifyAntigravityToolCall(
      makeEvent({
        name: "update_steps",
        rawInput: {
          steps: [
            { title: "Создать каркас", status: "done" },
            { title: "Прогнать тесты", status: "in_progress" },
          ],
        },
      }),
    );
    expect(steps?.item).toEqual({
      type: "planSteps",
      steps: [
        { step: "Создать каркас", status: "completed" },
        { step: "Прогнать тесты", status: "active" },
      ],
    });

    const search = classifyAntigravityToolCall(
      makeEvent({
        name: "search_web",
        rawInput: { query: "agent client protocol spec" },
      }),
    );
    expect(search?.item).toEqual({
      type: "webSearch",
      queries: ["agent client protocol spec"],
    });
  });

  it("улучшает описания моделей и подпись уровня xhigh", () => {
    const model: AvailableModel = {
      id: "gemini-4-neon",
      model: "gemini-4-neon",
      displayName: "Gemini 4 Neon",
      description: "",
      isDefault: true,
      reasoningDiscovery: "known",
      defaultReasoningEffort: "high",
      supportedReasoningEfforts: [
        { reasoningEffort: "high", label: "High", description: "High" },
        { reasoningEffort: "xhigh", label: "Extra", description: "Extra" },
      ],
    };
    const presented = presentAntigravityModel(model);
    expect(presented.description).toContain("Gemini 4");
    expect(presented.supportedReasoningEfforts[1]?.label).toBe("XHigh");
  });
});
