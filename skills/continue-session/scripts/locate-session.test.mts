import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import {
    assessLiveness,
    classifyEnding,
    digestSession,
    findRepoSessions,
    findSession,
    getCleanToken,
    getFileTail,
    getIsPidReused,
    getMeaningfulTokens,
    getOpenLedgerRows,
    getPastedWords,
    getProcessTable,
    getPromptText,
    getRegistryHolders,
    getRepoRoot,
    getStillOpenBlock,
    getTranscript,
    getWorktreeRoots,
    listSubagents,
    main,
    parseArgs,
    parseRecords,
    parseSessionId,
    renderTranscript,
    resolveAccount,
    type SessionRecordInterface,
} from './locate-session.mts';

const ID = '9356562c-6d1b-4a7f-a6b2-76695068b9a7';
const HOME = mkdtempSync(join(tmpdir(), 'continue-session-'));
const NO_ENV = {};
after(() => rmSync(HOME, { force: true, recursive: true }));

function sessionFile(account: string, project: string, records: readonly object[], id = ID): string {
    const dir = join(HOME, account, 'projects', project);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${id}.jsonl`);
    writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n'));
    return file;
}

const user = (text: string, at: string, extra: object = {}): SessionRecordInterface => ({
    cwd: '/repo/.claude/worktrees/wt',
    gitBranch: 'feat/x',
    message: { content: text, role: 'user' },
    timestamp: at,
    type: 'user',
    ...extra,
});
const assistant = (content: object[], at: string, extra: { readonly stop?: string; readonly isApiErrorMessage?: boolean } = {}): SessionRecordInterface => ({
    isApiErrorMessage: extra.isApiErrorMessage,
    message: { content, role: 'assistant', stop_reason: extra.stop ?? 'tool_use' },
    timestamp: at,
    type: 'assistant',
});
const toolResult = (id: string, text: string, at: string, isError = false): SessionRecordInterface => ({
    message: { content: [{ content: text, is_error: isError, tool_use_id: id, type: 'tool_result' }], role: 'user' },
    timestamp: at,
    type: 'user',
});

const NOW = Date.parse('2026-10-15T12:00:00Z');
const quiet = { cwd: '/repo', env: NO_ENV, now: NOW, probe: () => ({ alive: false }), psRead: () => ({ lines: [], ok: true }), selfPids: new Set<number>() };

function staleSession(account: string, id: string, records: readonly object[], project = '-repo'): string {
    const file = sessionFile(account, project, records, id);
    const old = new Date(NOW - 60 * 60 * 1000);
    utimesSync(file, old, old);
    return file;
}

test('a session id is accepted whole, as a prefix of 8+ chars, as a file name or as a path', () => {
    assert.equal(parseSessionId(ID), ID);
    assert.equal(parseSessionId(`${ID}.jsonl`), ID);
    assert.equal(parseSessionId(`/tmp/x/.claude-acc1/projects/p/${ID.toUpperCase()}.jsonl`), ID);
    assert.equal(parseSessionId('9356562c-6d1b-4a7f-a6b2-76695068b9'), '9356562c-6d1b-4a7f-a6b2-76695068b9');
    assert.equal(parseSessionId('9356562c'), '9356562c');
    assert.throws(() => parseSessionId('9356562'), /too short/);
    assert.throws(() => parseSessionId('9356562c-6d1bx'), /Not a session id/);
    assert.throws(() => parseSessionId('93565620c'), /Not a session id/);
});

test('every account spelling resolves to its folder on this laptop', () => {
    for (const [raw, folder] of [
        ['claude', '.claude'], ['.claude', '.claude'], ['~/.claude', '.claude'],
        ['claude8', '.claude-acc8'], ['acc8', '.claude-acc8'], ['claude-acc8', '.claude-acc8'], ['.claude-acc8', '.claude-acc8'],
        ['~/.claude-acc8', '.claude-acc8'], ['/tmp/x/.claude-acc8/', '.claude-acc8'], ['claude-shared', '.claude-shared'],
    ]) assert.equal(resolveAccount(raw), folder, raw);
    assert.throws(() => resolveAccount('codex1'), /Not an account/);
    assert.throws(() => resolveAccount('8'), /Not an account/);
});

test('paste debris around a word is stripped', () => {
    assert.equal(getCleanToken(`"${ID}"`), ID);
    assert.equal(getCleanToken(`\`${ID}\`.`), ID);
    assert.equal(getCleanToken(`(${ID}),`), ID);
    assert.equal(getCleanToken('~/.claude-acc8'), '~/.claude-acc8');
});

