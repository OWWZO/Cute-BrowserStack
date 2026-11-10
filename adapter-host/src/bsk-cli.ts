/**
 * Standalone BrowserSkill CLI.
 *
 * This file is intentionally only a Commander adapter. Argument validation,
 * wire-shape construction, timeouts, and protocol calls remain in
 * `src/bsk/commands/**`; the CLI owns transport setup and presentation only.
 * It never starts a local daemon or spawns a child process.
 */

import * as fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { InvalidArgumentError, Command, Option as CommanderOption } from 'commander';

import {
  BskClient,
  type BskCallOptions,
  type BskClientOptions,
} from './bsk/client.js';
import * as commandLayer from './bsk/commands/index.js';
import {
  extractToCsv,
  parseExtractFieldsJson,
  validateExtractFields,
} from './bsk/commands/extract.js';
import { BskCommandExit, isBskCommandExit } from './bsk/commands/outcome.js';
import { projectObservation } from './bsk/commands/view.js';
import {
  assertSavableRecording,
  validRecordingId,
  validateVideoChunk,
} from './bsk/commands/video.js';
import { validateScreenshotChunk } from './bsk/commands/screenshot.js';
import type { BskCaller, SnapshotProfile } from './bsk/commands/types.js';
import {
  parseDurationMs,
  parseExpectations,
  parsePositiveInt,
  parseTimeoutMs,
  withActionMetadata,
} from './bsk/commands/args.js';
import { BskRpcError, BskUsageError, classifyFailure } from './bsk/errors.js';
import {
  BSK_AGENT_MODE_ENV,
  BSK_HOME_ENV,
  BSK_OUTPUT_FORMAT_ENV,
  BSK_SNAPSHOT_PROFILE_ENV,
  BSK_TRANSPORT_ENV,
} from './bsk/env.js';
import { discoverLocalDaemon, resolveBskHome } from './bsk/local/discovery.js';
import { LocalIpcClient } from './bsk/local/local-ipc-client.js';
import { runBskAdapterCli } from './bsk-adapter-cli.js';
import type {
  ActionExpectation,
  GetHtmlResult,
  MouseButton,
  ScreenshotScope,
  TabScope,
  VideoGrant,
  VideoRecording,
  WaitUntil,
} from './bsk/protocol.js';

/** A stream-like sink used by the CLI and by unit tests. */
export interface BskCliOutput {
  write(chunk: string): unknown;
}

/** Minimal client surface needed by the CLI runtime. */
export type BskCliClient = BskCaller & {
  close?: () => Promise<void>;
};

export type BskCliTransport = 'remote' | 'local';
export type BskOutputFormat = 'auto' | 'text' | 'json';

export interface BskCliClientFactoryOptions {
  transport?: BskCliTransport;
  url?: string;
  browserId?: string;
  bskHome?: string;
  daemonSocket?: string;
}

/** Factory seam used by tests; the production factory chooses WS or local IPC. */
export type BskCliClientFactory = (options: BskCliClientFactoryOptions) => Promise<BskCliClient>;

type CommandLayer = Pick<
  typeof commandLayer,
  | 'navigate'
  | 'navigateBack'
  | 'navigateForward'
  | 'reload'
  | 'click'
  | 'hover'
  | 'drag'
  | 'extract'
  | 'dialogStatus'
  | 'dialogAccept'
  | 'dialogDismiss'
  | 'operationAwait'
  | 'operationCancel'
  | 'cooperate'
  | 'step'
  | 'videoCapabilities'
  | 'videoStart'
  | 'videoStatus'
  | 'videoStop'
  | 'videoRead'
  | 'videoList'
  | 'videoDiscard'
  | 'videoExported'
  | 'wheel'
  | 'scrollTo'
  | 'focus'
  | 'blur'
  | 'fill'
  | 'press'
  | 'select'
  | 'upload'
  | 'download'
  | 'downloadBytes'
  | 'readTransfer'
  | 'snapshot'
  | 'observe'
  | 'getHtml'
  | 'evaluate'
  | 'screenshot'
  | 'screenshotFullPage'
  | 'screenshotRead'
  | 'screenshotRelease'
  | 'console'
  | 'network'
  | 'cookies'
  | 'frames'
  | 'cdp'
  | 'waitForNavigation'
  | 'waitForElement'
  | 'waitMs'
  | 'requestHelp'
  | 'sessionStart'
  | 'sessionStartDaemon'
  | 'sessionStartTracked'
  | 'sessionRequest'
  | 'sessionStop'
  | 'sessionStopDaemon'
  | 'sessionStopAll'
  | 'sessionList'
  | 'tabList'
  | 'tabCreate'
  | 'tabClose'
  | 'tabSelect'
  | 'tabBorrow'
  | 'tabReturn'
  | 'browserList'
  | 'systemStatus'
  | 'emulate'
  | 'windowResize'
>;

/** Optional dependency seams. `buildBskCli()` remains useful without them. */
export interface BskCliBuildOptions {
  client?: BskCliClient;
  clientFactory?: BskCliClientFactory;
  commandLayer?: Partial<CommandLayer>;
  stdout?: BskCliOutput;
  stderr?: BskCliOutput;
}

interface RootOptions {
  transport: BskCliTransport;
  relay?: string;
  relaySource?: 'cli' | 'env';
  bskHome?: string;
  bskHomeSource?: 'cli' | 'env';
  daemonSocket?: string;
  browser?: string;
  session?: string;
  /** {@code --session} 是命令行显式给的（cli）还是环境变量注入的（env）。 */
  sessionSource?: 'cli' | 'env';
  tabId?: number;
  context?: string;
  observation?: string;
  dependsOn?: string[];
  expect?: ActionExpectation[];
  format: BskOutputFormat;
  formatSource: 'cli' | 'env';
  outputFormat?: 'text' | 'json';
  focus?: boolean;
  focusSource?: 'cli' | 'env';
  foreground?: boolean;
  json?: boolean;
}

/**
 * How long the CLI keeps racing after SIGINT before it gives up on the peer.
 *
 * `BskClient` already owns the wire behaviour: aborting a call sends `cancel`
 * and settles it within `CANCEL_RESPONSE_GRACE` (2s). This budget is
 * deliberately shorter so the CLI can report the interruption while the
 * client's own grace timer is still the authority on the call's outcome.
 */
export const SIGINT_GRACE_MS = 1_800;
const SUPPRESS_OUTPUT = Symbol('bsk.suppressOutput');

type LocalOptions = Record<string, unknown>;
type CommandHandler = (
  positional: readonly unknown[],
  local: LocalOptions,
  client: BskCaller,
  root: RootOptions,
  command: Command,
) => Promise<unknown>;

const DEFAULT_STDOUT: BskCliOutput = process.stdout;
const DEFAULT_STDERR: BskCliOutput = process.stderr;

/** 校验合法的鼠标按键（对齐 Rust 的 `CliMouseButton` value_enum）。 */
const MOUSE_BUTTONS: readonly MouseButton[] = ['left', 'middle', 'right'];

function parseInteger(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    throw new InvalidArgumentError(`${label} must be an integer`);
  }
  return parsed;
}

function parseTransport(value: unknown): BskCliTransport {
  if (value === undefined || value === null || value === '') return 'remote';
  if (value === 'remote' || value === 'local') return value;
  throw new BskUsageError(`--transport must be "remote" or "local" (got ${String(value)})`);
}

function parseOutputFormat(value: unknown): BskOutputFormat {
  if (value === undefined || value === null || value === '') return 'auto';
  if (value === 'auto' || value === 'text' || value === 'json') return value;
  throw new BskUsageError(
    `--format must be "auto", "text", or "json" (got ${String(value)})`,
  );
}

function defaultSnapshotProfile(): SnapshotProfile {
  const value = process.env[BSK_SNAPSHOT_PROFILE_ENV];
  return value === 'agent' || value === 'interactive' || value === 'full' ? value : 'full';
}

function addSnapshotProfileOption(command: Command): void {
  command.addOption(
    new CommanderOption('--profile <profile>', 'agent, interactive, or full VOM detail')
      .choices(['agent', 'interactive', 'full'])
      .default(defaultSnapshotProfile()),
  );
}

function addSettlingOptions(command: Command): void {
  command
    .option(
      '--wait-stable-ms <n>',
      'quiet DOM window before capture or synchronization',
      (value: string) => parseNonNegativeInteger(value, '--wait-stable-ms'),
      200,
    )
    .option(
      '--max-wait-ms <n>',
      'maximum settling wait',
      (value: string) => parseNonNegativeInteger(value, '--max-wait-ms'),
      2000,
    );
}

function streamIsTTY(stream: BskCliOutput): boolean {
  return (stream as BskCliOutput & { isTTY?: boolean }).isTTY === true;
}

function resolveOutputFormat(root: RootOptions, stdout: BskCliOutput): 'text' | 'json' {
  if (process.env[BSK_AGENT_MODE_ENV] === '1') return 'json';
  if (root.json) {
    if (root.formatSource === 'cli' && root.format !== 'auto' && root.format !== 'json') {
      throw new BskUsageError('--json conflicts with --format text');
    }
    return 'json';
  }
  if (root.format === 'auto') return streamIsTTY(stdout) ? 'text' : 'json';
  return root.format;
}

function parseFiniteNumber(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new InvalidArgumentError(`${label} must be a finite number`);
  }
  return parsed;
}

function parsePositiveInteger(value: string, label: string): number {
  try {
    return parsePositiveInt(value, label);
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
  }
}

function parseNonNegativeInteger(value: string, label: string): number {
  const parsed = parseInteger(value, label);
  if (parsed < 0) throw new InvalidArgumentError(`${label} must be a non-negative integer`);
  return parsed;
}

function parseTimeout(value: string): number {
  try {
    return parseTimeoutMs(value);
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
  }
}

