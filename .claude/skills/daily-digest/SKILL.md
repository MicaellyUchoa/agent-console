---
name: daily-digest
description: Use when the user runs /daily-digest or asks to generate their daily async update. Aggregates yesterday's work from Jira, GitHub, Google Calendar, local git repos, and Claude session memory, then sends a draft to Slack DM.
---

# Daily Digest Skill

Generate the user's daily async update for #tribo-credito-daily by aggregating data from all work sources and sending a formatted draft to the user's Slack DM.

You MUST follow these steps exactly, in order.

## Installation

Copy this file to your Claude Code commands directory so it's available as `/daily-digest`:

```bash
# User-level (available everywhere)
mkdir -p ~/.claude/commands
cp docs/daily-digest-skill.md ~/.claude/commands/daily-digest.md

# Or project-level (available only in this project)
mkdir -p .claude/commands
cp docs/daily-digest-skill.md .claude/commands/daily-digest.md
```

Then open a new terminal and run `/daily-digest`.

## Prerequisites

This skill requires:
- **Atlassian MCP** (Jira access)
- **GitHub MCP** (commits, PRs, reviews)
- **Slack MCP** (read channel, send messages)
- **Google Workspace CLI** (`gws` v0.7.0 with `gws auth login` completed) — optional, skipped if unavailable

## Step 1: Discover User Identity

Resolve the current user's identity across all platforms. Run these in parallel:

1. **GitHub**: Call `mcp__github__get_me` — extract `login` (username)
2. **Jira**: Call `mcp__atlassian__getAccessibleAtlassianResources` — extract the first resource's `id` (cloud ID) and `url` (Jira site, e.g. `https://suaempresa.atlassian.net`)
3. **Slack**: Call `mcp__plugin_slack_slack__slack_read_user_profile` (no user_id) — extract the user's `id` (for self-DM)

Store these as `GITHUB_USER`, `JIRA_CLOUD_ID`, `JIRA_SITE` and `SLACK_USER_ID`.

Also determine the GitHub org (`GITHUB_ORG`) by checking the user's recent repos; if it is ambiguous, ask once.

## Step 2: Determine the Date Range

1. Get today's day of the week. **Do NOT assume the day from context or memory — compute it explicitly.** Run `date +%A` via Bash to get the actual day of the week, then use that result to pick the correct rule below.
2. Apply these rules:
   - **Tuesday through Friday**: the date range covers the **previous day only**. Set `START_DATE` to yesterday, `END_DATE` to today (exclusive upper bound).
   - **Monday**: the date range covers **Thursday and Friday**. Set `START_DATE` to last Thursday, `END_DATE` to last Saturday (exclusive upper bound). There is no daily on Friday, so Monday must account for Thursday's work too.
3. All dates must be formatted as `YYYY-MM-DD`.
4. For the Slack header:
   - Monday: use `:trophy: *Conquista de Quinta e Sexta:*`
   - Tuesday-Friday: use `:trophy: *Conquista de Ontem:*`

## Step 3: Load MCP Tools

Use `ToolSearch` to load these tools:
- `select:mcp__atlassian__searchJiraIssuesUsingJql,mcp__github__search_pull_requests,mcp__plugin_slack_slack__slack_send_message,mcp__plugin_slack_slack__slack_search_public,mcp__plugin_slack_slack__slack_read_thread`

## Step 4: Read the Daily Channel for Style Reference

Fetch the most recent daily bot message and its thread replies from `#tribo-credito-daily` to understand the current format and team style.

1. Search for the latest bot message:
   - Call `mcp__plugin_slack_slack__slack_search_public` with:
     - `query`: `BOM DIA Daily Async in:tribo-credito-daily`
     - `include_bots`: true
     - `limit`: 1
     - `sort`: `timestamp`
     - `sort_dir`: `desc`
     - `response_format`: `detailed`

2. Read the thread replies to see how colleagues respond:
   - Call `mcp__plugin_slack_slack__slack_read_thread` with the channel ID and message_ts from the search result
   - `limit`: 15
   - `response_format`: `concise`

3. Use these responses as a style reference — match the tone, formatting, and level of detail that the team uses. Pay attention to how initiative tags are written and how achievements are phrased.

## Step 5: Fetch Work Data (run ALL in parallel)

Issue all data-fetching calls simultaneously. There are 7 parallel data sources.

### 5a. Jira — Cards Updated in Date Range