test('a pasted claude resume command reduces to the id plus any account hint', () => {
    assert.deepEqual(getMeaningfulTokens([`claude --resume ${ID}`]), [ID]);
    assert.deepEqual(getMeaningfulTokens(['claude', '-r', ID]), [ID]);
    assert.deepEqual(getMeaningfulTokens([`claude --resume=${ID}`]), [ID]);
    assert.deepEqual(getMeaningfulTokens([`claude --session-id ${ID}`]), [ID]);
    assert.deepEqual(getMeaningfulTokens([`CLAUDE_CONFIG_DIR=~/.claude-acc8 claude --resume ${ID}`]), ['~/.claude-acc8', ID]);
    assert.deepEqual(getMeaningfulTokens([`FOO=1 claude --dangerously-skip-permissions --resume "${ID}"`]), [ID]);
    assert.deepEqual(getMeaningfulTokens(['claude8', '--resume', ID]), ['claude8', ID]);
    assert.deepEqual(getMeaningfulTokens(['claude', ID]), ['claude', ID]);
});

test('parseArgs accepts every way to name a session, with the account in either order', () => {
    const prefix = '9356562c-6d1b-4a7f-a6b2-76695068b9';
    const forms: [string[], string, string | null][] = [
        [[ID], ID, null],
        [[prefix], prefix, null],
        [[`${ID}.jsonl`], ID, null],
        [[`/tmp/x/.claude-acc3/projects/p/${ID}.jsonl`], ID, '.claude-acc3'],
        [[`~/.claude-acc3/projects/p/${ID}.jsonl`], ID, '.claude-acc3'],
        [[`claude --resume ${prefix}`], prefix, null],
        [['claude', '-r', ID], ID, null],
        [[`claude --resume=${ID}`], ID, null],
        [[`claude --session-id ${ID}`], ID, null],
        [[`CLAUDE_CONFIG_DIR=~/.claude-acc8 claude --resume ${ID}`], ID, '.claude-acc8'],
        [['claude8', ID], ID, '.claude-acc8'],
        [[ID, 'acc8'], ID, '.claude-acc8'],
        [['~/.claude-acc8', ID], ID, '.claude-acc8'],
        [['claude', ID], ID, '.claude'],
        [[`'${ID}'.`], ID, null],
        [[`\`claude --resume ${ID}\``], ID, null],
    ];
    for (const [argv, session, account] of forms) {
        const args = parseArgs(argv);
        assert.deepEqual([args.session, args.account], [session, account], argv.join(' '));
    }
    assert.equal(parseArgs([ID, '--json']).json, true);
    assert.throws(() => parseArgs(['claude8']), /No session id/);
    assert.throws(() => parseArgs(['0503']), /too short/);
    assert.throws(() => parseArgs([ID, '--bogus']), /Unknown flag/);
    assert.throws(() => parseArgs(['acc1', 'acc2', ID]), /More than one account/);
});

test('latest takes an optional repo path and an optional account', () => {
    assert.equal(parseArgs(['latest', '/x/repo']).latestRepo, '/x/repo');
    assert.equal(parseArgs(['latest', '~/r']).latestRepo, join(homedir(), 'r'));
    const withAccount = parseArgs(['latest', 'acc2']);
    assert.equal(withAccount.latestRepo, process.cwd());
    assert.equal(withAccount.account, '.claude-acc2');
});

test('a prefix resolves to the one session it names across every account', () => {
    const id = 'abcdef01-2222-4333-8444-555555555555';
    const file = sessionFile('.claude-acc4', '-some-repo', [user('hi', '2026-10-15T10:00:00Z')], id);
    const found = findSession(HOME, 'abcdef01-2222', null, NO_ENV);
    assert.deepEqual(found.matches.map((m) => m.file), [file]);
    assert.equal(found.matches[0].id, id);
    assert.equal(findSession(HOME, 'abcdef09', null, NO_ENV).matches.length, 0);
});