/** Parse a `--params` flag: a JSON object, since CDP params are always one. */
function parseJsonObject(value: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new InvalidArgumentError(`${label} must be valid JSON: ${String(error)}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new InvalidArgumentError(`${label} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function parseDuration(value: string): number {
  try {
    return parseDurationMs(value);
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
  }
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/**
 * 生成一个会话 id。
 *
 * <p>扩展层的 {@code tool.session_start} 要求客户端自带 id（daemon 层的
 * {@code session.start} 才是服务端分配），所以这里自己生成一个。</p>
 */
function generateSessionId(): string {
  return `bsk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function rootFor(command: Command): Command {
  let current = command;
  while (current.parent) current = current.parent;
  return current;
}

function readRootOptions(command: Command): RootOptions {
  const root = rootFor(command);
  const values = root.opts() as Record<string, unknown>;
  return {
    transport: parseTransport(values.transport),
    relay: typeof values.relay === 'string' ? values.relay : undefined,
    relaySource: root.getOptionValueSource('relay') === 'cli' ? 'cli' : 'env',
    bskHome: typeof values.bskHome === 'string' ? values.bskHome : undefined,
    bskHomeSource: root.getOptionValueSource('bskHome') === 'cli' ? 'cli' : 'env',
    daemonSocket: typeof values.daemonSocket === 'string' ? values.daemonSocket : undefined,
    browser: typeof values.browser === 'string' ? values.browser : undefined,
    session: typeof values.session === 'string' ? values.session : undefined,
    // 区分「agent 显式指定」和「Java 注入的默认值」：session start 只有前者
    // 才复用同一个 id，后者应当新建会话（agent 要能开多个）。
    sessionSource: root.getOptionValueSource('session') === 'cli' ? 'cli' : 'env',
    tabId: typeof values.tabId === 'number' ? values.tabId : undefined,
    context: typeof values.context === 'string' ? values.context : undefined,
    observation: typeof values.observation === 'string' ? values.observation : undefined,
    dependsOn: Array.isArray(values.dependsOn) ? values.dependsOn as string[] : undefined,
    expect: Array.isArray(values.expect) ? values.expect as ActionExpectation[] : undefined,
    format: parseOutputFormat(values.format),
    formatSource: root.getOptionValueSource('format') === 'cli' ? 'cli' : 'env',
    focus: typeof values.focus === 'boolean' ? values.focus : undefined,
    focusSource: root.getOptionValueSource('focus') === 'cli' ? 'cli' : undefined,
    foreground: values.foreground === true,
    json: values.json === true,
  };
}

function requiredSession(root: RootOptions, commandName: string): string {
  const session = root.session?.trim();
  if (!session) {
    // 对齐 OpenCLI 的 `<session>` 位置参数：会话名是必需的身份，不是可选修饰。
    throw new BskUsageError(
      `${commandName} requires --session <name>; pick a stable name for this task`
      + ' (e.g. --session xiaohongshu) and pass it to every command',
    );
  }
  return session;
}

function requireRemoteTransport(root: RootOptions, commandName: string): void {
  if (root.transport === 'local') {
    throw new BskUsageError(
      `${commandName} is only available with --transport remote; `
      + 'the local Rust daemon does not implement this Cute extension method',
    );
  }
}

/**
 * 根级选项与各自的取值个数。
 *
 * <p>只收「根级独有」的选项。{@code --url} 不在其中：{@code tab create --url <页面地址>}
 * 是子命令自己的选项，搬动会改变语义。根级的 relay 地址叫 {@code --relay}，
 * 就是为了不和它撞名（commander 里同名选项会被 program 层先吃掉，
 * 子命令的 {@code --url} 永远收不到值）。</p>
 */
const ROOT_OPTION_ARITY: Record<string, number> = {
  '--transport': 1,
  '--session': 1,
  '--browser': 1,
  '--bsk-home': 1,
  '--daemon-socket': 1,
  '--tab-id': 1,
  '--context': 1,
  '--observation': 1,
  '--expect': 1,
  '--depends-on': 1,
  '--relay': 1,
  '--format': 1,
  '--focus': 0,
  '--no-focus': 0,
  '--foreground': 0,
  '--json': 0,
};

/**
 * 把散落在子命令后面的根级选项前移到子命令之前。
 *
 * <p>commander 只在子命令<b>之前</b>识别 program 级选项，而模型写出来的 argv
 * 常常是 {@code click @e3 --session s1} 这种形式；不前移的话 commander 会报
 * "unknown option '--session'"，命令根本到不了协议层。</p>
 */
export function hoistRootOptions(argv: readonly string[]): string[] {
  const hoisted: string[] = [];
  const rest: string[] = [];
  let topLevelCommand: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (topLevelCommand === undefined && !token.startsWith('-')) {
      topLevelCommand = token;
    }
    // `extract --format csv|json` belongs to the extract command. A global
    // output format for extract must be written before the command name.
    if (token === '--format' && topLevelCommand === 'extract') {
      rest.push(token, ...(argv[index + 1] === undefined ? [] : [argv[index + 1]]));
      index += argv[index + 1] === undefined ? 0 : 1;
      continue;
    }
    const arity = ROOT_OPTION_ARITY[token];
    if (arity === undefined) {
      rest.push(token);
      continue;
    }
    hoisted.push(token);
    if (arity === 1) {
      const value = argv[index + 1];
      if (value !== undefined) {
        hoisted.push(value);
        index += 1;
      }
    }
  }
  return [...hoisted, ...rest];
}

function requiredTabId(positional: readonly unknown[], root: RootOptions, commandName: string): number {
  const value = positional.length > 0 && positional[0] !== undefined ? positional[0] : root.tabId;
  // commander 的位置参数是字符串（Rust 的 i64 由 clap 转），这里统一成数字。
  const parsed = typeof value === 'string' ? parseInteger(value, `${commandName} tab id`) : value;
  if (typeof parsed !== 'number' || !Number.isInteger(parsed)) {
    throw new BskUsageError(`${commandName} requires a tab id (positional or --tab-id)`);
  }
  return parsed;
}

function asString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new BskUsageError(`${label} is required`);
  }
  return value;
}

function asBooleanOrUndefined(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * 未指定 `--out` 时的落盘位置：cwd 下的普通文件，与 Rust 版的 `--out` 默认值对齐但落在工作区内。
 *
 * <p>序号而不是毫秒时间戳：同一轮里模型会先截图看首屏、再截图验证结果，两个调用
 * 可能落在同一毫秒，也可能只差几毫秒。同进程内自增的序号保证「先拿到的 path」
 * 永远指向先写下的那张图，后一次截图不会把前一次覆盖掉——模型在上下文里持有的是
 * 它自己那次调用返回的 path，被覆盖就读不到当时那张了。</p>
 */
function defaultScreenshotPath(): string {
  return `screenshot-${Date.now()}-${++screenshotSeq}.png`;
}

interface WrittenScreenshot {
  /** 相对 cwd 的路径，直接进 `artifacts[].relativePath` 与 CLI 输出。 */
  relativePath: string;
  byteSize: number;
  meta: Record<string, unknown>;
}

/** 进程内截图计数器，保证默认文件名互不覆盖（见 {@link defaultScreenshotPath}）。 */
let screenshotSeq = 0;

/**
 * 把截图字节写到 `outPath`，返回 cwd 相对路径。
 *
 * <p>Java 侧只接受 workspace 内相对路径：绝对路径和 `..` 会在
 * {@code CliArtifactCandidateParser} 被丢弃，所以这里统一转相对路径后再上报。</p>
 *
 * <p>落盘失败必须与「截图失败」区分：图片字节此刻已经完整拿到（base64 已返回），
 * 只是没写到盘上。裸 IO 错误冒泡出去，Java 会把整条工具结果判成截图失败，
 * 模型收到的是模糊的 EBADF/ENOSPC，不知道该改路径还是该重试。所以这里包成
 * {@link BskUsageError}，让分类器给出「改 --out 再重试」而不是「别重试」。</p>
 */
async function writeScreenshot(outPath: string, bytes: Uint8Array): Promise<WrittenScreenshot> {
  const absolute = path.resolve(outPath);
  try {
    await fs.promises.mkdir(path.dirname(absolute), { recursive: true });
    await fs.promises.writeFile(absolute, bytes);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new BskUsageError(
      `screenshot captured (${bytes.length} bytes) but could not be written to "${outPath}": ${reason}; `
      + 'retry with a writable relative --out path',
    );
  }
  return {
    relativePath: path.relative(process.cwd(), absolute).split(path.sep).join('/'),
    byteSize: bytes.length,
    meta: {},
  };
}

/** 视口截图：协议回 base64，解码后写盘。 */
async function captureViewportToFile(
  runtime: BskCliRuntime,
  client: BskCaller,
  args: Parameters<typeof commandLayer.screenshot>[1],
  outPath: string,
): Promise<WrittenScreenshot> {
  const result = await runtime.command('screenshot')(client, args);
  const bytes = Buffer.from(result.image_base64, 'base64');
  const written = await writeScreenshot(outPath, bytes);
  written.meta = {
    tab_id: result.tab_id,
    width: result.width,
    height: result.height,
    format: result.format,
    ...(result.capture_id === undefined ? {} : { capture_id: result.capture_id }),
    ...(result.capture_unavailable === undefined ? {} : { capture_unavailable: result.capture_unavailable }),
  };
  return written;
}

/**
 * 全页截图：分片拉取后一次性写盘。
 *
 * <p>{@code tool.screenshot_full_page} 只回 capture id，图本身要按 offset 分块读，
 * 读完必须 release 让扩展丢掉缓存。这里自己走 read/release 循环而不是复用
 * {@code readScreenshotCapture}，是为了让两个调用都能被 {@code commandLayer} 替换
 * （测试与宿主注入），与 Rust 版 {@code write_full_page} 的分工一致。</p>
 */
async function captureFullPageToFile(
  runtime: BskCliRuntime,
  client: BskCaller,
  args: Parameters<typeof commandLayer.screenshotFullPage>[1],
  outPath: string,
): Promise<WrittenScreenshot> {
  const capture = await runtime.command('screenshotFullPage')(client, args);
  const chunks: Buffer[] = [];
  let offset = 0;
  try {
    for (;;) {
      const chunk = await runtime.command('screenshotRead')(client, {
        sessionId: args.sessionId,
        captureId: capture.capture_id,
        offset,
      });
      chunks.push(validateScreenshotChunk(chunk, offset, capture.byte_size));
      offset = chunk.next_offset;
      if (chunk.eof) break;
    }
  } finally {
    // release 是尽力而为：读取失败不能掩盖真正的错误。
    await runtime.command('screenshotRelease')(client, {
      sessionId: args.sessionId,
      captureId: capture.capture_id,
    }).catch(() => undefined);
  }
  const written = await writeScreenshot(outPath, Buffer.concat(chunks));
  written.meta = {
    tab_id: capture.tab_id,
    width: capture.width,
    height: capture.height,
    format: capture.format,
    ...(capture.scope === undefined ? {} : { scope: capture.scope }),
  };
  return written;
}

function humanLine(label: string, result: unknown, sessionId?: string): string {
  if (result === undefined) return `${label} ok`;
  if (result === null) return `${label} ok null`;
  if (typeof result !== 'object') return `${label}: ${String(result)}`;

  const record = result as Record<string, unknown>;
  const fields: string[] = [];
  for (const key of [
    'session_id',
    'tab_id',
    'browser_instance_id',
    'agent_window_id',
    'url',
    'final_url',
    'reached',
    'outcome',
    'waited_ms',
    'count',
    'ref_count',
    'truncated',
    'path',
    'byte_size',
  ]) {
    const value = record[key];
    if (
      value !== undefined
      && (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    ) {
      fields.push(`${key}=${value}`);
    }
  }
  // 结果里没带 session_id 时补上实际用的那个：agent 同时开多个会话时，
  // 每一条输出都能让它核对「我刚才操作的是哪个会话」。
  if (sessionId && record.session_id === undefined) {
    fields.unshift(`session_id=${sessionId}`);
  }
  return fields.length > 0 ? `${label} ok ${fields.join(' ')}` : `${label} ok`;
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? value as Record<string, unknown>
    : undefined;
}

function appendScalar(
  fields: string[],
  key: string,
  value: unknown,
): void {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    fields.push(`${key}=${value}`);
  }
}

function renderObservationResult(
  label: string,
  record: Record<string, unknown>,
  sessionId?: string,
): string | undefined {
  const observation = objectRecord(record.observation);
  const text = typeof record.text === 'string'
    ? record.text
    : typeof observation?.text === 'string'
      ? observation.text
      : undefined;
  if (text === undefined) return undefined;

  const fields: string[] = [];
  if (sessionId && record.session_id === undefined) fields.push(`session_id=${sessionId}`);
  for (const [key, value] of [
    ['session_id', record.session_id],
    ['tab_id', record.tab_id ?? observation?.tab_id],
    ['context_id', record.context_id],
    ['observation_id', record.observation_id ?? observation?.observation_id],
    ['ref_count', record.ref_count ?? observation?.ref_count],
    ['node_count', record.node_count ?? observation?.node_count],
    ['tokens_saved', record.tokens_saved ?? observation?.tokens_saved],
    ['truncated', record.truncated ?? observation?.truncated],
    ['next_cursor', record.next_cursor ?? observation?.next_cursor],
    ['stable', record.stable],
    ['waited_ms', record.waited_ms],
  ] as const) {
    appendScalar(fields, key, value);
  }
  return `${label} ok${fields.length === 0 ? '' : ` ${fields.join(' ')}`}\n${text}`;
}

function renderSessionList(record: Record<string, unknown>): string | undefined {
  if (!Array.isArray(record.sessions)) return undefined;
  const lines = [`session list ok count=${record.sessions.length}`];
  for (const value of record.sessions) {
    const session = objectRecord(value);
    if (session === undefined) continue;
    const fields: string[] = [];
    for (const key of ['session_id', 'browser_instance_id', 'agent_window_id', 'created_at_ms']) {
      appendScalar(fields, key, session[key]);
    }
    lines.push(`- ${fields.join(' ')}`);
  }
  return lines.join('\n');
}

function renderBrowserList(record: Record<string, unknown>): string | undefined {
  if (!Array.isArray(record.browsers)) return undefined;
  const lines = [`browsers ok count=${record.browsers.length}`];
  for (const value of record.browsers) {
    const browser = objectRecord(value);
    if (browser === undefined) continue;
    const fields: string[] = [];
    for (const [key, fieldValue] of [
      ['instance_id', browser.instance_id],
      ['browser', browser.browser_name],
      ['version', browser.browser_version],
      ['extension_version', browser.extension_version],
      ['protocol', browser.extension_protocol_version],
      ['sessions', browser.session_count],
      ['version_skew', browser.version_skew],
      ['unresponsive', browser.unresponsive],
    ] as const) {
      appendScalar(fields, key, fieldValue);
    }
    lines.push(`- ${fields.join(' ')}`);
  }
  return lines.join('\n');
}

function renderStatus(record: Record<string, unknown>): string | undefined {
  if (record.daemon_version === undefined && !Array.isArray(record.browsers)) return undefined;
  const fields: string[] = [];
  for (const key of ['daemon_version', 'protocol_version', 'pid', 'uptime_secs']) {
    appendScalar(fields, key, record[key]);
  }
  const lines = [`status ok${fields.length === 0 ? '' : ` ${fields.join(' ')}`}`];
  const browsers = renderBrowserList(record);
  if (browsers !== undefined) lines.push(...browsers.split('\n').slice(1));
  const sessions = renderSessionList(record);
  if (sessions !== undefined) lines.push(...sessions.split('\n').slice(1));
  return lines.join('\n');
}

function renderCapabilities(record: Record<string, unknown>): string | undefined {
  const commands = objectRecord(record.commands);
  if (commands === undefined) return undefined;
  const unsupported = Object.entries(commands)
    .filter(([, enabled]) => enabled === false)
    .map(([name]) => name);
  const fields: string[] = [];
  for (const key of ['transport', 'daemon_version', 'extension_protocol']) {
    appendScalar(fields, key, record[key]);
  }
  return `capabilities ok${fields.length === 0 ? '' : ` ${fields.join(' ')}`}`
    + ` unsupported=${unsupported.length === 0 ? 'none' : unsupported.join(',')}`;
}

function renderDoctor(record: Record<string, unknown>): string | undefined {
  if (typeof record.transport !== 'string') return undefined;
  const fields: string[] = [];
  for (const key of [
    'transport',
    'healthy',
    'node_version',
    'cli_path',
    'bsk_home',
    'daemon_pid',
    'daemon_version',
    'extension_version',
    'extension_protocol',
    'uptime_secs',
    'browser_count',
    'session_count',
  ]) {
    appendScalar(fields, key, record[key]);
  }
  const lines = [`doctor ok${fields.length === 0 ? '' : ` ${fields.join(' ')}`}`];
  if (Array.isArray(record.warnings))
    for (const warning of record.warnings) lines.push(`- warning: ${String(warning)}`);
  return lines.join('\n');
}

function renderHumanResult(label: string, result: unknown, sessionId?: string): string {
  if (typeof result !== 'object' || result === null) return humanLine(label, result, sessionId);
  const record = result as Record<string, unknown>;
  if (label === 'snapshot' || label === 'observe' || label === 'cooperate') {
    const rendered = renderObservationResult(label, record, sessionId);
    if (rendered !== undefined) return rendered;
  }
  if (label === 'session list') {
    const rendered = renderSessionList(record);
    if (rendered !== undefined) return rendered;
  }
  if (label === 'browsers') {
    const rendered = renderBrowserList(record);
    if (rendered !== undefined) return rendered;
  }
  if (label === 'status') {
    const rendered = renderStatus(record);
    if (rendered !== undefined) return rendered;
  }
  if (label === 'capabilities') {
    const rendered = renderCapabilities(record);
    if (rendered !== undefined) return rendered;
  }
  if (label === 'doctor') {
    const rendered = renderDoctor(record);
    if (rendered !== undefined) return rendered;
  }
  return humanLine(label, result, sessionId);
}

function errorText(error: unknown): string {
  if (error instanceof BskRpcError) {
    return `${error.code}: ${error.message}`;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Render a failure for the agent.
 *
 * The first line is unchanged from before (`Error: code: message`) so nothing
 * that parses it today breaks. The two extra lines tell the agent whether a
 * retry is safe and what to do instead — without them a blind re-run can
 * repeat a write that already applied.
 */
function formatFailure(error: unknown): string {
  const { class: retry, hint, reason } = classifyFailure(error);
  const reasonPrefix = reason === undefined ? '' : `[reason=${reason}] `;
  return `Error: ${errorText(error)}\nHint: ${reasonPrefix}${hint}\nRetry: ${retry}\n`;
}

/** Structured counterpart of {@link formatFailure} for `--json` callers. */
function failureEnvelope(error: unknown): Record<string, unknown> {
  const { class: retry, hint, reason } = classifyFailure(error);
  const rpc = error instanceof BskRpcError ? error.toJSON() : undefined;
  return {
    ...rpc,
    message: error instanceof BskRpcError ? error.message : errorText(error),
    ...(reason === undefined ? {} : { reason }),
    retry,
    hint,
  };
}

/**
 * 扩展侧的「会话不存在」错误。
 *
 * <p>对齐 {@code BrowserSkill/apps/extension/src/tools/shared.ts} 的
 * {@code lookupSession()}：找不到会话时回
 * {@code {code:"not_found", message:"session <id> unknown"}}。</p>
 */
function isUnknownSessionError(error: unknown): boolean {
  return error instanceof BskRpcError
    && error.code === 'not_found'
    && /session .* unknown/.test(error.message);
}

const CONTEXT_RECOVERY_COMMANDS = new Set([
  'snapshot',
  'observe',
  'get-html',
  'status',
  'browsers',
  'navigate-back',
  'navigate-forward',
  'reload',
  'wheel',
  'scroll-to',
]);

const CONTEXT_RECOVERY_REASONS = new Set([
  'cooperation_sync_required',
  'control_context_invalid',
  'observation_required',
  'observation_changed',
  'document_changed',
]);

function errorData(error: unknown): Record<string, unknown> | undefined {
  if (!(error instanceof BskRpcError)) return undefined;
  return typeof error.data === 'object' && error.data !== null
    ? error.data as Record<string, unknown>
    : undefined;
}

function isSafeContextRecovery(label: string, error: unknown): boolean {
  if (!CONTEXT_RECOVERY_COMMANDS.has(label)) return false;
  const data = errorData(error);
  return data?.effect_state === 'none'
    && typeof data.reason === 'string'
    && CONTEXT_RECOVERY_REASONS.has(data.reason);
}

/**
 * 扩展侧的「会话已存在」错误。
 *
 * <p>{@code BrowserSkill/apps/extension/src/session-manager/manager.ts} 的
 * {@code start()} 对重复 id 直接 throw，被 {@code tools/session.ts} 收敛成
 * {@code protocol_error} + "[bh] session &lt;id&gt; already exists"。</p>
 *
 * <p>Java 侧按一次 agent run 注入固定 session id，所以「显式 session start」
 * 撞上已有会话是常态而不是异常：这是幂等语义，应当复用既有会话。</p>
 */
function isExistingSessionError(error: unknown): boolean {
  return error instanceof BskRpcError
    && error.code === 'protocol_error'
    && /session .* already exists/.test(error.message);
}

function isCommanderControlFlow(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'commander.helpDisplayed' || code === 'commander.version';
}

function exitCodeFor(error: unknown): number {
  if (error instanceof BskUsageError) return 2;
  if (error instanceof BskRpcError && error.code === 'cancelled') return 130;
  return 1;
}

/**
 * Per-CLI runtime. The signal wrapper is deliberately outside the command
 * layer: every command still receives the same `BskCaller` contract, while
 * `BskClient` gets the AbortSignal that causes it to send `cancel`.
 */
class BskCliRuntime {
  private readonly providedClient?: BskCliClient;
  private readonly factory: BskCliClientFactory;
  private readonly commandOverrides: Partial<CommandLayer>;
  private readonly stdout: BskCliOutput;
  private readonly stderr: BskCliOutput;
  private clientPromise?: Promise<BskCliClient>;
  private closePromise?: Promise<void>;
  private activeController?: AbortController;
  private interrupted = false;
  private resultExitCode = 0;

  constructor(options: BskCliBuildOptions) {
    this.providedClient = options.client;
    this.factory = options.clientFactory ?? (async (clientOptions) => {
      if (clientOptions.transport === 'local') {
        const endpoint = await discoverLocalDaemon({
          bskHome: clientOptions.bskHome,
          socketPath: clientOptions.daemonSocket,
        });
        return new LocalIpcClient({ socketPath: endpoint.socketPath });
      }
      if (!clientOptions.url) {
        throw new BskUsageError(
          'missing relay URL: pass --relay <ws-url> or set OPENCLI_BSK_RELAY_URL',
        );
      }
      const connectOptions: BskClientOptions = {
        url: clientOptions.url,
        ...(clientOptions.browserId === undefined ? {} : { browserId: clientOptions.browserId }),
      };
      return BskClient.connect(connectOptions);
    });
    this.commandOverrides = options.commandLayer ?? {};
    this.stdout = options.stdout ?? DEFAULT_STDOUT;
    this.stderr = options.stderr ?? DEFAULT_STDERR;
  }

  command<K extends keyof CommandLayer>(name: K): CommandLayer[K] {
    return (this.commandOverrides[name] ?? commandLayer[name]) as CommandLayer[K];
  }

  writeOut(text: string): void {
    this.stdout.write(text);
  }

  writeErr(text: string): void {
    this.stderr.write(text);
  }

  private async getClient(root: RootOptions): Promise<BskCliClient> {
    if (this.providedClient) return this.providedClient;
    if (!this.clientPromise) {
      const browser = root.browser?.trim();
      if (root.transport === 'local') {
        if (root.relaySource === 'cli' && root.relay?.trim()) {
          throw new BskUsageError('--relay is only valid with --transport remote');
        }
        this.clientPromise = this.factory({
          transport: 'local',
          ...(browser ? { browserId: browser } : {}),
          ...(root.bskHome?.trim() ? { bskHome: root.bskHome.trim() } : {}),
          ...(root.daemonSocket?.trim() ? { daemonSocket: root.daemonSocket.trim() } : {}),
        });
        return this.clientPromise;
      }
      if ((root.bskHomeSource === 'cli' && root.bskHome?.trim()) || root.daemonSocket?.trim()) {
        throw new BskUsageError('--bsk-home and --daemon-socket are only valid with --transport local');
      }
      const url = root.relay?.trim();
      if (!url) {
        throw new BskUsageError(
          'missing relay URL: pass --relay <ws-url> or set OPENCLI_BSK_RELAY_URL',
        );
      }
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new BskUsageError(`invalid relay URL: ${url}`);
      }
      if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
        throw new BskUsageError(`relay URL must use ws:// or wss:// (got ${parsed.protocol})`);
      }
      this.clientPromise = this.factory({
        url,
        ...(browser ? { browserId: browser } : {}),
      });
    }
    return this.clientPromise;
  }

  private abortableCaller(
    client: BskCliClient,
    signal: AbortSignal,
    root: RootOptions,
  ): BskCaller {
    return {
      call: <T = unknown>(method: Parameters<BskCaller['call']>[0], params?: unknown, options?: BskCallOptions) =>
        client.call<T>(method, withActionMetadata(params, {
          contextId: root.context,
          observationId: root.observation,
          dependsOn: root.dependsOn,
          expect: root.expect,
        }), { ...options, signal }),
      cancel: (rpcId: string) => client.cancel(rpcId),
    };
  }

  private async waitForAbortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let removeAbortListener: (() => void) | undefined;
    const interrupted = new Promise<never>((_, reject) => {
      const onAbort = (): void => {
        // Leave enough of the two-second cancellation budget for the client's
        // cancel frame to reach the relay before the CLI gives up.
        timer = setTimeout(() => {
          reject(new BskRpcError({ code: 'cancelled', message: 'interrupted by SIGINT' }));
        }, SIGINT_GRACE_MS);
      };
      removeAbortListener = (): void => signal.removeEventListener('abort', onAbort);
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });

    try {
      return await Promise.race([operation, interrupted]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      removeAbortListener?.();
      // If the race ended on SIGINT, the command may still be unwinding after
      // its peer acknowledges cancellation. Avoid an unhandled rejection.
      void operation.catch(() => undefined);
    }
  }

  async execute(
    command: Command,
    label: string,
    handler: (client: BskCaller, root: RootOptions) => Promise<unknown>,
  ): Promise<unknown> {
    const root = readRootOptions(command);
    root.outputFormat = resolveOutputFormat(root, this.stdout);
    const controller = new AbortController();
    this.activeController = controller;
    const onSigint = (): void => {
      this.interrupted = true;
      controller.abort();
    };
    process.once('SIGINT', onSigint);

    try {
      const client = await this.getClient(root);
      if (controller.signal.aborted) {
        throw new BskRpcError({ code: 'cancelled', message: 'interrupted by SIGINT' });
      }
      const caller = this.abortableCaller(client, controller.signal, root);
      let result = await this.runWithContextRecovery(
        label,
        handler,
        caller,
        root,
        controller.signal,
      );
      if (controller.signal.aborted) {
        throw new BskRpcError({ code: 'cancelled', message: 'interrupted by SIGINT' });
      }
      if (isBskCommandExit(result)) {
        this.resultExitCode = result.exitCode;
        result = result.value;
      }
      if (result !== SUPPRESS_OUTPUT) {
        if (root.outputFormat === 'json') {
          this.writeOut(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          this.writeOut(`${renderHumanResult(label, result, root.session?.trim())}\n`);
        }
      }
      return result;
    } finally {
      process.removeListener('SIGINT', onSigint);
      if (this.activeController === controller) this.activeController = undefined;
    }
  }

  async executeOffline(
    command: Command,
    label: string,
    handler: (root: RootOptions) => Promise<unknown>,
  ): Promise<unknown> {
    const root = readRootOptions(command);
    root.outputFormat = resolveOutputFormat(root, this.stdout);
    let result = await handler(root);
    if (isBskCommandExit(result)) {
      this.resultExitCode = result.exitCode;
      result = result.value;
    }
    if (result !== SUPPRESS_OUTPUT) {
      if (root.outputFormat === 'json') {
        this.writeOut(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        this.writeOut(`${renderHumanResult(label, result, root.session?.trim())}\n`);
      }
    }
    return result;
  }

  /**
   * 执行命令；会话在扩展侧不存在时用<b>同一个名字</b>补建一次再重试。
   *
   * <p>这是我们对 OpenCLI {@code createOwnedTabLease} 的等价物：会话名即身份，
   * 名字不存在就自动建，调用方不需要先 {@code session start}。缺少这一步的话，
   * agent 直接发 {@code navigate} 会拿到 {@code not_found}。</p>
   *
   * <p>扩展的 session 存在 MV3 service worker 的内存里，transport 断开时会被
   * 整体清掉（{@code background.ts} 的 disconnect cleanup），所以即便是之前
   * 建过、用到一半的会话也会回 {@code not_found}；这种情况下补建用的是同一个
   * 名字，agent 侧看到的身份不变。</p>
   */
  private async runWithSessionRecovery(
    handler: (client: BskCaller, root: RootOptions) => Promise<unknown>,
    caller: BskCaller,
    root: RootOptions,
    signal: AbortSignal,
  ): Promise<unknown> {
    try {
      return await this.waitForAbortable(handler(caller, root), signal);
    } catch (error) {
      const sessionId = root.session?.trim();
      // The local daemon assigns session ids. Recreating a caller-chosen id is
      // therefore impossible without changing the Rust daemon contract.
      if (root.transport === 'local' || !sessionId || !isUnknownSessionError(error)) throw error;
      await this.waitForAbortable(
        this.command('sessionStart')(caller, {
          sessionId,
          ...(root.browser ? { browserInstanceId: root.browser } : {}),
        }),
        signal,
      );
      return this.waitForAbortable(handler(caller, root), signal);
    }
  }

  /**
   * Re-synchronize a passive or reversible action once when the extension
   * explicitly says no effect was applied and the failure is context-related.
   * Writes and unknown effects are never retried automatically.
   */
  private async runWithContextRecovery(
    label: string,
    handler: (client: BskCaller, root: RootOptions) => Promise<unknown>,
    caller: BskCaller,
    root: RootOptions,
    signal: AbortSignal,
  ): Promise<unknown> {
    try {
      return await this.runWithSessionRecovery(handler, caller, root, signal);
    } catch (error) {
      if (!isSafeContextRecovery(label, error)) throw error;
      const sessionId = root.session?.trim();
      if (!sessionId) throw error;

      const synchronized = await this.waitForAbortable(
        this.command('cooperate')(caller, {
          sessionId,
          tabId: root.tabId,
          action: 'sync',
          policy: 'auto',
        }),
        signal,
      );
      const observation = objectRecord(synchronized.observation);
      if (typeof synchronized.context_id === 'string') {
        root.context = synchronized.context_id;
      }
      if (typeof synchronized.observation_id === 'string') {
        root.observation = synchronized.observation_id;
      } else if (typeof observation?.observation_id === 'string') {
        root.observation = observation.observation_id;
      }
      return this.runWithSessionRecovery(handler, caller, root, signal);
    }
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      const client = this.providedClient ?? (this.clientPromise ? await this.clientPromise.catch(() => undefined) : undefined);
      if (client?.close) await client.close();
    })();
    return this.closePromise;
  }

  exitCode(): number {
    return this.resultExitCode;
  }
}

