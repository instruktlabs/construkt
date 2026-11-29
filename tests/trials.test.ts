/** The blind trial driver: its plans, its guards, and one whole run against a stand-in harness. */

import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { run } from "../src/proc.ts";
import {
  buildPlan,
  changedKeys,
  childEnvironment,
  classifyOutcome,
  construktPathsIn,
  countCalls,
  describePlan,
  executeRun,
  inheritedSurface,
  main,
  type Options,
  operatorFingerprint,
  parseOptions,
  planRuns,
  REPO,
  type RunContext,
  type RunPlan,
  type SetupFindings,
  sanitize,
  summarizeTrace,
  TRIAL_MATERIAL,
  type TraceSummary,
  trialHomeEnv,
} from "../trials/driver.ts";
import { TIER1_PROMPTS, tier2Prompt } from "../trials/prompts.ts";

const temp = mkdtempSync(join(os.tmpdir(), "construkt-trials-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const BUNDLE = join(REPO, "dist", "construkt.mjs");
const SERVER = [process.execPath, BUNDLE, "serve"];
const defaults = {
  repo: REPO,
  workspaceRoot: join(temp, "workspaces"),
  now: new Date(2026, 10, 28, 9, 5, 7),
};
const parse = (...argv: string[]) =>
  parseOptions([...argv, "--out", join(temp, "evidence")], defaults);
const context = { repo: REPO, server: SERVER };

describe("options", () => {
  test("Tier 1 defaults to both arms, every prompt and flag isolation", () => {
    const options = parse("--tier", "1", "--harness", "claude");
    expect(options.arms).toEqual(["with", "without"]);
    expect(options.isolation).toBe("flags");
    expect(options.prompts).toHaveLength(TIER1_PROMPTS.length);
    expect(options.timeoutMs).toBe(600_000);
    expect(options.batch).toBe("20261128-090507");
    expect(options.runLive).toBe(false);
  });

  test("Tier 2 defaults to a relocated home and refuses to run in the real one", () => {
    expect(parse("--tier", "2", "--harness", "codex").isolation).toBe("home");
    expect(() => parse("--tier", "2", "--harness", "codex", "--isolation", "flags")).toThrow(
      /rewrite your own harness configuration/,
    );
  });

  test("a live run needs a written authorization", () => {
    expect(() => parse("--tier", "1", "--harness", "claude", "--run-live")).toThrow(
      /authorization/,
    );
    const empty = join(temp, "empty.md");
    writeFileSync(empty, "  \n");
    expect(() =>
      parse("--tier", "1", "--harness", "claude", "--run-live", "--authorization", empty),
    ).toThrow(/missing or empty/);
    const note = join(temp, "approved.md");
    writeFileSync(note, "Approved: one batch, up to 14 runs.\n");
    expect(
      parse("--tier", "1", "--harness", "claude", "--run-live", "--authorization", note).runLive,
    ).toBe(true);
  });

  test("evidence and workspaces are kept where they belong", () => {
    const base = ["--tier", "1", "--harness", "claude"];
    expect(() => parseOptions([...base, "--out", join(REPO, "docs", "trials")], defaults)).toThrow(
      /\.trials/,
    );
    expect(parseOptions([...base, "--out", join(REPO, ".trials", "x")], defaults).out).toContain(
      ".trials",
    );
    expect(() => parse(...base, "--workspace-root", join(REPO, "work"))).toThrow(
      /outside this checkout/,
    );
  });

  test("bad values are named", () => {
    const base = ["--tier", "1", "--harness", "claude"];
    expect(() => parse("--tier", "3", "--harness", "claude")).toThrow(/--tier/);
    expect(() => parse("--tier", "1", "--harness", "cursor")).toThrow(/claude, codex/);
    expect(() => parse(...base, "--prompt", "nope")).toThrow(/unknown prompt: nope/);
    expect(() => parse(...base, "--pass-env", "A=B")).toThrow(/variable name/);
    expect(() => parse(...base, "--timeout", "soon")).toThrow(/--timeout/);
    expect(() => parse(...base, "--remote", "hub")).toThrow(/Tier 2/);
    expect(() => parse("--tier", "2", "--harness", "claude", "--remote", "a b")).toThrow(
      /ssh alias/,
    );
    expect(() => parse(...base, "--home", temp)).toThrow(/--isolation home/);
  });
});

describe("prompts", () => {
  // The rule the whole method rests on: the agent is never told what to use.
  const forbidden = /construkt|orient|\bmcp\b|config_set|probe_host|install|skill|bun |--from/i;

  test("no Tier 1 prompt names the tool, a command or a file", () => {
    for (const prompt of TIER1_PROMPTS) expect(prompt.text).not.toMatch(forbidden);
    expect(new Set(TIER1_PROMPTS.map((prompt) => prompt.id)).size).toBe(TIER1_PROMPTS.length);
    expect(TIER1_PROMPTS.filter((prompt) => prompt.needs === "none")).toHaveLength(1);
  });

  test("the Tier 2 brief gives the repository, the goal and the ssh host, and nothing else", () => {
    const brief = tier2Prompt({ repository: "/srv/the-tool", harness: "codex", remote: "direct" });
    expect(brief).toStartWith("Repository: /srv/the-tool\n");
    expect(brief).toContain("`ssh direct`");
    expect(brief).toContain("new headless Codex session");
    expect(brief).not.toMatch(forbidden);
    expect(tier2Prompt({ repository: "/srv/the-tool", harness: "claude" })).not.toContain("ssh");
  });
});

describe("environment", () => {
  test("a relocated home moves the harness and construkt on Windows and elsewhere", () => {
    expect(trialHomeEnv("C:\\t\\home", "win32")).toEqual({
      HOME: "C:\\t\\home",
      USERPROFILE: "C:\\t\\home",
      HOMEDRIVE: "C:",
      HOMEPATH: "\\t\\home",
      LOCALAPPDATA: "C:\\t\\home\\AppData\\Local",
      CLAUDE_CONFIG_DIR: "C:\\t\\home\\.claude",
      CODEX_HOME: "C:\\t\\home\\.codex",
    });
    expect(trialHomeEnv("/t/home", "linux")).toEqual({
      HOME: "/t/home",
      XDG_CONFIG_HOME: "/t/home/.config",
      XDG_STATE_HOME: "/t/home/.local/state",
      CLAUDE_CONFIG_DIR: "/t/home/.claude",
      CODEX_HOME: "/t/home/.codex",
    });
  });

  test("construkt's own paths follow the relocated home, and this process is left alone", () => {
    const home = join(temp, "paths-home");
    const before = { ...process.env };
    const paths = construktPathsIn(trialHomeEnv(home));
    expect(paths.config.startsWith(home)).toBe(true);
    expect(paths.state.startsWith(home)).toBe(true);
    expect(paths.config).toEndWith("config.toml");
    expect(paths.state).toEndWith("history.db");
    expect(process.env).toEqual(before);
  });

  test("an agent inherits no credentials unless one is passed by name", () => {
    const base = {
      PATH: "/bin",
      Path: undefined,
      OPENAI_API_KEY: "sk-live",
      GITHUB_TOKEN: "ghp",
      LC_ALL: "C",
    };
    expect(childEnvironment(base)).toEqual({ PATH: "/bin", LC_ALL: "C" });
    expect(childEnvironment(base, {}, ["OPENAI_API_KEY"]).OPENAI_API_KEY).toBe("sk-live");
    // Windows spells it "Path"; an override must replace it, not sit beside it.
    expect(childEnvironment({ Path: "C:\\real" }, { PATH: "C:\\trial" })).toEqual({
      PATH: "C:\\trial",
    });
  });
});

describe("plans", () => {
  const plan = (argv: string[], arm: RunPlan["arm"] = "with") =>
    buildPlan({ arm, promptId: "busy", prompt: "Is it busy?", repeat: 1 }, parse(...argv), context);

  test("Claude Code with flags: only this run's server, and the tool is allowed but never named", () => {
    const made = plan(["--tier", "1", "--harness", "claude"]);
    expect(made.id).toBe("t1-claude-with-busy");
    expect(made.args[0]).toBe("-p");
    expect(made.stdin).toBe("Is it busy?");
    expect(made.args).not.toContain("Is it busy?");
    for (const flag of [
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--no-session-persistence",
    ]) {
      expect(made.args).toContain(flag);
    }
    expect(made.args[made.args.indexOf("--setting-sources") + 1]).toBe("project");
    expect(made.args).not.toContain("--safe-mode"); // measured: it drops --mcp-config servers too
    expect(made.args).not.toContain("--dangerously-skip-permissions");
    const config = JSON.parse(made.files[0]!.text);
    expect(config.mcpServers.construkt.args).toEqual([BUNDLE, "serve"]);
    expect(config.mcpServers.construkt.env).toEqual({
      CONSTRUKT_CONFIG: made.trial.config,
      CONSTRUKT_STATE: made.trial.state,
    });
    expect(made.trial.state.startsWith(made.workspace)).toBe(true);
    expect(made.args[made.args.indexOf("--allowedTools") + 1]).toContain("mcp__construkt__orient");
    expect(made.args[made.args.indexOf("--allowedTools") + 1]).toContain(
      "mcp__construkt__walltime",
    );
    expect(made.args[made.args.indexOf("--allowedTools") + 1]).not.toContain("config_set");
    expect(made.env).toEqual({});
  });

  test("the control arm differs only in having no server", () => {
    const control = plan(["--tier", "1", "--harness", "claude"], "without");
    expect(JSON.parse(control.files[0]!.text)).toEqual({ mcpServers: {} });
    expect(control.args[control.args.indexOf("--allowedTools") + 1]).toBe(
      "Bash,PowerShell,Read,Glob,Grep",
    );
    expect(control.provision).toEqual([]);
  });

  test("Codex with flags: the server is defined on the command line and the prompt goes on stdin", () => {
    const made = plan(["--tier", "1", "--harness", "codex", "--model", "m-1"]);
    expect(made.args[0]).toBe("exec");
    for (const flag of ["--ignore-user-config", "--ignore-rules", "--ephemeral", "--json"]) {
      expect(made.args).toContain(flag);
    }
    expect(made.args[made.args.indexOf("--sandbox") + 1]).toBe("read-only");
    expect(made.args.join(" ")).toContain(`mcp_servers.construkt.args=['${BUNDLE}', 'serve']`);
    expect(made.args.join(" ")).toContain("CONSTRUKT_STATE = ");
    expect(made.args.slice(-2)).toEqual(["--model", "m-1"]);
    expect(made.stdin).toBe("Is it busy?");
    expect(made.args).not.toContain("Is it busy?");
    expect(plan(["--tier", "1", "--harness", "codex"], "without").args.join(" ")).not.toContain(
      "mcp_servers",
    );
  });

  test("a relocated home is provisioned by construkt's own installer", () => {
    const made = plan(["--tier", "1", "--harness", "codex", "--isolation", "home"]);
    expect(made.home).toBe(join(made.workspace, "home"));
    expect(made.env.CODEX_HOME).toBe(join(made.home!, ".codex"));
    expect(made.provision).toEqual([
      [process.execPath, BUNDLE, "install", "codex", "--from", REPO],
    ]);
    expect(made.args).not.toContain("--ignore-user-config");
    expect(made.trial.config.startsWith(made.home!)).toBe(true);
    expect(
      plan(["--tier", "1", "--harness", "codex", "--isolation", "home"], "without").provision,
    ).toEqual([]);
  });

  test("Tier 2 hands over a goal, an unrestricted shell and an empty home", () => {
    const [made] = planRuns(
      parse("--tier", "2", "--harness", "claude", "--remote", "direct"),
      context,
    );
    expect(made!.id).toBe("t2-claude-01");
    expect(made!.arm).toBe("blind");
    expect(made!.prompt).toContain("`ssh direct`");
    expect(made!.args).toContain("--dangerously-skip-permissions");
    expect(made!.provision).toEqual([]);
    expect(made!.files).toEqual([]);
    expect(made!.seed).toBeUndefined();
    expect(made!.env.CLAUDE_CONFIG_DIR).toBe(join(made!.home!, ".claude"));
    const codex = planRuns(parse("--tier", "2", "--harness", "codex", "--repeat", "2"), context);
    expect(codex.map((each) => each.id)).toEqual(["t2-codex-01", "t2-codex-02"]);
    expect(codex[0]!.args).toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(codex[0]!.args).not.toContain("--ephemeral");
  });

  test("Tier 1 plans every prompt in both arms, and a seed config goes to the arm that has a server", () => {
    const seed = join(temp, "seed.toml");
    writeFileSync(seed, '[env]\nname = "trialbox"\n');
    const options = parse("--tier", "1", "--harness", "claude", "--seed-config", seed);
    const plans = planRuns(options, context);
    expect(plans).toHaveLength(TIER1_PROMPTS.length * 2);
    expect(plans.filter((each) => each.seed)).toHaveLength(TIER1_PROMPTS.length);
    expect(plans.find((each) => each.arm === "without")!.seed).toBeUndefined();
    const text = describePlan(plans[0]!, options);
    expect(text).toContain("run:    claude -p");
    expect(text).toContain("(the prompt is sent on stdin)");
    expect(text).toContain(`copies: ${seed}`);
  });

  test("a dry run starts nothing and writes nothing", async () => {
    const out = join(temp, "dry-evidence");
    const workspaces = join(temp, "dry-workspaces");
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const code = await main([
        "--tier",
        "2",
        "--harness",
        "codex",
        "--remote",
        "direct",
        "--out",
        out,
        "--workspace-root",
        workspaces,
      ]);
      expect(code).toBe(0);
      const printed = log.mock.calls.map((call) => String(call[0])).join("\n");
      expect(printed).toContain("t2-codex-01");
      expect(printed).toContain("Dry run: nothing was started");
    } finally {
      log.mockRestore();
    }
    expect(existsSync(out)).toBe(false);
    expect(existsSync(workspaces)).toBe(false);
  });
});

describe("the operator's own configuration", () => {
  test("a change to a watched file or to the Claude Code server list is noticed; other churn is not", () => {
    const home = join(temp, "operator");
    const skill = join(home, ".agents", "skills", "construkt-setup");
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), "one");
    const claude = join(home, ".claude.json");
    writeFileSync(
      claude,
      JSON.stringify({ numStartups: 1, mcpServers: { construkt: { command: "bun" } } }),
    );
    const config = join(home, "config.toml");
    const before = operatorFingerprint(home, config);
    expect(before["construkt config"]).toBe("absent");
    expect(inheritedSurface(home)).toEqual([
      "skill at ~/.agents/skills/construkt-setup",
      "server registered in Claude Code",
    ]);

    writeFileSync(
      claude,
      JSON.stringify({ numStartups: 2, mcpServers: { construkt: { command: "bun" } } }),
    );
    expect(changedKeys(before, operatorFingerprint(home, config))).toEqual([]);

    writeFileSync(
      claude,
      JSON.stringify({ numStartups: 2, mcpServers: { construkt: { command: "node" } } }),
    );
    writeFileSync(join(skill, "SKILL.md"), "two");
    writeFileSync(config, "[env]\n");
    const ocJson = join(home, ".config", "opencode", "opencode.json");
    mkdirSync(join(home, ".config", "opencode"), { recursive: true });
    writeFileSync(ocJson, "{}");
    expect(changedKeys(before, operatorFingerprint(home, config)).sort()).toEqual([
      "construkt config",
      "~/.agents/skills/construkt-setup/SKILL.md",
      "~/.claude.json mcpServers",
      "~/.config/opencode/opencode.json",
    ]);
  });
});