Call `mcp__atlassian__searchJiraIssuesUsingJql` with:
- `cloudId`: value of `JIRA_CLOUD_ID`
- `jql`: `assignee = currentUser() AND updated >= "START_DATE" AND updated < "END_DATE" ORDER BY updated DESC`
- `fields`: `["summary", "status", "issuetype", "parent", "labels", "project"]`
- `maxResults`: `50`

### 5b. Jira — In Progress + Unfinished Work (for today's mission)

Call `mcp__atlassian__searchJiraIssuesUsingJql` with:
- `cloudId`: value of `JIRA_CLOUD_ID`
- `jql`: `assignee = currentUser() AND status in ("In Progress", "To Do", "Em andamento", "A fazer", "Em desenvolvimento", "Code Review", "GQ") ORDER BY status ASC, priority DESC`
- `fields`: `["summary", "status", "issuetype", "parent", "labels", "project"]`
- `maxResults`: `20`

### 5c. GitHub — PRs Authored + PRs Reviewed

Make two calls to `mcp__github__search_pull_requests`:

**Authored PRs:**
- `query`: `author:GITHUB_USER org:GITHUB_ORG updated:START_DATE..END_DATE_INCLUSIVE`

**Reviewed PRs:**
- `query`: `reviewed-by:GITHUB_USER org:GITHUB_ORG updated:START_DATE..END_DATE_INCLUSIVE`

For the GitHub date range, use `START_DATE..END_DATE_INCLUSIVE` where `END_DATE_INCLUSIVE` is the last day of the range (not the exclusive upper bound). For Tue-Fri this is yesterday. For Monday this is last Friday.

### 5d. Google Calendar — Meetings (optional)

Run via `Bash` tool. For each day in the range, fetch events.

First find `gws`:
```
which gws 2>/dev/null || echo "$HOME/.npm-global/bin/gws"
```

Command template:
```
GWS_PATH calendar events list --params '{"calendarId": "primary", "maxResults": 50, "timeMin": "YYYY-MM-DDT00:00:00-03:00", "timeMax": "YYYY-MM-DDT23:59:59-03:00", "singleEvents": true, "orderBy": "startTime"}'
```

If `gws` is not installed or fails, skip calendar data and proceed.

### 5e. Local Git Commits — All Repos in Workspace

Scan all git repositories in the user's workspace for local commits in the date range. This captures work done in Claude Code sessions that may not be pushed yet (WIP branches, local experiments).

Run via `Bash`:
```
for repo in $(find WORKSPACE_DIR -maxdepth 2 -name ".git" -type d 2>/dev/null); do
  repo_dir=$(dirname "$repo")
  repo_name=$(basename "$repo_dir")
  commits=$(git -C "$repo_dir" log --all --author="$(git -C "$repo_dir" config user.email)" --after="START_DATE" --before="END_DATE" --oneline --no-merges 2>/dev/null)
  if [ -n "$commits" ]; then
    echo "=== $repo_name ==="
    echo "$commits"
  fi
done
```

Where `WORKSPACE_DIR` is the current working directory's parent (or detect from the project path). This finds commits across all branches, including unpushed work.

Look for commits that are NOT already covered by the GitHub PR data — these represent local-only progress worth mentioning.

### 5f. Slack Messages — Public Channel Activity Only

**NEVER use `slack_search_public_and_private`. NEVER search or read DMs, group DMs, or private conversations. DMs may contain sensitive content and must not be accessed. Use `slack_search_public` exclusively.**

Search for messages the user sent in **public channels only** during the date range. These capture work context not visible in Jira/GitHub: helping colleagues debug, alignment discussions, updates shared, questions answered, blockers communicated.

Call `mcp__plugin_slack_slack__slack_search_public` with:
- `query`: `from:<@SLACK_USER_ID> after:START_DATE before:END_DATE_PLUS_ONE`
- `limit`: 20
- `sort`: `timestamp`
- `sort_dir`: `desc`
- `response_format`: `concise`
- `include_context`: false

Where `END_DATE_PLUS_ONE` is `END_DATE` + 1 day (to include the full last day).

Look for:
- Discussions about bugs, incidents, or investigations the user participated in
- Help given to colleagues (debugging, explaining, unblocking)
- Updates or status reports shared in team channels
- Technical decisions or trade-offs discussed
- Alignment conversations that represent meaningful work (e.g., syncing with another team)

Ignore: casual chat, reactions-only threads, bot notifications, and the daily async thread itself.

### 5g. Claude Session Memory — Discoveries and Notes

Read the user's Claude Code memory files for relevant context. These contain discoveries, architectural decisions, debugging insights, and notes saved across sessions.

Run via `Bash`:
```
find ~/.claude/projects/ -name "MEMORY.md" -o -name "*.md" -path "*/memory/*" 2>/dev/null
```