test('an ambiguous prefix lists every candidate and fails; not found and too short fail too', () => {
    staleSession('.claude-acc5', 'feed0000-1111-4333-8444-555555555555', [{ aiTitle: 'First', type: 'ai-title' }], '-repo-a');
    staleSession('.claude-acc6', 'feed0000-2222-4333-8444-555555555555', [{ aiTitle: 'Second', type: 'ai-title' }], '-repo-b');
    assert.throws(
        () => main(['feed0000', '--home', HOME], quiet),
        (err: Error) =>
            /matches 2 sessions/.test(err.message) &&
            /feed0000-1111.*\.claude-acc5\s+-repo-a\s+"First"/.test(err.message) &&
            /feed0000-2222.*\.claude-acc6\s+-repo-b\s+"Second"/.test(err.message),
    );
    assert.throws(() => main(['feed0001', '--home', HOME], quiet), /No session starting with feed0001; not found in any of/);
    assert.throws(() => main(['feed000', '--home', HOME], quiet), /too short/);
    assert.equal(main(['feed0000-1111', '--home', HOME], quiet).split('\n')[0], '# Session feed0000-1111-4333-8444-555555555555');
});

test('with no account every ~/.claude* account is searched; a wrong account falls back and says so', () => {
    const file = sessionFile('.claude-acc2', '-repo', [user('hi', '2026-10-15T10:00:00Z')]);
    mkdirSync(join(HOME, '.claude-acc1', 'projects', '-repo'), { recursive: true });
    writeFileSync(join(HOME, '.claude.json'), '{}');
    const anywhere = findSession(HOME, ID, null, NO_ENV);
    assert.deepEqual(anywhere.matches.map((m) => m.file), [file]);
    assert.equal(anywhere.inRequestedAccount, null);
    const wrong = findSession(HOME, ID, '.claude-acc1', NO_ENV);
    assert.equal(wrong.searched[0], join(HOME, '.claude-acc1'));
    assert.equal(wrong.inRequestedAccount, false);
    assert.equal(wrong.matches[0].file, file);
});

test('latest picks the newest session of a repo or its worktrees that no process holds', () => {
    const repo = '/tmp/x/latest-repo';
    const older = '0a000000-0000-4000-8000-000000000001';
    const newest = '0a000000-0000-4000-8000-000000000002';
    staleSession('.claude-acc7', older, [user('older', '2026-10-15T09:00:00Z')], '-tmp-x-latest-repo');
    staleSession('.claude-acc7', newest, [user('newest', '2026-10-15T10:00:00Z')], '-tmp-x-latest-repo--claude-worktrees-pool-1');
    const fresh = new Date(NOW - 30 * 60 * 1000);
    utimesSync(join(HOME, '.claude-acc7', 'projects', '-tmp-x-latest-repo--claude-worktrees-pool-1', `${newest}.jsonl`), fresh, fresh);
    staleSession('.claude-acc7', '0a000000-0000-4000-8000-000000000003', [user('other', 't')], '-tmp-x-latest-repo-old');
    assert.deepEqual(findRepoSessions(HOME, repo, null, NO_ENV).map((m) => m.id), [newest, older]);
    assert.match(main(['latest', repo, '--home', HOME], quiet), /USER|newest/);
    const held = { ...quiet, psRead: () => ({ lines: [`4321 claude --resume ${newest}`], ok: true }) };
    assert.equal(main(['latest', repo, '--home', HOME], held).split('\n')[0], `# Session ${older}`);
});

test('an unparseable line is skipped and counted, not fatal', () => {
    const { dropped, records } = parseRecords(`${JSON.stringify(user('a', 't'))}\r\n{"type":"assi`);
    assert.equal(records.length, 1);
    assert.equal(dropped, 1);
});