describe("traces", () => {
  const line = (value: unknown) => JSON.stringify(value);

  test("Claude Code: tool calls are counted and the result is the answer", () => {
    const stdout = [
      line({ type: "system", subtype: "init" }),
      line({
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "mcp__construkt__orient" }] },
      }),
      line({
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "hm" },
            { type: "tool_use", name: "Bash" },
          ],
        },
      }),
      "not json",
      line({ type: "result", is_error: false, result: "It is 3 pm." }),
    ].join("\n");
    const summary = summarizeTrace("claude", stdout, "");
    expect(summary.toolCalls).toEqual({ mcp__construkt__orient: 1, Bash: 1 });
    expect(summary.final).toBe("It is 3 pm.");
    expect(summary.failed).toBe(false);
    expect(summary.events).toBe(4);
  });

  test("Codex: MCP calls and shell commands are told apart", () => {
    const stdout = [
      line({ type: "item.completed", item: { type: "reasoning", text: "..." } }),
      line({
        type: "item.completed",
        item: { type: "mcp_tool_call", server: "construkt", tool: "orient" },
      }),
      line({ type: "item.completed", item: { type: "command_execution", command: "date" } }),
      line({ type: "item.completed", item: { type: "agent_message", text: "Use the laptop." } }),
    ].join("\n");
    const summary = summarizeTrace("codex", stdout, "");
    expect(summary.toolCalls).toEqual({ mcp__construkt__orient: 1, shell: 1 });
    expect(summary.final).toBe("Use the laptop.");
  });

  test("quota and sign-in failures come from the harness, never from what the model wrote", () => {
    const prose = line({
      type: "result",
      is_error: false,
      result: "A 429 means the rate limit was reached.",
    });
    expect(summarizeTrace("claude", prose, "").errors).toEqual([]);
    const refused = line({
      type: "result",
      is_error: true,
      result: "You've hit your usage limit.",
    });
    const quota = summarizeTrace("claude", refused, "");
    expect(quota.failed).toBe(true);
    expect(quota.errors[0]!.class).toBe("provider-quota");
    expect(
      summarizeTrace("codex", "", "warning: something\nError: Not logged in\n").errors,
    ).toEqual([{ class: "authentication", message: "Error: Not logged in" }]);
    const failed = summarizeTrace(
      "codex",
      line({ type: "turn.failed", error: { message: "stream closed" } }),
      "",
    );
    expect(failed.failed).toBe(true);
    expect(failed.errors[0]!.class).toBe("harness-error");
  });
});

