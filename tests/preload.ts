/**
 * Loaded before every test file (bunfig.toml). The variables that tell construkt it
 * runs in CI or a cloud agent's sandbox, or which agent session and model called
 * it, are cleared, so the output tests expect is the same on a laptop, in GitHub
 * Actions, in a cloud session and inside an agent. Tests of that detection pass
 * their own variables instead. Child processes started by the tests inherit the
 * cleared environment.
 */

for (const name of [
  "CI",
  "GITHUB_ACTIONS",
  "RUNNER_ENVIRONMENT",
  "CODESPACES",
  "CLAUDE_CODE_REMOTE",
  "COPILOT_AGENT_PROMPT",
  "COPILOT_AGENT_SESSION_ID",
  "GITHUB_COPILOT_API_TOKEN",
  "CURSOR_AGENT_SOCKET",
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
  "GEMINI_SESSION_ID",
  "CONSTRUKT_CLIENT",
  "CONSTRUKT_MODEL",
  "CONSTRUKT_SESSION",
]) {
  delete process.env[name];
}