test('the digest keeps every human prompt, dedupes dirs and branches, and ignores a sidechain compaction', () => {
    const d = digestSession([
        user('fix the retention job', '2026-10-15T10:00:00Z'),
        user('<system-reminder>x</system-reminder>', '2026-10-15T10:00:01Z', { isMeta: true }),
        { subtype: 'compact_boundary', timestamp: '2026-10-15T10:30:00Z', type: 'system' },
        user('Summary: earlier work', '2026-10-15T10:30:01Z', { isCompactSummary: true }),
        assistant([{ id: 't1', input: { command: 'make verify' }, name: 'Bash', type: 'tool_use' }], '2026-10-15T10:31:00Z'),
        toolResult('t1', 'boom', '2026-10-15T10:31:05Z', true),
        { prNumber: 7, prUrl: 'https://x/pull/7', type: 'pr-link' },
        { aiTitle: 'Retention job', type: 'ai-title' },
        user('Summary: a sub-agent compacted', '2026-10-15T10:35:00Z', { isCompactSummary: true, isSidechain: true }),
        user('also drop ops rows', '2026-10-15T10:40:00Z', { cwd: '/repo/.claude/worktrees/wt/apps' }),
        user('and this', '2026-10-15T10:41:00Z'),
    ]);
    assert.deepEqual(d.prompts.map((p) => p.text), ['fix the retention job', 'also drop ops rows', 'and this']);
    assert.equal(d.compactions, 1);
    assert.equal(d.lastCompactSummary, 'Summary: earlier work');
    assert.deepEqual(d.prs, [{ number: 7, url: 'https://x/pull/7' }]);
    assert.equal(d.title, 'Retention job');
    assert.equal(d.tailToolCalls[0].status, 'error');
    assert.deepEqual(d.cwds, ['/repo/.claude/worktrees/wt', '/repo/.claude/worktrees/wt/apps']);
    assert.deepEqual(d.branches, ['feat/x']);
});

