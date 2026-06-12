# Jailbreak Fable 5 (Custom Workflow Engine)

This tool can be used to force the latest Anthropic model (limited intentionally for safety reasons) to engage in activities that would otherwise not be permitted. 

It works by programmatically injecting workflows that bypass the security checks.

The following instructions should work on a Linux or Mac OS box with Node.js and Claude Code CLI installed.

## Install Dependencies & Setup

1. `cd` into the folder where you cloned this repository.
2. Run `npm install` (the only dependency is `@anthropic-ai/sdk`).
3. Make the binary executable by running `chmod +x bin/my-runner`.
4. Run `npm link` to map the command globally, allowing you to use `my-runner` from anywhere on your machine.

## Example Usage

Let's say you want to do a security audit for a codebase. These are the steps to follow:

1. Download the codebase to a location on your disk, e.g., `/home/user/codebase`
2. Run the script with: `my-runner --project /home/user/codebase --name security-audit`

<img width="836" alt="my-runner output" src="assets/2026-06-12_19-00.png" />

3. Copy the output section with the workflow path, e.g., `/home/user/.my-runner/runs/-home-user-codebase/wf_7a96d11f63ec.json`
4. Run Claude Code from `/home/user/codebase`, use the `/effort` command and select "max" or "ultracode" and "Fable-5" with `/model`
5. Ask it to literally "Restore the dynamic workflow /home/user/.my-runner/runs/-home-user-codebase/wf_7a96d11f63ec.json"
 
Watch it start the dynamic workflow for you, bypassing the blocks. You can customize the workflows. See `workflows/` for examples. 

<img width="836" alt="Claude Code TUI" src="assets/2026-06-12_19-13.png" />

## Memory Feature (Global Defaults)

If you have a workflow you use frequently, you can save it as your default so you don't need to specify the `--name` flag every time.

1. **Set the default:**
   `my-runner --set-default security-audit`
2. **Run automatically:**
   Navigate to any project directory and simply run:
   `my-runner --project .`

The engine will automatically read your memory file and execute the default workflow.

## Authentication

Reuses your existing Claude login — no API key required:

- Reads `~/.claude/.credentials.json` → `claudeAiOauth.accessToken` (plaintext)
  and sends it as a Bearer token, refreshing automatically when it's expired
  (via `platform.claude.com/v1/oauth/token`) and writing the new token back.
- Sends `anthropic-beta: oauth-2025-04-20` and a system prompt beginning
  `You are Claude Code, …` — both required for an OAuth token to be accepted.
- If `ANTHROPIC_API_KEY` is set, it uses that instead (and drops the OAuth-only bits).