interface VideoCacheEntry {
  browser: string;
  capability: string;
  recording: VideoRecording;
}

function videoCacheDir(): string {
  return path.join(os.homedir(), '.bsk', 'adapter-host', 'video');
}

function videoCachePath(recordingId: string): string {
  if (!validRecordingId(recordingId)) throw new BskUsageError('invalid recording ID');
  return path.join(videoCacheDir(), `video-${recordingId}.json`);
}

async function rememberVideoGrant(entry: VideoCacheEntry): Promise<void> {
  const target = videoCachePath(entry.recording.recording_id);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await fs.promises.writeFile(temp, JSON.stringify(entry), 'utf8');
  await fs.promises.rename(temp, target);
}

async function readVideoGrant(recordingId: string): Promise<VideoCacheEntry | undefined> {
  try {
    const value = JSON.parse(await fs.promises.readFile(videoCachePath(recordingId), 'utf8')) as
      VideoCacheEntry;
    return value.recording.recording_id === recordingId ? value : undefined;
  } catch {
    return undefined;
  }
}

async function resolveVideoGrant(
  runtime: BskCliRuntime,
  client: BskCaller,
  recordingId: string | undefined,
  browser: string | undefined,
): Promise<VideoCacheEntry> {
  if (recordingId !== undefined && !validRecordingId(recordingId)) {
    throw new BskUsageError('invalid recording ID');
  }
  if (recordingId !== undefined && browser === undefined) {
    const cached = await readVideoGrant(recordingId);
    if (cached !== undefined && cached.recording.expires_at > Date.now()) return cached;
  }
  await runtime.command('videoCapabilities')(client, {
    ...(browser === undefined ? {} : { browser }),
  });
  const listing = await runtime.command('videoList')(client, {
    ...(browser === undefined ? {} : { browser }),
  });
  const entries = listing.recordings.map((grant: VideoGrant) => ({
    browser: listing.browser,
    capability: grant.capability,
    recording: grant.recording,
  }));
  for (const entry of entries) await rememberVideoGrant(entry);
  const matches = entries.filter(
    (entry: VideoCacheEntry) =>
      recordingId === undefined || entry.recording.recording_id === recordingId,
  );
  if (matches.length !== 1) {
    throw new BskUsageError(
      `choose one recording with --recording (${matches.length} matches); use bsk video list`,
    );
  }
  return matches[0];
}

async function saveVideoGrant(
  runtime: BskCliRuntime,
  client: BskCaller,
  entry: VideoCacheEntry,
  out: string,
  overwrite: boolean,
): Promise<{ relativePath: string; byteSize: number }> {
  const recording = entry.recording;
  assertSavableRecording(recording);
  const absolute = path.resolve(out);
  if (!overwrite && fs.existsSync(absolute)) {
    throw new BskUsageError(`output exists: ${out} (use --overwrite)`);
  }
  await fs.promises.mkdir(path.dirname(absolute), { recursive: true });
  const temp = path.join(
    path.dirname(absolute),
    `.bsk-video-${process.pid}-${randomUUID()}.part`,
  );
  const handle = await fs.promises.open(temp, 'w');
  let offset = 0;
  try {
    while (offset < recording.byte_size) {
      const chunk = await runtime.command('videoRead')(client, {
        browser: entry.browser,
        recordingId: recording.recording_id,
        capability: entry.capability,
        offset,
      });
      const bytes = validateVideoChunk(
        chunk,
        recording.recording_id,
        offset,
        recording.byte_size,
      );
      await handle.write(bytes);
      offset = chunk.next_offset;
    }
    await handle.sync();
    await handle.close();
    if (overwrite && fs.existsSync(absolute)) await fs.promises.unlink(absolute);
    await fs.promises.rename(temp, absolute);
  } catch (error) {
    await handle.close().catch(() => undefined);
    await fs.promises.unlink(temp).catch(() => undefined);
    throw error;
  }
  await runtime.command('videoExported')(client, {
    browser: entry.browser,
    recordingId: recording.recording_id,
    capability: entry.capability,
    offset: 0,
  }).catch(() => undefined);
  return {
    relativePath: path.relative(process.cwd(), absolute).split(path.sep).join('/'),
    byteSize: recording.byte_size,
  };
}

function addCommonTargetOptions(command: Command): void {
  command
    .option('--ref <ref>', 'snapshot reference')
    .option('--selector <css>', 'CSS selector');
}