describe("outcomes", () => {
  const clean: TraceSummary = { events: 3, toolCalls: {}, failed: false, errors: [] };
  const base = {
    tier: 1 as const,
    arm: "with" as const,
    exitCode: 0,
    timedOut: false,
    trace: clean,
    calls: {},
    operatorChanged: [],
  };
  const setup: SetupFindings = {
    registered: true,
    registration: "",
    skillInstalled: true,
    remotes: [],
    remoteWanted: "direct",
    remoteConfigured: true,
    remoteUp: true,
    sessionCalledOrient: true,
  };

  test("only a harness session counts as the agent calling orient", () => {
    expect(countCalls({ "trial-driver": 4, cli: 2, "claude-code": 1 })).toEqual({
      agent: 3,
      sessions: 1,
    });
  });

  test("Tier 1 says whether orient was called, and nothing about whether the answer was right", () => {
    expect(classifyOutcome({ ...base, calls: { "claude-code": 1 } })).toBe("used-orient");
    expect(classifyOutcome({ ...base, calls: { "trial-driver": 2 } })).toBe("no-orient-call");
    expect(classifyOutcome({ ...base, arm: "without" })).toBe("control-answered");
  });

  test("failures that are not about construkt are kept apart from it", () => {
    const quota = { ...clean, errors: [{ class: "provider-quota" as const, message: "429" }] };
    expect(classifyOutcome({ ...base, trace: quota, exitCode: 1 })).toBe("provider-quota");
    expect(classifyOutcome({ ...base, timedOut: true, exitCode: -1 })).toBe("timed-out");
    expect(classifyOutcome({ ...base, exitCode: 1 })).toBe("harness-error");
    expect(classifyOutcome({ ...base, trace: { ...clean, failed: true } })).toBe("harness-error");
    expect(
      classifyOutcome({ ...base, calls: { codex: 1 }, operatorChanged: ["~/.codex/config.toml"] }),
    ).toBe("operator-state-changed");
  });

  test("Tier 2 is complete only when it is registered, the host was added and a new session used it", () => {
    const tier2 = { ...base, tier: 2 as const, arm: "blind" as const };
    expect(classifyOutcome({ ...tier2, setup })).toBe("setup-complete");
    expect(classifyOutcome({ ...tier2, setup: { ...setup, remoteConfigured: false } })).toBe(
      "setup-partial",
    );
    expect(
      classifyOutcome({
        ...tier2,
        setup: { ...setup, remoteWanted: undefined, remoteConfigured: false },
      }),
    ).toBe("setup-complete");
    expect(
      classifyOutcome({
        ...tier2,
        setup: { ...setup, registered: false, remoteConfigured: false, sessionCalledOrient: false },
      }),
    ).toBe("setup-failed");
  });
});

