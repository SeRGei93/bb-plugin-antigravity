import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseAntigravityUsageOutput,
  readAntigravityCredits,
  readAntigravityUsage,
  rememberAntigravityPlanLabel,
  resetUsageMemoForTests,
} from "./usage.js";

const SAMPLE_USAGE_JSON = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  duration_seconds: 0,
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.3375,
              reset_time: "2026-12-03T12:40:20Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.642,
              reset_time: "2026-11-29T10:47:44Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
});

describe("Antigravity Provider Usage", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    resetUsageMemoForTests();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("преобразует группы и бакеты agy /usage в окна ProviderUsageResult (5h перед Weekly)", () => {
    rememberAntigravityPlanLabel("Google AI Ultra");
    const result = parseAntigravityUsageOutput(SAMPLE_USAGE_JSON);
    expect(result).toEqual({
      supported: true,
      usage: {
        status: "ok",
        accountEmail: null,
        planLabel: "Google AI Ultra",
        windows: [
          {
            label: "Gemini · 5h",
            usedPercent: 36,
            resetsAt: "2026-11-29T10:47:44Z",
          },
          {
            label: "Gemini · Weekly",
            usedPercent: 66,
            resetsAt: "2026-12-03T12:40:20Z",
          },
          {
            label: "Claude & GPT · 5h",
            usedPercent: 0,
            resetsAt: null,
          },
          {
            label: "Claude & GPT · Weekly",
            usedPercent: 0,
            resetsAt: null,
          },
        ],
      },
    });
  });

  it("распознаёт код выхода 2 при GEMINI_API_KEY без подписочной квоты", () => {
    const res = parseAntigravityUsageOutput("", {
      exitCode: 2,
      stderr: "Connected with GEMINI_API_KEY, which has no account quota to show.",
    });
    expect(res.supported).toBe(true);
    if (res.supported) {
      expect(res.usage.status).toBe("error");
      if (res.usage.status === "error") {
        expect(res.usage.planLabel).toBe("GEMINI_API_KEY");
        expect(res.usage.message).toMatch(/GEMINI_API_KEY/);
      }
    }
  });

  it("распознаёт состояния unauthenticated и expired", () => {
    const unauth = parseAntigravityUsageOutput("", {
      exitCode: 1,
      stderr: "Error: not logged in. Run `agy acp --login`.",
    });
    expect(unauth).toEqual({
      supported: true,
      usage: { status: "unauthenticated" },
    });

    const expired = parseAntigravityUsageOutput("", {
      exitCode: 1,
      stderr: "OAuth token expired (invalid_grant), please re-authenticate.",
    });
    expect(expired).toEqual({
      supported: true,
      usage: { status: "expired" },
    });
  });

  it("читает /usage и /credits через исполняемый файл agy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bb-agy-usage-"));
    tempDirs.push(dir);
    const fakeAgy = join(dir, "fake-agy.mjs");
    writeFileSync(
      fakeAgy,
      `#!/usr/bin/env node
const cmd = process.argv[process.argv.indexOf("-p") + 1];
if (cmd === "/usage") {
  process.stdout.write(${JSON.stringify(SAMPLE_USAGE_JSON)} + "\\n");
} else if (cmd === "/credits") {
  process.stdout.write(JSON.stringify({ command: { name: "credits", data: { remaining_credits: 42, upgrade_uri: "https://antigravity.google/g1-upgrade" } } }) + "\\n");
}
`,
      "utf8",
    );
    chmodSync(fakeAgy, 0o755);

    const [usage, credits] = await Promise.all([
      readAntigravityUsage({ agyExecutable: fakeAgy, bypassCache: true }),
      readAntigravityCredits({ agyExecutable: fakeAgy }),
    ]);

    expect(usage.supported && usage.usage.status).toBe("ok");
    expect(credits).toEqual({
      remainingCredits: 42,
      upgradeUri: "https://antigravity.google/g1-upgrade",
    });
  });
});