function addAction(
  runtime: BskCliRuntime,
  command: Command,
  label: string,
  handler: CommandHandler,
): void {
  command.action(async (...raw: unknown[]) => {
    const actionCommand = raw[raw.length - 1] as Command;
    const local = (raw[raw.length - 2] ?? {}) as LocalOptions;
    const positional = raw.slice(0, -2);
    await runtime.execute(actionCommand, label, (client, root) =>
      handler(positional, local, client, root, actionCommand),
    );
  });
}

function addOfflineAction(
  runtime: BskCliRuntime,
  command: Command,
  label: string,
  handler: (root: RootOptions) => Promise<unknown>,
): void {
  command.action(async () => {
    await runtime.executeOffline(command, label, handler);
  });
}

async function capabilitiesResult(
  root: RootOptions,
): Promise<Record<string, unknown>> {
  let daemonVersion: string | undefined;
  let extensionVersion: string | undefined;
  let extensionProtocol: string | undefined;
  if (root.transport === 'local') {
    try {
      const endpoint = await discoverLocalDaemon({
        bskHome: root.bskHome,
        socketPath: root.daemonSocket,
      });
      daemonVersion = endpoint.info?.version;
      const client = new LocalIpcClient({
        socketPath: endpoint.socketPath,
        connectTimeoutMs: 1_000,
        callTimeoutMs: 2_000,
      });
      try {
        const status = await commandLayer.systemStatus(client, { waitForBrowserMs: 0 });
        daemonVersion = status.daemon_version;
        extensionVersion = status.browsers[0]?.extension_version;
        extensionProtocol = status.browsers[0]?.extension_protocol_version;
      } finally {
        await client.close().catch(() => undefined);
      }
    } catch {
      // Capability discovery stays available while the daemon is offline.
    }
  }
  const local = root.transport === 'local';
  return {
    transport: root.transport,
    ...(daemonVersion === undefined ? {} : { daemon_version: daemonVersion }),
    ...(extensionVersion === undefined ? {} : { extension_version: extensionVersion }),
    ...(extensionProtocol === undefined ? {} : { extension_protocol: extensionProtocol }),
    commands: {
      snapshot: true,
      observe: true,
      screenshot: true,
      upload: local,
      download: local,
      cookies: !local,
      frames: !local,
      cdp: !local,
    },
    unsupported_reason: local
      ? {
          cookies: 'remote_only_security',
          frames: 'daemon_protocol_gap',
          cdp: 'extension_only_method',
        }
      : {},
  };
}