Then use the `Read` tool to read each memory file found. Look for:
- Recent entries that relate to work done in the date range
- Technical discoveries or debugging insights
- Architectural decisions or trade-offs discussed
- Notes about issues encountered or solutions found

These provide qualitative context that raw Jira/GitHub data misses — things like "discovered root cause of X", "decided to use approach Y because Z", "found workaround for blocking issue".

## Step 5.5: Cross-Reference GitHub PRs with Jira

Before synthesizing, check if any GitHub PRs reference Jira card keys (e.g., `PROJ-2514` in the PR title or branch name) that are **NOT** already in the Jira query results from Step 5a.

For each unmatched card key found in PR titles:
1. Call `mcp__atlassian__getJiraIssue` with the card key and `fields=summary,status,parent,project`
2. Extract the `parent` epic — this is the initiative tag for that PR

This is critical because PRs often reference cards that were resolved before the date range or aren't assigned to the user, so they won't appear in the JQL results. Without this step, those PRs lose their initiative context and get a generic fallback tag.

Run these lookups in parallel if there are multiple unmatched keys.

## Step 6: Synthesize the Daily Digest

Using ALL collected data (Jira, GitHub, Calendar, local git, Slack messages, memory, and the cross-referenced Jira cards from Step 5.5) and the style reference from Step 4, build the message.

### Brevity Is the Primary Goal

People skip the digest when it's wordy. Multi-source intake (Slack, memory, local commits) exists to **inform** the synthesis, not to be quoted into it. Distill, don't dump.

**Hard rules for every bullet:**
- One line. ~12 words target, 20 words absolute max.
- Shape: `[Tag]: <verb phrase> + <outcome>`. No setup, no parentheticals explaining context, no "identifiei que…", no memory color commentary.
- One link per bullet (the primary artifact). Skip the link if the sentence reads cleaner without it.
- If you can't fit it in one line, the bullet isn't ready — drop it or merge it.

### Cross-Functional Vocabulary

The audience is the whole squad: **PM, Líder, Designer, Backend, Frontend**. Every bullet must be readable by all of them.

**Avoid in bullets:**
- Code symbols: class names, method names, field names (e.g., `amortizationStartDate`, `Offer.amortizationStartDateFrom`)
- Implementation jargon: "companion object", "matriz DOW", "seeded iterations", "endpoint", "refactor da classe X"
- Library/framework names unless universally known
- Inline code formatting (backticks) — if you're tempted to use backticks, you're probably leaking implementation detail

**Prefer:**
- Domain language: "data de início da cobrança" instead of `amortizationStartDate`
- Outcome framing: "garantia de comportamento correto em todos os dias da semana" instead of "matriz DOW"
- Card keys (PROJ-XXXX), CX, GQ, code review, em desenvolvimento — these are squad-shared and fine
- The "what changed for the customer/product" view, not the "what code moved" view

**Self-check before sending:** would the PM and Designer understand each bullet without asking what a term means? If not, rewrite.

**Good (clear to everyone):**
- `[<...|Teste A/B>]: Funcionalidade de substituição de signatários entregue (<...|PR #75>)`
- `[<...|PROJ-2053>]: Mapeamento de falhas do fluxo de contratação concluído`
- `[Code Review]: Revisei PRs de pix-anticipation (<...|#17>, <...|#15>) e clicksign-agent (<...|#42>)`

**Bad (do not generate):**
- `[Tag]: Refactor de Offer.amortizationStartDateFrom para companion + matriz DOW` ❌ (code symbols + jargon)
- `[Tag]: Implementação do endpoint X com 8 cenários cobrindo edge cases` ❌ (padding + jargon)
- `[Tag]: Correção do NullPointer — SMB retorna campos nulos em endereço incompleto` ❌ (implementation bloat)

### Initiative Tag Rules

For each item, determine its initiative tag in brackets and **hyperlink it** to the source using Slack mrkdwn link syntax `<URL|text>`:

1. **Primary source**: Use the Jira `parent` field's `summary`, shortened to a recognizable label. Link to the epic/story in Jira.
   - Format: `[<JIRA_SITE/browse/PARENT_KEY|Initiative Label>]`
   - Example: `[<JIRA_SITE/browse/PROJ-2473|Teste A/B>]`
