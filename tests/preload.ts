/**
 * Loaded before every test file (bunfig.toml). The variables that tell construkt it
 * runs in CI or a cloud agent's sandbox are cleared, so the output tests expect is
 * the same on a laptop, in GitHub Actions and in a cloud session. Tests of that
 * detection pass their own variables instead. Child processes started by the tests
 * inherit the cleared environment.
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
]) {
  delete process.env[name];
}