async function doctorResult(root: RootOptions): Promise<Record<string, unknown>> {
  const home = resolveBskHome({
    bskHome: root.bskHome,
    socketPath: root.daemonSocket,
  });
  const daemonJson = path.join(home, 'daemon.json');
  const warnings: string[] = [];
  let endpoint: Awaited<ReturnType<typeof discoverLocalDaemon>> | undefined;
  let status: Awaited<ReturnType<typeof commandLayer.systemStatus>> | undefined;

  try {
    endpoint = await discoverLocalDaemon({
      bskHome: root.bskHome,
      socketPath: root.daemonSocket,
    });
  } catch (error) {
    warnings.push(errorText(error));
  }

  if (endpoint !== undefined) {
    const client = new LocalIpcClient({
      socketPath: endpoint.socketPath,
      connectTimeoutMs: 2_000,
      callTimeoutMs: 5_000,
    });
    try {
      status = await commandLayer.systemStatus(client, { waitForBrowserMs: 0 });
    } catch (error) {
      warnings.push(errorText(error));
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  return {
    transport: root.transport,
    healthy: status !== undefined,
    node_version: process.version,
    cli_path: process.argv[1],
    bsk_home: home,
    daemon_json: {
      path: daemonJson,
      exists: fs.existsSync(daemonJson),
    },
    ...(endpoint?.info?.pid === undefined ? {} : { daemon_pid: endpoint.info.pid }),
    ...(status?.daemon_version === undefined
      ? endpoint?.info?.version === undefined
        ? {}
        : { daemon_version: endpoint.info.version }
      : { daemon_version: status.daemon_version }),
    ...(status === undefined ? {} : { uptime_secs: status.uptime_secs }),
    ...(status === undefined ? {} : { browser_count: status.browsers.length }),
    ...(status === undefined ? {} : { session_count: status.sessions.length }),
    ...(status?.browsers[0]?.extension_version === undefined
      ? {}
      : { extension_version: status.browsers[0].extension_version }),
    ...(status?.browsers[0]?.extension_protocol_version === undefined
      ? {}
      : { extension_protocol: status.browsers[0].extension_protocol_version }),
    warnings,
    capabilities: await capabilitiesResult(root),
  };
}

/**
 * Construct the CLI without parsing argv or opening a socket.
 *
 * The returned command is intentionally exported so tests can inspect its
 * exact command tree and inject a recording client through `BskCliBuildOptions`.
 */
export function buildBskCli(options: BskCliBuildOptions = {}): Command {
  return createBskCli(options).cli;
}

/**
 * Internal factory that also hands back the runtime, so `runBskCli` can close
 * the relay connection after the command settles.
 */
function createBskCli(options: BskCliBuildOptions): { cli: Command; runtime: BskCliRuntime } {
  const runtime = new BskCliRuntime(options);
  const program = new Command('bsk');
  program
    .description('browser-skill CLI (remote WebSocket or local daemon IPC)')
    .exitOverride()
    .enablePositionalOptions()
    .option(
      '--transport <transport>',
      'transport: remote WebSocket gateway or local Rust daemon IPC',
      process.env[BSK_TRANSPORT_ENV] ?? 'remote',
    )
    .option(
      '--relay <ws-url>',
      'relay WebSocket URL',
      // 优先用 bsk 专用变量：OPENCLI_RELAY_URL 在 opencli 侧是 relay 的 HTTP 语义，
      // 拿来当 WS 地址会直接失败（见 specs/021 KNOWN-FIXES P0-3）。
      process.env.OPENCLI_BSK_RELAY_URL ?? process.env.OPENCLI_RELAY_URL,
    )
    .option(
      '--bsk-home <path>',
      'local daemon home containing daemon.json',
      process.env[BSK_HOME_ENV],
    )
    .option(
      '--daemon-socket <path>',
      'explicit local daemon named pipe or Unix socket path',
    )
    .option('--browser <id>', 'browser instance id', process.env.OPENCLI_RELAY_BROWSER_ID)
    .option(
      '--session <id>',
      // 对齐 OpenCLI：会话名由调用方（agent）给，名字即身份，不存在就自动建。
      // 没有默认值——Java 侧不再注入，CLI 也不猜。环境变量仅为外部脚本保留。
      'session name used by session-scoped commands; required by every tool command',
      process.env.OPENCLI_BSK_SESSION_ID,
    )
    .option('--tab-id <n>', 'tab id used by tab-scoped commands', (value: string) =>
      parseInteger(value, '--tab-id'),
    )
    .option('--context <id>', 'internal control context')
    .option('--observation <id>', 'explicit observation id for visual or untargeted actions')
    .option(
      '--expect <json>',
      'JSON array of facts checked before an action',
      (value: string) => parseExpectations(value),
    )
    .option(
      '--depends-on <id>',
      'observed decision-region dependency (repeatable; requires --context)',
      collect,
      [],
    )
    .addOption(
      new CommanderOption('--format <format>', 'auto, text, or json output')
        .choices(['auto', 'text', 'json'])
        .default(process.env[BSK_OUTPUT_FORMAT_ENV] ?? 'auto'),
    )
    .option('--focus', 'bring an Agent Window to the foreground')
    .option('--no-focus', 'leave an Agent Window in the background')
    .option('--foreground', 'root-level alias for session start --focus')
    .option('--json', 'emit the command result as JSON')
    .configureOutput({
      writeOut: (text) => runtime.writeOut(text),
      writeErr: (text) => runtime.writeErr(text),
      outputError: (text, write) => write(text),
    });

  // ── Navigation ────────────────────────────────────────────────────────────
  const navigate = program.command('navigate <url>').description('navigate the active tab');
  navigate
    .option('--wait-until <phase>', 'load, domcontentloaded, networkidle, or commit')
    .option('--timeout <duration>', 'navigation timeout', parseTimeout);
  addAction(runtime, navigate, 'navigate', (positional, local, client, root) =>
    runtime.command('navigate')(client, {
      sessionId: requiredSession(root, 'navigate'),
      url: asString(positional[0], 'navigate url'),
      tabId: root.tabId,
      ...(local.waitUntil === undefined ? {} : { waitUntil: local.waitUntil as WaitUntil }),
      ...(local.timeout === undefined ? {} : { timeoutMs: local.timeout as number }),
    }),
  );

  for (const [name, label, commandName] of [
    ['navigate-back', 'navigate-back', 'navigateBack'],
    ['navigate-forward', 'navigate-forward', 'navigateForward'],
  ] as const) {
    const command = program.command(name).description(`${label} in the active tab`);
    command
      .option('--wait-until <phase>', 'load, domcontentloaded, networkidle, or commit')
      .option('--timeout <duration>', 'navigation timeout', parseTimeout);
    addAction(runtime, command, label, (positional, local, client, root) =>
      runtime.command(commandName)(client, {
        sessionId: requiredSession(root, label),
        tabId: root.tabId,
        ...(local.waitUntil === undefined ? {} : { waitUntil: local.waitUntil as WaitUntil }),
        ...(local.timeout === undefined ? {} : { timeoutMs: local.timeout as number }),
      }),
    );
  }

  const reload = program.command('reload').description('reload the active tab');
  reload
    .option('--wait-until <phase>', 'load, domcontentloaded, networkidle, or commit')
    .option('--hard', 'bypass the browser cache')
    .option('--timeout <duration>', 'reload timeout', parseTimeout);
  addAction(runtime, reload, 'reload', (_positional, local, client, root) =>
    runtime.command('reload')(client, {
      sessionId: requiredSession(root, 'reload'),
      tabId: root.tabId,
      ...(local.waitUntil === undefined ? {} : { waitUntil: local.waitUntil as WaitUntil }),
      ...(local.hard ? { hard: true } : {}),
      ...(local.timeout === undefined ? {} : { timeoutMs: local.timeout as number }),
    }),
  );

  // ── Element interaction ───────────────────────────────────────────────────
  const click = program.command('click [target]').description('click an element');
  addCommonTargetOptions(click);
  click
    .option('--capture <capture-id>')
    .option('--image-x <n>', 'screenshot x coordinate', (value: string) => parseFiniteNumber(value, '--image-x'))
    .option('--image-y <n>', 'screenshot y coordinate', (value: string) => parseFiniteNumber(value, '--image-y'))
    // choices 在 Option 上而不是 Command 上：非法值要在客户端就拒绝，
    // 否则一路透传到扩展再撞上 CDP 的 "Invalid mouse button"。
    // `Option` 取别名，本工程 tsconfig 未排除 DOM lib，全局 Option 是 HTMLOptionElement。
    click.addOption(
      new CommanderOption('--button <button>', 'left, middle, or right')
        .choices(MOUSE_BUTTONS)
        .default('left'),
    )
    .option('--click-count <n>', 'number of clicks', (value: string) => parsePositiveInteger(value, '--click-count'))
    .option('--modifiers <list>', 'comma-separated modifier names')
    .option('--timeout <duration>', 'interaction timeout', parseTimeout);
  addAction(runtime, click, 'click', (positional, local, client, root) =>
    runtime.command('click')(client, {
      sessionId: requiredSession(root, 'click'),
      tabId: root.tabId,
      target: typeof positional[0] === 'string' ? positional[0] : undefined,
      ref: typeof local.ref === 'string' ? local.ref : undefined,
      selector: typeof local.selector === 'string' ? local.selector : undefined,
      captureId: typeof local.capture === 'string' ? local.capture : undefined,
      imageX: typeof local.imageX === 'number' ? local.imageX : undefined,
      imageY: typeof local.imageY === 'number' ? local.imageY : undefined,
      button: local.button as MouseButton | undefined,
      clickCount: typeof local.clickCount === 'number' ? local.clickCount : undefined,
      modifiers: typeof local.modifiers === 'string' ? local.modifiers : undefined,
      timeoutMs: typeof local.timeout === 'number' ? local.timeout : undefined,
    }),
  );

  const hover = program.command('hover [target]').description('hover an element');
  addCommonTargetOptions(hover);
  hover
    .option('--modifiers <list>', 'comma-separated modifier names')
    .option('--settle <duration>', 'pointer settle delay', parseTimeout)
    .option('--timeout <duration>', 'interaction timeout', parseTimeout);
  addAction(runtime, hover, 'hover', (positional, local, client, root) =>
    runtime.command('hover')(client, {
      sessionId: requiredSession(root, 'hover'),
      tabId: root.tabId,
      target: typeof positional[0] === 'string' ? positional[0] : undefined,
      ref: typeof local.ref === 'string' ? local.ref : undefined,
      selector: typeof local.selector === 'string' ? local.selector : undefined,
      modifiers: typeof local.modifiers === 'string' ? local.modifiers : undefined,
      settleMs: typeof local.settle === 'number' ? local.settle : undefined,
      timeoutMs: typeof local.timeout === 'number' ? local.timeout : undefined,
    }),
  );

  for (const name of ['focus', 'blur'] as const) {
    const command = program.command(`${name} [target]`).description(`${name} an element`);
    addCommonTargetOptions(command);
    command.option('--timeout <duration>', 'interaction timeout', parseTimeout);
    addAction(runtime, command, name, (positional, local, client, root) =>
      runtime.command(name)(client, {
        sessionId: requiredSession(root, name),
        tabId: root.tabId,
        target: typeof positional[0] === 'string' ? positional[0] : undefined,
        ref: typeof local.ref === 'string' ? local.ref : undefined,
        selector: typeof local.selector === 'string' ? local.selector : undefined,
        timeoutMs: typeof local.timeout === 'number' ? local.timeout : undefined,
      }),
    );
  }

  const dragCommand = program.command('drag <source>').description('drag an element to a target or by a delta');
  dragCommand
    .addOption(
      new CommanderOption('--mode <mode>', 'press-move-release or click-move-click')
        .choices(['press-move-release', 'click-move-click'])
        .default('press-move-release'),
    )
    .option('--to <target>', 'destination ref or CSS selector')
    .option('--dx <n>', 'relative x delta', (value: string) => parseFiniteNumber(value, '--dx'))
    .option('--dy <n>', 'relative y delta', (value: string) => parseFiniteNumber(value, '--dy'))
    .option('--from-offset-x <n>', 'source x offset', (value: string) => parseFiniteNumber(value, '--from-offset-x'), 0)
    .option('--from-offset-y <n>', 'source y offset', (value: string) => parseFiniteNumber(value, '--from-offset-y'), 0)
    .option('--to-offset-x <n>', 'target x offset', (value: string) => parseFiniteNumber(value, '--to-offset-x'))
    .option('--to-offset-y <n>', 'target y offset', (value: string) => parseFiniteNumber(value, '--to-offset-y'))
    .addOption(
      new CommanderOption('--button <button>', 'left, middle, or right')
        .choices(MOUSE_BUTTONS)
        .default('left'),
    )
    .option('--modifiers <list>', 'comma-separated modifier names')
    .option('--hold <duration>', 'hold before moving (0..5000ms)', parseDuration)
    .option('--duration <duration>', 'travelling duration (1..5000ms)', parseTimeout)
    .option('--timeout <duration>', 'drag timeout', parseTimeout);
  addAction(runtime, dragCommand, 'drag', (positional, local, client, root) =>
    runtime.command('drag')(client, {
      sessionId: requiredSession(root, 'drag'),
      tabId: root.tabId,
      source: asString(positional[0], 'drag source'),
      mode: local.mode as 'press-move-release' | 'click-move-click' | undefined,
      to: typeof local.to === 'string' ? local.to : undefined,
      dx: typeof local.dx === 'number' ? local.dx : undefined,
      dy: typeof local.dy === 'number' ? local.dy : undefined,
      fromOffsetX: typeof local.fromOffsetX === 'number' ? local.fromOffsetX : undefined,
      fromOffsetY: typeof local.fromOffsetY === 'number' ? local.fromOffsetY : undefined,
      toOffsetX: typeof local.toOffsetX === 'number' ? local.toOffsetX : undefined,
      toOffsetY: typeof local.toOffsetY === 'number' ? local.toOffsetY : undefined,
      button: local.button as MouseButton | undefined,
      modifiers: typeof local.modifiers === 'string' ? local.modifiers : undefined,
      holdMs: typeof local.hold === 'number' ? local.hold : undefined,
      durationMs: typeof local.duration === 'number' ? local.duration : undefined,
      timeoutMs: typeof local.timeout === 'number' ? local.timeout : undefined,
    }),
  );

  const extractCommand = program
    .command('extract <action>')
    .description('discover, extract a table, or extract list items');
  extractCommand
    .option('--selector <css>', 'container CSS selector')
    .option('--ref <ref>', 'fresh DOM reference')
    .option('--target <target-id>', 'target id returned by extract discover')
    .option('--item-selector <css>', 'list item selector relative to the container')
    .option('--fields <path>', 'JSON file containing {"fields":[...]}')
    .option('--fields-json <json>', 'inline {"fields":[...]}')
    .option('--max-rows <n>', 'row limit', (value: string) => parsePositiveInteger(value, '--max-rows'))
    .option('--max-columns <n>', 'column limit', (value: string) => parsePositiveInteger(value, '--max-columns'))
    .option('--max-bytes <n>', 'byte limit', (value: string) => parsePositiveInteger(value, '--max-bytes'))
    .option('--timeout-ms <n>', 'renderer collection budget in ms', (value: string) =>
      parsePositiveInteger(value, '--timeout-ms'),
    )
    .addOption(
      new CommanderOption('--format <format>', 'json or csv')
        .choices(['json', 'csv'])
        .default('json'),
    )
    .option('--out <path>', 'write output to a file')
    .option('--overwrite', 'replace existing output files')
    .option('--csv-safe', 'prefix formula-like CSV cells');
  addAction(runtime, extractCommand, 'extract', async (positional, local, client, root) => {
    const action = asString(positional[0], 'extract action');
    if (!['discover', 'table', 'list'].includes(action)) {
      throw new BskUsageError('extract action must be discover, table, or list');
    }
    const format = local.format === 'csv' ? 'csv' : 'json';
    const out = typeof local.out === 'string' ? local.out : undefined;
    if (action === 'discover' && format === 'csv') {
      throw new BskUsageError('discover supports JSON output only');
    }
    if (local.overwrite === true && out === undefined) {
      throw new BskUsageError('--overwrite requires --out');
    }
    if (local.csvSafe === true && format !== 'csv') {
      throw new BskUsageError('--csv-safe requires --format csv');
    }
    if (root.json && format === 'csv' && out === undefined) {
      throw new BskUsageError('--json with --format csv requires --out');
    }
    if (local.fields !== undefined && local.fieldsJson !== undefined) {
      throw new BskUsageError('--fields conflicts with --fields-json');
    }
    let fields: ReturnType<typeof validateExtractFields> | undefined;
    if (typeof local.fields === 'string') {
      const bytes = await fs.promises.readFile(local.fields);
      if (bytes.byteLength > 262_144) throw new BskUsageError('fields JSON exceeds 256 KiB');
      let parsed: unknown;
      try {
        parsed = JSON.parse(bytes.toString('utf8'));
      } catch (error) {
        throw new BskUsageError(
          `parse extraction fields: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      fields = validateExtractFields(parsed);
    } else if (typeof local.fieldsJson === 'string') {
      fields = parseExtractFieldsJson(local.fieldsJson);
    }
    if (out !== undefined && local.overwrite !== true) {
      for (const candidate of format === 'csv' ? [out, `${out}.meta.json`] : [out]) {
        if (fs.existsSync(path.resolve(candidate))) {
          throw new BskUsageError(`output exists: ${candidate} (use --overwrite)`);
        }
      }
    }
    const result = await runtime.command('extract')(client, {
      sessionId: requiredSession(root, 'extract'),
      tabId: root.tabId,
      action: action as 'discover' | 'table' | 'list',
      selector: typeof local.selector === 'string' ? local.selector : undefined,
      ref: typeof local.ref === 'string' ? local.ref : undefined,
      targetId: typeof local.target === 'string' ? local.target : undefined,
      itemSelector: typeof local.itemSelector === 'string' ? local.itemSelector : undefined,
      fields,
      maxRows: typeof local.maxRows === 'number' ? local.maxRows : undefined,
      maxColumns: typeof local.maxColumns === 'number' ? local.maxColumns : undefined,
      maxBytes: typeof local.maxBytes === 'number' ? local.maxBytes : undefined,
      timeoutMs: typeof local.timeoutMs === 'number' ? local.timeoutMs : undefined,
    });
    const csv = format === 'csv'
      ? extractToCsv(result, local.csvSafe === true, (value) =>
        createHash('sha256').update(value, 'utf8').digest('hex'))
      : undefined;
    if (out === undefined) {
      if (csv !== undefined) {
        runtime.writeOut(csv.csv);
        return SUPPRESS_OUTPUT;
      }
      return result;
    }
    const absolute = path.resolve(out);
    await fs.promises.mkdir(path.dirname(absolute), { recursive: true });
    const bytes = csv === undefined
      ? Buffer.from(`${JSON.stringify(result, null, 2)}\n`, 'utf8')
      : Buffer.from(csv.csv, 'utf8');
    await fs.promises.writeFile(absolute, bytes);
    const relativePath = path.relative(process.cwd(), absolute).split(path.sep).join('/');
    const artifacts = [{ relativePath, size: bytes.length, mime: format === 'csv' ? 'text/csv' : 'application/json' }];
    if (csv !== undefined) {
      const metadataPath = `${absolute}.meta.json`;
      const metadataBytes = Buffer.from(`${JSON.stringify(csv.metadata, null, 2)}\n`, 'utf8');
      await fs.promises.writeFile(metadataPath, metadataBytes);
      artifacts.push({
        relativePath: path.relative(process.cwd(), metadataPath).split(path.sep).join('/'),
        size: metadataBytes.length,
        mime: 'application/json',
      });
    }
    return {
      path: relativePath,
      byte_size: bytes.length,
      coverage: result.coverage,
      warnings: result.warnings,
      artifacts,
    };
  });

  const fill = program.command('fill [target]').description('fill an input element');
  addCommonTargetOptions(fill);
  fill
    .requiredOption('--value <text>')
    .option('--no-clear', 'do not clear the existing value first')
    .option('--timeout <duration>', 'interaction timeout', parseTimeout);
  addAction(runtime, fill, 'fill', (positional, local, client, root, command) =>
    runtime.command('fill')(client, {
      sessionId: requiredSession(root, 'fill'),
      tabId: root.tabId,
      value: asString(local.value, '--value'),
      target: typeof positional[0] === 'string' ? positional[0] : undefined,
      ref: typeof local.ref === 'string' ? local.ref : undefined,
      selector: typeof local.selector === 'string' ? local.selector : undefined,
      // `--no-clear` defaults to `clear: true`; only forward an explicit flag.
      noClear: command.getOptionValueSource('clear') === 'cli' && local.clear === false,
      timeoutMs: typeof local.timeout === 'number' ? local.timeout : undefined,
    }),
  );

  const press = program.command('press <key>').description('press a key');
  addCommonTargetOptions(press);
  press
    .option('--modifiers <list>', 'comma-separated modifier names')
    .option('--hold-ms <n>', 'hold duration in milliseconds', (value: string) =>
      parseInteger(value, '--hold-ms'),
    )
    .option('--timeout <duration>', 'interaction timeout', parseTimeout);
  addAction(runtime, press, 'press', (positional, local, client, root) =>
    runtime.command('press')(client, {
      sessionId: requiredSession(root, 'press'),
      tabId: root.tabId,
      key: asString(positional[0], 'press key'),
      modifiers: typeof local.modifiers === 'string' ? local.modifiers : undefined,
      ref: typeof local.ref === 'string' ? local.ref : undefined,
      selector: typeof local.selector === 'string' ? local.selector : undefined,
      holdMs: typeof local.holdMs === 'number' ? local.holdMs : undefined,
      timeoutMs: typeof local.timeout === 'number' ? local.timeout : undefined,
    }),
  );

  const select = program.command('select [target]').description('select option values');
  addCommonTargetOptions(select);
  select
    .requiredOption('--value <value>', 'option value (repeatable)', collect, [])
    .option('--timeout <duration>', 'interaction timeout', parseTimeout);
  addAction(runtime, select, 'select', (positional, local, client, root) =>
    runtime.command('select')(client, {
      sessionId: requiredSession(root, 'select'),
      tabId: root.tabId,
      values: (local.value as string[] | undefined) ?? [],
      target: typeof positional[0] === 'string' ? positional[0] : undefined,
      ref: typeof local.ref === 'string' ? local.ref : undefined,
      selector: typeof local.selector === 'string' ? local.selector : undefined,
      timeoutMs: typeof local.timeout === 'number' ? local.timeout : undefined,
    }),
  );

  // ── Scroll / observation / evaluation ────────────────────────────────────
  const wheel = program.command('wheel [target]').description('dispatch a mouse-wheel gesture');
  addCommonTargetOptions(wheel);
  wheel
    .option('--delta-x <n>', 'horizontal delta', (value: string) => parseFiniteNumber(value, '--delta-x'))
    .option('--delta-y <n>', 'vertical delta', (value: string) => parseFiniteNumber(value, '--delta-y'))
    .option('--modifiers <list>', 'comma-separated modifier names')
    .option('--timeout <duration>', 'wheel timeout', parseTimeout);
  addAction(runtime, wheel, 'wheel', (positional, local, client, root) =>
    runtime.command('wheel')(client, {
      sessionId: requiredSession(root, 'wheel'),
      tabId: root.tabId,
      target: typeof positional[0] === 'string' ? positional[0] : undefined,
      ref: typeof local.ref === 'string' ? local.ref : undefined,
      selector: typeof local.selector === 'string' ? local.selector : undefined,
      deltaX: typeof local.deltaX === 'number' ? local.deltaX : undefined,
      deltaY: typeof local.deltaY === 'number' ? local.deltaY : undefined,
      modifiers: typeof local.modifiers === 'string' ? local.modifiers : undefined,
      timeoutMs: typeof local.timeout === 'number' ? local.timeout : undefined,
    }),
  );

  const scrollTo = program.command('scroll-to [target]').description('scroll an element into view');
  addCommonTargetOptions(scrollTo);
  scrollTo.option('--timeout <duration>', 'scroll timeout', parseTimeout);
  addAction(runtime, scrollTo, 'scroll-to', (positional, local, client, root) =>
    runtime.command('scrollTo')(client, {
      sessionId: requiredSession(root, 'scroll-to'),
      tabId: root.tabId,
      target: typeof positional[0] === 'string' ? positional[0] : undefined,
      ref: typeof local.ref === 'string' ? local.ref : undefined,
      selector: typeof local.selector === 'string' ? local.selector : undefined,
      timeoutMs: typeof local.timeout === 'number' ? local.timeout : undefined,
    }),
  );

  const snapshot = program.command('snapshot').description('capture an accessibility snapshot');
  snapshot
    .option('--max-depth <n>', 'maximum tree depth', (value: string) => parseInteger(value, '--max-depth'))
    .option('--max-tokens <n>', 'maximum output tokens', (value: string) => parseInteger(value, '--max-tokens'));
  addSnapshotProfileOption(snapshot);
  addSettlingOptions(snapshot);
  addAction(runtime, snapshot, 'snapshot', (_positional, local, client, root) =>
    runtime.command('snapshot')(client, {
      sessionId: requiredSession(root, 'snapshot'),
      tabId: root.tabId,
      maxDepth: typeof local.maxDepth === 'number' ? local.maxDepth : undefined,
      maxTokens: typeof local.maxTokens === 'number' ? local.maxTokens : undefined,
      profile: local.profile as SnapshotProfile | undefined,
      waitStableMs:
        typeof local.waitStableMs === 'number' ? local.waitStableMs : undefined,
      maxWaitMs: typeof local.maxWaitMs === 'number' ? local.maxWaitMs : undefined,
    }),
  );

  const observe = program.command('observe').description('observe the page surface');
  observe
    .option('--cursor <cursor>')
    .option('--max-depth <n>', 'maximum tree depth', (value: string) => parseInteger(value, '--max-depth'))
    .option('--max-tokens <n>', 'maximum output tokens', (value: string) => parseInteger(value, '--max-tokens'))
    .option('--debug-surfaces')
    .option('--probe-hover');
  addSnapshotProfileOption(observe);
  addSettlingOptions(observe);
  addAction(runtime, observe, 'observe', (_positional, local, client, root) =>
    runtime.command('observe')(client, {
      sessionId: requiredSession(root, 'observe'),
      tabId: root.tabId,
      cursor: typeof local.cursor === 'string' ? local.cursor : undefined,
      maxDepth: typeof local.maxDepth === 'number' ? local.maxDepth : undefined,
      maxTokens: typeof local.maxTokens === 'number' ? local.maxTokens : undefined,
      profile: local.profile as SnapshotProfile | undefined,
      debugSurfaces: local.debugSurfaces === true,
      probeHover: local.probeHover === true,
      waitStableMs:
        typeof local.waitStableMs === 'number' ? local.waitStableMs : undefined,
      maxWaitMs: typeof local.maxWaitMs === 'number' ? local.maxWaitMs : undefined,
    }),
  );

  const getHtml = program.command('get-html').description('return page HTML');
  getHtml
    .option('--ref <ref>')
    .option('--max-bytes <n>', 'maximum bytes', (value: string) => parseInteger(value, '--max-bytes'))
    .option('--out <path>', 'write HTML to a file and print a receipt instead of the page');
  addAction(runtime, getHtml, 'get-html', async (_positional, local, client, root) => {
    const result = await runtime.command('getHtml')(client, {
      sessionId: requiredSession(root, 'get-html'),
      tabId: root.tabId,
      ref: typeof local.ref === 'string' ? local.ref : undefined,
      maxBytes: typeof local.maxBytes === 'number' ? local.maxBytes : undefined,
    }) as GetHtmlResult;
    const out = typeof local.out === 'string' ? local.out : undefined;
    if (out === undefined) return result;
    const absolute = path.resolve(out);
    const bytes = Buffer.from(result.html, 'utf8');
    try {
      await fs.promises.mkdir(path.dirname(absolute), { recursive: true });
      await fs.promises.writeFile(absolute, bytes);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new BskUsageError(
        `HTML fetched (${bytes.length} bytes) but could not be written to "${out}": ${reason}; `
        + 'retry with a writable relative --out path',
      );
    }
    const relativePath = path.relative(process.cwd(), absolute).split(path.sep).join('/');
    // 与 extract / screenshot 同一套产物登记协议：路径必须是 cwd 相对路径，
    // 并且不再回显 html 正文。
    return {
      path: relativePath,
      byte_size: result.byte_size,
      truncated: result.truncated,
      tab_id: result.tab_id,
      ...(result.dialogs === undefined ? {} : { dialogs: result.dialogs }),
      artifacts: [{ relativePath, size: bytes.length, mime: 'text/html' }],
    };
  });

  const evaluate = program.command('evaluate <expression>').description('evaluate JavaScript in the page');
  evaluate
    .option('--frame-id <id>', 'frame id from "bsk frames"; defaults to the main frame')
    .option('--await-promise')
    .option('--no-await-promise')
    .option('--return-by-value')
    .option('--no-return-by-value')
    .option('--timeout <duration>', 'evaluation timeout', parseTimeout);
  addAction(runtime, evaluate, 'evaluate', (positional, local, client, root) =>
    runtime.command('evaluate')(client, {
      sessionId: requiredSession(root, 'evaluate'),
      tabId: root.tabId,
      expression: asString(positional[0], 'evaluate expression'),
      ...(typeof local.frameId === 'string' ? { frameId: local.frameId } : {}),
      awaitPromise: asBooleanOrUndefined(local.awaitPromise),
      returnByValue: asBooleanOrUndefined(local.returnByValue),
      timeoutMs: typeof local.timeout === 'number' ? local.timeout : undefined,
    }),
  );

  const screenshot = program.command('screenshot').description('capture a screenshot');
  screenshot
    .option('--ref <ref>')
    .option('--width <n>', 'capture width in CSS pixels (requires --height)', (value: string) => parseInteger(value, '--width'))
    .option('--height <n>', 'capture height in CSS pixels (requires --width)', (value: string) => parseInteger(value, '--height'))
    .option('--restore-window', 'temporarily restore a minimized Agent Window')
    .option('--no-restore-window', 'fail instead of restoring a minimized Agent Window')
    .option('--full-page')
    .option('--scope <scope>', 'follow or current')
    .option('--timeout <duration>', 'full-page timeout', parseTimeout)
    .option('--out <path>', 'output PNG path (relative to cwd); defaults to ./screenshot-<unix-ms>.png');
  addAction(runtime, screenshot, 'screenshot', async (_positional, local, client, root) => {
    const sessionId = requiredSession(root, 'screenshot');
    const outPath = typeof local.out === 'string' ? local.out : defaultScreenshotPath();
    const written = local.fullPage === true
      ? await captureFullPageToFile(runtime, client, {
        sessionId,
        tabId: root.tabId,
        scope: typeof local.scope === 'string' ? local.scope as ScreenshotScope : undefined,
        timeoutMs: typeof local.timeout === 'number' ? local.timeout : undefined,
      }, outPath)
      : await captureViewportToFile(runtime, client, {
        sessionId,
        tabId: root.tabId,
        ref: typeof local.ref === 'string' ? local.ref : undefined,
        width: typeof local.width === 'number' ? local.width : undefined,
        height: typeof local.height === 'number' ? local.height : undefined,
        restoreWindow: local.restoreWindow !== false,
      }, outPath);
    // `artifacts` 是 Java 侧的产物登记协议（CliArtifactCandidateParser）：
    // 路径必须是 cwd 相对路径，绝对路径会被协议层直接丢弃。
    return {
      ...written.meta,
      path: written.relativePath,
      byte_size: written.byteSize,
      artifacts: [{ relativePath: written.relativePath, size: written.byteSize, mime: 'image/png' }],
    };
  });

  const waitForNavigation = program.command('wait-for-navigation').description('wait for navigation to settle');
  waitForNavigation
    .option('--wait-until <phase>', 'load, domcontentloaded, networkidle, or commit')
    .option('--timeout <duration>', 'wait timeout', parseTimeout);
  addAction(runtime, waitForNavigation, 'wait-for-navigation', (_positional, local, client, root) =>
    runtime.command('waitForNavigation')(client, {
      sessionId: requiredSession(root, 'wait-for-navigation'),
      tabId: root.tabId,
      waitUntil: typeof local.waitUntil === 'string' ? local.waitUntil as WaitUntil : undefined,
      timeoutMs: typeof local.timeout === 'number' ? local.timeout : undefined,
    }),
  );

  const waitForElement = program
    .command('wait-for-element [target]')
    .description('wait until an element is visible, hidden, attached, or detached');
  addCommonTargetOptions(waitForElement);
  waitForElement
    .addOption(
      new CommanderOption('--state <state>', 'visible, hidden, attached, or detached')
        .choices(['visible', 'hidden', 'attached', 'detached'])
        .default('visible'),
    )
    .option('--timeout <duration>', 'element inspection budget (default 10s)', parseTimeout)
    .option('--poll-ms <n>', 'poll interval (16..2000ms)', (value: string) =>
      parsePositiveInteger(value, '--poll-ms'),
    );
  addAction(runtime, waitForElement, 'wait-for-element', (positional, local, client, root) =>
    runtime.command('waitForElement')(client, {
      sessionId: requiredSession(root, 'wait-for-element'),
      tabId: root.tabId,
      target: typeof positional[0] === 'string' ? positional[0] : undefined,
      ref: typeof local.ref === 'string' ? local.ref : undefined,
      selector: typeof local.selector === 'string' ? local.selector : undefined,
      state: local.state as 'visible' | 'hidden' | 'attached' | 'detached' | undefined,
      timeoutMs: typeof local.timeout === 'number' ? local.timeout : undefined,
      pollMs: typeof local.pollMs === 'number' ? local.pollMs : undefined,
    }),
  );

  const waitMs = program.command('wait-ms <duration>').description('wait for a duration');
  addAction(runtime, waitMs, 'wait-ms', (positional, _local, client) =>
    runtime.command('waitMs')(client, { durationMs: parseDuration(asString(positional[0], 'duration')) }),
  );

  const evaluateConsole = program.command('console').description('read buffered console entries');
  evaluateConsole
    .option('--since <n>', 'sequence cursor', (value: string) => parseInteger(value, '--since'))
    .option('--limit <n>', 'maximum entries', (value: string) => parsePositiveInteger(value, '--limit'))
    .option('--max-text-chars <n>', 'maximum text size', (value: string) => parsePositiveInteger(value, '--max-text-chars'))
    .option('--include-stack');
  addAction(runtime, evaluateConsole, 'console', (_positional, local, client, root) =>
    runtime.command('console')(client, {
      sessionId: requiredSession(root, 'console'),
      tabId: root.tabId,
      since: typeof local.since === 'number' ? local.since : undefined,
      limit: typeof local.limit === 'number' ? local.limit : undefined,
      maxTextChars: typeof local.maxTextChars === 'number' ? local.maxTextChars : undefined,
      includeStack: local.includeStack === true,
    }),
  );

  const network = program.command('network').description('read buffered network entries');
  network
    .option('--since <n>', 'sequence cursor', (value: string) => parseInteger(value, '--since'))
    .option('--limit <n>', 'maximum entries', (value: string) => parsePositiveInteger(value, '--limit'))
    .option('--max-text-chars <n>', 'maximum text size', (value: string) => parsePositiveInteger(value, '--max-text-chars'));
  addAction(runtime, network, 'network', (_positional, local, client, root) =>
    runtime.command('network')(client, {
      sessionId: requiredSession(root, 'network'),
      tabId: root.tabId,
      since: typeof local.since === 'number' ? local.since : undefined,
      limit: typeof local.limit === 'number' ? local.limit : undefined,
      maxTextChars: typeof local.maxTextChars === 'number' ? local.maxTextChars : undefined,
    }),
  );

  const cookies = program.command('cookies').description('read cookies for a domain or url');
  cookies
    .option('--domain <domain>', 'cookie domain filter')
    .option('--url <url>', 'cookie scope by url (wins over --domain)');
  addAction(runtime, cookies, 'cookies', (_positional, local, client, root) => {
    requireRemoteTransport(root, 'cookies');
    return runtime.command('cookies')(client, {
      sessionId: requiredSession(root, 'cookies'),
      tabId: root.tabId,
      domain: typeof local.domain === 'string' ? local.domain : undefined,
      url: typeof local.url === 'string' ? local.url : undefined,
    });
  });

  const frames = program.command('frames').description('list the tab frame graph');
  addAction(runtime, frames, 'frames', (_positional, _local, client, root) => {
    requireRemoteTransport(root, 'frames');
    return runtime.command('frames')(client, {
      sessionId: requiredSession(root, 'frames'),
      tabId: root.tabId,
    });
  });

  const cdp = program.command('cdp <method>').description('dispatch one allowlisted CDP method');
  cdp.option('--params <json>', 'CDP params as a JSON object');
  addAction(runtime, cdp, 'cdp', (positional, local, client, root) => {
    requireRemoteTransport(root, 'cdp');
    return runtime.command('cdp')(client, {
      sessionId: requiredSession(root, 'cdp'),
      tabId: root.tabId,
      method: asString(positional[0], 'method'),
      params: typeof local.params === 'string' ? parseJsonObject(local.params, '--params') : undefined,
    });
  });

  const requestHelp = program.command('request-help [prompt]').description('request human assistance');
  requestHelp
    .option('--prompt <text>')
    .option('--title <title>')
    .option('--target <target>', 'target (repeatable)', collect, [])
    .option('--completion-criteria <json>')
    .option('--timeout <duration>', 'human-help timeout', parseTimeout);
  addAction(runtime, requestHelp, 'request-help', (positional, local, client, root) => {
    const prompt = typeof local.prompt === 'string' ? local.prompt : positional[0];
    return runtime.command('requestHelp')(client, {
      sessionId: requiredSession(root, 'request-help'),
      tabId: root.tabId,
      prompt: asString(prompt, 'request-help prompt'),
      title: typeof local.title === 'string' ? local.title : undefined,
      targets: (local.target as string[] | undefined) ?? [],
      completionCriteria: typeof local.completionCriteria === 'string' ? local.completionCriteria : undefined,
      timeoutMs: typeof local.timeout === 'number' ? local.timeout : undefined,
    });
  });

  // ── File commands ─────────────────────────────────────────────────────────
  const unsupportedRemote = (name: string): BskUsageError =>
    new BskUsageError(
      `${name} is unsupported over remote relay sessions; the browser extension rejects tool.${name}`,
    );

  const addLocalFileAction = (
    command: Command,
    name: string,
    handler: (
      positional: readonly unknown[],
      local: LocalOptions,
      client: BskCaller,
      root: RootOptions,
    ) => Promise<unknown>,
  ): void => {
    command.action(async (...raw: unknown[]) => {
      const actionCommand = raw[raw.length - 1] as Command;
      const local = (raw[raw.length - 2] ?? {}) as LocalOptions;
      const positional = raw.slice(0, -2);
      const root = readRootOptions(actionCommand);
      if (root.transport !== 'local') throw unsupportedRemote(name);
      await runtime.execute(actionCommand, name, (client, runtimeRoot) =>
        handler(positional, local, client, runtimeRoot),
      );
    });
  };

  const upload = program.command('upload [target]').description('upload files to a page');
  addCommonTargetOptions(upload);
  upload
    .option('--file <path>', 'file (repeatable)', collect, [])
    .addOption(new CommanderOption('--mode <mode>', 'input or drop').choices(['input', 'drop']))
    .option('--timeout <duration>', 'upload timeout', parseTimeout);
  addLocalFileAction(upload, 'upload', async (positional, local, client, root) => {
    const filePaths = (local.file as string[] | undefined) ?? [];
    if (filePaths.length === 0) throw new BskUsageError('upload requires at least one --file');
    const files = await Promise.all(filePaths.map(async (filePath) => {
      try {
        return {
          name: path.basename(filePath),
          bytes: await fs.promises.readFile(filePath),
        };
      } catch (error) {
        throw new BskUsageError(
          `cannot read upload file "${filePath}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }));
    return runtime.command('upload')(client, {
      sessionId: requiredSession(root, 'upload'),
      tabId: root.tabId,
      target: typeof positional[0] === 'string' ? positional[0] : undefined,
      ref: typeof local.ref === 'string' ? local.ref : undefined,
      selector: typeof local.selector === 'string' ? local.selector : undefined,
      files,
      mode: typeof local.mode === 'string' ? local.mode as 'input' | 'drop' : undefined,
      timeoutMs: typeof local.timeout === 'number' ? local.timeout : undefined,
    });
  });

  const download = program.command('download [target]').description('download a file');
  addCommonTargetOptions(download);
  download
    .option('--out <path>')
    .option('--overwrite')
    .option('--timeout <duration>', 'download timeout', parseTimeout);
  addLocalFileAction(download, 'download', async (positional, local, client, root) => {
    const out = typeof local.out === 'string' ? local.out : undefined;
    if (!out?.trim()) throw new BskUsageError('download requires --out <path> in local mode');
    const absolute = path.resolve(out);
    if (local.overwrite !== true && fs.existsSync(absolute)) {
      throw new BskUsageError(`output exists: ${out} (use --overwrite)`);
    }
    const { result, bytes } = await runtime.command('downloadBytes')(client, {
      sessionId: requiredSession(root, 'download'),
      tabId: root.tabId,
      target: typeof positional[0] === 'string' ? positional[0] : undefined,
      ref: typeof local.ref === 'string' ? local.ref : undefined,
      selector: typeof local.selector === 'string' ? local.selector : undefined,
      timeoutMs: typeof local.timeout === 'number' ? local.timeout : undefined,
      overwrite: local.overwrite === true,
    });
    await fs.promises.mkdir(path.dirname(absolute), { recursive: true });
    await fs.promises.writeFile(absolute, bytes);
    const relativePath = path.relative(process.cwd(), absolute).split(path.sep).join('/');
    return {
      ...result,
      path: relativePath,
      byte_size: bytes.length,
      artifacts: [{ relativePath, size: bytes.length, mime: 'application/octet-stream' }],
    };
  });

  // ── Native dialog and suspended operation recovery ───────────────────────
  const dialog = program.command('dialog').description('inspect and decide native JavaScript dialogs');
  const dialogStatusCommand = dialog.command('status').description('list pending native dialogs');
  addAction(runtime, dialogStatusCommand, 'dialog status', (_positional, _local, client, root) =>
    runtime.command('dialogStatus')(client, {
      sessionId: requiredSession(root, 'dialog status'),
      tabId: root.tabId,
    }),
  );
  const dialogAcceptCommand = dialog
    .command('accept <dialog-id>')
    .description('accept a native dialog')
    .option('--text <text>', 'prompt input, including an explicit empty string');
  addAction(runtime, dialogAcceptCommand, 'dialog accept', (positional, local, client, root) =>
    runtime.command('dialogAccept')(client, {
      sessionId: requiredSession(root, 'dialog accept'),
      dialogId: asString(positional[0], 'dialog id'),
      text: typeof local.text === 'string' ? local.text : undefined,
    }),
  );
  const dialogDismissCommand = dialog
    .command('dismiss <dialog-id>')
    .description('dismiss a native dialog');
  addAction(runtime, dialogDismissCommand, 'dialog dismiss', (positional, _local, client, root) =>
    runtime.command('dialogDismiss')(client, {
      sessionId: requiredSession(root, 'dialog dismiss'),
      dialogId: asString(positional[0], 'dialog id'),
    }),
  );

  const operation = program
    .command('operation')
    .description('retrieve or cancel an operation suspended by a native dialog');
  const operationAwaitCommand = operation
    .command('await <operation-id>')
    .description('retrieve the original tool result without repeating its browser action')
    .option('--wait-ms <n>', 'bounded wait in milliseconds (0..60000)', (value: string) =>
      parseDuration(value),
    )
    .option('--out <path>', 'save a completed download result')
    .option('--overwrite', 'replace an existing saved download');
  addAction(runtime, operationAwaitCommand, 'operation await', async (positional, local, client, root) => {
    const out = typeof local.out === 'string' ? local.out : undefined;
    if (local.overwrite === true && out === undefined) {
      throw new BskUsageError('--overwrite requires --out');
    }
    const absolute = out === undefined ? undefined : path.resolve(out);
    if (absolute !== undefined && local.overwrite !== true && fs.existsSync(absolute)) {
      throw new BskUsageError(`output exists: ${out} (use --overwrite)`);
    }
    const operationResult = await runtime.command('operationAwait')(client, {
      sessionId: requiredSession(root, 'operation await'),
      operationId: asString(positional[0], 'operation id'),
      waitMs: typeof local.waitMs === 'number' ? local.waitMs : undefined,
    });
    const record = operationResult as Record<string, unknown>;
    const result = record.result;
    if (absolute === undefined) {
      if (record.method === 'tool.download' && record.state === 'completed') {
        return {
          ...record,
          result: {
            ...(typeof result === 'object' && result !== null ? result as Record<string, unknown> : {}),
            saved: false,
            save_hint: 'Use operation await with --out PATH; do not repeat the browser action',
          },
        };
      }
      return record;
    }
    if (record.method !== 'tool.download') {
      throw new BskUsageError('--out is only supported for download operations');
    }
    if (record.state !== 'completed') {
      throw new BskUsageError('--out requires a completed download operation');
    }
    const transferId = typeof result === 'object' && result !== null
      ? (result as Record<string, unknown>).transfer_id
      : undefined;
    if (typeof transferId !== 'string' || transferId.length === 0) {
      throw new BskUsageError('completed download has no retained transfer id');
    }
    const bytes = await runtime.command('readTransfer')(client, { transferId });
    await fs.promises.mkdir(path.dirname(absolute), { recursive: true });
    await fs.promises.writeFile(absolute, bytes);
    const relativePath = path.relative(process.cwd(), absolute).split(path.sep).join('/');
    return {
      ...record,
      result: {
        ...(result as Record<string, unknown>),
        path: relativePath,
        saved: true,
        byte_size: bytes.length,
      },
      artifacts: [{ relativePath, size: bytes.length, mime: 'application/octet-stream' }],
    };
  });
  const operationCancelCommand = operation
    .command('cancel <operation-id>')
    .description('cancel an outstanding operation and reject its pending modal');
  addAction(runtime, operationCancelCommand, 'operation cancel', (positional, _local, client, root) =>
    runtime.command('operationCancel')(client, {
      sessionId: requiredSession(root, 'operation cancel'),
      operationId: asString(positional[0], 'operation id'),
    }),
  );

  const cooperateCommand = program
    .command('cooperate <action>')
    .description('internal shared-control maintenance');
  cooperateCommand
    .addOption(
      new CommanderOption('--policy <policy>', 'auto, strict, or target (sync/enable only)')
        .choices(['auto', 'strict', 'target']),
    )
    .option('--timeout-ms <n>', 'bounded wait in milliseconds (0..25000)', (value: string) =>
      parseDuration(value),
    )
    .option('--max-tokens <n>', 'observation token budget', (value: string) =>
      parsePositiveInteger(value, '--max-tokens'),
    );
  addSettlingOptions(cooperateCommand);
  addSnapshotProfileOption(cooperateCommand);
  addAction(runtime, cooperateCommand, 'cooperate', (positional, local, client, root) =>
    runtime.command('cooperate')(client, {
      sessionId: requiredSession(root, 'cooperate'),
      tabId: root.tabId,
      action: asString(positional[0], 'cooperate action') as
        | 'enable'
        | 'status'
        | 'sync'
        | 'wait',
      policy: local.policy as 'auto' | 'strict' | 'target' | undefined,
      timeoutMs: typeof local.timeoutMs === 'number' ? local.timeoutMs : undefined,
      maxTokens: typeof local.maxTokens === 'number' ? local.maxTokens : undefined,
      profile: local.profile as SnapshotProfile | undefined,
      waitStableMs:
        typeof local.waitStableMs === 'number' ? local.waitStableMs : undefined,
      maxWaitMs: typeof local.maxWaitMs === 'number' ? local.maxWaitMs : undefined,
    }),
  );

  const stepCommand = program
    .command('step')
    .description('execute exactly one action, optionally wait, then refresh state');
  stepCommand
    .addOption(
      new CommanderOption('--action <action>', 'one browser action')
        .choices([
          'click',
          'press',
          'fill',
          'hover',
          'select',
          'drag',
          'scroll-to',
          'wheel',
          'navigate',
        ])
        .makeOptionMandatory(),
    )
    .option('--params <json>', 'action protocol fields as a JSON object')
    .addOption(
      new CommanderOption('--policy <policy>', 'post-action state refresh policy')
        .choices(['auto', 'strict', 'target'])
        .default('auto'),
    )
    .option('--until-visible <selector>', 'known main-document selector that must become visible')
    .option('--wait-timeout-ms <n>', 'readiness budget (1..25000ms)', (value: string) =>
      parsePositiveInteger(value, '--wait-timeout-ms'),
    );
  addAction(runtime, stepCommand, 'step', (_positional, local, client, root) => {
    const action = local.action;
    if (typeof action !== 'string') throw new BskUsageError('step requires --action');
    if (typeof local.params !== 'string') throw new BskUsageError('step requires --params JSON');
    return runtime.command('step')(client, {
      sessionId: requiredSession(root, 'step'),
      tabId: root.tabId,
      action: action as
        | 'click'
        | 'press'
        | 'fill'
        | 'hover'
        | 'select'
        | 'drag'
        | 'scroll-to'
        | 'wheel'
        | 'navigate',
      params: parseJsonObject(local.params, '--params'),
      policy: local.policy as 'auto' | 'strict' | 'target' | undefined,
      untilVisible: typeof local.untilVisible === 'string' ? local.untilVisible : undefined,
      waitTimeoutMs: typeof local.waitTimeoutMs === 'number' ? local.waitTimeoutMs : undefined,
    });
  });

  const viewCommand = program
    .command('view <file>')
    .description('read a saved observation locally without contacting the browser');
  viewCommand
    .option('--start-line <n>', 'first VOM line (1-based)', (value: string) =>
      parsePositiveInteger(value, '--start-line'),
    )
    .option('--line-count <n>', 'maximum displayed lines (1..2000)', (value: string) =>
      parsePositiveInteger(value, '--line-count'),
    )
    .option('--find <text>', 'literal, case-sensitive search');
  viewCommand.action(async (...raw: unknown[]) => {
    const local = (raw[raw.length - 2] ?? {}) as LocalOptions;
    const positional = raw.slice(0, -2);
    const file = path.resolve(asString(positional[0], 'view file'));
    const stat = await fs.promises.stat(file);
    if (stat.size > 32 * 1024 * 1024) {
      throw new BskUsageError('observation file exceeds 32 MiB');
    }
    let value: unknown;
    try {
      value = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    } catch (error) {
      throw new BskUsageError(
        `decode observation file: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const projected = projectObservation(value, {
      file,
      startLine: typeof local.startLine === 'number' ? local.startLine : undefined,
      lineCount: typeof local.lineCount === 'number' ? local.lineCount : undefined,
      find: typeof local.find === 'string' ? local.find : undefined,
    });
    runtime.writeOut(`${JSON.stringify(projected, null, 2)}\n`);
  });

  const video = program.command('video').description('record and save browser task tabs');
  const videoStart = video.command('start').description('start a nonblocking H.264 MP4 recording');
  videoStart
    .option('--duration <duration>', 'maximum recording duration (default 60s)', parseDuration)
    .option('--max-duration <duration>', 'alias for --duration', parseDuration)
    .addOption(
      new CommanderOption('--quality <quality>', 'standard or clear')
        .choices(['standard', 'clear'])
        .default('standard'),
    )
    .option('--request-id <id>', 'reuse this id to recover a lost start reply');
  addAction(runtime, videoStart, 'video start', async (_positional, local, client, root) => {
    if (local.duration !== undefined && local.maxDuration !== undefined) {
      throw new BskUsageError('use only one of --duration or --max-duration');
    }
    const sessionId = requiredSession(root, 'video start');
    const durationMs = (local.duration ?? local.maxDuration ?? 60_000) as number;
    await runtime.command('videoCapabilities')(client, { sessionId });
    const entry = await runtime.command('videoStart')(client, {
      sessionId,
      tabId: root.tabId,
      durationMs,
      quality: local.quality as 'standard' | 'clear' | undefined,
      requestId: typeof local.requestId === 'string' ? local.requestId : randomUUID(),
    });
    await rememberVideoGrant(entry);
    return { recording: entry.recording, path: null };
  });

  const videoList = video.command('list').description('list retained recordings');
  addAction(runtime, videoList, 'video list', async (_positional, _local, client, root) => {
    await runtime.command('videoCapabilities')(client, {
      ...(root.browser === undefined ? {} : { browser: root.browser }),
    });
    const listing = await runtime.command('videoList')(client, {
      ...(root.browser === undefined ? {} : { browser: root.browser }),
    });
    const entries = listing.recordings.map((grant) => ({
      browser: listing.browser,
      capability: grant.capability,
      recording: grant.recording,
    }));
    for (const entry of entries) await rememberVideoGrant(entry);
    return {
      browser: listing.browser,
      recordings: entries.map((entry) => entry.recording),
    };
  });

  const selectedRecording = (
    positional: readonly unknown[],
    local: LocalOptions,
  ): string | undefined => {
    const fromPositional = typeof positional[0] === 'string' ? positional[0] : undefined;
    const fromFlag = typeof local.recording === 'string' ? local.recording : undefined;
    if (fromPositional !== undefined && fromFlag !== undefined && fromPositional !== fromFlag) {
      throw new BskUsageError('recording id positional conflicts with --recording');
    }
    return fromFlag ?? fromPositional;
  };

  const videoStatus = video
    .command('status [recording-id]')
    .description('read recording state')
    .option('--recording <id>', 'recording id; omit when exactly one matches');
  addAction(runtime, videoStatus, 'video status', async (positional, local, client, root) => {
    const entry = await resolveVideoGrant(
      runtime,
      client,
      selectedRecording(positional, local),
      root.browser,
    );
    const status = await runtime.command('videoStatus')(client, {
      browser: entry.browser,
      recordingId: entry.recording.recording_id,
      capability: entry.capability,
      offset: 0,
    });
    entry.recording = status.recording;
    await rememberVideoGrant(entry);
    return { recording: status.recording, path: null };
  });

  const videoStop = video
    .command('stop [recording-id]')
    .description('stop a recording idempotently')
    .option('--recording <id>', 'recording id; omit when exactly one matches')
    .option('--out <path>', 'save the finished MP4 at this path')
    .option('--overwrite', 'replace an existing video file');
  addAction(runtime, videoStop, 'video stop', async (positional, local, client, root) => {
    const out = typeof local.out === 'string' ? local.out : undefined;
    if (local.overwrite === true && out === undefined) {
      throw new BskUsageError('--overwrite requires --out');
    }
    if (out !== undefined && local.overwrite !== true && fs.existsSync(path.resolve(out))) {
      throw new BskUsageError(`output exists: ${out} (use --overwrite)`);
    }
    const entry = await resolveVideoGrant(
      runtime,
      client,
      selectedRecording(positional, local),
      root.browser,
    );
    const stopped = await runtime.command('videoStop')(client, {
      browser: entry.browser,
      recordingId: entry.recording.recording_id,
      capability: entry.capability,
      offset: 0,
    });
    entry.recording = stopped.recording;
    let saved: { relativePath: string; byteSize: number } | undefined;
    if (out !== undefined) {
      saved = await saveVideoGrant(runtime, client, entry, out, local.overwrite === true);
      entry.recording.exported = true;
    }
    await rememberVideoGrant(entry);
    const value = {
      recording: entry.recording,
      path: saved?.relativePath ?? null,
      ...(saved === undefined
        ? {}
        : {
          byte_size: saved.byteSize,
          artifacts: [{
            relativePath: saved.relativePath,
            size: saved.byteSize,
            mime: 'video/mp4',
          }],
        }),
    };
    return entry.recording.state === 'failed' || entry.recording.completeness === 'partial'
      ? new BskCommandExit(value, 1)
      : value;
  });

  const videoSave = video
    .command('save [recording-id]')
    .description('save a ready recording to an explicit path')
    .option('--recording <id>', 'recording id; omit when exactly one matches')
    .requiredOption('--out <path>', 'MP4 output path')
    .option('--overwrite', 'replace an existing video file');
  addAction(runtime, videoSave, 'video save', async (positional, local, client, root) => {
    const out = asString(local.out, '--out');
    if (local.overwrite !== true && fs.existsSync(path.resolve(out))) {
      throw new BskUsageError(`output exists: ${out} (use --overwrite)`);
    }
    const entry = await resolveVideoGrant(
      runtime,
      client,
      selectedRecording(positional, local),
      root.browser,
    );
    const status = await runtime.command('videoStatus')(client, {
      browser: entry.browser,
      recordingId: entry.recording.recording_id,
      capability: entry.capability,
      offset: 0,
    });
    entry.recording = status.recording;
    const saved = await saveVideoGrant(runtime, client, entry, out, local.overwrite === true);
    entry.recording.exported = true;
    await rememberVideoGrant(entry);
    return {
      recording: entry.recording,
      path: saved.relativePath,
      byte_size: saved.byteSize,
      artifacts: [{
        relativePath: saved.relativePath,
        size: saved.byteSize,
        mime: 'video/mp4',
      }],
    };
  });

  const videoDiscard = video
    .command('discard [recording-id]')
    .description('delete a stopped browser copy; local files are unaffected')
    .option('--recording <id>', 'recording id; omit when exactly one matches');
  addAction(runtime, videoDiscard, 'video discard', async (positional, local, client, root) => {
    const entry = await resolveVideoGrant(
      runtime,
      client,
      selectedRecording(positional, local),
      root.browser,
    );
    const recordingId = entry.recording.recording_id;
    await runtime.command('videoDiscard')(client, {
      browser: entry.browser,
      recordingId,
      capability: entry.capability,
      offset: 0,
    });
    await fs.promises.unlink(videoCachePath(recordingId)).catch(() => undefined);
    return { recording_id: recordingId, discarded: true };
  });

  // ── Session lifecycle ─────────────────────────────────────────────────────
  const session = program.command('session').description('manage browser sessions');
  const sessionStart = session.command('start').description('start a session');
  sessionStart
    .option('--agent-name <name>', 'controller name shown in the browser overlay')
    .option('--project <name>', 'project label shown alongside the controller')
    .option('--controller-color <#RRGGBB>', 'controller marker color')
    .option('--incognito', 'open an incognito Agent Window when supported')
    .option('--request-id <token>', 'recoverable start request token')
    .option('--name <task-name>', 'task label for recoverable start history')
    .option('--width <n>', 'agent window width', (value: string) => parseInteger(value, '--width'))
    .option('--height <n>', 'agent window height', (value: string) => parseInteger(value, '--height'))
    .option('--focus', 'bring the Agent Window to the foreground')
    .option('--no-focus', 'open the agent window in the background');
  addAction(runtime, sessionStart, 'session start', async (_positional, local, client, root, command) => {
    const requestId = typeof local.requestId === 'string' ? local.requestId : undefined;
    const taskName = typeof local.name === 'string' ? local.name : undefined;
    if (taskName !== undefined && requestId === undefined) {
      throw new BskUsageError('--name requires --request-id');
    }
    const localFocusSource = command.getOptionValueSource('focus');
    if (root.foreground && root.focusSource === 'cli' && root.focus === false) {
      throw new BskUsageError('--foreground conflicts with --no-focus');
    }
    const focused = localFocusSource === 'cli'
      ? local.focus === true
      : root.foreground
        ? true
        : root.focusSource === 'cli'
          ? root.focus
          : undefined;
    const commonParams = {
      agentName: typeof local.agentName === 'string' ? local.agentName : undefined,
      project: typeof local.project === 'string' ? local.project : undefined,
      controllerColor: typeof local.controllerColor === 'string' ? local.controllerColor : undefined,
      incognito: local.incognito === true,
      requestId,
      taskName,
      browserInstanceId: root.browser,
      width: typeof local.width === 'number' ? local.width : undefined,
      height: typeof local.height === 'number' ? local.height : undefined,
      focused,
    };

    if (root.transport === 'local') {
      const requestedSession = root.session?.trim();
      if (requestId !== undefined) {
        return runtime.command('sessionStartTracked')(client, {
          sessionId: requestedSession ?? '',
          requestedSessionId: requestedSession,
          ...commonParams,
          requestId,
          taskName,
        });
      }
      return runtime.command('sessionStartDaemon')(client, {
        sessionId: requestedSession ?? '',
        ...commonParams,
      });
    }

    // Remote uses the extension-level method: the caller supplies the id.
    const explicitSession = root.sessionSource === 'cli' ? root.session?.trim() : undefined;
    const sessionId = explicitSession || generateSessionId();
    const params = {
      sessionId,
      ...commonParams,
    };
    if (requestId !== undefined) {
      return runtime.command('sessionStartTracked')(client, params);
    }
    let result: unknown;
    try {
      result = await runtime.command('sessionStart')(client, params);
    } catch (error) {
      // 会话 id 已存在（Java 按一次 run 注入固定 id，所以这是常态）：
      // 幂等返回成功，<b>不</b> stop 再重建。
      //
      // 之前是 stop→start，那是错的：session stop 会关掉 Agent Window 及其标签页，
      // 用户正在看的那一页会被关掉、窗口闪一下再开。而且 agent 反复调用时
      // 会反复关开。复用不动现有会话，refStore 也保持原样。
      //
      // 代价：这条路径拿不到 agent_window_id（扩展的 already exists 错误里没有）。
      // agent 后续命令只用 session_id，不依赖 window id；需要时用 session list 查。
      if (!isExistingSessionError(error)) throw error;
      result = { session_id: sessionId, reused: true };
    }
    // 扩展层的应答里没有 session id（id 是客户端自己定的），补回去，
    // 否则调用方拿不到后续命令要用的 id。
    return { ...(result as Record<string, unknown>), session_id: sessionId };
  });

  const sessionStop = session.command('stop [session-id]').description('stop a session');
  sessionStop.option('--all', 'stop all sessions');
  addAction(runtime, sessionStop, 'session stop', (positional, local, client, root) => {
    if (local.all === true) return runtime.command('sessionStopAll')(client, {});
    const sessionId = typeof positional[0] === 'string' ? positional[0] : root.session?.trim();
    if (!sessionId) {
      throw new BskUsageError('session stop requires <session-id> (or --session <id>)');
    }
    if (root.transport === 'local') {
      return runtime.command('sessionStopDaemon')(client, { sessionId });
    }
    return runtime.command('sessionStop')(client, { sessionId });
  });

  const sessionList = session.command('list').description('list sessions');
  addAction(runtime, sessionList, 'session list', (_positional, _local, client) =>
    runtime.command('sessionList')(client),
  );

  const sessionRequest = session
    .command('request <request-id>')
    .description('inspect, prepare, claim, or cancel a recoverable start request')
    .option('--prepare', 'prepare the requested session')
    .option('--claim', 'claim a prepared session')
    .option('--cancel', 'cancel the request');
  addAction(runtime, sessionRequest, 'session request', (positional, local, client) => {
    const selected = [local.prepare, local.claim, local.cancel].filter((value) => value === true);
    if (selected.length > 1) {
      throw new BskUsageError('--prepare, --claim, and --cancel are mutually exclusive');
    }
    return runtime.command('sessionRequest')(client, {
      requestId: asString(positional[0], 'request id'),
      action: local.prepare === true
        ? 'prepare'
        : local.claim === true
          ? 'claim'
          : local.cancel === true
            ? 'cancel'
            : 'status',
    });
  });

  // ── Tabs ──────────────────────────────────────────────────────────────────
  const tab = program.command('tab').description('manage session tabs');
  const tabList = tab.command('list').description('list tabs');
  tabList.option('--scope <scope>', 'user, agent, or all', 'all');
  addAction(runtime, tabList, 'tab list', (_positional, local, client, root) =>
    runtime.command('tabList')(client, {
      sessionId: requiredSession(root, 'tab list'),
      scope: (local.scope as TabScope | undefined) ?? 'all',
    }),
  );

  const tabCreate = tab.command('create').description('create a tab');
  tabCreate
    .option('--url <url>')
    .option('--no-active', 'create in the background')
    .option('--index <n>', 'tab insertion index', (value: string) => parseInteger(value, '--index'));
  addAction(runtime, tabCreate, 'tab create', (_positional, local, client, root, command) =>
    runtime.command('tabCreate')(client, {
      sessionId: requiredSession(root, 'tab create'),
      url: typeof local.url === 'string' ? local.url : undefined,
      // `--no-active` defaults to `active: true`; only forward an explicit flag.
      active: command.getOptionValueSource('active') === 'cli' ? local.active === true : undefined,
      index: typeof local.index === 'number' ? local.index : undefined,
    }),
  );

  for (const name of ['close', 'select'] as const) {
    const command = tab.command(`${name} [tab-id]`).description(`${name} a tab`);
    addAction(runtime, command, `tab ${name}`, (positional, _local, client, root) =>
      runtime.command(name === 'close' ? 'tabClose' : 'tabSelect')(client, {
        sessionId: requiredSession(root, `tab ${name}`),
        tabId: requiredTabId(positional, root, `tab ${name}`),
      }),
    );
  }

  // borrow / return 是用户标签页 ↔ Agent Window 的往返。borrow 会弹扩展的
  // 确认浮层，等待时间由扩展的 borrow_confirmation 偏好决定（always 时每次
  // 都要用户点确认），--timeout 只决定我们愿意等多久。
  const tabBorrow = tab
    .command('borrow [tab-id]')
    .description('borrow a user tab into the Agent Window (asks the user to confirm)')
    .option('--timeout <duration>', 'how long to wait for the user to confirm', parseTimeout)
    .option('--no-confirm', 'deprecated; the extension decides whether confirmation is required');
  addAction(runtime, tabBorrow, 'tab borrow', (positional, local, client, root, command) => {
    if (command.getOptionValueSource('confirm') === 'cli') {
      // 对齐 Rust 的 warn_legacy_override：这个开关早已无效，但静默吞掉会让人
      // 以为「我关掉确认了」，实际扩展仍会弹浮层。
      runtime.writeErr(
        '--no-confirm is deprecated and has no effect; '
        + 'Automation settings in the browser extension control confirmation\n',
      );
    }
    return runtime.command('tabBorrow')(client, {
      sessionId: requiredSession(root, 'tab borrow'),
      tabId: requiredTabId(positional, root, 'tab borrow'),
      confirmationTimeoutMs: typeof local.timeout === 'number' ? local.timeout : undefined,
    });
  });

  const tabReturn = tab.command('return [tab-id]').description('return a borrowed tab to its origin window');
  addAction(runtime, tabReturn, 'tab return', (positional, _local, client, root) =>
    runtime.command('tabReturn')(client, {
      sessionId: requiredSession(root, 'tab return'),
      tabId: requiredTabId(positional, root, 'tab return'),
    }),
  );

  // ── Browser / device / window commands ────────────────────────────────────
  const browsers = program.command('browsers').description('list connected browsers');
  browsers.option('--wait-for-browser-ms <n>', 'wait for a browser', (value: string) =>
    parseInteger(value, '--wait-for-browser-ms'),
  );
  addAction(runtime, browsers, 'browsers', (_positional, local, client) =>
    runtime.command('browserList')(client, {
      waitForBrowserMs: typeof local.waitForBrowserMs === 'number' ? local.waitForBrowserMs : undefined,
    }),
  );

  const status = program.command('status').description('show daemon and browser status');
  status.option('--wait-for-browser-ms <n>', 'wait for a browser', (value: string) =>
    parseInteger(value, '--wait-for-browser-ms'),
  );
  addAction(runtime, status, 'status', (_positional, local, client) =>
    runtime.command('systemStatus')(client, {
      waitForBrowserMs: typeof local.waitForBrowserMs === 'number' ? local.waitForBrowserMs : undefined,
    }),
  );

  const capabilities = program
    .command('capabilities')
    .description('show supported commands without connecting to a browser');
  addOfflineAction(runtime, capabilities, 'capabilities', capabilitiesResult);

  const doctor = program
    .command('doctor')
    .description('diagnose the CLI, local daemon, and browser extension');
  addOfflineAction(runtime, doctor, 'doctor', doctorResult);

  const emulate = program.command('emulate').description('override device and viewport properties');
  emulate
    .option('--device <preset>')
    .option('--width <n>', 'viewport width', (value: string) => parseInteger(value, '--width'))
    .option('--height <n>', 'viewport height', (value: string) => parseInteger(value, '--height'))
    .option('--dpr <n>', 'device pixel ratio', (value: string) => parseFiniteNumber(value, '--dpr'))
    .option('--mobile')
    .option('--no-mobile')
    .option('--ua <user-agent>')
    .option('--accept-language <language>')
    .option('--touch')
    .option('--no-touch')
    .option('--max-touch-points <n>', 'maximum touch points', (value: string) => parseInteger(value, '--max-touch-points'))
    .option('--off', 'clear all emulation overrides');
  addAction(runtime, emulate, 'emulate', (_positional, local, client, root, command) => {
    const mobileSource = command.getOptionValueSource('mobile');
    const touchSource = command.getOptionValueSource('touch');
    return runtime.command('emulate')(client, {
      sessionId: requiredSession(root, 'emulate'),
      tabId: root.tabId,
      device: typeof local.device === 'string' ? local.device : undefined,
      width: typeof local.width === 'number' ? local.width : undefined,
      height: typeof local.height === 'number' ? local.height : undefined,
      dpr: typeof local.dpr === 'number' ? local.dpr : undefined,
      mobile: mobileSource === 'cli' && local.mobile === true,
      noMobile: mobileSource === 'cli' && local.mobile === false,
      ua: typeof local.ua === 'string' ? local.ua : undefined,
      acceptLanguage: typeof local.acceptLanguage === 'string' ? local.acceptLanguage : undefined,
      touch: touchSource === 'cli' && local.touch === true,
      noTouch: touchSource === 'cli' && local.touch === false,
      maxTouchPoints: typeof local.maxTouchPoints === 'number' ? local.maxTouchPoints : undefined,
      off: local.off === true,
    });
  });

  const windowCommand = program.command('window').description('manage the agent window');
  const windowResize = windowCommand.command('resize').description('resize the agent window');
  windowResize
    .requiredOption('--width <n>', 'window width', (value: string) => parseInteger(value, '--width'))
    .requiredOption('--height <n>', 'window height', (value: string) => parseInteger(value, '--height'));
  addAction(runtime, windowResize, 'window resize', (_positional, local, client, root) =>
    runtime.command('windowResize')(client, {
      sessionId: requiredSession(root, 'window resize'),
      width: local.width as number,
      height: local.height as number,
    }),
  );

  return { cli: program, runtime };
}

function outputFormatFromArgv(
  argv: readonly string[],
  stdout: BskCliOutput,
): 'text' | 'json' {
  if (process.env[BSK_AGENT_MODE_ENV] === '1') return 'json';
  let explicitFormat: string | undefined;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--') break;
    if (!token.startsWith('-')) break;
    if (token === '--json') {
      json = true;
      continue;
    }
    if (token === '--format') {
      explicitFormat = argv[index + 1];
      index += 1;
      continue;
    }
    if (token.startsWith('--format=')) {
      explicitFormat = token.slice('--format='.length);
      continue;
    }
    const arity = ROOT_OPTION_ARITY[token];
    if (arity === 1) index += 1;
  }
  if (json) return 'json';
  let requested: BskOutputFormat;
  try {
    requested = parseOutputFormat(explicitFormat ?? process.env[BSK_OUTPUT_FORMAT_ENV] ?? 'auto');
  } catch {
    return streamIsTTY(stdout) ? 'text' : 'json';
  }
  return requested === 'auto' ? (streamIsTTY(stdout) ? 'text' : 'json') : requested;
}

/** Run the standalone CLI and return the process exit code. */
export async function runBskCli(
  argv: readonly string[] = process.argv,
  options: BskCliBuildOptions = {},
): Promise<number> {
  const { cli, runtime } = createBskCli(options);
  const rawArgs = argv.slice(2);
  const args = hoistRootOptions(rawArgs) as string[];
  const stdout = options.stdout ?? DEFAULT_STDOUT;
  try {
    const first = firstPositionalArg(args);
    const nativeCommands = new Set(cli.commands.map((command) => command.name()));
    if (first === 'adapter' || (first !== undefined && !nativeCommands.has(first))) {
      const adapterExitCode = await runBskAdapterCli(rawArgs, {
        stderr: options.stderr ?? process.stderr,
      });
      if (adapterExitCode !== null) return adapterExitCode;
    }
    await cli.parseAsync(args, { from: 'user' });
    return runtime.exitCode();
  } catch (error) {
    if (isCommanderControlFlow(error)) return 0;
    const stderr = options.stderr ?? process.stderr;
    if (outputFormatFromArgv(args, stdout) === 'json') {
      stderr.write(`${JSON.stringify({ error: failureEnvelope(error) }, null, 2)}\n`);
    } else {
      stderr.write(formatFailure(error));
    }
    return exitCodeFor(error);
  } finally {
    // Always release the relay socket, including after SIGINT cancellation.
    await runtime.close();
  }
}

function firstPositionalArg(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === '--') return args[index + 1];
    if (token.startsWith('-')) {
      const arity = ROOT_OPTION_ARITY[token];
      if (arity === 1) index += 1;
      continue;
    }
    return token;
  }
  return undefined;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fileURLToPath(import.meta.url) === fileURLToPath(pathToFileURL(entry));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  void runBskCli().then((code) => {
    process.exitCode = code;
  });
}