2. **No parent in Jira — infer a domain tag**: Do NOT fall back to the generic project name (e.g., "Payments"). Instead, derive a meaningful domain label from context:
   - Check the card's **summary** and **labels** for a recognizable domain (e.g., a bug fix in address validation → "Integridade de Endereço", a production hotfix → "Sustentação Contínua")
   - Check if **memory files** or **PR descriptions** provide domain context (e.g., PR mentions "SMB address flow" → tag as address integrity)
   - Check if the card can be grouped under an **existing initiative** already in the digest (e.g., if it's related to another card's epic)
   - As a last resort, use a descriptive category like `[Sustentação]`, `[Bug Fix]`, or `[Melhoria]` — never just the project name
   - Link to the Jira card itself: `[<JIRA_SITE/browse/CARD_KEY|Domain Label>]`
3. **CX/support cards**: Always tag as `[CX]`. No link needed.
4. **GitHub-only items** (PR has no matching Jira card): Use the repository name and link to the repo.
   - Format: `[<https://github.com/GITHUB_ORG/REPO_NAME|repo-name>]`
5. **Local-only commits**: Match to a Jira card or PR if possible (check branch name for ticket numbers like PROJ-XXXX). Otherwise use the repo name.

### Inline Linking Rules

- Description must be meaningful on its own — readable without clicking.
- One link per bullet (the primary artifact). Skip the link if the sentence reads cleaner without it.
- Avoid `Card concluída` — say WHAT was concluded.

The Jira base URL is `JIRA_SITE/browse/` and the GitHub org URL is `https://github.com/GITHUB_ORG/`.

### Conquista Section Rules

- Group items by initiative tag; merge aggressively (multiple commits on same PR = one line, sub-tasks of same story = one line).
- Focus on **value delivered**, not task mechanics.
- Include merged PRs, resolved cards, cards that moved to QA/review.
- Local-only progress and Slack/calendar/memory context are signals to **inform** synthesis, not to be quoted into bullets. Only surface them when they represent a discrete deliverable worth a line on their own.
- **Code reviews → unified `[Code Review]` tag**: one bullet aggregating all PR reviews across repos, e.g. `[Code Review]: Revisei PRs de pix-anticipation (<...|#17>, <...|#15>) e clicksign-agent (<...|#42>)`.
- **2-4 bullets max.** Fewer is better. If you have only 2 strong items, ship 2.

### Missão de Hoje Rules

Today's mission should come from:
1. **Unfinished work from the date range**: Cards updated but NOT resolved — natural continuation
2. **Cards currently "Em desenvolvimento" or "In Progress"**: Active work
3. **Cards in "Code Review" or "GQ"**: May need follow-up (review comments, QA fixes)
4. **Open PRs**: PRs awaiting review or merge
5. **Local WIP branches**: Work started locally but not yet in PR — suggest pushing or continuing
6. **Memory context**: If memory mentions upcoming tasks, blockers, or next steps, incorporate them

Prioritize items that are a natural continuation of yesterday's work.

**2-3 bullets max, same one-liner discipline as Conquista.**

### Output Format

Match the style observed in the channel thread from Step 4. The standard format is:

```
HEADER
• [<JIRA_SITE/browse/EPIC-KEY|Initiative>]: Description with <https://github.com/GITHUB_ORG/repo/pull/123|PR aberta> inline
• [<JIRA_SITE/browse/EPIC-KEY|Initiative>]: Another accomplishment

:dart: *Missão de Hoje:*
• [<JIRA_SITE/browse/EPIC-KEY|Initiative>]: Focus for today
• [<JIRA_SITE/browse/EPIC-KEY|Initiative>]: Another goal

:vertical_traffic_light: *Status:* (adicione seu status)
```

Where HEADER is `:trophy: *Conquista de Ontem:*` or `:trophy: *Conquista de Quinta e Sexta:*` on Monday.

Write in Portuguese, matching the team's casual professional style from the thread.

## Step 7: Preview and Confirm Before Sending

**Do NOT send the message yet.** First, show the user:

1. The full composed message exactly as it will appear in Slack
2. The destination: `Self-DM (SLACK_USER_ID)`

Then ask: **"Enviar para seu DM?"**

Wait for the user to confirm before proceeding. If the user requests changes, apply them and show the updated preview again.

## Step 8: Send to Slack Self-DM

Only after the user confirms, call `mcp__plugin_slack_slack__slack_send_message` with:
- `channel_id`: value of `SLACK_USER_ID`
- `message`: the composed message from Step 7

## Step 9: Post-Send Confirmation

Tell the user the digest was sent to their Slack DM with the message link. Remind them to:
1. Review and edit initiative tags and descriptions
2. Adjust today's mission items
3. Add their status emoji (:large_green_circle:, :large_yellow_circle:, or :red_circle:)
4. Copy to the #tribo-credito-daily thread
