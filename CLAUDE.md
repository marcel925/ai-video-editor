# Agent rules

**Before the first edit of any multi-part or 20+ minute task, parallelise: see "Move fast" below.**

## Move fast: parallelise

This is a step that always happens, not an option. For every task with two or more independent pieces or
more than about 20 minutes of work, before the first edit, split it and launch the pieces in one message:
sub-agents for pieces that need this session's context, and separate sessions for self-contained pieces,
one worktree per piece. Say in the first reply who runs each piece. The memory gate in "Room on the
machine" still applies to every launch.

**Device capture runs on a light model.** For scripted app footage, use the eligible Codex account
with the most weekly headroom to run `codex exec -m gpt-6-luna -c model_reasoning_effort=medium`.
Select the account with `CODEX_HOME=~/.codex<N>`. Fall back to Claude Sonnet low (`claude -p --model sonnet --effort low`). Give each worker one
device and a short shot list with named output files. Say “do not end your turn until every listed file exists.”
Include sign-in steps for a fresh simulator,
any reusable throwaway credentials, and the required appearance. A fresh iOS simulator starts in
light mode. For dark shots, run `xcrun simctl ui <UDID> appearance dark`. A Codex worker waits in
the foreground for a queued device lease.

On iOS, Claude uses the `ios-simulator` MCP with the simulator's UDID. Codex, or Claude without the
MCP, uses `idb ui describe-all`, `tap`, `swipe` and `text` with `--udid <UDID>` and saves stills with
`xcrun simctl io <UDID> screenshot <file>`. If `xcrun simctl privacy grant` returns
`Operation not permitted`, accept the native prompt on screen. Use `adb -s <serial>` for Android.
The worker checks the shots and returns files and notes. The parent opens every file before
accepting that visual check. The parent or a stronger model selects and rates the shots, makes
fixes, and owns the framing and editorial decisions.

## This repo is public

Everything pushed here is public. Show the owner each change and push only when they say so. Some editing
styles are closed source and live in the owner's private fork; never add them here. After a push, the fork
merges this repo in by the steps in its own `CLAUDE.md`.

Commit as `Marcel Moraru <31319366+marcel925@users.noreply.github.com>` on the owner's machine;
collaborators use their own GitHub identity. Never put a personal email in a commit.

## Every memory lives in this repo

A correction, preference or lesson goes into this file or the skill or tool that owns it, in the same
change, so every developer's agents share it. Never into an assistant's local memory: auto memory is off
in `.claude/settings.json`.

## Fix the pipeline, not only the video

When a rendered video shows a defect (a hidden retake, a stutter at a join, a leaked word), fix the video
and change the tools so every future edit catches or prevents that defect class, then make the check a
required step in the skill. Don't silently change a video the owner already approved: report the finding
and ask.

## Let a type ask for what you would forget

When a change only works if someone remembers a matching entry elsewhere (a new motion component,
engine, caption style or platform), make the tooling demand it. A type comes before a test, and a test
before a sentence in these docs. A component's name, for example, is typed by hand in
`COMPS` in `tools/motion.py`, in `motion/src/Root.tsx` and in `hyperframes/src/entry.tsx`, and no check
fails when one of them misses it.

- **Python (`tools/`)**: type every signature. A record with known fields is a `@dataclass`, not a bare
  `dict`, and a closed set of names is an `Enum` or a `Literal`, not `str`. Nothing type-checks the
  Python here, so a table over such a set also compares its keys with the set when the tool loads and
  stops with `die()`, and a `match` over it ends in `assert_never`.
- **TypeScript**: `strict` stays on in `motion/`. One `as const` list is the source of a union, and a table
  over it is a full `Record` or `satisfies Record<...>`, never a partial one with a silent fallback.
  States with different fields are a discriminated union, and a `switch` over one ends in a `never` check.
  No new `any`, no cast to silence an error, no `@ts-ignore` without a reason.
