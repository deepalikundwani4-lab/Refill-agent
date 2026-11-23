# Transcript redactions

The `.jsonl` files here are the **complete** Claude Code session transcripts for this project, copied from
`~/.claude/projects/<project-folder>/` by `npm run ai-log` (`tools/redact-logs.ts`). The originals were only
read, never modified. Nothing was removed or summarized: only these values were replaced, in place.

| Replaced | With | Why |
|---|---|---|
| Every email address except `noreply@anthropic.com` (commit trailers) | `<email>` | The author's account email appears in Claude Code's session context |
| The author's macOS username, wherever it appears (file paths, the project folder name, `ls` output) | `user` | Personal |
| The author's full name and each part of it (e.g. from `git log` output) | `<name>` | Personal |
| Claude account and organization UUIDs from session metadata (`accountUuid`, `organizationUuid`) | `<redacted-id>` | They identify the author's Anthropic account |
| Anything shaped like an Anthropic API key (`sk-ant-…`) | `<api-key>` | Safety net. The only matches were a **fake** key in a unit test. No real key ever appeared in the sessions: the key was only checked for presence, never printed |

**Kept:**
- session and request ids;
- the assessment repo's name;
- names already in the repo's git history (the starter commit's author);
- all synthetic patient data from the mock datasets.

**Checks after redaction:** every line still parses as JSON, line counts match the originals, and an
independent re-scan finds zero emails (other than the allowlisted one), usernames, name words, account ids or
key-shaped strings.

**Timing:** the copies were taken while the last session was still running. `npm run ai-log` is re-run
before final submission so the copy includes the end of the session.
