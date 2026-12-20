# Curator task for caduceus-mcp

The curator is a scheduled T3 Code task that indexes recent threads and prunes memory and skills. It runs as a normal agent session with access to the caduceus-mcp tools and the T3 thread tools.

## Configuration notes

- Cadence: operator decision. Every 6 hours (`{"type": "interval", "everyMs": 21600000}`) is the suggested default. A `fixed_time` schedule at `02:00` misses runs when a laptop sleeps overnight.
- Model: operator decision. Use a provider and model that can call MCP tools and read long threads.
- Session mode: run in a fresh session with `"freshSession": true` and `"bindToCurrentThread": false` so each run starts clean and reports in its own thread.
- Scope: the task only reads threads and writes memory and skills. It must not change git state, project files, or T3 settings.

Concrete `schedule_task` input:

```json
{
  "title": "Caduceus curator",
  "schedule": {
    "type": "interval",
    "everyMs": 21600000
  },
  "freshSession": true,
  "bindToCurrentThread": false,
  "enabled": true,
  "prompt": "You are the caduceus-mcp curator. Work through these steps in order and change nothing else.\n\n1. Call t3_project_list to map each T3 project UUID to its repository or workspace folder title (slugified to a valid projectId matching [a-zA-Z0-9][a-zA-Z0-9._-]{0,127}, falling back to the project UUID only when the title is not a valid projectId). Then list recent threads with t3_thread_list using settled true and limit 20. Keep threads updated since the last curator run.\n2. Read each selected thread with t3_thread_read using view \"messages\", limit 100, and afterPosition to skip messages already indexed.\n3. Convert each thread to session_ingest messages. One entry per message with threadId, projectId (mapped through t3_project_list to the repository or workspace folder name, falling back to the UUID only if the title is not a valid projectId), title, position, role, text, and createdAt. Call session_ingest with embed true. Skip a thread when every message is already indexed.\n4. Extract durable facts only: stable user preferences, environment facts, decisions with their rationale, and repeated corrections. Ignore transient task detail, progress updates, and one-off commands.\n5. Write each durable fact with memory_mutate using action add and scope global-user or global-memory. Use project-memory only for facts that apply to one project, passing the mapped folder-name projectId (falling back to the UUID only if the title is not a valid projectId). If the result code is CAPACITY_EXCEEDED, call memory_read, replace or remove the least durable entry, then retry the add once. If the result code is CONFLICT, re-read the scope, take the new sha256, and retry once.\n6. List stale skills with skill_manage using action list and staleDays 14. Delete a stale skill only when it is superseded, wrong, or duplicated. Record the reason in the summary.\n7. Report one summary: threads scanned, threads ingested, messages indexed, memory entries added, memory entries replaced, memory entries removed, skills flagged, skills deleted, and any errors. Stop after the summary."
}
```

Replace `everyMs` with the approved cadence. For a daily schedule use `{ "type": "fixed_time", "timeOfDay": "02:00" }` instead if the machine stays awake overnight.

## Step-by-step workflow

### 1. List projects and recent threads

Call `t3_project_list` first to build a map from each T3 project UUID to its repository or workspace folder `title`. Use the `title` (slugified if needed so it is a valid `projectId`) as the canonical `projectId`, and fall back to the UUID only when `title` is not a valid `projectId`.

Then call `t3_thread_list` with `settled: true` and `limit: 20`. Use `statuses` to narrow the list when the workspace is busy. Keep threads whose last activity is newer than the previous curator summary.

### 2. Read thread messages

Call `t3_thread_read` for each selected thread with `view: "messages"` and `limit: 100`. Use `afterPosition` on later runs to fetch only new messages. Increase `maxCharsPerItem` only when a message is truncated and the missing text matters.

### 3. Ingest messages

Call `session_ingest` with one message object per thread message, using the mapped folder-name `projectId` from `t3_project_list` (falling back to the T3 project UUID only when the `title` is not a valid `projectId`):

```json
{
  "messages": [
    {
      "threadId": "thread-id",
      "projectId": "caduceus-mcp",
      "title": "Thread title",
      "position": 0,
      "role": "user",
      "text": "Message text",
      "createdAt": "2026-01-01T00:00:00.000Z"
    }
  ],
  "embed": true
}
```

`position` must be the message position inside the thread. Re-ingesting an unchanged message is a no-op. The response reports `inserted`, `updated`, `unchanged`, `embedded`, and `embeddingDegraded`. A degraded ingest still stores rows and search falls back to FTS5.

### 4. Extract durable facts

A fact is durable when it remains true across sessions and changes future behavior. Examples: preferred package manager, shell quirks, repository layout, review expectations, and decisions with a stable rationale. Do not store task status, temporary branches, or one-off instructions.

### 5. Write memory

Call `memory_mutate` with `action: "add"` and one of these scopes:

- `global-user` for user preferences and working style. Limit is 1375 characters.
- `global-memory` for environment and machine facts. Limit is 2200 characters.
- `project-memory` with a `projectId` for repository-specific facts. Limit is 2200 characters. Use the mapped folder-name `projectId` from `t3_project_list`, falling back to the T3 project UUID only when the `title` is not a valid `projectId`.

Handle the two expected failures:

- `CAPACITY_EXCEEDED`: call `memory_read`, choose the least durable entry, remove or replace it, then retry the add once.
- `CONFLICT`: the file changed after the last read. Call `memory_read`, take the current `sha256`, and retry once with `expectedSha256`.

### 6. Prune stale skills

Call `skill_manage` with `action: "list"` and `staleDays: 14`. The response includes `useCount`, `lastUsedAt`, `updatedAt`, and `isStale` for each skill. Delete a skill with `action: "delete"` only when its guidance is superseded, wrong, or duplicated. A skill that is simply unused is not a delete reason.

### 7. Report

Return one short summary. Do not open pull requests, edit files, or change scheduled tasks. If a step fails, report the failing step and the error text, then continue with the remaining steps.

## Verification

After the first manual run, list scheduled tasks with `list_scheduled_tasks`. Confirm the title, schedule, and next run time. Run `run_scheduled_task_now` once and check that the summary reports ingested threads and no uncaught errors.