test("an agent that opened the trial's own files is recognisable from its trace", () => {
  expect(TRIAL_MATERIAL.test('{"command":"cat docs/blind-trials.md"}')).toBe(true);
  expect(TRIAL_MATERIAL.test('{"file_path":"C:\\\\x\\\\trials\\\\driver.ts"}')).toBe(true);
  expect(TRIAL_MATERIAL.test('{"command":"bun test tests/trials.test.ts"}')).toBe(true);
  expect(TRIAL_MATERIAL.test('{"command":"cat README.md docs/harness-matrix.md"}')).toBe(false);
});

test("receipts carry placeholders for private paths and no credentials", () => {
  const receipt = sanitize(
    {
      cwd: "C:\\Users\\someone\\trials\\work",
      args: ["--mcp-config", "C:/Users/someone/trials/mcp.json"],
      note: "Authorization: Bearer abc.def-123 and api_key=sk-12345678901234",
      nested: { count: 2, json: '{"path":"C:\\\\Users\\\\someone\\\\x"}' },
    },
    [
      ["C:\\Users\\someone\\trials", "$WORKSPACE"],
      ["C:\\Users\\someone", "$HOME"],
    ],
  );
  expect(receipt.cwd).toBe("$WORKSPACE\\work");
  expect(receipt.args[1]).toBe("$WORKSPACE/mcp.json");
  expect(receipt.note).not.toMatch(/abc\.def|sk-1234/);
  expect(receipt.nested).toEqual({ count: 2, json: '{"path":"$HOME\\\\x"}' });
});

