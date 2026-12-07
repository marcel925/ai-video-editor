#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Self-contained on purpose: Node 24 runs this file as is, with no dependency and no other file.
// The procedure: skills/continue-session/SKILL.md in this repo.

/** The real path, or the path itself when it cannot be resolved. */
function getRealPathOrSelf(candidate: string): string {
    try {
        return realpathSync(candidate);
    } catch {
        return candidate;
    }
}

/**
 * Whether this module is the entry point. Both sides are resolved first: `.claude/skills/continue-session`
 * is a symlink and macOS `/var` is `/private/var`, so comparing raw paths would skip the body and exit 0.
 */
function getIsMainModule(moduleUrl: string): boolean {
    const entryPath = process.argv[1];
    if (typeof entryPath !== 'string' || entryPath === '' || !moduleUrl.startsWith('file:')) return false;
    return getRealPathOrSelf(entryPath) === getRealPathOrSelf(fileURLToPath(moduleUrl));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID_TEMPLATE = 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx';
const MIN_PREFIX_CHARS = 8;
const LIVE_WINDOW_MS = 5 * 60 * 1000;
const PROMPT_CHARS = 2000;
const SUMMARY_CHARS = 8000;
const FINAL_TEXT_CHARS = 3000;
const FULL_REPLY_CHARS = 6000;
const STILL_OPEN_CHARS = 3000;
const NOTICE_CHARS = 300;
const COMMAND_CHARS = 200;
const LEDGER_ROW_CHARS = 400;
const SUBAGENT_RESULT_CHARS = 300;
const SUBAGENT_TAIL_BYTES = 256 * 1024;
const TAIL_TOOL_CALLS = 15;
const TAIL_JOBS = 10;
const FINISHED_SUBAGENTS_SHOWN = 10;
const TRANSCRIPT_RESULT_CHARS = 600;
const TRANSCRIPT_INPUT_CHARS = 1500;
const TRANSCRIPT_HEADER_LINES = 5;
const PID_REUSE_TOLERANCE_MS = 2000;
const PS_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const PS_ATTEMPTS = 2;
const LIMIT_TEXT = /usage limit(?! reset)|rate limit|session limit|limit reached|(?:hit|reached) your (?:[\w.-]+ ){1,2}limit|(?:out of|requires) usage credits/i;
const PARKED_TEXT = /continuing automatically/i;
const HARNESS_ECHO = /^(<task-notification|<local-command-|<bash-input|<bash-stdout|<bash-stderr|\[Request interrupted)/;
const STILL_OPEN = /^\**Still open:?\**:?/im;
const LEDGER_PATH = /(?:~|\/)[^\s"'`()<>[\]|,;*$:]*\/ledger\.md/g;
const LEDGER_CLOSED_STATES = /^(done|merged|dropped|cancell?ed|skipped|superseded|n\/a|-)$/i;
const HEADLESS_COMMAND = /\bclaude\s+(?:[^|;&\n]*\s)?(?:-p|--print)\b|\bcodex\s+exec\b/;
const WORKTREES_SEGMENT = '/.claude/worktrees/';
const PASTE_EDGES = /^[\s'"`(<[{]+|[\s'"`)>\]},;:.!?]+$/g;
const ENV_ASSIGNMENT = /^([A-Z_][A-Z0-9_]*)=(.*)$/;
const VALUE_FLAGS = new Set(['--transcript', '--home']);
const RESUME_FLAGS = new Set(['--resume', '-r', '--continue', '-c', '--session-id', '--fork-session', '--dangerously-skip-permissions']);
const BUILTIN_COMMANDS = new Set([
    'add-dir', 'agents', 'clear', 'compact', 'config', 'context', 'cost', 'doctor', 'effort', 'exit', 'export', 'fast',
    'help', 'hooks', 'ide', 'login', 'logout', 'mcp', 'memory', 'model', 'permissions', 'resume', 'rewind', 'status',
    'theme', 'usage', 'vim',
]);

const USAGE = `Usage: locate-session.mts [account] <session> [--transcript <path>] [--json] [--home <dir>]
       locate-session.mts latest [repo-path] [--transcript <path>] [--json]
  account  optional, either order: claude | claude8 | acc8 | .claude-acc8 | ~/.claude-acc8
  session  a session UUID, a prefix of one (8+ chars), <uuid>.jsonl or a path to it. A pasted
           "claude --resume <id>", "-r <id>", "--resume=<id>" or "--session-id <id>" works as is;
           a CLAUDE_CONFIG_DIR=… prefix becomes the account hint.
  latest   the most recently modified session of that repo (default: the current dir) no process holds`;

interface ContentBlockInterface {
    readonly content?: unknown;
    readonly id?: string;
    readonly input?: Record<string, unknown>;
    readonly is_error?: boolean;
    readonly name?: string;
    readonly text?: string;
    readonly tool_use_id?: string;
    readonly type?: string;
}

export interface SessionRecordInterface {
    readonly aiTitle?: string;
    readonly attachment?: {
        readonly commandMode?: string;
        readonly origin?: { readonly kind?: string };
        readonly prompt?: unknown;
        readonly type?: string;
    };
    readonly content?: string;
    readonly cwd?: string;
    readonly entrypoint?: string;
    readonly gitBranch?: string;
    readonly isApiErrorMessage?: boolean;
    readonly isCompactSummary?: boolean;
    readonly isMeta?: boolean;
    readonly isSidechain?: boolean;
    readonly message?: { readonly content?: unknown; readonly role?: string; readonly stop_reason?: string };
    readonly origin?: { readonly kind?: string };
    readonly prNumber?: number;
    readonly prUrl?: string;
    readonly subtype?: string;
    readonly timestamp?: string;
    readonly type?: string;
}

export interface ArgsInterface {
    account: string | null;
    home: string;
    json: boolean;
    latestRepo: string | null;
    session: string;
    transcript: string | null;
}

export interface SessionMatchInterface {
    readonly accountDir: string;
    readonly file: string;
    readonly id: string;
    readonly mtimeMs: number;
}

export interface FindResultInterface {
    readonly inRequestedAccount: boolean | null;
    readonly matches: SessionMatchInterface[];
    readonly requestedMissing: boolean;
    readonly searched: string[];
}

interface ToolCallInterface {
    at?: string;
    error?: string;
    index: number;
    input: string;
    name: string;
    status: 'error' | 'no-result' | 'ok';
}

interface TimedTextInterface {
    readonly apiError?: boolean;
    readonly at?: string;
    readonly text: string;
}

export interface EndingInterface {
    readonly detail: string;
    readonly kind: string;
}

export interface DigestInterface {
    readonly agentCalls: number;
    readonly backgroundJobs: TimedTextInterface[];
    readonly branches: string[];
    readonly compactions: number;
    readonly cwds: string[];
    readonly ending: EndingInterface;
    readonly entrypoints: string[];
    readonly finalAssistantTexts: TimedTextInterface[];
    readonly firstActivity: string | null;
    readonly headlessLaunches: TimedTextInterface[];
    readonly lastActivity: string | null;
    readonly lastCompactSummary: string | null;
    readonly lastFullReply: TimedTextInterface | null;
    readonly ledgerMentions: string[];
    readonly notices: TimedTextInterface[];
    readonly parkedOnLimit: boolean;
    readonly prompts: TimedTextInterface[];
    readonly prs: { readonly number?: number; readonly url: string }[];
    readonly stillOpen: TimedTextInterface | null;
    readonly tailToolCalls: Omit<ToolCallInterface, 'index'>[];
    readonly title: string | null;
    readonly todos: { readonly content?: string; readonly status?: string }[] | null;
}

export interface SubagentInterface {
    readonly agentType?: string;
    readonly background: boolean;
    readonly description?: string;
    readonly isFinished: boolean;
    readonly mtimeMs: number;
    readonly result: string | null;
    readonly transcript: string | null;
}

interface ProbeResultInterface {
    readonly alive: boolean;
    readonly started?: string | null;
}

interface HolderInterface {
    readonly account: string;
    readonly cwd?: string;
    readonly pid: number;
    readonly status?: string;
}

interface PsReadInterface {
    readonly lines: string[];
    readonly ok: boolean;
}

interface LivenessInputInterface {
    readonly ageMs: number;
    readonly commandLines: string[];
    readonly holders: HolderInterface[];
    readonly parkedOnLimit: boolean;
    readonly psOk: boolean;
    readonly selfPids: Set<number>;
}

export interface LedgerInterface {
    readonly openRows: string[];
    readonly path: string;
}

export interface TranscriptInterface {
    readonly lastPromptLine: number | null;
    readonly lineCount: number;
    readonly stillOpenLines: number[];
    readonly text: string;
}

type EnvType = Record<string, string | undefined>;

/** Whether `s` is a UUID or a leading slice of one, at any length. */
function getIsUuidShaped(s: string): boolean {
    if (s.length === 0 || s.length > UUID_TEMPLATE.length) return false;
    for (let i = 0; i < s.length; i++) {
        const isDashSlot = UUID_TEMPLATE[i] === '-';
        if (isDashSlot ? s[i] !== '-' : !/[0-9a-f]/.test(s[i])) return false;
    }
    return true;
}

function getBareId(raw: string): string {
    return basename(String(raw).trim()).replace(/\.jsonl$/i, '').toLowerCase();
}

function getExpandedHome(path: string): string {
    return path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path;
}

/** A full UUID, or a prefix of one of at least 8 characters (pasted ids often lose their tail). */
export function parseSessionId(raw: string): string {
    const id = getBareId(raw);
    if (!getIsUuidShaped(id)) throw new Error(`Not a session id: "${raw}". Expected a UUID, a prefix of one or <uuid>.jsonl.`);
    if (id.length < MIN_PREFIX_CHARS) throw new Error(`Session id "${raw}" is too short: give at least ${MIN_PREFIX_CHARS} characters.`);
    return id;
}

/** `claude` → `.claude`; `claude8`, `acc8`, `claude-acc8`, `~/.claude-acc8` → `.claude-acc8`; `claude-x` → `.claude-x`. */
export function resolveAccount(raw: string): string {
    const leaf = basename(String(raw).trim().replace(/\/+$/, '')).replace(/^\./, '').toLowerCase();
    if (leaf === 'claude') return '.claude';
    const alias = leaf.match(/^(?:claude-?)?(?:acc)?(\d+)$/);
    if (alias && (leaf.startsWith('claude') || leaf.startsWith('acc'))) return `.claude-acc${alias[1]}`;
    if (/^claude-[a-z0-9-]+$/.test(leaf)) return `.${leaf}`;
    throw new Error(`Not an account: "${raw}". Use the CLI name (claude8), its folder (~/.claude-acc8) or acc8.`);
}

/** Strips paste debris (quotes, backticks, brackets, trailing punctuation) from one word. */
export function getCleanToken(raw: string): string {
    return raw.replace(PASTE_EDGES, '');
}

/**
 * One argv element as words: a pasted command or id list is split on whitespace, while anything else
 * (a path with a space in it) stays whole. `latest My Repo` keeps the repo path whole.
 */
export function getPastedWords(element: string): string[] {
    const trimmed = element.trim();
    if (!/\s/.test(trimmed)) return [trimmed];
    const words = trimmed.split(/\s+/);
    const first = getCleanToken(words[0]);
    if (first.toLowerCase() === 'latest') return ['latest', trimmed.slice(words[0].length).trim()];
    const isPasted =
        ENV_ASSIGNMENT.test(first) || RESUME_FLAGS.has(first.split('=')[0]) || /^claude\d*$/i.test(first) || getIsAccountLike(first) || getIsUuidShaped(getBareId(first));
    return isPasted ? words : [trimmed];
}

/**
 * Turns the raw argument string into meaningful words: a `claude --resume <id>` command's own words go,
 * `--resume=<id>` keeps the id, and `CLAUDE_CONFIG_DIR=<dir>` keeps the dir as an account hint.
 */
export function getMeaningfulTokens(argv: readonly string[]): string[] {
    const words: string[] = [];
    for (let i = 0; i < argv.length; i++) {
        const isFlagValue = i > 0 && VALUE_FLAGS.has(argv[i - 1]);
        const split = isFlagValue ? [argv[i]] : getPastedWords(argv[i]);
        for (let j = 0; j < split.length; j++) {
            const word = isFlagValue ? split[j] : getCleanToken(split[j]);
            if (word) words.push(word);
        }
    }
    const isResumeForm = words.some((w) => RESUME_FLAGS.has(w.split('=')[0]));
    const kept: string[] = [];
    for (let i = 0; i < words.length; i++) {
        const word = words[i];
        const env = word.match(ENV_ASSIGNMENT);
        if (env) {
            if (env[1] === 'CLAUDE_CONFIG_DIR' && env[2]) kept.push(getCleanToken(env[2]));
            continue;
        }
        const eq = word.indexOf('=');
        if (eq > 0 && RESUME_FLAGS.has(word.slice(0, eq))) {
            if (word.length > eq + 1) kept.push(word.slice(eq + 1));
            continue;
        }
        if (RESUME_FLAGS.has(word)) continue;
        if (isResumeForm && word.toLowerCase() === 'claude') continue;
        kept.push(word);
    }
    return kept;
}

function getIsAccountLike(raw: string): boolean {
    try {
        resolveAccount(raw);
        return true;
    } catch {
        return false;
    }
}

function getAccountFromPath(raw: string): string | null {
    return raw.match(/\/(\.claude[^/]*)\/projects\//)?.[1] ?? null;
}

export function parseArgs(argv: readonly string[]): ArgsInterface {
    const args: ArgsInterface = { account: null, home: homedir(), json: false, latestRepo: null, session: '', transcript: null };
    const positional: string[] = [];
    const tokens = getMeaningfulTokens(argv);
    for (let i = 0; i < tokens.length; i++) {
        const a = tokens[i];
        if (a === '--json') args.json = true;
        else if (a === '--transcript' || a === '--home') {
            const v = tokens[++i];
            if (!v) throw new Error(`${a} needs a value`);
            if (a === '--home') args.home = getExpandedHome(v);
            else args.transcript = v;
        } else if (a.startsWith('-')) throw new Error(`Unknown flag ${a}\n${USAGE}`);
        else positional.push(a);
    }
    if (positional.length === 0) throw new Error(USAGE);
    let rest = positional;
    if (positional[0].toLowerCase() === 'latest') {
        const repo = positional[1] && !getIsAccountLike(positional[1]) ? positional[1] : null;
        args.latestRepo = resolve(getExpandedHome(repo ?? process.cwd()));
        rest = positional.slice(repo ? 2 : 1);
    } else {
        const isLongEnough = (p: string): boolean => getBareId(p).length >= MIN_PREFIX_CHARS && getIsUuidShaped(getBareId(p));
        const sessionArg = positional.find(isLongEnough) ?? positional.find((p) => !getIsAccountLike(p));
        if (!sessionArg) throw new Error(`No session id among the arguments.\n${USAGE}`);
        args.session = parseSessionId(sessionArg);
        args.account = getAccountFromPath(sessionArg);
        rest = positional.filter((p) => p !== sessionArg);
    }
    const accounts = [...new Set(rest.map(resolveAccount))];
    if (accounts.length > 1) throw new Error(`More than one account named: ${accounts.join(', ')}\n${USAGE}`);
    if (accounts.length) args.account = accounts[0];
    return args;
}

function getAccountDirsWith(home: string, env: EnvType, sub: string): string[] {
    if (!existsSync(home)) throw new Error(`Home directory ${home} does not exist.`);
    const dirs = readdirSync(home)
        .filter((name) => /^\.claude[a-z0-9-]*$/.test(name))
        .map((name) => join(home, name));
    if (env.CLAUDE_CONFIG_DIR) dirs.push(resolve(env.CLAUDE_CONFIG_DIR));
    return [...new Set(dirs)].filter((d) => existsSync(join(d, sub)));
}

export function listAccountDirs(home: string, env: EnvType = process.env): string[] {
    return getAccountDirsWith(home, env, 'projects');
}

function getSessionIdsIn(projectDir: string, isWanted: (id: string) => boolean): string[] {
    let names: string[];
    try {
        names = readdirSync(projectDir);
    } catch {
        return [];
    }
    const ids: string[] = [];
    for (let i = 0; i < names.length; i++) {
        const id = names[i].replace(/\.jsonl$/, '');
        if (id !== names[i] && UUID.test(id) && isWanted(id)) ids.push(id);
    }
    return ids;
}

function getOrderedAccounts(home: string, account: string | null, env: EnvType): { readonly order: string[]; readonly preferred: string | null; readonly all: string[] } {
    const all = listAccountDirs(home, env);
    const preferred = account ? join(home, account) : null;
    const order = preferred && all.includes(preferred) ? [preferred, ...all.filter((d) => d !== preferred)] : all;
    return { all, order, preferred };
}

/** Finds `<id>.jsonl`, or every `<prefix>*.jsonl`, under each account's projects, requested account first. */
export function findSession(home: string, id: string, account: string | null = null, env: EnvType = process.env): FindResultInterface {
    const { all, order, preferred } = getOrderedAccounts(home, account, env);
    const isFull = UUID.test(id);
    const matches: SessionMatchInterface[] = [];
    for (const accountDir of order) {
        const projects = join(accountDir, 'projects');
        for (const project of readdirSync(projects)) {
            const projectDir = join(projects, project);
            const ids = isFull ? (existsSync(join(projectDir, `${id}.jsonl`)) ? [id] : []) : getSessionIdsIn(projectDir, (found) => found.startsWith(id));
            for (const found of ids) {
                const file = join(projectDir, `${found}.jsonl`);
                matches.push({ accountDir, file, id: found, mtimeMs: statSync(file).mtimeMs });
            }
        }
    }
    const isInRequested = (m: SessionMatchInterface): boolean => m.accountDir === preferred;
    matches.sort((a, b) => Number(isInRequested(b)) - Number(isInRequested(a)) || b.mtimeMs - a.mtimeMs);
    return {
        inRequestedAccount: preferred ? matches.some(isInRequested) : null,
        matches,
        requestedMissing: Boolean(preferred) && !all.includes(preferred ?? ''),
        searched: order,
    };
}

/** Claude Code's project folder name for a working dir: every non-alphanumeric character becomes `-`. */
export function getProjectDirName(cwd: string): string {
    return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/** Sessions started in `repo` or one of its `.claude/worktrees/*`, newest first. */
export function findRepoSessions(home: string, repo: string, account: string | null = null, env: EnvType = process.env): SessionMatchInterface[] {
    const rootName = getProjectDirName(repo);
    const worktreePrefix = getProjectDirName(`${repo}${WORKTREES_SEGMENT}`);
    const { order } = getOrderedAccounts(home, account, env);
    const matches: SessionMatchInterface[] = [];
    for (const accountDir of order) {
        const projects = join(accountDir, 'projects');
        for (const project of readdirSync(projects)) {
            if (project !== rootName && !project.startsWith(worktreePrefix)) continue;
            const projectDir = join(projects, project);
            for (const id of getSessionIdsIn(projectDir, () => true)) {
                const file = join(projectDir, `${id}.jsonl`);
                matches.push({ accountDir, file, id, mtimeMs: statSync(file).mtimeMs });
            }
        }
    }
    return matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** The distinct session ids among the matches: two copies of one id are not an ambiguity. */
export function getDistinctIds(matches: readonly SessionMatchInterface[]): string[] {
    return [...new Set(matches.map((m) => m.id))];
}

function getTitleOf(file: string): string {
    try {
        const lines = readFileSync(file, 'utf8').split(/\r?\n/);
        let title = '';
        for (let i = 0; i < lines.length; i++) {
            if (!lines[i].includes('"ai-title"')) continue;
            const record: SessionRecordInterface = JSON.parse(lines[i]);
            if (record.aiTitle) title = record.aiTitle;
        }
        return title || '(untitled)';
    } catch {
        return '(unreadable)';
    }
}

export function getAmbiguityText(prefix: string, matches: readonly SessionMatchInterface[]): string {
    const lines = [`Session prefix ${prefix} matches ${getDistinctIds(matches).length} sessions. Re-run with more of the id:`];
    for (const m of matches) {
        lines.push(`  ${m.id}  ${basename(m.accountDir)}  ${basename(dirname(m.file))}  "${getTitleOf(m.file)}"  ${new Date(m.mtimeMs).toISOString()}`);
    }
    return lines.join('\n');
}

function getTextOf(content: unknown): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    const blocks: ContentBlockInterface[] = content;
    return blocks
        .filter((b) => b?.type === 'text')
        .map((b) => b.text ?? '')
        .join('\n');
}

function getBlocks(r: SessionRecordInterface): ContentBlockInterface[] | null {
    const c = r.message?.content;
    return Array.isArray(c) ? c : null;
}

function getClipped(s: unknown, n: number): string {
    const t = String(s ?? '');
    return t.length > n ? `${t.slice(0, n)}… [+${t.length - n} chars]` : t;
}

function getSlashCommand(text: string): { readonly name: string; readonly text: string } | null {
    const name = text.match(/<command-name>\/?([^<]*)<\/command-name>/)?.[1]?.trim();
    if (!name) return null;
    const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim() ?? '';
    return { name, text: `/${name}${args ? ` ${args}` : ''}` };
}

/** What the user typed in this record, or null for tool results, harness echoes and built-in commands. */
export function getPromptText(r: SessionRecordInterface): string | null {
    if (r.isSidechain) return null;
    if (r.type === 'attachment') return getQueuedPromptText(r);
    if (r.type !== 'user' || r.isMeta || r.isCompactSummary) return null;
    const blocks = getBlocks(r);
    if (blocks && blocks.some((b) => b?.type === 'tool_result')) return null;
    return getHumanText(getTextOf(r.message?.content), r.origin?.kind);
}

/** A message the user typed while Claude was busy: Claude Code stores it as a `queued_command` attachment. */
function getQueuedPromptText(r: SessionRecordInterface): string | null {
    const queued = r.attachment;
    if (queued?.type !== 'queued_command' || (queued.commandMode && queued.commandMode !== 'prompt')) return null;
    const text = getHumanText(getTextOf(queued.prompt), queued.origin?.kind);
    return text ? `${text}\n(queued while the assistant was working)` : null;
}

function getHumanText(text: string, kind: string | undefined): string | null {
    const raw = text.trim();
    if (!raw) return null;
    if (kind && kind !== 'human') return null;
    if (HARNESS_ECHO.test(raw) || raw.startsWith('<cross-session-message')) return null;
    const command = getSlashCommand(raw);
    if (command) return BUILTIN_COMMANDS.has(command.name) ? null : command.text;
    return raw;
}

function getIsBookkeeping(r: SessionRecordInterface, prompt: string | null): boolean {
    if (r.type !== 'user' || prompt) return false;
    return /^(<local-command-|<command-name>|<command-message>)/.test(getTextOf(r.message?.content).trim());
}

function getToolInputSummary(input: Record<string, unknown> = {}): string {
    const pick = input.command ?? input.file_path ?? input.description ?? input.pattern ?? input.prompt ?? input.query;
    return getClipped(pick ?? JSON.stringify(input), NOTICE_CHARS).replace(/\s+/g, ' ');
}

/** The text from a reply's last "Still open:" heading onward, or null. */
export function getStillOpenBlock(text: string): string | null {
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) if (STILL_OPEN.test(lines[i])) return lines.slice(i).join('\n');
    return null;
}

export function parseRecords(text: string): { readonly dropped: number; readonly records: SessionRecordInterface[] } {
    const records: SessionRecordInterface[] = [];
    let dropped = 0;
    for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
            records.push(JSON.parse(line));
        } catch {
            dropped++;
        }
    }
    return { dropped, records };
}

function getLedgerMentions(text: string, into: Map<string, number>, order: number): void {
    for (const match of text.matchAll(LEDGER_PATH)) into.set(match[0], order);
}

export function digestSession(records: readonly SessionRecordInterface[]): DigestInterface {
    const cwds = new Set<string>();
    const branches = new Set<string>();
    const prompts: TimedTextInterface[] = [];
    const prs = new Map<string, { readonly number?: number; readonly url: string }>();
    const toolCalls = new Map<string, ToolCallInterface>();
    const assistantTexts: TimedTextInterface[] = [];
    const notices: TimedTextInterface[] = [];
    const entrypoints = new Set<string>();
    const ledgers = new Map<string, number>();
    const backgroundJobs: TimedTextInterface[] = [];
    const headlessLaunches: TimedTextInterface[] = [];
    let title: string | null = null;
    let lastSummary: string | null = null;
    let compactions = 0;
    let todos: DigestInterface['todos'] = null;
    let first: string | null = null;
    let last: string | null = null;
    let lastConversational: SessionRecordInterface | null = null;
    let lastFullReply: TimedTextInterface | null = null;
    let stillOpen: TimedTextInterface | null = null;
    let lastPromptIndex = -1;

    records.forEach((r, index) => {
        if (r.timestamp) {
            first ??= r.timestamp;
            last = r.timestamp;
        }
        if (r.entrypoint) entrypoints.add(r.entrypoint);
        if (r.type === 'ai-title' && r.aiTitle) title = r.aiTitle;
        if (r.type === 'pr-link' && r.prUrl) prs.set(r.prUrl, { number: r.prNumber, url: r.prUrl });
        if (r.type === 'system' && r.content && r.subtype !== 'turn_duration' && r.subtype !== 'compact_boundary') {
            notices.push({ at: r.timestamp, text: getClipped(r.content, NOTICE_CHARS) });
        }
        if (r.isSidechain) return;
        if (r.cwd) cwds.add(r.cwd);
        if (r.gitBranch && r.gitBranch !== 'HEAD') branches.add(r.gitBranch);
        if (r.type === 'system' && r.subtype === 'compact_boundary') compactions++;
        if (r.type === 'user' && r.isCompactSummary) lastSummary = getTextOf(r.message?.content);
        const prompt = getPromptText(r);
        if (prompt) {
            prompts.push({ at: r.timestamp, text: getClipped(prompt, PROMPT_CHARS) });
            lastPromptIndex = index;
        }
        if ((r.type === 'assistant' || r.type === 'user') && !getIsBookkeeping(r, prompt)) lastConversational = r;
        const blocks = getBlocks(r);
        if (!blocks) return;
        for (const b of blocks) {
            if (r.type === 'assistant' && b.type === 'text' && b.text?.trim()) {
                const isApiError = Boolean(r.isApiErrorMessage);
                assistantTexts.push({ apiError: isApiError, at: r.timestamp, text: b.text });
                getLedgerMentions(b.text, ledgers, index);
                if (!isApiError && r.message?.stop_reason === 'end_turn') lastFullReply = { at: r.timestamp, text: getClipped(b.text, FULL_REPLY_CHARS) };
                const block = isApiError ? null : getStillOpenBlock(b.text);
                if (block) stillOpen = { at: r.timestamp, text: getClipped(block, STILL_OPEN_CHARS) };
            }
            if (r.type === 'assistant' && b.type === 'tool_use' && b.id) {
                const summary = getToolInputSummary(b.input);
                toolCalls.set(b.id, { at: r.timestamp, index, input: summary, name: b.name ?? '?', status: 'no-result' });
                getLedgerMentions(JSON.stringify(b.input ?? {}), ledgers, index);
                const inputTodos = b.input?.todos;
                if (b.name === 'TodoWrite' && Array.isArray(inputTodos)) todos = inputTodos;
                const command = typeof b.input?.command === 'string' ? b.input.command : '';
                if (b.name === 'Bash' && b.input?.run_in_background === true) backgroundJobs.push({ at: r.timestamp, text: getClipped(command, COMMAND_CHARS) });
                if (HEADLESS_COMMAND.test(command)) headlessLaunches.push({ at: r.timestamp, text: getClipped(command, COMMAND_CHARS) });
            }
            const call = b.tool_use_id ? toolCalls.get(b.tool_use_id) : undefined;
            if (r.type === 'user' && b.type === 'tool_result' && call) {
                call.status = b.is_error ? 'error' : 'ok';
                if (b.is_error) call.error = getClipped(getTextOf(b.content) || String(b.content ?? ''), NOTICE_CHARS);
            }
        }
    });

    const calls = [...toolCalls.values()];
    const pending = calls.filter((c) => c.status === 'no-result' && c.index > lastPromptIndex);
    return {
        agentCalls: calls.filter((c) => c.name === 'Agent').length,
        backgroundJobs: backgroundJobs.slice(-TAIL_JOBS),
        branches: [...branches],
        compactions,
        cwds: [...cwds],
        ending: classifyEnding(lastConversational, pending, notices.at(-1), assistantTexts.at(-1)),
        entrypoints: [...entrypoints],
        finalAssistantTexts: assistantTexts.slice(-3).map((t) => ({ ...t, text: getClipped(t.text, FINAL_TEXT_CHARS) })),
        firstActivity: first,
        headlessLaunches: headlessLaunches.slice(-TAIL_JOBS),
        lastActivity: last,
        lastCompactSummary: lastSummary ? getClipped(lastSummary, SUMMARY_CHARS) : null,
        lastFullReply,
        ledgerMentions: [...ledgers.entries()].sort((a, b) => b[1] - a[1]).map(([path]) => path),
        notices: notices.slice(-5),
        parkedOnLimit: getIsParked(notices.at(-1), lastConversational),
        prompts,
        prs: [...prs.values()],
        stillOpen,
        tailToolCalls: calls.slice(-TAIL_TOOL_CALLS).map(({ index: _index, ...c }) => c),
        title,
        todos,
    };
}

function getIsParked(lastNotice: TimedTextInterface | undefined, lastConversational: SessionRecordInterface | null): boolean {
    return Boolean(lastNotice && PARKED_TEXT.test(lastNotice.text) && (lastNotice.at ?? '') >= (lastConversational?.timestamp ?? ''));
}

export function classifyEnding(
    lastRecord: SessionRecordInterface | null,
    pending: readonly ToolCallInterface[],
    lastNotice: TimedTextInterface | undefined | null,
    lastText: TimedTextInterface | undefined | null,
): EndingInterface {
    const lastAt = lastRecord?.timestamp ?? '';
    if (lastNotice && LIMIT_TEXT.test(lastNotice.text) && (lastNotice.at ?? '') >= lastAt) return { detail: lastNotice.text, kind: 'usage-limit' };
    if (lastText?.apiError && (lastText.at ?? '') >= lastAt) {
        return { detail: getClipped(lastText.text, NOTICE_CHARS), kind: LIMIT_TEXT.test(lastText.text) ? 'usage-limit' : 'api-error' };
    }
    const asked = pending.find((c) => c.name === 'AskUserQuestion');
    if (asked) return { detail: asked.input, kind: 'awaiting-user-answer' };
    if (pending.length) return { detail: pending.map((c) => `${c.name}: ${c.input}`).join(' | '), kind: 'died-mid-tool' };
    if (!lastRecord) return { detail: 'no conversation records', kind: 'empty' };
    if (lastRecord.type === 'user') return { detail: 'last record is a user turn or tool result with no assistant reply after it', kind: 'interrupted-before-reply' };
    const stop = lastRecord.message?.stop_reason;
    if (stop === 'end_turn') {
        return { detail: 'the assistant finished a turn; read its last message to see whether the task was done or it was waiting on you', kind: 'turn-ended' };
    }
    return { detail: `last assistant stop_reason: ${stop ?? 'none'}`, kind: 'unknown' };
}

/** The open rows of every markdown table with a `state` column: a task-list-orchestrate ledger's to-do list. */
export function getOpenLedgerRows(text: string): string[] {
    const rows: string[] = [];
    let stateColumn = -1;
    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('|')) {
            stateColumn = -1;
            continue;
        }
        const cells = trimmed.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
        const header = cells.findIndex((c) => /^(state|status)$/i.test(c));
        if (header !== -1) {
            stateColumn = header;
            continue;
        }
        if (stateColumn === -1 || cells.every((c) => /^:?-+:?$/.test(c))) continue;
        const state = (cells[stateColumn] ?? '').replace(/[*_`]/g, '');
        if (state && !LEDGER_CLOSED_STATES.test(state)) rows.push(getClipped(trimmed, LEDGER_ROW_CHARS));
    }
    return rows;
}

/** Condensed transcript with a line index up top, so a multi-megabyte session can be read in ranges. */
export function getTranscript(records: readonly SessionRecordInterface[]): TranscriptInterface {
    const body: string[] = [];
    const promptLines: number[] = [];
    const compactionLines: number[] = [];
    const stillOpenLines: number[] = [];
    const names = new Map<string, string>();
    const push = (entry: string, marks?: number[]): void => {
        if (body.length) body.push('');
        marks?.push(body.length + 1);
        body.push(...entry.split(/\r?\n/));
    };
    for (const r of records) {
        if (r.isSidechain) continue;
        const at = (r.timestamp ?? '').slice(0, 19);
        if (r.type === 'system' && r.subtype === 'compact_boundary') push(`[${at}] ===== CONTEXT COMPACTED =====`, compactionLines);
        const prompt = getPromptText(r);
        if (r.type === 'user' && r.isCompactSummary) push(`[${at}] COMPACTION SUMMARY:\n${getTextOf(r.message?.content)}`);
        else if (prompt) push(`[${at}] USER:\n${prompt}`, promptLines);
        else if (r.type === 'user' && !r.isMeta && getTextOf(r.message?.content).trim()) {
            push(`[${at}] HARNESS (data, not a prompt): ${getClipped(getTextOf(r.message?.content), TRANSCRIPT_RESULT_CHARS)}`);
        }
        const blocks = getBlocks(r);
        if (!blocks) continue;
        for (const b of blocks) {
            if (r.type === 'assistant' && b.type === 'text' && b.text?.trim()) {
                push(`[${at}] ASSISTANT${r.isApiErrorMessage ? ' (API error)' : ''}:\n${b.text}`, getStillOpenBlock(b.text) ? stillOpenLines : undefined);
            }
            if (r.type === 'assistant' && b.type === 'tool_use') {
                if (b.id) names.set(b.id, b.name ?? '?');
                push(`[${at}] TOOL ${b.name}: ${getClipped(JSON.stringify(b.input), TRANSCRIPT_INPUT_CHARS)}`);
            }
            if (r.type === 'user' && b.type === 'tool_result') {
                const text = getTextOf(b.content) || (typeof b.content === 'string' ? b.content : '');
                push(`[${at}] RESULT${b.is_error ? ' (ERROR)' : ''} ${names.get(b.tool_use_id ?? '') ?? ''}: ${getClipped(text, TRANSCRIPT_RESULT_CHARS)}`);
            }
        }
    }
    const offset = TRANSCRIPT_HEADER_LINES;
    const shift = (lines: number[]): number[] => lines.map((n) => n + offset);
    const header = [
        '# Condensed transcript. Line numbers below are lines of THIS file; read it in ranges.',
        `# USER prompts at: ${shift(promptLines).join(', ') || 'none'}`,
        `# Compactions at: ${shift(compactionLines).join(', ') || 'none'}`,
        `# Replies with "Still open:" at: ${shift(stillOpenLines).join(', ') || 'none'}`,
        '',
    ];
    const lines = [...header, ...body];
    return {
        lastPromptLine: promptLines.length ? (promptLines.at(-1) ?? 0) + offset : null,
        lineCount: lines.length,
        stillOpenLines: shift(stillOpenLines),
        text: lines.join('\n'),
    };
}

export function renderTranscript(records: readonly SessionRecordInterface[]): string {
    return getTranscript(records).text;
}

/** The records in a file's last `bytes` (a partial first line dropped): a sub-agent's ending without parsing megabytes. */
export function getFileTail(path: string, bytes: number): { readonly isWhole: boolean; readonly records: SessionRecordInterface[] } {
    const size = statSync(path).size;
    if (size <= bytes) return { isWhole: true, records: parseRecords(readFileSync(path, 'utf8')).records };
    const buffer = Buffer.alloc(bytes);
    const fd = openSync(path, 'r');
    try {
        readSync(fd, buffer, 0, bytes, size - bytes);
    } finally {
        closeSync(fd);
    }
    const text = buffer.toString('utf8');
    return { isWhole: false, records: parseRecords(text.slice(text.indexOf('\n') + 1)).records };
}

function getSubagentOutcome(transcript: string | null): { readonly isFinished: boolean; readonly result: string | null } {
    if (!transcript) return { isFinished: false, result: null };
    try {
        const tail = getFileTail(transcript, SUBAGENT_TAIL_BYTES);
        const hasAssistant = tail.records.some((r) => r.type === 'assistant');
        const { records } = hasAssistant || tail.isWhole ? tail : parseRecords(readFileSync(transcript, 'utf8'));
        let result: string | null = null;
        let isFinished = false;
        for (const r of records) {
            if (r.type !== 'assistant') continue;
            const text = getTextOf(r.message?.content).trim();
            if (text) result = text;
            isFinished = r.message?.stop_reason === 'end_turn';
        }
        return { isFinished, result: result ? getClipped(result.replace(/\s+/g, ' '), SUBAGENT_RESULT_CHARS) : null };
    } catch {
        return { isFinished: false, result: '(unreadable transcript)' };
    }
}

/** Every sub-agent the session launched, with whether it finished and the gist of its last reply. */
export function listSubagents(sessionFile: string): SubagentInterface[] {
    const dir = join(sessionFile.replace(/\.jsonl$/, ''), 'subagents');
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
        .filter((f) => f.endsWith('.meta.json'))
        .map((f) => {
            const path = join(dir, f.replace(/\.meta\.json$/, '.jsonl'));
            const transcript = existsSync(path) ? path : null;
            const base = { ...getSubagentOutcome(transcript), mtimeMs: transcript ? statSync(transcript).mtimeMs : 0, transcript };
            try {
                const meta: { agentType?: string; description?: string; requestShape?: string } = JSON.parse(readFileSync(join(dir, f), 'utf8'));
                return { ...base, agentType: meta.agentType, background: meta.requestShape === 'background', description: meta.description };
            } catch {
                return { ...base, agentType: 'unknown', background: false, description: `(unreadable ${f})` };
            }
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function getDefaultProbe(pid: number): ProbeResultInterface {
    try {
        process.kill(pid, 0);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EPERM') return { alive: false };
    }
    try {
        const started = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } }).trim();
        return { alive: true, started };
    } catch {
        return { alive: true, started: null };
    }
}

export function getAncestorPids(start: number = process.pid): Set<number> {
    const pids = new Set<number>();
    let pid = start;
    try {
        while (pid > 1 && !pids.has(pid)) {
            pids.add(pid);
            pid = Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim());
        }
    } catch {
        return pids;
    }
    return pids;
}

export function getIsPidReused(started: string | null | undefined, procStart: string | null | undefined): boolean {
    const a = Date.parse(`${started} UTC`);
    const b = Date.parse(`${procStart} UTC`);
    if (Number.isNaN(a) || Number.isNaN(b)) return false;
    return Math.abs(a - b) > PID_REUSE_TOLERANCE_MS;
}

export function getRegistryHolders(accountDirs: readonly string[], id: string, probe: (pid: number) => ProbeResultInterface = getDefaultProbe): HolderInterface[] {
    const holders: HolderInterface[] = [];
    for (const accountDir of accountDirs) {
        const dir = join(accountDir, 'sessions');
        if (!existsSync(dir)) continue;
        for (const f of readdirSync(dir).filter((n) => n.endsWith('.json'))) {
            let entry: { cwd?: string; pid?: unknown; procStart?: string; sessionId?: string; status?: string };
            try {
                entry = JSON.parse(readFileSync(join(dir, f), 'utf8'));
            } catch {
                continue;
            }
            const pid = entry.pid;
            if (entry.sessionId !== id || typeof pid !== 'number' || !Number.isInteger(pid)) continue;
            const { alive, started } = probe(pid);
            if (alive && !getIsPidReused(started, entry.procStart)) holders.push({ account: basename(accountDir), cwd: entry.cwd, pid, status: entry.status });
        }
    }
    return holders;
}

function getPsOutput(): string {
    return execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', maxBuffer: PS_MAX_BUFFER_BYTES });
}

/** The process table, read twice at most: a loaded machine's table can pass 1 MB, and one read can fail transiently. */
export function getProcessTable(readPs: () => string = getPsOutput): PsReadInterface {
    for (let attempt = 0; attempt < PS_ATTEMPTS; attempt++) {
        try {
            return { lines: readPs().split(/\r?\n/).map((l) => l.trim()).filter(Boolean), ok: true };
        } catch {
            continue;
        }
    }
    return { lines: [], ok: false };
}

function getPidOf(psLine: string): number {
    return Number(psLine.split(/\s+/, 1)[0]);
}

/** The worktree roots among the working dirs (a subfolder of one collapses into it). */
export function getWorktreeRoots(cwds: readonly string[]): string[] {
    const inWorktrees = [...new Set(cwds.filter((c) => c.includes(WORKTREES_SEGMENT)))].sort((a, b) => a.length - b.length);
    const roots: string[] = [];
    for (const cwd of inWorktrees) if (!roots.some((r) => cwd === r || cwd.startsWith(`${r}/`))) roots.push(cwd);
    return roots;
}

/** The repository a working dir belongs to: the part before `.claude/worktrees/`, else the nearest `.git`. */
export function getRepoRoot(cwd: string, hasGit: (dir: string) => boolean = (dir) => existsSync(join(dir, '.git'))): string {
    const cut = cwd.indexOf(WORKTREES_SEGMENT);
    if (cut !== -1) return cwd.slice(0, cut);
    for (let dir = cwd; dir !== dirname(dir); dir = dirname(dir)) if (hasGit(dir)) return dir;
    return cwd;
}

export function assessLiveness({ ageMs, commandLines, holders, parkedOnLimit, psOk, selfPids }: LivenessInputInterface): { readonly state: string; readonly text: string } {
    if (holders.some((h) => selfPids.has(h.pid))) return { state: 'SELF', text: 'SELF — this is the session running this script; there is nothing to pick up' };
    if (holders.length) {
        const who = holders.map((h) => `pid ${h.pid} (${[h.account, h.status, h.cwd].filter(Boolean).join(', ')})`).join('; ');
        return { state: 'LIVE', text: `LIVE — a running Claude process holds this session: ${who}` };
    }
    if (commandLines.length) return { state: 'LIVE', text: `LIVE — a process names this session: ${commandLines.join(' ; ')}` };
    if (parkedOnLimit) return { state: 'POSSIBLY LIVE', text: 'POSSIBLY LIVE — its last notice says it will continue automatically after the limit resets' };
    if (ageMs < LIVE_WINDOW_MS) return { state: 'POSSIBLY LIVE', text: `POSSIBLY LIVE — the file changed ${Math.round(ageMs / 1000)}s ago` };
    if (!psOk) return { state: 'UNKNOWN', text: 'UNKNOWN — the process table could not be read; confirm the session is closed before continuing' };
    return { state: 'idle', text: 'idle — no running Claude process holds it and the file is not recently modified' };
}

interface ReportInterface {
    readonly account: string;
    readonly accountNote: string | null;
    readonly currentRepo: string;
    readonly digest: DigestInterface;
    readonly droppedLines: number;
    readonly file: string;
    readonly ledgers: LedgerInterface[];
    readonly liveness: string;
    readonly livenessState: string;
    readonly modified: string;
    readonly otherMatches: string[];
    readonly repos: string[];
    readonly sessionId: string;
    readonly subagents: SubagentInterface[];
    readonly transcript: { readonly lastPromptLine: number | null; readonly lineCount: number; readonly path: string; readonly stillOpenLines: number[] } | null;
    readonly worktreeProcesses: string[];
}

function renderSubagentLine(s: SubagentInterface): string {
    const state = s.isFinished ? 'finished' : 'UNFINISHED';
    return `- [${state}] ${s.description} (${s.agentType}${s.background ? ', background' : ''}) — ${s.transcript ?? 'no transcript'}${s.result ? `\n  - last reply: ${s.result}` : ''}`;
}

function renderMarkdown(report: ReportInterface): string {
    const d = report.digest;
    const isHeadless = d.entrypoints.some((e) => e !== 'cli');
    const foreignRepos = report.repos.filter((r) => r !== report.currentRepo);
    const t = report.transcript;
    const lines = [
        `# Session ${report.sessionId}`,
        '',
        `- **File:** ${report.file}`,
        `- **Account:** ${report.account}${report.accountNote ? ` — ${report.accountNote}` : ''}`,
        `- **Title:** ${d.title ?? '—'}`,
        `- **Entrypoint:** ${d.entrypoints.join(', ') || '—'}${isHeadless ? ' — HEADLESS: a script built its prompt' : ''}`,
        `- **Active:** ${d.firstActivity ?? '?'} → ${d.lastActivity ?? '?'} (file modified ${report.modified})`,
        `- **Liveness:** ${report.liveness}`,
        `- **Ending:** \`${d.ending.kind}\` — ${d.ending.detail}`,
        `- **Repos:** ${report.repos.join(', ') || '—'}${foreignRepos.length ? ` — ANOTHER REPO than this session's (${report.currentRepo}): its CLAUDE.md governs` : ''}`,
        `- **Worktrees:** ${getWorktreeRoots(d.cwds).join(', ') || 'none'}`,
        `- **Branches:** ${d.branches.join(', ') || '—'}`,
        `- **PRs linked:** ${d.prs.map((p) => `#${p.number} ${p.url}`).join(', ') || 'none'}`,
        `- **Compactions:** ${d.compactions}${d.compactions > 1 ? ' (only the last summary is below; earlier ones are in the transcript)' : ''}`,
        `- **Ledgers named:** ${report.ledgers.map((l) => l.path).join(', ') || 'none'}`,
    ];
    if (report.droppedLines) lines.push(`- **Unparseable lines skipped:** ${report.droppedLines}`);
    if (report.otherMatches.length) lines.push(`- **Same id also in:** ${report.otherMatches.join(', ')}`);
    if (t) {
        lines.push(`- **Condensed transcript:** ${t.path} (${t.lineCount} lines; last human prompt at line ${t.lastPromptLine ?? '—'}; "Still open:" replies at ${t.stillOpenLines.slice(-3).join(', ') || '—'})`);
    }
    for (const ledger of report.ledgers) {
        lines.push('', `## Ledger open rows: ${ledger.path} (${ledger.openRows.length})`, '', ...(ledger.openRows.length ? ledger.openRows : ['(every row is closed)']));
    }
    if (d.stillOpen) lines.push('', `## Last "Still open:" block (${d.stillOpen.at})`, '', d.stillOpen.text);
    if (report.worktreeProcesses.length) lines.push('', '## Processes still running in its worktrees', '', ...report.worktreeProcesses.map((p) => `- ${p}`));
    lines.push('', `## Human prompts (${d.prompts.length})`, '');
    for (const p of d.prompts) lines.push(`### ${p.at}`, '', p.text, '');
    if (d.lastCompactSummary) lines.push('## Last compaction summary', '', d.lastCompactSummary, '');
    if (d.todos) lines.push('## Last todo list', '', ...d.todos.map((todo) => `- [${todo.status}] ${todo.content}`), '');
    if (d.lastFullReply) lines.push(`## Last full reply (${d.lastFullReply.at})`, '', d.lastFullReply.text, '');
    lines.push('## Final assistant messages', '');
    for (const text of d.finalAssistantTexts) lines.push(`### ${text.at}${text.apiError ? ' (API error)' : ''}`, '', text.text, '');
    lines.push('## Last tool calls', '');
    for (const c of d.tailToolCalls) lines.push(`- ${c.at} **${c.name}** [${c.status}] ${c.input}${c.error ? `\n  - error: ${c.error}` : ''}`);
    if (d.backgroundJobs.length || d.headlessLaunches.length) {
        lines.push('', '## Background jobs and headless launches (latest)', '');
        for (const j of d.backgroundJobs) lines.push(`- ${j.at} background: ${j.text}`);
        for (const j of d.headlessLaunches) lines.push(`- ${j.at} headless: ${j.text}`);
    }
    if (report.subagents.length) {
        const unfinished = report.subagents.filter((s) => !s.isFinished);
        const finished = report.subagents.filter((s) => s.isFinished);
        lines.push('', `## Sub-agents launched (${report.subagents.length}: ${unfinished.length} unfinished, ${finished.length} finished; newest first)`, '');
        for (const s of unfinished) lines.push(renderSubagentLine(s));
        for (const s of finished.slice(0, FINISHED_SUBAGENTS_SHOWN)) lines.push(renderSubagentLine(s));
        if (finished.length > FINISHED_SUBAGENTS_SHOWN) lines.push(`- … ${finished.length - FINISHED_SUBAGENTS_SHOWN} older finished sub-agents (all in --json)`);
    }
    if (d.notices.length) lines.push('', '## Last system notices', '', ...d.notices.map((n) => `- ${n.at} ${n.text}`));
    return lines.join('\n');
}

interface MainOptionsInterface {
    readonly cwd?: string;
    readonly env?: EnvType;
    readonly now?: number;
    readonly probe?: (pid: number) => ProbeResultInterface;
    readonly psRead?: () => PsReadInterface;
    readonly selfPids?: Set<number> | null;
}

function getLedgers(paths: readonly string[]): LedgerInterface[] {
    const ledgers: LedgerInterface[] = [];
    for (const raw of paths) {
        const path = getExpandedHome(raw);
        if (!existsSync(path)) continue;
        try {
            ledgers.push({ openRows: getOpenLedgerRows(readFileSync(path, 'utf8')), path });
        } catch {
            ledgers.push({ openRows: ['(unreadable)'], path });
        }
    }
    return ledgers;
}

export function main(argv: readonly string[] = process.argv.slice(2), options: MainOptionsInterface = {}): string {
    const { cwd = process.cwd(), env = process.env, now = Date.now(), probe = getDefaultProbe, psRead = getProcessTable, selfPids = null } = options;
    const args = parseArgs(argv);
    const ps = psRead();
    const self = selfPids ?? getAncestorPids();
    const registryDirs = getAccountDirsWith(args.home, env, 'sessions');
    const getNamingLines = (id: string): string[] => ps.lines.filter((l) => l.includes(id) && !l.includes('locate-session.m') && !self.has(getPidOf(l)));
    let hit: SessionMatchInterface;
    let matches: SessionMatchInterface[];
    let accountNote: string | null = null;
    if (args.latestRepo) {
        const repo = getRepoRoot(args.latestRepo);
        const candidates = findRepoSessions(args.home, repo, args.account, env);
        const free = candidates.find((m) => getRegistryHolders(registryDirs, m.id, probe).length === 0 && getNamingLines(m.id).length === 0);
        if (!free) throw new Error(`No session that no process holds was found for ${repo} (${candidates.length} held or none recorded).`);
        hit = free;
        matches = [free];
    } else {
        const found = findSession(args.home, args.session, args.account, env);
        if (found.matches.length === 0) {
            const where = found.searched.join(', ') || `no ~/.claude* account under ${args.home}`;
            const what = UUID.test(args.session) ? `Session ${args.session}` : `No session starting with ${args.session};`;
            throw new Error(`${what} not found in any of: ${where}${found.requestedMissing ? ` (${args.account} does not exist)` : ''}`);
        }
        if (getDistinctIds(found.matches).length > 1) throw new Error(getAmbiguityText(args.session, found.matches));
        matches = found.matches;
        hit = matches[0];
        if (found.requestedMissing) accountNote = `the requested ${args.account} does not exist; found here instead`;
        else if (args.account && !found.inRequestedAccount) accountNote = `not found in the requested ${args.account}; found here instead`;
    }
    const sessionId = hit.id;
    const { dropped, records } = parseRecords(readFileSync(hit.file, 'utf8'));
    const digest = digestSession(records);
    const liveness = assessLiveness({
        ageMs: now - hit.mtimeMs,
        commandLines: getNamingLines(sessionId),
        holders: getRegistryHolders(registryDirs, sessionId, probe),
        parkedOnLimit: digest.parkedOnLimit,
        psOk: ps.ok,
        selfPids: self,
    });
    let transcript: ReportInterface['transcript'] = null;
    if (args.transcript) {
        const rendered = getTranscript(records);
        writeFileSync(args.transcript, rendered.text);
        transcript = { lastPromptLine: rendered.lastPromptLine, lineCount: rendered.lineCount, path: args.transcript, stillOpenLines: rendered.stillOpenLines };
    }
    const worktrees = getWorktreeRoots(digest.cwds);
    const report: ReportInterface = {
        account: basename(hit.accountDir),
        accountNote,
        currentRepo: getRepoRoot(cwd),
        digest,
        droppedLines: dropped,
        file: hit.file,
        ledgers: getLedgers(digest.ledgerMentions),
        liveness: liveness.text,
        livenessState: liveness.state,
        modified: new Date(hit.mtimeMs).toISOString(),
        otherMatches: matches.slice(1).map((m) => m.file),
        repos: [...new Set(digest.cwds.map((c) => getRepoRoot(c)))],
        sessionId,
        subagents: listSubagents(hit.file),
        transcript,
        worktreeProcesses: ps.lines.filter((l) => !self.has(getPidOf(l)) && worktrees.some((w) => l.includes(w))).map((l) => getClipped(l, COMMAND_CHARS)),
    };
    return args.json ? JSON.stringify(report, null, 2) : renderMarkdown(report);
}

if (getIsMainModule(import.meta.url)) {
    try {
        console.log(main());
    } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
    }
}