- **Outside data** (ffprobe output, an API response, a project's JSON or YAML) is checked where it is
  read, and is `unknown` in TypeScript until then. The code behind gets the typed value.

Do this in the change you are already making. It is no reason to refactor the rest.

## Prefer the automated path

**Prefer the automated, agentic path over a manual one.** When a step can run through a script, an API
or this repo's tools, run it that way, and add the missing tool rather than handing the owner clicks in a
console or editor. A manual step is the last resort. The owner does only what no API can, such as a
sign-in or an approval, and whatever they hand back (a link, a key path) goes in through the tools.

## Room on the machine

On a Mac, before launching a sub-agent, a render, a transcription or a simulator, read
`sysctl -n kern.memorystatus_vm_pressure_level kern.memorystatus_level hw.ncpu vm.loadavg` and the CPU
idle, `top -l 2 -n 0 -s 1 | grep 'CPU usage' | tail -1` (the idle % of the second sample).

- **Memory gates every launch.** **Room** = pressure level `1` (normal), or `2` (warn) with
  `kern.memorystatus_level` (system-wide free-memory %, the number `memory_pressure` prints) ≥ 20.
  **No room** at `4` (critical), at any level with free < 20%, or at `2` with the free % unreadable.
  Any single reading with room is enough to launch. Memory is what crashes the machine.
- **Measured CPU idle gates only CPU-heavy work**: renders, transcriptions, simulators and emulators,
  builds, test suites and large local runs. There is CPU room while idle is ≥ 10%, and one reading may
  start floor(idle / 10) CPU-heavy jobs (at least one), each re-checking memory before it starts. Only
  when idle cannot be read, fall back to the 1-minute load: room while it is under 12x the core count.
- **Light agents launch at any CPU level while memory has room**: review-only, read-only and API-bound
  agents and doc edits.
- **The gate only gates launches**: work already running is never stopped by it.

Why idle and not the load: macOS counts waiting threads in the load average. On one 18-core laptop the
1-minute load swung 164 → 547 → 846 within about 10 s while measured CPU idle held at 17.7–19.1%, so a
load gate held work back while cores sat idle.

With no room, **free what is idle, then re-check** (owner, 2026-11-18, 2026-11-26):
`node tools/memory-reclaim.mts --aggressive` stops, without asking, every orphan and idle device or dev
server, another session's too, scoring 5/10 or below, never a session, app, Docker or running job.
Signal: [`machine-memory-reclaim`](skills/machine-memory-reclaim/SKILL.md). Hold only if there is still no room.

**Low on disk, free it without asking** (owner, 2026-12-28), with your disk clean-up tool: rebuildable caches,
idle simulators and finished worktrees only, never footage, unpushed work or anything another session uses.

**Stop each process you started the moment your next steps stop needing it, mid-task too**, not only at
the end: background shells, monitors, sub-agents, headless CLI sessions (`claude -p`, `codex exec`), dev
servers, devices. Save the result first. A session that launched others ends them, then itself, once nothing
is left to do. Name any you keep and why in the final reply; never stop another session's by hand, or one
whose owner you cannot tell ([`machine-memory-reclaim`](skills/machine-memory-reclaim/SKILL.md#your-own-session)).
A session a person opened is theirs to close: tell them it can be closed.

**Decide at task start whether it can run unattended in the cloud** (an `Agent` with
`isolation: "remote"`). Only a change to code or docs qualifies, and only when proving it needs no video
file, render, transcription, simulator or other tool on this Mac: its own tests or a dry run must be
enough. Most work here edits local footage and stays on the Mac. Give it a self-contained brief with a
stop condition, and let the session that sent it end.

## Test devices stay muted

Any simulator or emulator a session boots comes up muted (owner, 2026-11-26): the `PostToolUse` hook
`.claude/hooks/device-mute-on-boot.mts` sees `simctl boot` or `emulator -avd` and runs `node tools/device-mute.mts sweep`,
which presses the simulator's own volume-down to 0 while playback keeps running; mute by hand with
`node tools/device-mute.mts booted`, and never change the Mac's volume or output device instead. An Android emulator
is muted only once its adbd is already root (the sweep never runs `adb root`, since that drops `adb reverse` mappings),
so launch every emulator with `-no-audio` and run `adb root` right after boot, before any install or `adb reverse`;
the sweep then sets its streams to their minimum, never touching one already at 0.

## Where videos live

The owner's own YouTube videos and shorts are edited here, in `videos/<project>/` (gitignored, so
footage is never pushed). Look for a personal project here first and create new ones here.