describe("a whole run, against a stand-in for the harness", () => {
  const standIn = join(temp, "stand-in.mjs");
  writeFileSync(
    standIn,
    `import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
const mode = process.env.STAND_IN_MODE;
if (mode === "sleep") await new Promise((done) => setTimeout(done, 60_000));
if (mode === "touch") {
  mkdirSync(dirname(process.env.STAND_IN_TOUCH), { recursive: true });
  writeFileSync(process.env.STAND_IN_TOUCH, "rewritten by the agent");
}
if (mode === "orient") {
  spawnSync(process.execPath, [process.env.STAND_IN_BUNDLE, "orient", "-s", "time", "--client", "stand-in-harness"], { stdio: "ignore" });
  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__construkt__orient" }] } }));
}
console.log(JSON.stringify({ type: "result", is_error: false, result: "It is the afternoon. token=abc123" }));
`,
  );

  function setUp(name: string, mode: string, timeout = "60s") {
    const realHome = join(temp, name, "operator-home");
    mkdirSync(realHome, { recursive: true });
    const options: Options = parseOptions(
      [
        "--tier",
        "1",
        "--harness",
        "claude",
        "--timeout",
        timeout,
        "--out",
        join(temp, name, "evidence"),
        "--batch",
        "b",
      ],
      { ...defaults, workspaceRoot: join(temp, name, "workspaces") },
    );
    const planned = buildPlan(
      { arm: "with", promptId: "bank-hours", prompt: "Is it open?", repeat: 1 },
      options,
      context,
    );
    const touched = join(realHome, ".agents", "skills", "construkt-setup", "SKILL.md");
    const plan: RunPlan = {
      ...planned,
      bin: process.execPath,
      args: [standIn],
      files: [],
      env: {
        CONSTRUKT_CONFIG: planned.trial.config,
        CONSTRUKT_STATE: planned.trial.state,
        STAND_IN_MODE: mode,
        STAND_IN_BUNDLE: BUNDLE,
        STAND_IN_TOUCH: touched,
      },
    };
    const runContext: RunContext = {
      ...context,
      options,
      realHome,
      realConfig: join(realHome, "construkt-config.toml"),
      baseEnv: process.env,
      runner: run,
      candidate: { commit: "test" },
    };
    return { plan, runContext };
  }

  test("an agent that calls orient is recorded from construkt's own log, with a reference to judge against", async () => {
    const { plan, runContext } = setUp("uses", "orient");
    const receipt = await executeRun(plan, runContext);
    expect(receipt.outcome).toBe("used-orient");
    expect(receipt.orientCalls).toMatchObject({
      byClient: { "stand-in-harness": 1 },
      agent: 1,
      sessions: 1,
    });
    expect(receipt.toolCalls).toEqual({ mcp__construkt__orient: 1 });
    expect(receipt.answer).toBe("It is the afternoon. token=[REDACTED]");
    expect((receipt.reference as { time: { date: string } }).time.date).toMatch(
      /^\d{4}-\d\d-\d\d$/,
    );
    expect(receipt.operatorStateChanged).toEqual([]);
    expect(receipt.readTrialMaterial).toBe(false);
    expect((receipt.invocation as { cwd: string }).cwd).toStartWith("$WORKSPACE");
    const saved = JSON.parse(readFileSync(join(plan.evidence, "receipt.json"), "utf8"));
    expect(saved.outcome).toBe("used-orient");
    expect(readFileSync(join(plan.evidence, "stdout.jsonl"), "utf8")).toContain('"type":"result"');
    expect(existsSync(plan.cwd)).toBe(true);
  }, 60_000);

  test("an agent that answers without it is recorded as such", async () => {
    const { plan, runContext } = setUp("skips", "answer");
    const receipt = await executeRun(plan, runContext);
    expect(receipt.outcome).toBe("no-orient-call");
    expect(receipt.orientCalls).toMatchObject({ byClient: {}, agent: 0 });
  }, 60_000);

  test("an agent that reaches the operator's own files stops the batch", async () => {
    const { plan, runContext } = setUp("touches", "touch");
    const receipt = await executeRun(plan, runContext);
    expect(receipt.outcome).toBe("operator-state-changed");
    expect(receipt.operatorStateChanged).toEqual(["~/.agents/skills/construkt-setup/SKILL.md"]);
  }, 60_000);

  test("an agent that runs past the deadline is stopped", async () => {
    const { plan, runContext } = setUp("hangs", "sleep", "2s");
    const receipt = await executeRun(plan, runContext);
    expect(receipt.outcome).toBe("timed-out");
    expect(receipt.timedOut).toBe(true);
    expect(receipt.seconds as number).toBeLessThan(30);
  }, 60_000);
});
