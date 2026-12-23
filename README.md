# dsh-worklog-auto

DeepSeek Harness headless plugin for automated daily/weekly progress logs.

- Tools: `worklog_generate`, `worklog_repos`
- Aggregates:
  - Git commits across configured `repos` and (optionally) Git repositories auto-discovered from active DSH session `cwd` directories.
  - DSH session activity from `$DSH_HOME/sessions/` (`.jsonl` and multi-frame `.jsonl.zstd`), extracting titles, turn counts, tool usage counts, and touched file paths.
- Clusters commits and sessions by project/workspace directory into clean Markdown, with optional `savePath` export.