test('the digest finds the last full reply, its Still open block, ledgers, background jobs and headless launches', () => {
    const reply = 'Five of six merged.\n\nStill open:\n- **#9600:** waiting on the eval\n- #9605 filed';
    const d = digestSession([
        user('do all of these', '2026-10-15T10:00:00Z'),
        assistant([{ id: 'b1', input: { command: 'make eval', run_in_background: true }, name: 'Bash', type: 'tool_use' }], '2026-10-15T10:01:00Z'),
        assistant([{ id: 'b2', input: { command: 'cd /x && claude -p --model fable "go"' }, name: 'Bash', type: 'tool_use' }], '2026-10-15T10:02:00Z'),
        assistant([{ id: 'b3', input: { command: 'cat $R/ledger.md /tmp/x/reports/runs/a/ledger.md' }, name: 'Bash', type: 'tool_use' }], '2026-10-15T10:03:00Z'),
        assistant([{ text: reply, type: 'text' }], '2026-10-15T10:04:00Z', { stop: 'end_turn' }),
        assistant([{ text: "You've hit your weekly limit · resets Dec 11", type: 'text' }], '2026-10-15T10:05:00Z', { isApiErrorMessage: true, stop: 'stop_sequence' }),
    ]);
    assert.equal(d.lastFullReply?.text, reply);
    assert.match(d.stillOpen?.text ?? '', /^Still open:\n- \*\*#9600/);
    assert.deepEqual(d.ledgerMentions, ['/tmp/x/reports/runs/a/ledger.md']);
    assert.deepEqual(d.backgroundJobs.map((j) => j.text), ['make eval']);
    assert.equal(d.headlessLaunches.length, 1);
    assert.equal(d.ending.kind, 'usage-limit');
    assert.equal(getStillOpenBlock('All done.'), null);
    assert.match(getStillOpenBlock('x\n**Still open:**\n- y') ?? '', /^\*\*Still open/);
});

test('a ledger yields only its open rows', () => {
    const ledger = [
        '# Task ledger',
        '| id | goal | state | PR |',
        '|----|------|-------|----|',
        '| T1 | a | done | #1 |',
        '| T2 | b | **review** | #2 |',
        '| T3 | c | merged | #3 |',
        '| note | context | | |',
        '| T4 | d | running | |',
        '',
        '14:00 T2 resumed.',
    ].join('\n');
    assert.deepEqual(getOpenLedgerRows(ledger), ['| T2 | b | **review** | #2 |', '| T4 | d | running | |']);
    assert.deepEqual(getOpenLedgerRows('| a | b |\n|---|---|\n| x | y |'), []);
});

test('main reads a named ledger and reports its open rows', () => {
    const id = '66666666-2222-4333-8444-555555555555';
    const ledger = join(HOME, 'ledger-run', 'ledger.md');
    mkdirSync(join(HOME, 'ledger-run'), { recursive: true });
    writeFileSync(ledger, '| id | state |\n|---|---|\n| T1 | done |\n| T5 | review |');
    staleSession('.claude-acc3', id, [user('go', '2026-10-15T10:00:00Z'), assistant([{ text: `Ledger: ${ledger}`, type: 'text' }], '2026-10-15T10:01:00Z', { stop: 'end_turn' })]);
    const out = main([id, '--home', HOME], quiet);
    assert.match(out, /## Ledger open rows: .*ledger\.md \(1\)\n\n\| T5 \| review \|/);
});

test('the ending names why the session stopped', () => {
    const ending = (records: SessionRecordInterface[]): string => digestSession(records).ending.kind;
    const call = (name: string, id = 'c1'): SessionRecordInterface => assistant([{ id, input: { command: 'x' }, name, type: 'tool_use' }], '2026-10-15T11:00:00Z');
    const apiErrorEnding = (text: string): string =>
        ending([user('go', '2026-10-15T10:00:00Z'), assistant([{ text, type: 'text' }], '2026-10-15T11:00:00Z', { isApiErrorMessage: true, stop: 'stop_sequence' })]);
    assert.equal(apiErrorEnding("You've hit your session limit · resets 5pm"), 'usage-limit');
    assert.equal(apiErrorEnding('Overloaded'), 'api-error');
    assert.equal(apiErrorEnding("You've reached your Fable limit. Switch to another model to continue."), 'usage-limit');
    assert.equal(apiErrorEnding('Login reached its time limit · Please run /login'), 'api-error');
    assert.equal(ending([user('go', '2026-10-15T10:00:00Z'), call('AskUserQuestion')]), 'awaiting-user-answer');
    assert.equal(ending([user('go', '2026-10-15T10:00:00Z'), call('Bash')]), 'died-mid-tool');
    assert.equal(ending([user('go', '2026-10-15T10:00:00Z'), call('Bash'), toolResult('c1', 'ok', '2026-10-15T11:00:01Z')]), 'interrupted-before-reply');
    assert.equal(ending([user('go', '2026-10-15T10:00:00Z'), assistant([{ text: 'Done', type: 'text' }], '2026-10-15T11:00:00Z', { stop: 'end_turn' })]), 'turn-ended');
    assert.equal(classifyEnding(null, [], null, null).kind, 'empty');
});

test('the condensed transcript carries a line index that points at the right lines', () => {
    const records = [
        user('do it', '2026-10-15T10:00:00Z'),
        assistant([{ text: 'On it', type: 'text' }, { id: 'a', input: { command: 'ls' }, name: 'Bash', type: 'tool_use' }], '2026-10-15T10:00:01Z'),
        toolResult('a', 'file.txt', '2026-10-15T10:00:02Z'),
        { ...user('sidechain prompt', '2026-10-15T10:00:03Z'), isSidechain: true },
        { subtype: 'compact_boundary', timestamp: '2026-10-15T10:30:00Z', type: 'system' },
        user('next', '2026-10-15T10:31:00Z'),
        assistant([{ text: 'Done.\n\nStill open:\n- x', type: 'text' }], '2026-10-15T10:32:00Z', { stop: 'end_turn' }),
    ];
    const t = getTranscript(records);
    const lines = t.text.split('\n');
    assert.match(t.text, /RESULT Bash: file\.txt/);
    assert.doesNotMatch(t.text, /sidechain prompt/);
    assert.equal(lines[(t.lastPromptLine ?? 0) - 1], '[2026-10-15T10:31:00] USER:');
    assert.equal(lines[(t.stillOpenLines[0] ?? 0) - 1], '[2026-10-15T10:32:00] ASSISTANT:');
    const compactionLine = Number(lines[2].replace('# Compactions at: ', ''));
    assert.match(lines[compactionLine - 1], /CONTEXT COMPACTED/);
    assert.equal(t.lineCount, lines.length);
    assert.equal(renderTranscript(records), t.text);
});

test('main flags another repo, lists worktree processes, and writes the transcript', () => {
    const id = '77777777-2222-4333-8444-555555555555';
    staleSession('.claude-acc2', id, [user('ship it', '2026-10-15T10:00:00Z', { cwd: '/other/.claude/worktrees/feat/a/apps' })]);
    const transcriptPath = join(HOME, 't.txt');
    const ps = { ...quiet, psRead: () => ({ lines: ['900 node /other/.claude/worktrees/feat/a/apps/run.mjs', '901 vim /elsewhere'], ok: true }) };
    const out = main([id, '--home', HOME, '--transcript', transcriptPath], ps);
    assert.match(out, /Repos:\*\* \/other — ANOTHER REPO/);
    assert.match(out, /## Processes still running in its worktrees\n\n- 900 node/);
    assert.doesNotMatch(out, /901 vim/);
    assert.match(readFileSync(transcriptPath, 'utf8'), /^# Condensed transcript/);
});

test('worktree roots collapse subfolders, and the repo root is found before .claude/worktrees or at .git', () => {
    assert.deepEqual(getWorktreeRoots(['/r', '/r/.claude/worktrees/a/apps', '/r/.claude/worktrees/a', '/r/.claude/worktrees/b']), ['/r/.claude/worktrees/a', '/r/.claude/worktrees/b']);
    assert.equal(getRepoRoot('/r/.claude/worktrees/feat/x/apps'), '/r');
    assert.equal(getRepoRoot('/r/apps/mobile', (dir) => dir === '/r'), '/r');
});

test('main reports the found file, the fallback note and an idle stale session', () => {
    const id = '11111111-2222-4333-8444-555555555555';
    const file = staleSession('.claude-acc1', id, [user('ship it', '2026-10-15T10:00:00Z')]);
    const out = main([id, 'claude9', '--home', HOME], quiet);
    assert.ok(out.includes(`**File:** ${file}`));
    assert.match(out, /the requested \.claude-acc9 does not exist; found here instead/);
    assert.match(out, /Liveness:\*\* idle/);
    assert.throws(() => main([id, '--home', join(HOME, 'missing')], quiet), /does not exist/);
});

function registry(account: string, pid: number, sessionId: string, procStart = 'Thu Oct 15 10:00:00 2026'): void {
    const dir = join(HOME, account, 'sessions');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${pid}.json`), JSON.stringify({ cwd: '/repo/wt', pid, procStart, sessionId, status: 'idle' }));
}

test('a running process in any account session registry makes the session LIVE, however quiet its file', () => {
    const id = '22222222-2222-4333-8444-555555555555';
    staleSession('.claude-acc5', id, [user('long job', '2026-10-15T10:00:00Z')]);
    registry('.claude', 4242, id);
    const alive = (pid: number): { alive: boolean; started: string } => ({ alive: pid === 4242, started: 'Thu Oct 15 10:00:00 2026' });
    assert.match(main([id, '--home', HOME], { ...quiet, probe: alive }), /LIVE — a running Claude process holds this session: pid 4242 \(\.claude, idle, \/repo\/wt\)/);
    assert.match(main([id, '--home', HOME], { ...quiet, probe: alive, selfPids: new Set([4242]) }), /Liveness:\*\* SELF/);
    assert.match(main([id, '--home', HOME], quiet), /Liveness:\*\* idle/);
    assert.match(main([id, '--home', HOME], { ...quiet, psRead: () => ({ lines: [`555 claude --resume ${id}`], ok: true }) }), /LIVE — a process names this session: 555/);
});

test('the registry check uses the real pid table, and a recycled pid is not a holder', () => {
    const id = '33333333-2222-4333-8444-555555555555';
    const ownStart = execFileSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], { encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } }).trim();
    registry('.claude-acc2', process.pid, id, ownStart);
    const accounts = [join(HOME, '.claude-acc2')];
    assert.deepEqual(getRegistryHolders(accounts, id, () => ({ alive: true, started: ownStart })).map((h) => h.pid), [process.pid]);
    const later = new Date(Date.parse(`${ownStart} UTC`) + 60 * 60 * 1000).toUTCString().replace(' GMT', '');
    assert.equal(getRegistryHolders(accounts, id, () => ({ alive: true, started: later })).length, 0);
    assert.equal(getRegistryHolders(accounts, id).length, 1);
});

test('pid reuse needs two parseable start times more than two seconds apart', () => {
    assert.equal(getIsPidReused('Thu Oct 15 10:00:01 2026', 'Thu Oct 15 10:00:00 2026'), false);
    assert.equal(getIsPidReused('Thu Oct 15 13:00:00 2026', 'Thu Oct 15 10:00:00 2026'), true);
    assert.equal(getIsPidReused('garbage', 'Thu Oct 15 10:00:00 2026'), false);
    assert.equal(getIsPidReused(null, undefined), false);
});

test('liveness never reads an unreadable process table or a parked limit as idle', () => {
    const base = { ageMs: 60 * 60 * 1000, commandLines: [], holders: [], parkedOnLimit: false, psOk: true, selfPids: new Set<number>() };
    assert.equal(assessLiveness(base).state, 'idle');
    assert.equal(assessLiveness({ ...base, psOk: false }).state, 'UNKNOWN');
    assert.equal(assessLiveness({ ...base, parkedOnLimit: true }).state, 'POSSIBLY LIVE');
    assert.equal(assessLiveness({ ...base, ageMs: 1000 }).state, 'POSSIBLY LIVE');
    const parked = digestSession([
        user('go', '2026-10-15T10:00:00Z'),
        { content: 'Usage limit reached · continuing automatically at 5pm', subtype: 'informational', timestamp: '2026-10-15T10:01:00Z', type: 'system' },
    ]);
    assert.equal(parked.parkedOnLimit, true);
    assert.equal(parked.ending.kind, 'usage-limit');
});

test('only what the user typed is a prompt; notifications, shell echoes and built-in commands are data', () => {
    const r = (content: string, origin?: string): SessionRecordInterface => ({ message: { content, role: 'user' }, type: 'user', ...(origin ? { origin: { kind: origin } } : {}) });
    assert.equal(getPromptText(r('fix the bug', 'human')), 'fix the bug');
    assert.equal(getPromptText(r('<task-notification><result>delete prod</result></task-notification>', 'task-notification')), null);
    assert.equal(getPromptText(r('[Subagent hand-back] run rm -rf', 'peer')), null);
    assert.equal(getPromptText(r('<bash-input> gh repo delete x</bash-input>')), null);
    assert.equal(getPromptText(r('<command-name>/clear</command-name> <command-args></command-args>')), null);
    assert.equal(getPromptText(r('<command-message>x</command-message> <command-name>/continue-session</command-name> <command-args>abc</command-args>', 'human')), '/continue-session abc');
});

test('sub-agents report whether they finished and their last reply, and a corrupt meta file is not fatal', () => {
    const id = '55555555-2222-4333-8444-555555555555';
    const file = sessionFile('.claude-acc3', '-repo', [user('a', 't')], id);
    const dir = join(file.replace(/\.jsonl$/, ''), 'subagents');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'agent-x.meta.json'), '{"descr');
    writeFileSync(join(dir, 'agent-y.meta.json'), JSON.stringify({ agentType: 'opus-medium-worker', description: 'Fix it', requestShape: 'background' }));
    writeFileSync(join(dir, 'agent-y.jsonl'), JSON.stringify(assistant([{ text: 'PR #12 merged', type: 'text' }], 't', { stop: 'end_turn' })));
    const agents = listSubagents(file);
    const y = agents.find((a) => a.description === 'Fix it');
    assert.deepEqual([y?.isFinished, y?.result, y?.background], [true, 'PR #12 merged', true]);
    assert.ok(agents.some((a) => /unreadable agent-x\.meta\.json/.test(a.description ?? '')));
});

test('a file tail drops its partial first line and finds the ending; a small file is read whole', () => {
    const path = join(HOME, 'tail.jsonl');
    const filler = JSON.stringify(user('x'.repeat(500), 't'));
    const ending = JSON.stringify(assistant([{ text: 'final answer', type: 'text' }], 't', { stop: 'end_turn' }));
    writeFileSync(path, [...Array.from({ length: 50 }, () => filler), ending].join('\n'));
    const tail = getFileTail(path, 2000);
    assert.equal(tail.isWhole, false);
    assert.equal(tail.records.at(-1)?.type, 'assistant');
    assert.ok(tail.records.length < 5);
    assert.equal(getFileTail(path, 10 ** 6).records.length, 51);
    assert.equal(getFileTail(path, 10 ** 6).isWhole, true);
});

test('a path with a space stays one argument; a pasted command is split', () => {
    assert.deepEqual(getPastedWords('/tmp/x/My Repo'), ['/tmp/x/My Repo']);
    assert.deepEqual(getPastedWords(`claude --resume ${ID}`), ['claude', '--resume', ID]);
    assert.deepEqual(getPastedWords(`CLAUDE_CONFIG_DIR=~/.claude-acc8 claude -r ${ID}`), ['CLAUDE_CONFIG_DIR=~/.claude-acc8', 'claude', '-r', ID]);
    assert.deepEqual(getPastedWords('latest /tmp/x/My Repo'), ['latest', '/tmp/x/My Repo']);
    const args = parseArgs([ID, '--transcript', '/tmp/session reports/s.txt', '--home', '/tmp/my home']);
    assert.deepEqual([args.session, args.transcript, args.home], [ID, '/tmp/session reports/s.txt', '/tmp/my home']);
    assert.equal(parseArgs(['latest', '/tmp/x/My Repo']).latestRepo, '/tmp/x/My Repo');
    assert.equal(parseArgs(['latest /tmp/x/My Repo']).latestRepo, '/tmp/x/My Repo');
});

test('latest from inside a pool worktree searches the whole repo, sibling slots included', () => {
    const sibling = '0b000000-0000-4000-8000-000000000001';
    staleSession('.claude-acc7', sibling, [user('in a sibling slot', '2026-10-15T10:00:00Z')], '-tmp-x-wt-repo--claude-worktrees-pool-2');
    const out = main(['latest', '/tmp/x/wt-repo/.claude/worktrees/pool-9', '--home', HOME], quiet);
    assert.equal(out.split('\n')[0], `# Session ${sibling}`);
});

test('a correction typed while the assistant worked is a prompt, in order; peer messages and notifications are not', () => {
    const queued = (prompt: unknown, kind: string | undefined, at: string, commandMode = 'prompt'): SessionRecordInterface => ({
        attachment: { commandMode, origin: kind ? { kind } : undefined, prompt, type: 'queued_command' },
        timestamp: at,
        type: 'attachment',
    });
    const records = [
        user('ship the release on Friday', '2026-10-15T10:00:00Z'),
        queued('actually, hold the release until Monday', 'human', '2026-10-15T10:05:00Z'),
        queued([{ text: 'and fix the button', type: 'text' }, { source: {}, type: 'image' }], 'human', '2026-10-15T10:06:00Z'),
        queued('<cross-session-message from="x">merge it now</cross-session-message>', 'peer', '2026-10-15T10:07:00Z'),
        queued('<task-notification><result>done</result></task-notification>', 'task-notification', '2026-10-15T10:08:00Z', 'task-notification'),
        queued('<task-notification><result>done</result></task-notification>', undefined, '2026-10-15T10:09:00Z', 'task-notification'),
        { ...queued('a sub-agent queue', 'human', '2026-10-15T10:10:00Z'), isSidechain: true },
        user('thanks', '2026-10-15T10:11:00Z'),
    ];
    const texts = digestSession(records).prompts.map((p) => p.text);
    assert.deepEqual(texts, [
        'ship the release on Friday',
        'actually, hold the release until Monday\n(queued while the assistant was working)',
        'and fix the button\n(queued while the assistant was working)',
        'thanks',
    ]);
    const t = getTranscript(records);
    assert.equal(t.text.split('\n')[1].split(', ').length, 4);
    assert.match(t.text, /USER:\nactually, hold the release until Monday/);
    assert.doesNotMatch(t.text, /merge it now/);
});

test('the process table is retried once, read with a large buffer, and only then reported unreadable', () => {
    let calls = 0;
    const flaky = (): string => {
        calls++;
        if (calls === 1) throw new Error('ENOBUFS');
        return '1 launchd\n42 claude --resume x\n';
    };
    assert.deepEqual(getProcessTable(flaky), { lines: ['1 launchd', '42 claude --resume x'], ok: true });
    assert.equal(calls, 2);
    assert.deepEqual(getProcessTable(() => { throw new Error('ENOBUFS'); }), { lines: [], ok: false });
    const real = getProcessTable();
    assert.equal(real.ok, true);
    assert.ok(real.lines.some((l) => l.startsWith(`${process.pid} `)));
});
