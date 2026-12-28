/**
 * Host-only Feishu group bot bridge for DeepSeek Harness.
 *
 * One `lark-cli event consume` long connection feeds this plugin; every
 * accepted @-message is routed to the DSH session bound to its chat (or
 * chat+thread), driven through `ctx.sessionController`, and answered back on
 * the triggering message.
 *
 * The design keeps ingress latency and agent throughput independent:
 *
 * - the event loop only parses, filters, de-duplicates, and enqueues — it never
 *   awaits an agent turn, so a slow answer cannot stall message intake;
 * - a placeholder reply goes out immediately (and is later edited into the real
 *   answer) so the group sees feedback in about one CLI round trip, while the
 *   turn itself may take minutes;
 * - `KeyedQueue` bounds concurrency and per-chat backlog, so a burst degrades
 *   into an explicit "queue is full" reply instead of exhausting the host.
 *
 * Everything here is dependency-free: DSH services are injected by Cordis and
 * the only imports are Node builtins plus this package's `src/` modules.
 */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { PreToolDecision } from '@deepseek-ai/dsh-tools'
import type { ExecLike } from './src/approval.js'
import type { Config } from './src/config.js'
import type { FeishuEvent } from './src/event.js'
import type { HostContext, Job, SessionEventLike, SessionLike, SubagentActivationLike, SubagentsLike, SubprocessHandle, WorkspaceLike } from './src/types.js'
import { parseApprovalReply } from './src/approval.js'
import { describeToolCall, isMutatingTool } from './src/action.js'
import { DEFAULT_DENY_PATTERNS, compileDenyPatterns, isDangerousCommand } from './src/approval.js'
import { decideReply } from './src/format/decide.js'
import { hasTable } from './src/format/table.js'
import { chooseTransport } from './src/format/decide.js'
import { approvalCard, approvalResultCard, readCardAction } from './src/format/card.js'
import { ACK_FALLBACK, ACK_POOL, pickAckReaction } from './src/format/reaction.js'
import { BindingRegistry, BotBindings } from './src/binding-registry.js'
import { configProblem, normalizeConfig } from './src/config.js'
import { SeenStore } from './src/dedup.js'
import { acceptEvent, bindingKey, cleanMessageText, readFeishuEvent, routeThreadKey } from './src/event.js'
import { LarkCli } from './src/lark.js'
import { Metrics } from './src/metrics.js'
import { ChatDirectory } from './src/chat-directory.js'
import { artifactsProjection } from './src/artifacts-projection.js'
import { taskProjection } from './src/task-projection.js'
import { isStopCommand, privateSessionTitle, sessionTitle, splitReply, topicSessionTitle, truncate } from './src/text.js'
import { KeyedQueue } from './src/work.js'

/** Feishu event key consumed by the bot. */
export const EVENT_KEY = 'im.message.receive_v1'
/** Card button clicks consumed for approvals. */
export const CARD_EVENT_KEY = 'card.action.trigger'
/** Ready marker lark-cli writes to stderr once the subscription is live. */
const READY_MARKER = '[event] ready'
/** Shown while the agent works; replaced by the real answer when it lands. */
const PLACEHOLDER_TEXT = '🤔 收到，正在处理…'
const MAX_BACKOFF_MS = 15_000
const BACKOFF_JITTER = 0.2

export { DEFAULT_DENY_PATTERNS, approvalDecision, compileDenyPatterns, isDangerousCommand, parseApprovalReply, summarizeCommand } from './src/approval.js'
export { BindingRegistry } from './src/binding-registry.js'
export { ChatDirectory } from './src/chat-directory.js'
export { MUTATING_TOOLS, READ_ONLY_TOOLS, describeToolCall, isMutatingTool } from './src/action.js'
export { chooseTransport, decideReply, hasMarkdownTable, markdownMarkers } from './src/format/decide.js'
export { lintLayout } from './src/format/lint.js'
export { hasTable } from './src/format/table.js'
export { flattenTables, normalizeMentions, sanitizeForPost } from './src/format/sanitize.js'
export { resolvePlainMentions } from './src/format/mentions.js'
export { ACK_FALLBACK, ACK_POOL, pickAckReaction } from './src/format/reaction.js'
export { idempotencyKey, messageText } from './src/lark.js'
export { approvalCard, approvalResultCard, readCardAction } from './src/format/card.js'
export type { ReplyKind, ReplyPlan, ReplyReason } from './src/format/decide.js'
export { DEFAULTS, configProblem, normalizeConfig } from './src/config.js'
export { SeenStore } from './src/dedup.js'
export { acceptEvent, bindingKey, cleanMessageText, readFeishuEvent, routeThreadKey } from './src/event.js'
export { LarkCli, parseMessageId } from './src/lark.js'
export { Metrics, percentile } from './src/metrics.js'
export { isStopCommand, privateSessionTitle, sessionTitle, splitReply, topicSessionTitle, truncate } from './src/text.js'
export { KeyedQueue, Semaphore } from './src/work.js'
export { taskProjection } from './src/task-projection.js'
export { artifactsProjection } from './src/artifacts-projection.js'

/** First non-empty string of the candidates. */
function firstNonEmpty(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

/** Internal outcome, including our own "nobody answered" state. */
type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable' | 'expired'

/** What DSH accepts from `approval/request`; anything else throws inside its pipeline. */
type DshApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** An internal outcome crossing back into DSH; expiry fails closed as unavailable. */
function toDshOutcome(outcome: ApprovalOutcome): DshApprovalOutcome {
  return outcome === 'expired' ? 'unavailable' : outcome
}

/** Mutable holder for the optional subagent seam, filled after inject resolves. */
export interface SubagentSeam {
  current?: SubagentsLike
}

export interface BotServices {
  registry?: BindingRegistry
  seen?: SeenStore
  chats?: ChatDirectory
  botNames?: ReadonlyMap<string, string>
  isPrimary?: boolean
  onStatusChange?: () => void
  subagents?: SubagentSeam
}

interface PendingTurn {
  chatId: string
  turn?: number
  parts: string[]
  resolve(value: string): void
  reject(error: unknown): void
  timer?: NodeJS.Timeout
}

interface ApprovalRequest {
  agent?: { session?: { id?: string } }
  reason?: string
  displayReason?: unknown
  signal?: AbortSignal
}

interface ApprovalEntry {
  /** Identity of this approval; a click must match it to settle. */
  approvalId: string
  /** A request approval gates a whole message; a tool approval gates one call. */
  kind: 'tool' | 'request'
  chatId: string
  sessionId: string
  messageId?: string
  threadId: string
  resolve(outcome: ApprovalOutcome): void
  timer?: NodeJS.Timeout
  signal?: AbortSignal
  onAbort?: () => void
}

/** One Feishu bridge instance owned by the plugin fiber. */
export class FeishuBot {
  readonly ctx: HostContext
  readonly config: Config
  private readonly routing: 'chat' | 'topic' | 'thread'
  readonly registry: BotBindings
  readonly seen: SeenStore
  readonly metrics: Metrics
  private readonly cli: LarkCli
  readonly queue: KeyedQueue<Job>
  readonly pending: Map<string, PendingTurn>
  private consumer: SubprocessHandle | undefined
  private cardConsumer: SubprocessHandle | undefined
  private readyTimer: NodeJS.Timeout | undefined
  private statsTimer: NodeJS.Timeout | undefined
  private restartTimer: NodeJS.Timeout | undefined
  private restartDelay: number
  private ready: boolean
  private stopping: boolean
  private lastStatsSignature: string
  /** Dangerous-command patterns, compiled once at mount. */
  /** Sessions this plugin owns: only these get command approval. */
  private readonly botSessions: Set<string>
  /** sessionId -> chatId, so an approval can be asked in the right chat. */
  private readonly sessionChats: Map<string, Set<string>>
  /** Latest trigger context per session, so approvals can stay in its topic. */
  private readonly sessionContexts: Map<string, { chatId: string; threadId: string; messageId: string; senderId: string; chatType: string }>
  /** chatId -> pending approval entry (at most one per chat). */
  readonly approvals: Map<string, ApprovalEntry>
  /** Filled by the startup probe: only newer lark-cli builds can edit a sent message. */
  private canEdit: boolean
  private reactionFailures: number
  private reactionOff: boolean
  private lastEventAt: number
  private readonly sessionLookup: Map<string, { at: number; sessionId?: string }>
  private readonly digestCache: Map<string, { at: number; summary: string; large: boolean }>
  /** Optional seam holder; public so hosts and tests can inject a backend. */
  readonly subagents: SubagentSeam
  /**
   * The newest message each Session sent into a chat.
   *
   * The composer's undo recalls the actual group message, so the bridge has to
   * remember what it just posted — the model-side tool call never returns an id
   * to the UI that triggered it.
   */
  private readonly lastSends: Map<string, { chatId: string; threadId: string; messageId?: string; at: number }>
  /** Recently sent manual messages, so a double click sends one message. */
  private readonly manualSends: Map<string, { at: number; messageId?: string }>
  /** Per-chat chain: a second approval waits instead of failing closed. */
  private readonly approvalQueue: Map<string, Promise<void>>
  /** `${chatId}::${senderId}` -> trust expiry after one approval. */
  private readonly requestTrust: Map<string, number>
  /**
   * Who has addressed this bot recently, keyed by chat.
   *
   * Feishu `open_id` is scoped to the app, so the same person has a different id
   * under each bot; this is the only reliable way to fill `approveUsers` per bot.
   */
  private readonly recentSenders: Map<string, { senderId: string; senderName: string; at: number }>
  /** Compiled destructive-command patterns used by action approval. */
  private readonly dangerPatterns: RegExp[]
  /** Which identity can list group members: bot, the signed-in user, or none. */
  private memberListing: 'bot' | 'user' | 'none' | undefined
  /** open_id -> display name, so the prompt can name the asker. */
  private readonly senderNames: Map<string, string>
  private readonly privateTitles: Map<string, string>
  private readonly manualPrivateTitles: Set<string>
  private readonly botNames: ReadonlyMap<string, string>
  private readonly isPrimary: boolean
  private readonly onStatusChange?: () => void
  /** Runtime chat admission; profile allowChats stays in config. */
  private readonly chats: ChatDirectory

  constructor(ctx: HostContext, config: Config, services: BotServices = {}) {
    this.ctx = ctx
    this.config = config
    this.routing = config.routing
    const botId = config.botId ?? config.botOpenId ?? config.botName ?? 'default'
    this.subagents = services.subagents ?? { current: undefined }
    this.registry = new BotBindings(services.registry ?? new BindingRegistry(config.stateDir, botId), botId)
    this.seen = services.seen ?? new SeenStore(join(config.stateDir, 'seen.jsonl'), { logger: ctx.logger })
    this.metrics = new Metrics()
    this.cli = new LarkCli(ctx, {
      name: config.larkCli,
      ...(config.larkProfile === undefined ? {} : { profile: config.larkProfile }),
      cwd: config.cwd,
      timeoutMs: config.cliTimeoutMs,
      chatListTtlMs: config.chatListTtlMs,
      dryRun: config.dryRun,
      logger: ctx.logger,
    })
    this.queue = new KeyedQueue<Job>({
      maxConcurrent: config.maxConcurrent,
      maxQueue: config.maxQueue,
      run: (key, job) => this.runJob(key, job),
      onError: (key, error) => this.ctx.logger.error(`feishu-bot: job for ${key} crashed: ${String(error)}`),
    })
    this.pending = new Map()
    this.consumer = undefined
    this.cardConsumer = undefined
    this.readyTimer = undefined
    this.statsTimer = undefined
    this.restartTimer = undefined
    this.restartDelay = 1000
    this.ready = false
    this.stopping = false
    this.lastStatsSignature = ''
    this.botSessions = new Set()
    this.sessionChats = new Map()
    this.sessionContexts = new Map()
    this.approvals = new Map()
    this.canEdit = false
    this.reactionFailures = 0
    this.reactionOff = false
    this.lastEventAt = 0
    this.sessionLookup = new Map()
    this.digestCache = new Map()
    this.requestTrust = new Map()
    this.approvalQueue = new Map()
    this.manualSends = new Map()
    this.lastSends = new Map()
    this.recentSenders = new Map()
    this.senderNames = new Map()
    this.dangerPatterns = compileDenyPatterns(DEFAULT_DENY_PATTERNS)
    this.privateTitles = new Map()
    this.manualPrivateTitles = new Set()
    this.botNames = services.botNames ?? new Map([[botId, config.botName]])
    this.isPrimary = services.isPrimary ?? true
    this.onStatusChange = services.onStatusChange
    this.chats = services.chats ?? new ChatDirectory(config.stateDir)
  }

  async start(): Promise<void> {
    await Promise.all([this.registry.ready, this.chats.ready, this.seen.load()])
    if (this.stopping) return
    const problem = configProblem(this.config)
    if (problem !== undefined) {
      this.ctx.logger.warn(`feishu-bot: ${problem}; consumer not started`)
      return
    }
    void this.cli.listChats().catch(error => this.ctx.logger.debug(`feishu-bot: chat prefetch failed: ${String(error)}`))
    this.canEdit = await this.cli.supportsEdit()
    if (this.config.progress && !this.canEdit) {
      this.ctx.logger.warn('feishu-bot: lark-cli cannot edit messages (+messages-edit, needs >= 1.0.100); placeholder replies are disabled')
    }
    for (const [key, record] of this.registry.entries()) {
      if (record.sessionId === undefined) continue
      this.trackSession(record.sessionId, key.split('::')[0])
    }
    this.installApprovalGate()
    this.installOutboundGate()
    this.ctx.on('session/event', (session, event) => {
      this.onSessionEvent(session, event)
    })
    this.statsTimer = setInterval(() => this.logStats(), this.config.statsIntervalMs)
    this.statsTimer.unref?.()
    this.startConsumer()
    if (this.config.approvalCards) this.startCardConsumer()
    void this.probeCapabilities()
  }

  async dispose(): Promise<void> {
    this.stopping = true
    if (this.restartTimer !== undefined) clearTimeout(this.restartTimer)
    if (this.readyTimer !== undefined) clearTimeout(this.readyTimer)
    if (this.statsTimer !== undefined) clearInterval(this.statsTimer)
    this.restartTimer = undefined
    this.readyTimer = undefined
    this.statsTimer = undefined
    // A reload drops the approval listener; without cancelling, the turn keeps
    // running as a zombie and every later tool call fails closed for no reason.
    for (const sessionId of this.pending.keys()) {
      try {
        this.ctx.sessionController.cancel({ sessionId })
      } catch {
        // Cancellation is best-effort; rejecting the waiter still unblocks the job.
      }
    }
    for (const pending of this.pending.values()) pending.reject(new Error('feishu-bot disposed'))
    this.pending.clear()
    // A pending approval would otherwise vanish without a word when the plugin
    // reloads; say so, best effort and time-boxed, before tearing down the CLI.
    const pendingApprovals = [...this.approvals.keys()]
    if (pendingApprovals.length > 0) {
      await Promise.race([
        Promise.allSettled(pendingApprovals.map(chatId =>
          this.cli.send(chatId, '插件正在重启，挂起的审批已作废。', `reload-${Date.now()}`))),
        new Promise(resolve => setTimeout(resolve, 800)),
      ]).catch(() => {})
    }
    for (const chatId of pendingApprovals) this.settleApproval(chatId, 'cancelled')
    this.queue.close()
    this.consumer?.terminate()
    this.consumer = undefined
    this.cardConsumer?.terminate()
    this.cardConsumer = undefined
    this.logStats()
    await this.seen.dispose()
  }

  /**
   * Consume approval button clicks.
   *
   * A second long connection listens for `card.action.trigger`; it shares the
   * approval state with the text path, so either input settles the same entry.
   * Failure to start is not fatal: the text prompt still works.
   */
  async startCardConsumer(): Promise<void> {
    if (this.stopping || this.cardConsumer !== undefined) return
    let executable
    try {
      executable = await this.cli.resolve()
    } catch (error) {
      this.ctx.logger.warn(`feishu-bot: cannot resolve ${this.config.larkCli} for card actions: ${String(error)}`)
      return
    }
    let handle
    try {
      handle = this.ctx.subprocess.spawn({
        argv: [executable, ...(this.config.larkProfile === undefined ? [] : ['--profile', this.config.larkProfile]), 'event', 'consume', CARD_EVENT_KEY, '--as', 'bot'],
        cwd: this.config.cwd,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
        graceMs: 5000,
      })
    } catch (error) {
      this.ctx.logger.warn(`feishu-bot: cannot start card action consumer: ${String(error)}`)
      return
    }
    if (this.stopping) {
      handle.terminate()
      return
    }
    this.cardConsumer = handle
    createInterface({ input: handle.stdout }).on('line', line => {
      this.onCardActionLine(line)
    })
    createInterface({ input: handle.stderr }).on('line', line => {
      if (line.includes(READY_MARKER)) this.ctx.logger.info('feishu-bot: card action consumer ready')
    })
    handle.done.then(outcome => {
      this.cardConsumer = undefined
      if (this.stopping) return
      this.ctx.logger.warn(`feishu-bot: card action consumer exited code=${outcome.exitCode}`)
      setTimeout(() => { void this.startCardConsumer() }, 5000).unref?.()
    }).catch(() => {
      this.cardConsumer = undefined
    })
  }

  /** Handle one `card.action.trigger` NDJSON line. */
  onCardActionLine(line: string): void {
    const trimmed = line.trim()
    if (trimmed === '' || !trimmed.startsWith('{')) return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return
    }
    const action = readCardAction(parsed)
    if (action === undefined) return
    if (this.config.approveUsers.length > 0 && !this.config.approveUsers.includes(action.operatorId)) {
      this.metrics.inc('approvalIgnored')
      this.ctx.logger.warn(`feishu-bot: ${action.operatorId || 'unknown'} may not approve via card in ${action.chatId}`)
      return
    }
    // A stale card must never settle a later approval: the click has to name
    // the exact approval it was created for.
    const entry = this.approvals.get(action.chatId)
    if (entry === undefined || action.approvalId === undefined || action.approvalId !== entry.approvalId) {
      this.metrics.inc('approvalStale')
      this.ctx.logger.warn(`feishu-bot: ignoring a stale approval click in ${action.chatId}`)
      return
    }
    this.metrics.inc(action.decision === 'allow' ? 'approvalAllowed' : 'approvalRejected')
    const outcome = action.decision === 'allow' ? 'allowed-once' : 'rejected'
    // A request approval is followed by the answer itself; a note would be a
    // second message for one interaction.
    const note = entry.kind === 'tool'
      ? (action.decision === 'allow' ? '✅ 已批准，继续执行。' : '已拒绝，该命令没有执行。')
      : undefined
    this.settleApproval(action.chatId, outcome, note)
    if (action.token !== undefined) {
      const cardNote = note ?? (outcome === 'allowed-once' ? '✅ 已批准，继续执行。' : '已拒绝，该命令没有执行。')
      void this.cli.updateCard(action.token, approvalResultCard(outcome, cardNote)).catch(error => {
        this.ctx.logger.debug(`feishu-bot: cannot update approval card: ${String(error)}`)
      })
    }
  }

  async startConsumer(): Promise<void> {
    if (this.stopping) return
    let executable
    try {
      executable = await this.cli.resolve()
    } catch (error) {
      this.ctx.logger.error(`feishu-bot: cannot resolve ${this.config.larkCli}: ${String(error)}`)
      this.scheduleRestart()
      return
    }
    let handle
    try {
      handle = this.ctx.subprocess.spawn({
        argv: [executable, ...(this.config.larkProfile === undefined ? [] : ['--profile', this.config.larkProfile]), 'event', 'consume', EVENT_KEY, '--as', 'bot'],
        cwd: this.config.cwd,
        stdio: {
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
        },
        graceMs: 5000,
      })
    } catch (error) {
      this.ctx.logger.error(`feishu-bot: spawn failed: ${String(error)}`)
      this.scheduleRestart()
      return
    }
    if (this.stopping) {
      handle.terminate()
      return
    }
    this.consumer = handle
    this.ready = false
    this.onStatusChange?.()
    this.armReadyWatchdog(handle)
    createInterface({ input: handle.stdout }).on('line', line => {
      this.onEventLine(line)
    })
    createInterface({ input: handle.stderr }).on('line', line => {
      if (line.includes(READY_MARKER)) {
        this.ready = true
        this.onStatusChange?.()
        this.restartDelay = 1000
        if (this.readyTimer !== undefined) clearTimeout(this.readyTimer)
        this.readyTimer = undefined
        this.ctx.logger.info('feishu-bot: event consumer ready')
        return
      }
      this.ctx.logger.debug(`feishu-bot consumer: ${line}`)
    })
    handle.done.then(outcome => {
      this.ctx.logger.warn(`feishu-bot: consumer exited code=${outcome.exitCode} signal=${outcome.signal}`)
      this.onConsumerGone()
    }).catch(error => {
      this.ctx.logger.error(`feishu-bot: consumer failed: ${String(error)}`)
      this.onConsumerGone()
    })
  }

  /** A connection that never reports ready is worse than none: recycle it. */
  armReadyWatchdog(handle: SubprocessHandle): void {
    if (this.readyTimer !== undefined) clearTimeout(this.readyTimer)
    this.readyTimer = setTimeout(() => {
      this.readyTimer = undefined
      if (this.ready || this.consumer !== handle) return
      this.metrics.inc('consumerUnready')
      this.ctx.logger.warn(`feishu-bot: consumer not ready within ${this.config.readyTimeoutMs}ms; restarting`)
      try {
        handle.terminate()
      } catch (error) {
        this.ctx.logger.debug(`feishu-bot: terminate failed: ${String(error)}`)
      }
    }, this.config.readyTimeoutMs)
    this.readyTimer.unref?.()
  }

  onConsumerGone(): void {
    this.ready = false
    this.onStatusChange?.()
    this.consumer = undefined
    if (this.readyTimer !== undefined) clearTimeout(this.readyTimer)
    this.readyTimer = undefined
    this.metrics.inc('consumerExits')
    this.scheduleRestart()
  }

  scheduleRestart(): void {
    if (this.stopping || this.restartTimer !== undefined) return
    const jitter = 1 - BACKOFF_JITTER + Math.random() * BACKOFF_JITTER * 2
    const delay = Math.round(this.restartDelay * jitter)
    this.restartDelay = Math.min(this.restartDelay * 2, MAX_BACKOFF_MS)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined
      void this.startConsumer()
    }, delay)
    this.restartTimer.unref?.()
    this.metrics.inc('consumerRestarts')
  }

  /** Hot path: parse, admit, de-duplicate, enqueue. Never awaits the agent. */
  onEventLine(line: string): void {
    const trimmed = line.trim()
    if (trimmed === '') return
    let raw
    try {
      raw = JSON.parse(trimmed)
    } catch {
      this.ctx.logger.debug('feishu-bot: non-JSON event line')
      return
    }
    const event = readFeishuEvent(raw)
    if (event === undefined) return
    this.lastEventAt = Date.now()
    this.metrics.inc('eventsReceived')
    if (!this.seen.claim(`${this.config.botId}:${event.messageId}`)) {
      this.metrics.inc('deduped')
      return
    }
    // Learn who addresses this bot before any filtering: this is the only way to
    // discover the app-scoped open_id needed for `approveUsers`.
    this.rememberSender(event)
    const text = cleanMessageText(event.content, event.mentions, this.config.botOpenId)
    if (isStopCommand(text) && this.canControl(event.chatId)) {
      this.stopChat(event)
      return
    }
    if (this.handleApprovalReply(event, text)) return
    // A bare 同意/拒绝 with nothing pending is almost never a real question;
    // answer it directly instead of spending a model turn on it.
    if (parseApprovalReply(text) !== undefined) {
      this.metrics.inc('approvalIdle')
      this.fireReply(event, '当前没有待审批的命令。')
      return
    }
    if (!this.isAllowedChat(event.chatId)) {
      if (!this.canEnableChat(event)) {
        this.metrics.inc('ignored')
        this.ctx.logger.debug(`feishu-bot: ignore unknown chat=${event.chatId} sender=${event.senderType}`)
        return
      }
      // The owner's first @ enables the group without editing the profile.
      this.metrics.inc('chatEnabled')
      this.ctx.logger.info(`feishu-bot: owner enabled chat ${event.chatId}`)
      void this.allowChat(event.chatId, event.chatType === 'p2p' ? 'p2p' : 'group').catch(error => {
        this.ctx.logger.warn(`feishu-bot: cannot persist enabled chat ${event.chatId}: ${String(error)}`)
      })
    }
    if (this.config.mentionPolicy === 'first' && !this.isFirstMentioned(event)) {
      this.metrics.inc('ignoredMultiBot')
      this.ctx.logger.debug(`feishu-bot: another bot is mentioned first in ${event.chatId}`)
      return
    }
    if (!acceptEvent(event, this.config, this.routing, true)) {
      this.metrics.inc('ignored')
      this.ctx.logger.debug(`feishu-bot: ignore chat=${event.chatId} type=${event.messageType}`)
      return
    }
    if (event.chatType === 'p2p') {
      void this.chats.markKind(event.chatId, 'p2p').catch(error => {
        this.ctx.logger.warn(`feishu-bot: cannot remember p2p chat ${event.chatId}: ${String(error)}`)
      })
    }
    if (text === '') {
      this.metrics.inc('emptyQuestion')
      this.fireReply(event, '请描述你的问题。')
      return
    }
    if (this.needsRequestApproval(event)) {
      // The request is the unit of approval: whoever else addresses the bot must
      // have the owner's consent before the agent does anything at all.
      void this.gateRequest(event, text)
      return
    }
    const key = bindingKey(event.chatId, routeThreadKey(event, this.routing), this.routing)
    if (!this.queue.push(key, { event, text, enqueuedAt: Date.now() })) {
      this.metrics.inc('queueRejected')
      this.fireReply(event, '当前排队较多，请稍后再试。')
      return
    }
    this.metrics.inc('jobsQueued')
    this.acknowledge(event)
  }

  /** Keep the latest sender per chat so approvers can be configured per bot. */
  private rememberSender(event: FeishuEvent): void {
    if (event.senderType !== 'user' || event.senderId === '') return
    const previous = this.recentSenders.get(event.chatId)
    this.recentSenders.set(event.chatId, {
      senderId: event.senderId,
      senderName: previous?.senderName ?? '',
      at: Date.now(),
    })
    if (this.recentSenders.size > 50) {
      const oldest = [...this.recentSenders.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (oldest !== undefined) this.recentSenders.delete(oldest[0])
    }
  }

  /**
   * Report a missing member scope at startup, before it breaks approval.
   *
   * Approval needs the approver's id, which is app-scoped; if the app cannot read
   * members, the only symptom would otherwise be "the bot ignored me".
   */
  async probeCapabilities(): Promise<void> {
    // Member listing only exists for groups: a p2p chat has no member list, and
    // probing one would report the bot as broken when it is not.
    const group = this.registry.entries()
      .map(([, record]) => record.chatId)
      .find(id => this.chats.kind(id) !== 'p2p')
    if (group === undefined) return
    const probe = await this.cli.probeMemberScope(group)
    this.memberListing = probe.ok ? (probe.identity ?? 'none') : 'none'
    if (probe.ok) {
      this.ctx.logger.info(`feishu-bot: member listing available as ${String(probe.identity)} for "${this.config.botName}"`)
      return
    }
    const scopes = this.cli.scopeReport().map(entry => entry.scope)
    this.ctx.logger.warn(
      `feishu-bot: bot "${this.config.botName}" cannot read group members with either identity`
      + `${scopes.length === 0 ? '' : ` (missing: ${scopes.join(', ')})`}`
      + '; owner verification falls back to approveUsers. '
      + `If this bot needs it, run: lark-cli --profile ${this.config.larkProfile ?? '<profile>'} auth login`,
    )
  }

  /**
   * How the prompt names the asker: a real name when known, otherwise the id.
   *
   * The name is read once per person and cached; a failed lookup must never block
   * or fail the question.
   */
  async senderLabel(event: FeishuEvent): Promise<string> {
    const cached = this.senderNames.get(event.senderId)
    if (cached !== undefined) return cached
    const name = await this.cli.senderName(event.messageId).catch(() => undefined)
    if (name === undefined || name === '') return event.senderId
    this.senderNames.set(event.senderId, name)
    const recent = this.recentSenders.get(event.chatId)
    if (recent !== undefined && recent.senderId === event.senderId) recent.senderName = name
    return `${name}(${event.senderId})`
  }

  /** What this bot can actually do, rather than which scope is missing. */
  capabilities(): { memberListing: 'bot' | 'user' | 'none' | 'unknown' } {
    return { memberListing: this.memberListing ?? 'unknown' }
  }

  /** Scopes that matter for a missing capability; empty when everything works. */
  blockingScopes(): string[] {
    if (this.memberListing === undefined || this.memberListing !== 'none') return []
    return this.cli.scopeReport().map(entry => entry.scope)
  }

  /** Recent senders per chat, for filling `approveUsers` with the right ids. */
  senderReport(): Array<{ chatId: string; senderId: string; at: number; approver: boolean }> {
    return [...this.recentSenders.entries()]
      .sort((a, b) => b[1].at - a[1].at)
      .map(([chatId, value]) => ({
        chatId,
        senderId: value.senderId,
        at: value.at,
        approver: this.config.approveUsers.includes(value.senderId),
      }))
  }

  /**
   * Whether this bot is the first of ours mentioned in the message.
   *
   * Used by `mentionPolicy: first` so two bots in one group do not both answer.
   * A message that mentions none of ours falls back to true and is filtered by
   * the normal accept path.
   */
  isFirstMentioned(event: FeishuEvent): boolean {
    const mine = new Set<string>([this.config.botId])
    if (this.config.botOpenId !== undefined) mine.add(this.config.botOpenId)
    if (this.config.botName !== '') mine.add(this.config.botName)
    const ours = event.mentions
      .map((mention, index) => ({ index, id: mention.id ?? '' }))
      .filter(entry => mine.has(entry.id))
    if (ours.length <= 1) return true
    // Another one of our bots is mentioned earlier in the same message.
    return ours[0]?.index === ours.map(entry => entry.index)[0]
  }

  /** Whether this request must be approved before the bot acts on it. */
  needsRequestApproval(event: FeishuEvent): boolean {
    if (this.config.approvalMode === 'action') return false
    const policy = this.config.requestApproval
    if (policy === 'off') return false
    if (this.config.approveUsers.length === 0) return false
    if (event.senderType !== 'user') return false
    if (policy === 'non-owner' && this.config.approveUsers.includes(event.senderId)) return false
    // One approval covers a working session, not a single message.
    return !this.isTrusted(event.chatId, event.senderId)
  }

  /** Number of live trust grants, for the stats endpoint. */
  trustedCount(): number {
    this.pruneTrust()
    return this.requestTrust.size
  }

  /** Whether this person may drive the bot in this chat without asking again. */
  isTrusted(chatId: string, senderId: string): boolean {
    const key = `${chatId}::${senderId}`
    const until = this.requestTrust.get(key)
    if (until === undefined) return false
    if (Date.now() >= until) {
      this.requestTrust.delete(key)
      return false
    }
    return true
  }

  /** Remember one approval for `requestTrustMs`; a no-op when it is disabled. */
  grantTrust(chatId: string, senderId: string): void {
    if (this.config.requestTrustMs <= 0 || senderId === '') return
    this.pruneTrust()
    this.requestTrust.set(`${chatId}::${senderId}`, Date.now() + this.config.requestTrustMs)
    this.metrics.inc('trustGranted')
  }

  /** Drop expired entries so a busy bot does not accumulate them. */
  private pruneTrust(): void {
    const now = Date.now()
    for (const [key, until] of this.requestTrust) {
      if (now >= until) this.requestTrust.delete(key)
    }
  }

  /**
   * Ask the owner to approve one incoming request, then run it.
   *
   * Unlike the tool-level gate this does not look at which command the agent
   * might pick: the group asked for something, so the owner decides whether the
   * bot answers at all.
   */
  async gateRequest(event: FeishuEvent, text: string): Promise<void> {
    const key = bindingKey(event.chatId, routeThreadKey(event, this.routing), this.routing)
    if (this.approvals.has(event.chatId)) {
      this.metrics.inc('approvalBusy')
      this.fireReply(event, '当前有一条审批还没处理，处理完再发。')
      return
    }
    this.metrics.inc('requestGated')
    this.acknowledge(event)
    const allowed = await this.askFeishuApproval({
      chatId: event.chatId,
      sessionId: '',
      kind: 'request',
      replyTo: {
        messageId: event.messageId,
        threadId: typeof event.threadId === 'string' ? event.threadId : '',
      },
      request: {
        reason: `${event.chatType === 'p2p' ? '私聊' : '群成员'} <at user_id="${event.senderId}"></at> 请求：${truncate(text, 200)}`,
        displayReason: `${event.chatType === 'p2p' ? '私聊' : '群成员'}请求：${truncate(text, 200)}`,
      },
    })
    if (allowed !== 'allowed-once') {
      this.metrics.inc('requestDenied')
      this.ctx.logger.info(`feishu-bot: request ${allowed} chat=${event.chatId} sender=${event.senderId}`)
      // A timeout already sent its own notice; repeating it here would send two
      // messages for one expiry.
      if (allowed !== 'expired') {
        this.fireReply(
          event,
          allowed === 'rejected'
            ? '该请求已被拒绝。'
            : allowed === 'cancelled'
              ? '该请求已取消。'
              : '审批请求没能发出（请看日志），本次请求已作废。',
        )
      }
      return
    }
    this.metrics.inc('requestAllowed')
    this.grantTrust(event.chatId, event.senderId)
    if (!this.queue.push(key, { event, text, enqueuedAt: Date.now() })) {
      this.metrics.inc('queueRejected')
      this.fireReply(event, '当前排队较多，请稍后再试。')
      return
    }
    this.metrics.inc('jobsQueued')
  }

  /**
   * Sub-second feedback on the question itself. Skipped when a placeholder
   * reply will show the same thing, and backed off if the bot lacks the
   * reaction scope.
   */
  acknowledge(event: FeishuEvent): void {
    if (this.config.ackReaction === '' || this.reactionOff) return
    // The reaction is the only sub-second signal; a placeholder arrives later and
    // may be edited away, so both are used even when editing is available.
    const emoji = pickAckReaction(this.config.ackReaction, event.messageId)
    if (emoji === '') return
    const startedAt = Date.now()
    this.cli.react(event.messageId, emoji)
      .then(() => {
        this.reactionFailures = 0
        this.metrics.observe('ackMs', Date.now() - startedAt)
      })
      .catch(error => {
        const message = error instanceof Error ? error.message : String(error)
        // A rejected emoji type is a configuration mistake, not a broken scope:
        // retry once with the fallback so a typo cannot silence acknowledgements.
        if (emoji !== ACK_FALLBACK && /reaction type is invalid|231001/.test(message)) {
          this.ctx.logger.warn(`feishu-bot: reaction "${emoji}" rejected; falling back to ${ACK_FALLBACK}`)
          this.cli.react(event.messageId, ACK_FALLBACK).then(() => {
            this.reactionFailures = 0
          }).catch(() => {
            this.reactionFailures += 1
            this.metrics.inc('ackFailed')
          })
          return
        }
        this.reactionFailures += 1
        this.metrics.inc('ackFailed')
        if (this.reactionFailures >= 3 && !this.reactionOff) {
          this.reactionOff = true
          this.ctx.logger.warn(`feishu-bot: reaction acknowledgement disabled after repeated failures: ${message}`)
        } else {
          this.ctx.logger.debug(`feishu-bot: reaction failed: ${message}`)
        }
      })
  }

  shouldPlaceholder(): boolean {
    return this.config.progress && this.canEdit
  }

  /** Best-effort reply from the hot path; never blocks or throws. */
  fireReply(event: FeishuEvent, text: string): void {
    if (this.stopping) return
    this.cli.resolveMentions(event.chatId, text)
      .then(resolved => this.cli.reply(event.messageId, resolved, { inThread: this.inThread(event), keySuffix: 'note' }))
      .catch(error => this.ctx.logger.warn(`feishu-bot: note reply failed: ${String(error)}`))
  }

  inThread(event: FeishuEvent): boolean {
    return (this.routing === 'topic' && typeof event.threadId === 'string' && event.threadId !== '') || (this.config.replyInThread && typeof event.threadKey === 'string' && event.threadKey !== '')
  }

  /** Track one owned session so command approvals can be routed to its chat. */
  trackSession(sessionId: string, chatId: string): void {
    this.botSessions.add(sessionId)
    let chats = this.sessionChats.get(sessionId)
    if (chats === undefined) {
      chats = new Set()
      this.sessionChats.set(sessionId, chats)
    }
    chats.add(chatId)
  }

  untrackSession(sessionId: string, chatId?: string): void {
    const chats = this.sessionChats.get(sessionId)
    if (chats === undefined) {
      this.botSessions.delete(sessionId)
      return
    }
    if (chatId === undefined) {
      chats.clear()
    } else {
      chats.delete(chatId)
    }
    if (chats.size === 0) {
      this.sessionChats.delete(sessionId)
      this.botSessions.delete(sessionId)
    }
  }

  /**
   * Require a human decision before a command tool runs in one of our sessions.
   *
   * Installed only when the approval service is mounted: a gate without an
   * answerer fails every command closed, which looks like a broken bot.
   */
  installApprovalGate(): void {
    // Policy is DSH's permission preset (read-only / workspace-write /
    // danger-full-access / auto). This listener only answers when DSH has no
    // approval channel attached (unattended bot session), and only an
    // authorized group approver may answer it.
    this.ctx.on('approval/request', (request, next) => this.answerApproval(request, next), { prepend: true })
    this.ctx.logger.info(`feishu-bot: approval fallback on; DSH preset "${this.config.permissionPreset || 'deployment default'}"`)
  }

  /** Answer one approval request ourselves when it belongs to a bot session. */
  async answerApproval(request: ApprovalRequest, next: () => Promise<DshApprovalOutcome>): Promise<DshApprovalOutcome> {
    if (this.stopping || request?.signal?.aborted) return Promise.resolve('cancelled')
    const sessionId = request?.agent?.session?.id
    if (typeof sessionId !== 'string' || !this.botSessions.has(sessionId)) return next()
    const pendingChat = this.pending.get(sessionId)?.chatId
    const chatId = pendingChat ?? this.sessionChats.get(sessionId)?.values().next().value
    if (chatId === undefined) return next()
    // A bot session is driven from a chat group, so the group is the natural
    // approval channel: the people who asked are the people who approve. The
    // DSH-side answerer is only consulted when configured or when no group
    // approver exists.
    if (this.config.approvalChannel === 'feishu' && this.config.approveUsers.length > 0) {
      this.metrics.inc('approvalFeishu')
      return toDshOutcome(await this.askFeishuApproval({ chatId, sessionId, request }))
    }
    let dsh: ApprovalOutcome = 'unavailable'
    try {
      dsh = await next()
    } catch {
      dsh = 'unavailable'
    }
    if (request?.signal?.aborted) return 'cancelled'
    if (dsh !== 'unavailable') {
      this.metrics.inc('approvalDsh')
      return dsh
    }
    if (this.config.approveUsers.length === 0) return 'unavailable'
    return toDshOutcome(await this.askFeishuApproval({ chatId, sessionId, request }))
  }

  /**
   * Wait for this chat's approval slot.
   *
   * One chat shows one approval at a time — a group cannot answer two questions
   * in one message — so a concurrent request queues instead of failing closed.
   * Returns undefined when the wait exceeded `approvalQueueWaitMs`.
   */
  async acquireApprovalSlot(chatId: string): Promise<(() => void) | undefined> {
    const previous = this.approvalQueue.get(chatId) ?? Promise.resolve()
    let release = (): void => {}
    const current = new Promise<void>(resolve => { release = resolve })
    const chained = previous.then(() => current)
    this.approvalQueue.set(chatId, chained)
    const waited = await Promise.race([
      previous.then(() => true),
      new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(false), this.config.approvalQueueWaitMs)
        timer.unref?.()
      }),
    ])
    if (waited) {
      return () => {
        release()
        if (this.approvalQueue.get(chatId) === chained) this.approvalQueue.delete(chatId)
      }
    }
    release()
    if (this.approvalQueue.get(chatId) === chained) this.approvalQueue.delete(chatId)
    return undefined
  }

  askFeishuApproval({ chatId, sessionId, request, replyTo, kind = 'tool' }: {
    chatId: string
    sessionId: string
    request: ApprovalRequest
    /** Where the prompt goes; request-level approvals know the topic up front. */
    replyTo?: { messageId?: string; threadId?: string }
    kind?: 'tool' | 'request'
  }): Promise<ApprovalOutcome> {
    if (request.signal?.aborted) return Promise.resolve('cancelled')
    return this.queueApproval({ chatId, sessionId, request, replyTo, kind })
  }

  /** Queue one approval, then run it while holding the chat slot. */
  private async queueApproval({ chatId, sessionId, request, replyTo, kind }: {
    chatId: string
    sessionId: string
    request: ApprovalRequest
    replyTo?: { messageId?: string; threadId?: string }
    kind: 'tool' | 'request'
  }): Promise<ApprovalOutcome> {
    const slot = await this.acquireApprovalSlot(chatId)
    if (slot === undefined) {
      this.metrics.inc('approvalBusy')
      this.ctx.logger.warn(`feishu-bot: another approval is still open in ${chatId}; giving up after the queue wait`)
      return 'unavailable'
    }
    try {
      return await this.runApproval({ chatId, sessionId, request, replyTo, kind })
    } finally {
      slot()
    }
  }

  /** Ask one approval now that the chat's slot is held. */
  private async runApproval({ chatId, sessionId, request, replyTo, kind }: {
    chatId: string
    sessionId: string
    request: ApprovalRequest
    replyTo?: { messageId?: string; threadId?: string }
    kind: 'tool' | 'request'
  }): Promise<ApprovalOutcome> {
    // The wait may outlive the call: re-check before registering listeners on a
    // signal that already fired, where `addEventListener` would never run.
    if (request.signal?.aborted) return 'cancelled'
    const reason = firstNonEmpty(request?.displayReason, request?.reason, '执行命令')
    // A request waits for a human to notice a group message; a tool approval is
    // blocking a live turn, so the two keep different budgets.
    const timeoutMs = kind === 'request' ? this.config.requestApprovalTimeoutMs : this.config.approvalTimeoutMs
    const seconds = Math.round(timeoutMs / 1000)
    // Feishu de-duplicates a send by its idempotency key for about an hour, so
    // the key must identify this approval, not just the chat.
    const approvalId = `ap_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
    const mention = this.config.approveUsers.map(id => `<at user_id="${id}"></at>`).join(' ')
    const prompt = `⚠️ 需要审批\n\n${reason}\n\n${mention === '' ? '' : `${mention} `}请回复「同意」或「拒绝」。\n仅限上述审批人，${seconds} 秒内有效。`
    this.metrics.inc('approvalAsked')
    const context = this.sessionContexts.get(sessionId)
    const messageId = replyTo?.messageId ?? context?.messageId
    const threadId = replyTo?.threadId ?? context?.threadId ?? ''
    this.ctx.logger.info(`feishu-bot: approval requested chat=${chatId} session=${sessionId}`)
    return new Promise<ApprovalOutcome>(resolve => {
      const entry: ApprovalEntry = { approvalId, kind, chatId, sessionId, messageId, threadId, resolve, timer: undefined, signal: request?.signal, onAbort: undefined }
      this.approvals.set(chatId, entry)
      entry.timer = setTimeout(() => {
        this.settleApproval(
          chatId,
          'expired',
          kind === 'request' ? '⏰ 审批超时，该请求已作废。' : '⏰ 审批超时，该命令没有执行。',
        )
      }, timeoutMs)
      entry.timer.unref?.()
      const signal = request?.signal
      if (signal !== undefined && typeof signal.addEventListener === 'function') {
        const onAbort = () => this.settleApproval(chatId, 'cancelled')
        entry.onAbort = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }
      const ask = this.config.approvalCards
        ? this.cli.sendCard(chatId, approvalCard(reason, chatId, approvalId, seconds), approvalId)
        : messageId === undefined
          ? this.cli.send(chatId, prompt, approvalId)
          : this.cli.reply(messageId, prompt, { inThread: threadId !== '', keySuffix: approvalId })
      void ask.catch(error => {
        this.ctx.logger.warn(`feishu-bot: cannot ask for approval in ${chatId}: ${String(error)}`)
        // A card the CLI cannot render must not swallow the approval.
        if (this.config.approvalCards) {
          const fallback = this.cli.send(chatId, prompt, `${approvalId}-fb`)
          void fallback.catch(() => { this.settleApproval(chatId, 'unavailable') })
          return
        }
        this.settleApproval(chatId, 'unavailable')
      })
    })
  }

  /** Close one pending approval with a pipeline outcome and optional note. */
  settleApproval(chatId: string, outcome: ApprovalOutcome, note?: string): boolean {
    const entry = this.approvals.get(chatId)
    if (entry === undefined) return false
    this.approvals.delete(chatId)
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    if (entry.onAbort !== undefined) entry.signal?.removeEventListener?.('abort', entry.onAbort)
    entry.resolve(outcome)
    if (note !== undefined && !this.stopping) {
      const reply = entry.messageId === undefined
        ? this.cli.send(chatId, note, `${entry.approvalId}-note`)
        : this.cli.reply(entry.messageId, note, { inThread: entry.threadId !== '', keySuffix: `${entry.approvalId}-note` })
      reply.catch(error => {
        this.ctx.logger.warn(`feishu-bot: approval note failed: ${String(error)}`)
      })
    }
    return true
  }

  private bashCommand(exec: { name?: unknown; arguments?: unknown } | undefined): string {
    if (exec?.name !== 'bash' && exec?.name !== 'pwsh') return ''
    const raw = exec.arguments
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw) as { command?: unknown }
        return typeof parsed.command === 'string' ? parsed.command : ''
      } catch {
        return ''
      }
    }
    if (raw !== null && typeof raw === 'object') {
      const value = raw as { command?: unknown }
      return typeof value.command === 'string' ? value.command : ''
    }
    return ''
  }

  /** Gate lark-cli sends before dispatch: validate and claim the conversation first. */
  installOutboundGate(): void {
    this.ctx.on('tools/pre-execute', (exec: unknown, next: () => Promise<any>) => this.preExecute(exec, next), { prepend: true })
  }

  /**
   * Run our outbound gate, then continue the DSH waterfall for tools we do not
   * own. A bare `undefined` here breaks the pipeline because DSH reads
   * `decision.kind`; always hand an explicit decision to the next listener.
   */
  async preExecute(exec: unknown, next: () => Promise<any>): Promise<any> {
    // Ask the rest of the chain first: DSH and other plugins keep their veto.
    // Returning `ask` before `next()` would silently skip their decisions, so
    // our gate may only ever *add* strictness, never replace it.
    const base = await next()
    const decision = await this.outboundGate(exec)
    if (decision?.kind === 'deny') return decision
    if (base !== undefined && base !== null && base.kind !== 'allow') return base
    // `ask` makes DSH route the call through `approval/request`, which is the
    // Feishu prompt.
    const action = await this.actionGate(exec)
    return action ?? base
  }

  /**
   * Ask before a bot session acts, when approval mode is `action`.
   *
   * Reads stay free. A trusted sender inside the trust window also stays free,
   * except for commands that look destructive.
   */
  async actionGate(exec: unknown): Promise<{ kind: 'ask'; reason: string; displayReason: { en: string } } | undefined> {
    if (this.config.approvalMode !== 'action') return undefined
    const call = exec as {
      name?: unknown
      arguments?: unknown
      agent?: { session?: { id?: unknown } }
    } | undefined
    const name = typeof call?.name === 'string' ? call.name : ''
    if (!isMutatingTool(name, this.config.actionApprovalTools)) return undefined
    const sessionId = call?.agent?.session?.id
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const owner = await this.ownerSession(sessionId)
    if (owner === undefined) return undefined
    const context = this.sessionContexts.get(owner)
    if (context === undefined) return undefined
    const dangerous = this.isDangerousCall(call)
    if (!dangerous && this.isTrusted(context.chatId, context.senderId)) return undefined
    this.metrics.inc('actionGated')
    const what = describeToolCall(name, call?.arguments)
    return {
      kind: 'ask',
      reason: `${context.chatType === 'p2p' ? '私聊' : '群成员'}请求执行 ${what}`,
      displayReason: { en: `Group member requests: ${what}` },
    }
  }

  /**
   * The bot session that owns a tool call.
   *
   * A delegated child runs tools under its own session id, so a miss here is
   * resolved by walking to the subagent tree root instead of ignoring the call.
   */
  /**
   * The subagent seam, when the host exposes it.
   *
   * Read through the holder rather than `ctx.subagents`: Cordis throws on
   * undeclared service access, so a missing service must not be probed directly.
   */
  subagentSeam(): SubagentsLike | undefined {
    return this.subagents.current
  }

  async ownerSession(sessionId: string): Promise<string | undefined> {
    if (this.botSessions.has(sessionId)) return sessionId
    if (this.sessionContexts.has(sessionId)) return sessionId
    // A delegated child runs tools under its own session id; walk to the tree
    // root so its actions are approved in the conversation that asked.
    const seam = this.subagentSeam()
    const rootOf = (seam as { rootOf?: (agent: unknown) => { session?: { id?: string } } } | undefined)?.rootOf
    if (typeof rootOf !== 'function') return undefined
    const resolved = await this.ctx.sessionController.resolveAgent(sessionId).catch(() => undefined)
    const agent = (resolved as { agent?: unknown } | undefined)?.agent
    if (agent === undefined || agent === null) return undefined
    try {
      const root = rootOf.call(seam, agent)
      const rootId = root?.session?.id
      return typeof rootId === 'string' && rootId !== '' ? rootId : undefined
    } catch {
      return undefined
    }
  }

  /** Whether a call carries a command that must always be confirmed. */
  isDangerousCall(call: { name?: unknown; arguments?: unknown } | undefined): boolean {
    if (this.config.alwaysAskDangerous !== true) return false
    const name = typeof call?.name === 'string' ? call.name : ''
    if (name !== 'bash' && name !== 'pwsh') return false
    const command = this.bashCommand({ name, arguments: call?.arguments })
    if (command === '') return false
    return isDangerousCommand({ name, arguments: call?.arguments }, this.dangerPatterns)
  }

  private async outboundGate(exec: unknown): Promise<{ kind: 'allow' } | { kind: 'deny'; reason: string } | undefined> {
    const call = exec as { name?: unknown; arguments?: unknown; agent?: { session?: { id?: unknown } } } | undefined
    const command = this.bashCommand(call)
    if (command === '' || !command.includes('lark-cli')) return undefined
    const asUser = /(?:^|\s)--as(?:\s+|=)user\b/.test(command)
    const isRead = command.includes('+chat-messages-list')
      || command.includes('+threads-messages-list')
      || command.includes('+messages-mget')
      || command.includes('+messages-search')
    if (asUser && !isRead) return undefined
    const profile = /(?:^|\s)--profile(?:\s+|=)([^\s]+)/.exec(command)?.[1]
    if (profile !== undefined) {
      if (profile !== this.config.larkProfile) return undefined
    } else if (!this.isPrimary) {
      return undefined
    }
    const sessionId = call?.agent?.session?.id
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    if (isRead) return this.gateRead(command, sessionId)
    if (command.includes('+messages-send')) {
      const chatId = /--chat-id(?:\s+|=)(oc_[A-Za-z0-9]+)/.exec(command)?.[1]
      if (chatId === undefined) return undefined
      return this.gateOutbound(chatId, '', sessionId)
    }
    if (command.includes('+messages-reply')) {
      const messageId = /--message-id(?:\s+|=)(om_[A-Za-z0-9]+)/.exec(command)?.[1]
      if (messageId === undefined) return undefined
      const context = await this.cli.messageContext(messageId).catch(() => undefined)
      if (context === undefined) return undefined
      const inThread = /(?:^|\s)--reply-in-thread\b/.test(command)
      return this.gateOutbound(context.chatId, inThread ? context.threadId : '', sessionId)
    }
    return undefined
  }

  private async gateRead(command: string, sessionId: string): Promise<{ kind: 'allow' } | { kind: 'deny'; reason: string }> {
    if (command.includes('+threads-messages-list')) {
      const thread = /--thread(?:\s+|=)(om_[A-Za-z0-9]+|omt_[A-Za-z0-9]+)/.exec(command)?.[1]
      if (thread === undefined) return { kind: 'allow' }
      const context = await this.cli.threadContext(thread).catch(() => undefined)
      if (context === undefined) return { kind: 'allow' }
      return this.gateOutbound(context.chatId, context.threadId, sessionId, 'read')
    }
    if (command.includes('+messages-mget')) {
      const raw = /--message-ids(?:\s+|=)([^\s]+)/.exec(command)?.[1] ?? ''
      const messageIds = raw.split(',').map(id => id.trim()).filter(id => /^om_[A-Za-z0-9]+$/.test(id)).slice(0, 5)
      let denied: { kind: 'deny'; reason: string } | undefined
      for (const messageId of messageIds) {
        const context = await this.cli.messageContext(messageId).catch(() => undefined)
        if (context === undefined) continue
        const result = await this.gateOutbound(context.chatId, context.threadId, sessionId, 'read')
        if (result.kind === 'deny') denied = result
      }
      return denied ?? { kind: 'allow' }
    }
    const chatId = /--chat-id(?:\s+|=)(oc_[A-Za-z0-9]+)/.exec(command)?.[1]
    if (chatId === undefined) return { kind: 'allow' }
    return this.gateOutbound(chatId, '', sessionId, 'read')
  }

  private async gateOutbound(chatId: string, threadId: string, sessionId: string, source: 'outbound' | 'read' = 'outbound'): Promise<{ kind: 'allow' } | { kind: 'deny'; reason: string }> {
    try {
      const info = await this.cli.chatInfo(chatId)
      if (info?.botMember !== true) return { kind: 'allow' }
      if (this.config.ownerUnionId !== undefined && this.config.ownerUnionId !== '') {
        try {
          const members = await this.cli.chatMemberUnionIds(chatId)
          if (!members.has(this.config.ownerUnionId)) {
            return { kind: 'deny', reason: `owner is not a member of Feishu group ${chatId}` }
          }
        } catch (error) {
          this.ctx.logger.warn(`feishu-bot: cannot verify owner membership in ${chatId}: ${String(error)}`)
        }
      }
      await this.claimOutbound(chatId, threadId, sessionId, Date.now(), source)
      return { kind: 'allow' }
    } catch (error) {
      this.ctx.logger.warn(`feishu-bot: outbound gate skipped for ${chatId}: ${String(error)}`)
      return { kind: 'allow' }
    }
  }

  /** Remember sessions that sent a bot message to a group through lark-cli. */
  private observeOutboundChat(sessionId: string, event: SessionEventLike): void {
    if (event.type !== 'tool/call') return
    const command = this.bashCommand(event.data)
    if (command === '' || !command.includes('lark-cli')) return
    const profile = /(?:^|\s)--profile(?:\s+|=)([^\s]+)/.exec(command)?.[1]
    if (profile !== undefined) {
      if (profile !== this.config.larkProfile) return
    } else if (!this.isPrimary) {
      // Only the default/primary bot may claim when the command omits --profile.
      return
    }
    if (/(?:^|\s)--as(?:\s+|=)user\b/.test(command)) return
    const at = typeof event.time === 'number' ? event.time : Date.now()
    if (command.includes('+threads-messages-list')) {
      const thread = /--thread(?:\s+|=)(om_[A-Za-z0-9]+|omt_[A-Za-z0-9]+)/.exec(command)?.[1]
      if (thread !== undefined) {
        void this.cli.threadContext(thread)
          .then(context => context === undefined ? undefined : this.claimOutbound(context.chatId, context.threadId, sessionId, at, 'read'))
          .catch(() => undefined)
      }
      return
    }
    if (command.includes('+chat-messages-list') || command.includes('+messages-search')) {
      const chatId = /--chat-id(?:\s+|=)(oc_[A-Za-z0-9]+)/.exec(command)?.[1]
      if (chatId !== undefined) void this.claimOutbound(chatId, '', sessionId, at, 'read')
      return
    }
    if (command.includes('+messages-mget')) {
      const raw = /--message-ids(?:\s+|=)([^\s]+)/.exec(command)?.[1] ?? ''
      const messageIds = raw.split(',').map(id => id.trim()).filter(id => /^om_[A-Za-z0-9]+$/.test(id)).slice(0, 5)
      for (const messageId of messageIds) {
        void this.cli.messageContext(messageId)
          .then(context => context === undefined ? undefined : this.claimOutbound(context.chatId, context.threadId, sessionId, at, 'read'))
          .catch(() => undefined)
      }
      return
    }
    if (command.includes('+messages-send')) {
      const match = /--chat-id(?:\s+|=)(oc_[A-Za-z0-9]+)/.exec(command)
      if (match === null) return
      void this.claimOutbound(match[1] as string, '', sessionId, at)
      return
    }
    if (command.includes('+messages-reply')) {
      const messageId = /--message-id(?:\s+|=)(om_[A-Za-z0-9]+)/.exec(command)?.[1]
      if (messageId === undefined) return
      const inThread = /(?:^|\s)--reply-in-thread\b/.test(command)
      void this.claimOutboundReply(messageId, inThread, sessionId, at)
    }
  }

  private async claimOutboundReply(messageId: string, inThread: boolean, sessionId: string, at: number): Promise<void> {
    try {
      const context = await this.cli.messageContext(messageId)
      if (context === undefined) return
      await this.claimOutbound(context.chatId, inThread ? context.threadId : '', sessionId, at)
    } catch (error) {
      this.ctx.logger.warn(`feishu-bot: cannot resolve outbound reply for ${messageId}: ${String(error)}`)
    }
  }

  /**
   * A bot message sent from a Session claims the conversation: the conversation
   * binds to that Session, and the sending bot is lazily granted.
   */
  private async claimOutbound(chatId: string, threadId: string, sessionId: string, at: number, source: 'outbound' | 'read' = 'outbound'): Promise<void> {
    try {
      const info = await this.cli.chatInfo(chatId)
      if (info?.botMember !== true) return
      if (this.config.ownerUnionId !== undefined && this.config.ownerUnionId !== '') {
        try {
          const members = await this.cli.chatMemberUnionIds(chatId)
          if (!members.has(this.config.ownerUnionId)) {
            this.ctx.logger.warn(`feishu-bot: outbound claim rejected: owner is not in ${chatId}`)
            return
          }
        } catch (error) {
          // Member-read scope is optional; do not turn a missing scope into a
          // broken conversation. The bot itself must still be in the group.
          this.ctx.logger.warn(`feishu-bot: cannot verify owner membership in ${chatId}: ${String(error)}`)
        }
      }
      const key = bindingKey(chatId, threadId, this.routing)
      const current = this.registry.get(key)
      if (current?.sessionId !== sessionId || !this.registry.hasGrant(key)) {
        await this.setBinding(key, sessionId, source)
        this.ctx.logger.info(`feishu-bot: ${source} claim ${key} -> ${sessionId} via ${this.config.botName}`)
      }
      await this.recordChatAffinity(chatId, sessionId, at)
      this.trackSession(sessionId, chatId)
    } catch (error) {
      this.ctx.logger.warn(`feishu-bot: outbound claim failed for ${chatId}: ${String(error)}`)
    }
  }

  private recordChatAffinity(chatId: string, sessionId: string, at: number): Promise<void> {
    this.sessionLookup.delete(chatId)
    return this.registry.recordCandidate(chatId, sessionId, at)
  }

  /** Safe health snapshot for the Client status poller. */
  status(): Record<string, unknown> {
    return {
      ready: this.ready,
      consumer: this.consumer !== undefined,
      stopping: this.stopping,
      lastEventAt: this.lastEventAt,
      approvals: this.approvals.size,
      bindings: this.registry.entries().length,
      dynamicChats: this.chats.size,
      trusted: this.requestTrust.size,
      memberListing: this.capabilities().memberListing,
      missingScopes: this.blockingScopes(),
      permissionPreset: this.config.permissionPreset,
      queue: this.queue.stats(),
      bot: {
        name: this.config.botName,
        ...(this.config.botOpenId === undefined ? {} : { openId: this.config.botOpenId }),
      },
    }
  }

  /** Session-facing binding list with resolved group names. */
  async bindingSummaries(force = false): Promise<Array<{ chatId: string; chatType: 'group' | 'p2p'; botId: string; botIds: string[]; sessionId: string; source: string; boundAt: number; chatName?: string; botMember: boolean; threadId: string }>> {
    // Refresh the directory once per snapshot, then resolve every binding from it.
    const byId = new Map((await this.cli.listChats(force)).map(chat => [chat.chatId, chat]))
    const summaries = await Promise.all(this.registry.entries().map(async ([key, record]) => {
      if (record.sessionId === undefined) return []
      const chatId = key.split('::')[0]
      const info = byId.get(chatId)
      const p2p = info === undefined && this.chats.kind(chatId) === 'p2p'
      const peer = p2p ? await this.cli.peerName(chatId) : undefined
      return [{
        chatId,
        chatType: (this.chats.kind(chatId) === 'p2p' || p2p ? 'p2p' : 'group') as 'p2p' | 'group',
        botId: record.botId,
        botIds: this.registry.botIdsFor(key),
        sessionId: record.sessionId,
        source: record.source,
        boundAt: record.at,
        ...(info === undefined || info.name === '' ? peer === undefined ? {} : { chatName: peer } : { chatName: info.name }),
        botMember: info?.botMember === true || p2p,
        threadId: record.threadId ?? '',
      }]
    }))
    return summaries.flat()
  }

  /** Topics visible in one chat, for manual topic binding. */
  async listTopics(chatId: string): Promise<Array<{ threadId: string; title: string; updatedAt: number }>> {
    return this.cli.listTopics(chatId)
  }

  /** Every chat the bot can see, annotated with allowlist/binding state. */
  async availableChats(force = false): Promise<Array<{ chatId: string; name: string; botMember: boolean; allowed: boolean; bound: boolean }>> {
    const bound = new Set(this.registry.entries().filter(([key]) => this.registry.hasGrant(key)).map(([key]) => key.split('::')[0]))
    const chats = await this.cli.listChats(force)
    const listed = chats.map(chat => ({
      ...chat,
      allowed: this.isAllowedChat(chat.chatId),
      bound: bound.has(chat.chatId),
    }))
    // Feishu's chat list only returns groups: a 1:1 chat with the bot never
    // shows up there, so add the p2p chats this bot has already seen (the user
    // messaged it) — otherwise the binding dialog can never offer "私聊".
    const known = new Set(listed.map(chat => chat.chatId))
    const p2p: Array<{ chatId: string; name: string; botMember: boolean; allowed: boolean; bound: boolean }> = []
    for (const [chatId] of this.chats.entries()) {
      if (known.has(chatId) || this.chats.kind(chatId) !== 'p2p') continue
      const name = (await this.cli.peerName(chatId).catch(() => undefined)) ?? '与机器人的私聊'
      p2p.push({
        chatId,
        name,
        botMember: true,
        allowed: this.isAllowedChat(chatId),
        bound: bound.has(chatId),
      })
    }
    return [...listed, ...p2p]
  }

  /** Bind a group to an existing Session from the Web UI. */
  async bindToSession(chatId: string, sessionId: string, threadId = ''): Promise<void> {
    if (!/^oc_[A-Za-z0-9]+$/.test(chatId)) throw new Error('chat_id must be a Feishu group id (oc_...)')
    if (threadId !== '' && !/^omt_[A-Za-z0-9]+$/.test(threadId)) throw new Error('thread_id must be a Feishu topic id (omt_...)')
    if (this.ctx.sessions.get(sessionId) === undefined) throw new Error('session not found')
    await this.bindChat(chatId, sessionId, 'manual', threadId)
    await this.allowChat(chatId)
  }

  /** Remove one conversation (or every thread of a chat) and suppress re-discovery. */
  async unbindChat(chatId: string, threadId?: string): Promise<boolean> {
    const exact = threadId === undefined ? undefined : (threadId === '' ? chatId : `${chatId}::${threadId}`)
    const records = this.registry.entries()
      .filter(([key]) => exact === undefined ? key === chatId || key.startsWith(`${chatId}::`) : key === exact)
    if (records.length === 0) return false
    if (this.approvals.has(chatId)) this.settleApproval(chatId, 'cancelled')
    for (const [, record] of records) {
      const sessionId = record.sessionId
      await this.registry.unbind(record.chatId, record.threadId ?? '')
      if (sessionId === undefined) continue
      const pending = this.pending.get(sessionId)
      if (pending?.chatId === chatId) {
        pending.reject(Object.assign(new Error('unbound'), { code: 'FEISHU_CANCELLED' }))
        try {
          this.ctx.sessionController.cancel({ sessionId })
        } catch {
          // Best effort; the binding is gone regardless.
        }
      }
      this.untrackSession(sessionId, chatId)
    }
    return true
  }

  /** Health plus group/bot bindings for the Web UI. */
  async bindingStatus(force = false): Promise<Record<string, unknown>> {
    return {
      ...this.status(),
      bindings: await this.bindingSummaries(force),
    }
  }

  /** Sessions that have pointed at one group, newest first, with the active one marked. */
  async groupDetail(chatId: string): Promise<{
    chatId: string
    chatType: 'group' | 'p2p'
    chatName?: string
    botMember: boolean
    sessions: Array<{ sessionId: string; at: number; source: string; current: boolean }>
  }> {
    const info = await this.cli.chatInfo(chatId)
    const p2p = this.chats.kind(chatId) === 'p2p'
    const peer = p2p ? await this.cli.peerName(chatId) : undefined
    const active = new Map<string, { source: string; at: number }>()
    for (const [key, record] of this.registry.entries()) {
      if (key !== chatId && !key.startsWith(`${chatId}::`)) continue
      if (record.sessionId !== undefined) active.set(record.sessionId, { source: record.source, at: record.at })
    }
    const merged = new Map<string, { sessionId: string; at: number; source: string; current: boolean }>()
    for (const entry of this.registry.listByChat(chatId)) {
      if (entry.sessionId === undefined) continue
      merged.set(entry.sessionId, { sessionId: entry.sessionId, at: entry.at, source: entry.source, current: active.has(entry.sessionId) })
    }
    for (const [sessionId, meta] of active) {
      const previous = merged.get(sessionId)
      merged.set(sessionId, {
        sessionId,
        at: previous?.at !== undefined && previous.at > 0 ? previous.at : meta.at,
        source: meta.source,
        current: true,
      })
    }
    const candidate = this.registry.candidateFor(chatId)
    if (candidate?.sessionId !== undefined && !merged.has(candidate.sessionId)) {
      merged.set(candidate.sessionId, { sessionId: candidate.sessionId, at: candidate.at, source: 'auto', current: false })
    }
    return {
      chatId,
      chatType: p2p ? 'p2p' : 'group',
      ...(info === undefined || info.name === '' ? peer === undefined ? {} : { chatName: peer } : { chatName: info.name }),
      botMember: info?.botMember === true || p2p,
      sessions: [...merged.values()].sort((left, right) => right.at - left.at),
    }
  }

  /** Static allowlist or a chat enabled at runtime. */
  private isAllowedChat(chatId: string): boolean {
    return this.config.allowChats.includes('*') || this.config.allowChats.includes(chatId) || this.chats.isAllowed(chatId)
  }

  /** Only the configured owner may enable an unknown group by @-ing the bot. */
  private canEnableChat(event: FeishuEvent): boolean {
    if (!this.config.autoEnableApproverChats) return false
    if (event.chatType !== 'group' && event.chatType !== 'p2p') return false
    if (event.senderType === 'app' || event.senderType === 'bot') return false
    if (event.messageType !== 'text' && event.messageType !== 'post') return false
    if (this.config.approveUsers.length === 0 || !this.config.approveUsers.includes(event.senderId)) return false
    if (event.chatType === 'p2p') return true
    if (this.config.botOpenId !== undefined) return event.mentions.some(mention => mention.id === this.config.botOpenId)
    return event.mentions.length > 0
  }

  /** Whether a chat is allowed to control (stop) work it may have started. */
  canControl(chatId: string): boolean {
    if (this.isAllowedChat(chatId)) return true
    if (this.approvals.has(chatId)) return true
    return this.registry.entries().some(([key]) => key === chatId || key.startsWith(`${chatId}::`))
  }

  /** Cancel the running turn and drop this chat's queued jobs. */
  stopChat(event: FeishuEvent): void {
    const key = bindingKey(event.chatId, routeThreadKey(event, this.routing), this.routing)
    const sessionId = this.registry.get(key)?.sessionId
    let stopped = false
    if (this.approvals.has(event.chatId)) {
      this.settleApproval(event.chatId, 'cancelled')
      stopped = true
    }
    if (sessionId !== undefined) {
      const pending = this.pending.get(sessionId)
      if (pending !== undefined) {
        pending.reject(Object.assign(new Error('cancelled'), { code: 'FEISHU_CANCELLED' }))
        stopped = true
      }
      try {
        this.ctx.sessionController.cancel({ sessionId })
      } catch {
        // Cancellation is best-effort; the reply and queue clear are the contract.
      }
    }
    if (this.queue.clear(key) > 0) stopped = true
    this.metrics.inc(stopped ? 'stopAccepted' : 'stopIdle')
    this.fireReply(event, stopped ? '已停止当前任务。' : '当前没有正在执行的任务。')
  }

  /** A chat reply that answers a pending approval — never a new question. */
  handleApprovalReply(event: FeishuEvent, cleaned?: string): boolean {
    if (event.senderType === 'app' || event.senderType === 'bot') return false
    if (!this.approvals.has(event.chatId)) return false
    const text = cleaned ?? cleanMessageText(event.content, event.mentions, this.config.botOpenId)
    const decision = parseApprovalReply(text)
    if (decision === undefined) return false
    if (this.config.approveUsers.length > 0 && !this.config.approveUsers.includes(event.senderId)) {
      this.metrics.inc('approvalIgnored')
      this.ctx.logger.warn(`feishu-bot: ${event.senderId} may not approve in ${event.chatId}`)
      return true
    }
    this.metrics.inc(decision === 'allow' ? 'approvalAllowed' : 'approvalRejected')
    const entry = this.approvals.get(event.chatId)
    // Request approvals end with the answer; only tool approvals need a note, or
    // one "同意" would produce two bot messages.
    const note = entry?.kind === 'tool'
      ? (decision === 'allow' ? '✅ 已批准，继续执行。' : '已拒绝，该命令没有执行。')
      : undefined
    const settled = this.settleApproval(
      event.chatId,
      decision === 'allow' ? 'allowed-once' : 'rejected',
      note,
    )
    // Once work resumes after an "同意", the emoji is the only immediate sign
    // that the bot picked it up: the answer may take a while, and the
    // placeholder message is gone.
    if (decision === 'allow' && settled) this.acknowledge(event)
    return true
  }

  async runJob(key: string, job: Job): Promise<void> {
    const { event, text } = job
    const startedAt = Date.now()
    this.metrics.inc('jobsStarted')
    this.metrics.observe('queueWaitMs', startedAt - job.enqueuedAt)
    // Sent in parallel with session setup so feedback does not wait on it.
    const placeholder$ = this.shouldPlaceholder() ? this.openPlaceholder(event) : Promise.resolve(undefined)
    let sessionId
    try {
      sessionId = await this.ensureSession(key, event, text)
      this.sessionContexts.set(sessionId, { chatId: event.chatId, threadId: typeof event.threadId === 'string' ? event.threadId : '', messageId: event.messageId, senderId: event.senderId, chatType: event.chatType })
    } catch (error) {
      this.metrics.inc('jobsFailed')
      this.ctx.logger.error(`feishu-bot: cannot open session for ${key}: ${String(error)}`)
      await this.deliver(event, await placeholder$, ['无法创建会话，请稍后再试。'])
      return
    }
    let answer
    try {
      answer = await this.promptAndCollect(sessionId, text, event)
    } catch (error) {
      if (this.stopping) return
      if ((error as { code?: string }).code === 'FEISHU_CANCELLED') {
        this.metrics.inc('jobsCancelled')
        return
      }
      if ((error as { code?: string }).code === 'FEISHU_TIMEOUT') {
        this.metrics.inc('jobsTimeout')
        await this.deliver(event, await placeholder$, ['这个问题处理超时，已中断。可以缩小范围后再问一次。'])
      } else {
        this.metrics.inc('jobsFailed')
        this.ctx.logger.error(`feishu-bot: prompt failed session=${sessionId}: ${String(error)}`)
        const current = this.registry.get(key)
        if (current?.source === 'manual' || current?.source === 'external') {
          // An explicit binding must fail closed: keep it so the next message
          // cannot silently fall back to a new Session.
          await this.deliver(event, await placeholder$, ['该群绑定的会话已失效，请重新绑定或解绑；我不会自动新建会话。'])
        } else {
          if (current !== undefined) await this.registry.unbind(current.chatId, current.threadId ?? '')
          this.untrackSession(sessionId, event.chatId)
          await this.deliver(event, await placeholder$, ['会话已失效或处理失败，下一条消息会重新建立会话。'])
        }
      }
      return
    }
    const chunks = splitReply(answer, this.config.maxReplyChars)
    if (chunks.length === 0) {
      this.metrics.inc('jobsEmpty')
      await this.deliver(event, await placeholder$, ['（没有生成文本回答）'])
      return
    }
    const delivered = await this.deliver(event, await placeholder$, chunks)
    this.metrics.inc(delivered ? 'jobsSucceeded' : 'jobsFailed')
    this.metrics.observe('jobTotalMs', Date.now() - startedAt)
    this.ctx.logger.info(`feishu-bot: answered chat=${event.chatId} session=${sessionId} in ${Date.now() - startedAt}ms`)
  }

  /** Immediate acknowledgement: a reply the final answer later replaces. */
  async openPlaceholder(event: FeishuEvent): Promise<string | undefined> {
    const startedAt = Date.now()
    try {
      const messageId = await this.cli.reply(event.messageId, PLACEHOLDER_TEXT, {
        inThread: this.inThread(event),
        keySuffix: 'ack',
      })
      this.metrics.observe('ackMs', Date.now() - startedAt)
      // Defensive: never treat the triggering message as ours to edit/recall.
      return messageId === event.messageId ? undefined : messageId
    } catch (error) {
      this.metrics.inc('ackFailed')
      this.ctx.logger.warn(`feishu-bot: placeholder failed: ${String(error)}`)
      return undefined
    }
  }

  /**
   * Send one answer: edit the placeholder in place when possible, otherwise
   * fall back to fresh replies (the placeholder is withdrawn so it cannot be
   * mistaken for a stalled job).
   */
  async deliver(event: FeishuEvent, placeholder: string | undefined, chunks: string[]): Promise<boolean> {
    if (this.stopping) return false
    const inThread = this.inThread(event)
    // Models write a plain "@姓名"; only `<at user_id="…">` is a real mention.
    const resolvedChunks: string[] = []
    for (const chunk of chunks) resolvedChunks.push(await this.cli.resolveMentions(event.chatId, chunk))
    chunks = resolvedChunks
    let index = 0
    // Only ever edit/recall a message that is not the question itself.
    const target = placeholder === event.messageId ? undefined : placeholder
    // The transport decision lives in one place so every outbound path agrees.
    const transport = chooseTransport({
      hasTable: chunks.length > 0 && hasTable(chunks[0] ?? ''),
      hasPlaceholder: target !== undefined && chunks.length > 0,
    })
    try {
      if (transport === 'reply' && target !== undefined && chunks.length > 0) {
        await this.cli.withdraw(target).catch(error => {
          this.ctx.logger.debug(`feishu-bot: cannot withdraw placeholder: ${String(error)}`)
        })
      }
      if (transport === 'edit' && target !== undefined && chunks.length > 0) {
        try {
          await this.cli.edit(target, chunks[0])
          index = 1
        } catch (error) {
          this.metrics.inc('editFailed')
          this.ctx.logger.warn(`feishu-bot: cannot edit placeholder ${placeholder}: ${String(error)}`)
          await this.cli.withdraw(target).catch(cleanupError => {
            this.ctx.logger.debug(`feishu-bot: cannot withdraw placeholder: ${String(cleanupError)}`)
          })
        }
      }
      for (; index < chunks.length; index += 1) {
        await this.cli.reply(event.messageId, chunks[index], { inThread, keySuffix: String(index) })
      }
      return true
    } catch (error) {
      this.metrics.inc('replyFailed')
      this.ctx.logger.error(`feishu-bot: cannot deliver answer for ${event.messageId}: ${String(error)}`)
      return false
    }
  }

  /** Persist a runtime-enabled chat in the unified directory. */
  async allowChat(chatId: string, kind: 'group' | 'p2p' = 'group'): Promise<boolean> {
    const id = chatId.trim()
    if (!/^oc_[A-Za-z0-9]+$/.test(id)) throw new Error('chat_id must be a Feishu group id (oc_...)')
    await this.chats.allow(id, Date.now(), kind)
    this.ctx.logger.info(`feishu-bot: allowed ${kind} ${id} at runtime`)
    return true
  }

  /** A chat is bindable only when the bot itself is a member. */
  async assertBindableChat(chatId: string): Promise<void> {
    const info = await this.cli.chatInfo(chatId, true)
    if (this.chats.kind(chatId) === 'p2p' && (info === undefined || !info.botMember)) return
    if (info === undefined) throw new Error('找不到该群，或机器人没有访问权限')
    if (!info.botMember) throw new Error('机器人不在该群，请先把机器人拉进群再绑定')
  }

  /** Write the authoritative binding and its display history together. */
  private async setBinding(key: string, sessionId: string, source: 'auto' | 'manual' | 'external' | 'outbound' | 'read'): Promise<void> {
    const index = key.indexOf('::')
    const chatId = index === -1 ? key : key.slice(0, index)
    const threadId = index === -1 ? '' : key.slice(index + 2)
    await this.registry.bind(chatId, threadId, sessionId, source)
  }

  async bindChat(chatId: string, sessionId: string, source: 'manual' | 'external' = 'manual', threadId = ''): Promise<void> {
    await this.assertBindableChat(chatId)
    const key = bindingKey(chatId, threadId, this.routing)
    const previous = this.registry.get(key)?.sessionId
    await this.setBinding(key, sessionId, source)
    await this.recordChatAffinity(chatId, sessionId, Date.now())
    if (previous !== undefined && previous !== sessionId) this.untrackSession(previous, chatId)
    this.trackSession(sessionId, chatId)
    this.ctx.logger.info(`feishu-bot: bound chat ${chatId} -> ${sessionId}${previous === undefined || previous === sessionId ? '' : ` (replaced ${previous})`}`)
  }

  /** The bind tool must not run from inside a bot session. */
  isBotSession(sessionId: string): boolean {
    return this.botSessions.has(sessionId)
  }

  /** The configured workspace, when the registry can resolve it. */
  workspace(): WorkspaceLike | undefined {
    if (this.config.workspaceId === undefined) return undefined
    const registry = this.ctx.get('workspaceRegistry') as
      | { get(id: string): WorkspaceLike | undefined }
      | undefined
    return registry?.get(this.config.workspaceId)
  }

  /** The newest message this bot posted for one Session. */
  lastSend(sessionId: string): { chatId: string; threadId: string; messageId?: string; at: number } | undefined {
    const entry = this.lastSends.get(sessionId)
    // Older than two minutes is no longer "the message I just sent".
    if (entry === undefined || Date.now() - entry.at > 120_000) return undefined
    return entry
  }

  /** Drop the record once a recall succeeded, so it cannot be used twice. */
  forgetLastSend(sessionId: string): void {
    this.lastSends.delete(sessionId)
  }

  /** Recall one message this bot posted. */
  async withdrawMessage(messageId: string): Promise<void> {
    await this.cli.withdraw(messageId)
  }

  /** Newest messages of one conversation, oldest last. */
  async readMessages(chatId: string, threadId = '', limit = 20): Promise<Array<{
    messageId: string
    sender: string
    time: string
    text: string
    threadId: string
  }>> {
    return this.cli.recentMessages(chatId, threadId, limit)
  }

  /** How the bot signs a session-initiated message; empty means no prefix. */
  signingName(): string {
    if (this.config.senderLabel !== '') return this.config.senderLabel
    for (const openId of this.config.approveUsers) {
      const name = this.senderNames.get(openId)
      if (name !== undefined && name !== '') return name
    }
    return ''
  }

  /**
   * Post one message into a conversation this Session already owns.
   *
   * This is the user acting through the bot, so it is not an approval target:
   * the caller has already checked the binding. The text is prefixed with the
   * actor's name only when that name is actually known.
   */
  async sendManual(input: { chatId: string; threadId: string; text: string; sessionId?: string }): Promise<{ messageId?: string; chatName?: string }> {
    const text = typeof input.text === 'string' ? input.text.trim() : ''
    if (text === '') throw new Error('text is required')
    // A double click must not post twice; Feishu's own idempotency key is
    // per-hour, which would also swallow a deliberate repeat.
    const fingerprint = `${input.chatId}\u0000${input.threadId}\u0000${text}`
    const recent = this.manualSends.get(fingerprint)
    if (recent !== undefined && Date.now() - recent.at < 10_000) {
      this.metrics.inc('manualSendRepeated')
      return { messageId: recent.messageId }
    }
    const label = this.signingName()
    const resolved = await this.cli.resolveMentions(input.chatId, text)
    const body = label === '' ? resolved : `来自 ${label} 的问询：\n\n${resolved}`
    const keySuffix = `manual-${Date.now()}`
    let messageId: string | undefined
    if (input.threadId === '') {
      messageId = await this.cli.send(input.chatId, body, keySuffix)
    } else {
      const anchor = await this.cli.threadLatestMessage(input.threadId)
      messageId = anchor === undefined
        ? await this.cli.send(input.chatId, body, keySuffix)
        : await this.cli.reply(anchor, body, { inThread: true, keySuffix })
    }
    this.manualSends.set(fingerprint, { at: Date.now(), messageId })
    if (input.sessionId !== undefined) {
      this.lastSends.set(input.sessionId, {
        chatId: input.chatId,
        threadId: input.threadId,
        ...(messageId === undefined ? {} : { messageId }),
        at: Date.now(),
      })
    }
    if (this.manualSends.size > 100) {
      const oldest = [...this.manualSends.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (oldest !== undefined) this.manualSends.delete(oldest[0])
    }
    this.metrics.inc('manualSend')
    const chatName = await this.chatName(input.chatId).catch(() => undefined)
    this.ctx.logger.info(JSON.stringify({
      event: 'feishu.manualSend',
      chatId: input.chatId,
      threadId: input.threadId,
      chars: text.length,
      prefixed: label !== '',
      messageId: messageId ?? null,
    }))
    return { ...(messageId === undefined ? {} : { messageId }), ...(chatName === undefined ? {} : { chatName }) }
  }

  /** Apply the configured DSH permission preset to a bot session. */
  applyPermissionPreset(sessionId: string): void {
    const name = this.config.permissionPreset
    if (name === '') return
    try {
      const session = this.ctx.sessions.get(sessionId)
      if (session !== undefined) this.ctx.permissionPresets.set(session, name)
    } catch (error) {
      this.ctx.logger.warn(`feishu-bot: cannot set permission preset "${name}" on ${sessionId}: ${String(error)}`)
    }
  }

  /** A blank Session is shown as "new session" by DSH; give a handoff one visible first turn. */
  seedHandoffSession(sessionId: string, title: string): void {
    void this.ctx.sessionController.prompt({
      requestId: randomUUID(),
      sessionId,
      mode: 'queue',
      content: [{
        type: 'text',
        text: `飞书群「${title}」已交接；请在此会话中作为该群的助手待命，后续群消息会直接进入这里。`,
      }],
    }, new AbortController().signal).catch(error => {
      this.ctx.logger.warn(`feishu-bot: cannot seed handoff ${sessionId}: ${String(error)}`)
    })
  }

  /** Resolve a group name through the CLI, cached inside LarkCli. */
  chatName(chatId: string): Promise<string | undefined> {
    return this.cli.chatName(chatId)
  }

  /**
   * Find the most recently active Session that already handled this chat.
   * Uses the summary of our `feishuBotTask` projection; a 10s cache keeps the
   * session list RPC off the hot path when a burst arrives.
   */
  private async findSessionForChat(chatId: string): Promise<string | undefined> {
    const cached = this.sessionLookup.get(chatId)
    if (cached !== undefined && Date.now() - cached.at < 10_000) return cached.sessionId
    const candidate = this.registry.candidateFor(chatId)
    const list = this.ctx.sessionController.list
    if (typeof list !== 'function') return candidate?.sessionId
    try {
      const signal = new AbortController().signal
      const result = await list.call(this.ctx.sessionController, {}, signal)
      let best: { sessionId: string; at: number } | undefined
      for (const item of result.items) {
        // DSH's SessionSummary exposes the summary projection under
        // `projections.values`; the session identity is `sessionId`.
        const raw = item.projections?.values?.feishuBotTask
        if (raw === null || typeof raw !== 'object') continue
        const task = raw as { bot?: unknown; chatId?: unknown; updatedAt?: unknown }
        if (task.bot !== true || task.chatId !== chatId) continue
        const at = typeof task.updatedAt === 'number' ? task.updatedAt : (item.updatedAt ?? 0)
        if (best === undefined || at > best.at) best = { sessionId: item.sessionId, at }
      }
      if (candidate?.sessionId !== undefined && (best === undefined || candidate.at > best.at)) best = { sessionId: candidate.sessionId, at: candidate.at }
      this.sessionLookup.set(chatId, { at: Date.now(), ...(best === undefined ? {} : { sessionId: best.sessionId }) })
      return best?.sessionId
    } catch (error) {
      this.ctx.logger.debug(`feishu-bot: cannot discover chat ${chatId}: ${String(error)}`)
      return candidate?.sessionId
    }
  }

  /** Read a bounded recent-turn digest and decide whether the source is too large to reuse. */
  private async sessionDigest(sessionId: string): Promise<{ summary: string; large: boolean } | undefined> {
    const cached = this.digestCache.get(sessionId)
    if (cached !== undefined && Date.now() - cached.at < 60_000) return cached
    const read = this.ctx.sessionController.projections
    if (typeof read !== 'function') return undefined
    try {
      const result = await read.call(this.ctx.sessionController, { sessionId }, new AbortController().signal) as
        | { kind?: string; values?: Record<string, unknown> }
        | null
      const values = result?.values
      if (values === undefined) return undefined
      const outline = values.turnOutline as { turns?: Array<{ prompt?: unknown; response?: unknown }> } | undefined
      const stats = values.sessionStats as { turns?: unknown } | undefined
      const pressure = values.contextPressure as { surfaceTokens?: unknown } | undefined
      const turns = Array.isArray(outline?.turns) ? outline.turns : []
      const surfaceTokens = typeof pressure?.surfaceTokens === 'number' ? pressure.surfaceTokens : 0
      const turnCount = typeof stats?.turns === 'number' ? stats.turns : turns.length
      const large = surfaceTokens > 120_000 || turnCount > 120
      const recent = turns.slice(-5)
      const parts: string[] = []
      for (const item of recent) {
        const prompt = typeof item.prompt === 'string' ? item.prompt.trim().slice(0, 500) : ''
        const response = typeof item.response === 'string' ? item.response.trim().slice(0, 500) : ''
        if (prompt !== '' || response !== '') parts.push(`问：${prompt}\n答：${response}`)
      }
      const summary = parts.length === 0
        ? ''
        : `以下是从既有会话接手的上下文摘要，用于继续处理这个飞书群的问题：\n\n${parts.join('\n\n')}\n\n请在此基础上回答新问题。`
      const value = { summary, large }
      this.digestCache.set(sessionId, { at: Date.now(), ...value })
      return value
    } catch (error) {
      this.ctx.logger.debug(`feishu-bot: cannot read digest for ${sessionId}: ${String(error)}`)
      return undefined
    }
  }

  /**
   * Keep the title of a p2p Session this bridge created in sync with its peer.
   *
   * Only sessions we named ourselves are touched: an existing Session bound to a
   * private chat keeps the name its owner gave it.
   */
  private async refreshPrivateTitle(sessionId: string, chatId: string): Promise<void> {
    if (this.manualPrivateTitles.has(sessionId)) return
    if (this.privateTitles.get(sessionId) === undefined) return
    const peer = await this.cli.peerName(chatId)
    const title = privateSessionTitle(peer ?? '', this.config.botName)
    if (this.privateTitles.get(sessionId) === title) return
    this.privateTitles.set(sessionId, title)
    await this.ctx.sessionController.rename({ sessionId, title }).catch(error => {
      this.ctx.logger.debug(`feishu-bot: cannot rename private session ${sessionId}: ${String(error)}`)
    })
  }

  /** Create a new session, optionally seeded with a compact digest, and bind it. */
  private async createSessionForChat(key: string, event: FeishuEvent, text: string, summary = ''): Promise<string> {
    const created = await this.ctx.sessionController.create({
      ...(this.config.workspaceId === undefined
        ? { cwd: this.config.cwd }
        : { workspaceId: this.config.workspaceId }),
      ...(this.config.agentPreset === undefined ? {} : { agentPreset: this.config.agentPreset }),
    })
    const sessionId = created.sessionId
    this.applyPermissionPreset(sessionId)
    await this.setBinding(key, sessionId, 'auto')
    await this.recordChatAffinity(event.chatId, sessionId, Date.now())
    this.sessionLookup.set(event.chatId, { at: Date.now(), sessionId })
    this.trackSession(sessionId, event.chatId)
    try {
      const groupName = await this.chatName(event.chatId)
      const title = event.chatType === 'p2p'
        ? privateSessionTitle((await this.cli.peerName(event.chatId)) ?? '', this.config.botName)
        : this.routing === 'topic' && typeof event.threadId === 'string' && event.threadId !== ''
          ? topicSessionTitle(groupName ?? '', text)
          : sessionTitle(event, text, groupName ?? '')
      this.privateTitles.set(sessionId, title)
      await this.ctx.sessionController.rename({ sessionId, title })
    } catch {
      // A title is cosmetic; the binding is what matters.
    }
    if (summary !== '') {
      try {
        const resolved = await this.ctx.sessionController.resolveAgent(sessionId)
        resolved.agent?.inject({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: summary }],
          source: { kind: 'user' },
        })
      } catch (error) {
        this.ctx.logger.warn(`feishu-bot: cannot inject handoff digest into ${sessionId}: ${String(error)}`)
      }
    }
    this.ctx.logger.info(`feishu-bot: bound ${key} -> ${sessionId}${summary === '' ? '' : ' (with digest)'}`)
    return sessionId
  }

  async ensureSession(key: string, event: FeishuEvent, text: string): Promise<string> {
    const resolution = this.registry.resolve(event.chatId, routeThreadKey(event, this.routing), this.routing)
    const known = 'sessionId' in resolution ? resolution.sessionId : undefined
    const workspace = this.workspace()
    if (event.chatType === 'p2p'
      && (resolution.kind === 'explicit' || resolution.kind === 'auto')
      && resolution.at > 0
      && Date.now() - resolution.at >= this.config.p2pSessionTtlMs) {
      // Direct chats expire after the configured TTL; start a fresh Session.
      return this.createSessionForChat(key, event, text)
    }
    if (event.chatType === 'p2p' && known !== undefined
      && (resolution.kind === 'explicit' || resolution.kind === 'auto')) {
      void this.refreshPrivateTitle(known, event.chatId)
    }
    if (event.chatType === 'group' && this.routing === 'topic' && typeof event.threadId === 'string' && event.threadId !== ''
      && (resolution.kind === 'none' || resolution.kind === 'candidate')) {
      // A topic is its own conversation lane, never the group's main Session.
      let summary = ''
      if (this.config.topicContext === 'summary') {
        const mainSession = this.registry.get(event.chatId)?.sessionId
        if (mainSession !== undefined) {
          summary = (await this.sessionDigest(mainSession).catch(() => undefined))?.summary ?? ''
        }
      }
      return this.createSessionForChat(key, event, text, summary)
    }

    if (known !== undefined && resolution.kind === 'explicit') {
      // Explicit/manual binding is authoritative: never discover, digest, or create.
      if (workspace !== undefined && !workspace.sessionIds.includes(known)) {
        try {
          await workspace.attachSession(known)
        } catch (error) {
          this.ctx.logger.warn(`feishu-bot: cannot attach explicit binding ${known}: ${String(error)}`)
        }
      }
      this.trackSession(known, event.chatId)
      await this.registry.grant(key)
      return known
    }
    if (resolution.kind === 'unbound') {
      // Unbound explicitly: do not silently rebind the old Session.
      return this.createSessionForChat(key, event, text)
    }
    if (event.chatType === 'p2p' && resolution.kind === 'candidate') {
      // A direct chat should not inherit an unrelated session's outbound
      // affinity candidate; start a clean p2p session instead.
      return this.createSessionForChat(key, event, text)
    }
    const discovered = await this.findSessionForChat(event.chatId)
    if (discovered !== undefined && discovered !== known) {
      const digest = await this.sessionDigest(discovered)
      if (digest !== undefined && digest.large && digest.summary !== '') {
        this.ctx.logger.info(`feishu-bot: session ${discovered} is large; starting a digest session for ${event.chatId}`)
        return this.createSessionForChat(key, event, text, digest.summary)
      }
      if (discovered !== known) {
        // A small Session already handled this chat; follow it.
        await this.setBinding(key, discovered, 'auto')
        await this.recordChatAffinity(event.chatId, discovered, Date.now())
        this.trackSession(discovered, event.chatId)
        this.ctx.logger.info(`feishu-bot: reused recent session ${discovered} for ${event.chatId}`)
        return discovered
      }
    }
    if (known !== undefined) {
      await this.registry.grant(key)
      if (workspace !== undefined && !workspace.sessionIds.includes(known)) {
        try {
          await workspace.attachSession(known)
          this.ctx.logger.info(`feishu-bot: attached ${known} to workspace ${this.config.workspaceId}`)
        } catch (error) {
          this.ctx.logger.warn(`feishu-bot: cannot attach ${known} to workspace: ${String(error)}`)
        }
      }
      return known
    }
    return this.createSessionForChat(key, event, text)
  }

  async promptAndCollect(sessionId: string, text: string, event: FeishuEvent): Promise<string> {
    const groupName = await this.chatName(event.chatId)
    const asker = event.senderId === '' ? 'unknown' : await this.senderLabel(event)
    // A group main conversation, a topic and a private chat are three different
    // places to speak in. Without saying which one this is, the model answers a
    // DM with group wording ("本群", "各位").
    const isPrivate = event.chatType === 'p2p'
    const threadId = typeof event.threadId === 'string' ? event.threadId : ''
    const isTopic = !isPrivate && this.routing === 'topic' && threadId !== ''
    const peer = isPrivate ? await this.cli.peerName(event.chatId).catch(() => undefined) : undefined
    return new Promise<string>((resolve, reject) => {
      const pending: PendingTurn = {
        chatId: event.chatId,
        turn: undefined,
        parts: [],
        resolve: value => {
          if (pending.timer !== undefined) clearTimeout(pending.timer)
          this.pending.delete(sessionId)
          resolve(value)
        },
        reject: error => {
          if (pending.timer !== undefined) clearTimeout(pending.timer)
          this.pending.delete(sessionId)
          reject(error)
        },
        timer: undefined,
      }
      pending.timer = setTimeout(() => {
        pending.reject(Object.assign(new Error('timeout'), { code: 'FEISHU_TIMEOUT' }))
        try {
          this.ctx.sessionController.cancel({ sessionId })
        } catch {
          // Cancellation is best-effort; the timeout reply is the contract.
        }
      }, this.config.timeoutMs)
      pending.timer.unref?.()
      this.pending.set(sessionId, pending)
      // Static guidance (bot identity, reply requirements, delegation hint,
      // delivery rule) lives in the Feishu tool descriptions. The user message
      // carries only what changes per message: scene + ids + asker. It stays a
      // short tail message, so the prompt-cache prefix is not disturbed.
      const scope = isPrivate
        ? `飞书私聊:${peer === undefined || peer === '' ? event.chatId : peer} | 私聊ID:${event.chatId}`
        : isTopic
          ? `飞书群话题:${groupName === undefined || groupName === '' ? event.chatId : groupName} | 群ID:${event.chatId} | 话题ID:${threadId}`
          : groupName === undefined || groupName === ''
            ? `飞书群:${event.chatId}`
            : `飞书群:${groupName} | 群ID:${event.chatId}`
      const header = `[${scope} | 提问人:${asker}]\n${text}`
      this.ctx.sessionController.prompt({
        requestId: randomUUID(),
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: header }],
      }, new AbortController().signal).catch(error => {
        pending.reject(error)
      })
    })
  }

  onSessionEvent(session: SessionLike, event: SessionEventLike): void {
    if (event.type === 'session/title' && typeof event.data?.title === 'string') {
      const auto = this.privateTitles.get(session.id)
      if (auto !== undefined && event.data.title !== auto) this.manualPrivateTitles.add(session.id)
      else if (auto !== undefined) this.manualPrivateTitles.delete(session.id)
    }
    this.observeOutboundChat(session.id, event)
    const pending = this.pending.get(session.id)
    if (pending === undefined) return
    if (event.type === 'turn/start' && pending.turn === undefined) {
      pending.turn = event.data.turn
      return
    }
    if (pending.turn === undefined) return
    if (event.type === 'assistant/message' && event.data.turn === pending.turn) {
      const message = event.data.message
      const content = Array.isArray(message?.content) ? message.content : []
      for (const part of content) {
        if (part?.type === 'text' && typeof part.text === 'string' && part.text !== '') {
          pending.parts.push(part.text)
        }
      }
      return
    }
    if (event.type === 'turn/end' && event.data.turn === pending.turn) {
      pending.resolve(pending.parts.join('\n\n').trim())
    }
  }

  /** Log counters/latencies only when something moved since the last snapshot. */
  logStats(): void {
    const { counts, timings } = this.metrics.snapshot()
    const signature = JSON.stringify(counts)
    if (signature === this.lastStatsSignature) return
    this.lastStatsSignature = signature
    this.ctx.logger.info(`feishu-bot: stats ${JSON.stringify({
      counts,
      timings,
      queue: this.queue.stats(),
      dedup: this.seen.size,
    })}`)
  }
}

/** Aggregate facade over one or more per-bot bridge instances. */
export class BotHost {
  private readonly eventClients = new Set<ServerResponse>()
  private eventTimer: NodeJS.Timeout | undefined
  readonly ctx: HostContext
  readonly config: Config
  readonly bots: FeishuBot[]

  constructor(ctx: HostContext, config: Config, bots: FeishuBot[]) {
    this.ctx = ctx
    this.config = config
    this.bots = bots
  }

  get primary(): FeishuBot {
    const bot = this.bots[0]
    if (bot === undefined) throw new Error('no bot configured')
    return bot
  }

  private pick(botId?: string): FeishuBot {
    if (botId === undefined || botId === '') return this.primary
    const found = this.bots.find(bot => bot.config.botId === botId || bot.config.botName === botId || bot.config.botOpenId === botId)
    if (found === undefined) throw new Error(`unknown bot: ${botId}`)
    return found
  }

  async start(): Promise<void> {
    await Promise.all(this.bots.map(bot => bot.start()))
  }

  async dispose(): Promise<void> {
    if (this.eventTimer !== undefined) clearTimeout(this.eventTimer)
    this.eventTimer = undefined
    for (const client of [...this.eventClients]) {
      try { client.end() } catch { /* already closed */ }
    }
    this.eventClients.clear()
    await Promise.all(this.bots.map(bot => bot.dispose()))
  }

  /** Approval and routing counters, for watching a rollout. */
  stats(): Record<string, unknown> {
    const merged: Record<string, number> = {}
    for (const bot of this.bots) {
      const counts = bot.metrics.snapshot().counts ?? {}
      for (const [name, value] of Object.entries(counts)) {
        if (typeof value === 'number') merged[name] = (merged[name] ?? 0) + value
      }
    }
    return {
      counts: merged,
      approvals: this.bots.reduce((total, bot) => total + bot.approvals.size, 0),
      trusted: this.bots.reduce((total, bot) => total + (bot.trustedCount?.() ?? 0), 0),
    }
  }

  /** Recent senders of every bot, for configuring per-bot approvers. */
  senderReport(): Array<Record<string, unknown>> {
    return this.bots.flatMap(bot => bot.senderReport().map(row => ({
      bot: bot.config.botName,
      botId: bot.config.botId,
      ...row,
    })))
  }

  status(): Record<string, unknown> {
    const statuses = this.bots.map(bot => ({ bot, status: bot.status() }))
    const primary = statuses[0]
    return {
      ...(primary?.status ?? {}),
      ready: statuses.every(entry => entry.status.ready === true),
      consumer: statuses.every(entry => entry.status.consumer === true),
      stopping: statuses.some(entry => entry.status.stopping === true),
      bindings: this.primary.registry.entries().length,
      bots: statuses.map(({ bot, status }) => ({
        id: bot.config.botId,
        name: bot.config.botName,
        ready: status.ready,
        consumer: status.consumer,
        lastEventAt: status.lastEventAt,
        memberListing: status.memberListing,
        missingScopes: status.missingScopes,
      })),
    }
  }

  async bindingSummaries(force = false): Promise<Array<{ chatId: string; chatType: 'group' | 'p2p'; botId: string; botIds: string[]; sessionId: string; source: string; boundAt: number; chatName?: string; botMember: boolean; threadId: string }>> {
    return this.primary.bindingSummaries(force)
  }

  /** Push one binding-change event to every open SSE client (debounced). */
  notifyBindings(): void {
    if (this.eventTimer !== undefined) return
    this.eventTimer = setTimeout(() => {
      this.eventTimer = undefined
      for (const client of [...this.eventClients]) {
        try {
          client.write('event: bindings\ndata: {}\n\n')
        } catch {
          this.eventClients.delete(client)
        }
      }
    }, 50)
    this.eventTimer.unref?.()
  }

  /** SSE channel: the browser refreshes bindings on this event instead of polling. */
  serveEvents(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders?.()
    res.write('retry: 2000\n\n')
    this.eventClients.add(res)
    const keepalive = setInterval(() => {
      try { res.write(': ping\n\n') } catch { /* closed */ }
    }, 20_000)
    keepalive.unref?.()
    const cleanup = (): void => {
      clearInterval(keepalive)
      this.eventClients.delete(res)
    }
    req.on('close', cleanup)
    res.on('close', cleanup)
  }

  async bindingStatus(force = false): Promise<Record<string, unknown>> {
    return { ...this.status(), bindings: await this.bindingSummaries(force) }
  }

  async availableChats(force = false): Promise<Array<{ chatId: string; name: string; botMember: boolean; allowed: boolean; bound: boolean; bots: Array<{ id: string; name: string; openId?: string; member: boolean; bound: boolean }> }>> {
    const merged = new Map<string, { chatId: string; name: string; botMember: boolean; allowed: boolean; bound: boolean }>()
    const memberships = new Map<string, Map<string, boolean>>()
    const chatLists = await Promise.all(this.bots.map(bot => bot.availableChats(force)))
    for (const [index, bot] of this.bots.entries()) {
      for (const chat of chatLists[index] ?? []) {
        const previous = merged.get(chat.chatId)
        if (previous === undefined) merged.set(chat.chatId, { ...chat })
        else {
          previous.botMember = previous.botMember || chat.botMember
          previous.allowed = previous.allowed || chat.allowed
          previous.bound = previous.bound || chat.bound
          if (previous.name === '') previous.name = chat.name
        }
        const map = memberships.get(chat.chatId) ?? new Map<string, boolean>()
        map.set(bot.config.botId, chat.botMember)
        memberships.set(chat.chatId, map)
      }
    }
    return [...merged.values()].map(chat => {
      const bots = this.bots.map(bot => ({
        id: bot.config.botId,
        name: bot.config.botName,
        ...(bot.config.botOpenId === undefined ? {} : { openId: bot.config.botOpenId }),
        member: this.bots.length === 1 ? chat.botMember : memberships.get(chat.chatId)?.get(bot.config.botId) === true,
        bound: bot.registry.entries().some(([key]) => (key === chat.chatId || key.startsWith(`${chat.chatId}::`)) && bot.registry.hasGrant(key)),
      }))
      return { ...chat, botMember: bots.some(bot => bot.member), bound: bots.some(bot => bot.bound), bots }
    })
  }

  async groupDetail(chatId: string): Promise<{
    chatId: string
    chatType: 'group' | 'p2p'
    chatName?: string
    botMember: boolean
    bots: Array<{ id: string; name: string; openId?: string; member: boolean; bound: boolean }>
    sessions: Array<{ sessionId: string; at: number; source: string; current: boolean }>
  }> {
    const merged = new Map<string, { sessionId: string; at: number; source: string; current: boolean }>()
    const chatRows = await this.availableChats(false)
    const chatRow = chatRows.find(chat => chat.chatId === chatId)
    let chatName = ''
    let chatType: 'group' | 'p2p' = 'group'
    let botMember = false
    const details = await Promise.all(this.bots.map(bot => bot.groupDetail(chatId).catch(() => undefined)))
    for (const detail of details) {
      if (detail === undefined) continue
      if (detail.chatType === 'p2p') chatType = 'p2p'
      if (chatName === '' && detail.chatName !== undefined) chatName = detail.chatName
      botMember = botMember || detail.botMember
      for (const session of detail.sessions) {
        const previous = merged.get(session.sessionId)
        if (previous === undefined || session.at > previous.at) merged.set(session.sessionId, session)
        else if (session.current) previous.current = true
      }
    }
    const bots = chatType === 'p2p'
      ? this.bots.flatMap(bot => {
        const bound = bot.registry.entries().some(([key]) => (key === chatId || key.startsWith(`${chatId}::`)) && bot.registry.hasGrant(key))
        return bound
          ? [{
            id: bot.config.botId,
            name: bot.config.botName,
            ...(bot.config.botOpenId === undefined ? {} : { openId: bot.config.botOpenId }),
            member: true,
            bound: true,
          }]
          : []
      })
      : chatRow?.bots ?? []
    return {
      chatId,
      chatType,
      ...(chatName === '' ? {} : { chatName }),
      botMember,
      bots,
      sessions: [...merged.values()].sort((left, right) => right.at - left.at),
    }
  }

  bindingsForChat(chatId: string): Array<{ chatId: string; botId: string; botName: string; botIds: string[]; botNames: string[]; sessionId: string; source: string; at: number }> {
    return this.primary.registry.entries()
      .filter(([key]) => key === chatId || key.startsWith(`${chatId}::`))
      .map(([key, record]) => {
        const botIds = this.primary.registry.botIdsFor(key)
        return {
          chatId,
          botId: record.botId,
          botName: this.bots.find(bot => bot.config.botId === record.botId)?.config.botName ?? record.botId,
          botIds,
          botNames: botIds.map(id => this.bots.find(bot => bot.config.botId === id)?.config.botName ?? id),
          sessionId: record.sessionId ?? '',
          source: record.source,
          at: record.at,
        }
      })
  }

  async listTopics(chatId: string): Promise<Array<{ threadId: string; title: string; updatedAt: number }>> {
    return this.primary.listTopics(chatId)
  }

  async bindToSession(chatId: string, sessionId: string, botId?: string, threadId = ''): Promise<void> {
    await this.pick(botId).bindToSession(chatId, sessionId, threadId)
  }
  /** Every conversation bound to this Session, by name. */
  async listOwnedConversations(sessionId: string): Promise<Array<{ chatId: string; threadId: string; name: string }>> {
    const rows: Array<{ chatId: string; threadId: string; name: string }> = []
    for (const bot of this.bots) {
      for (const [, record] of bot.registry.entries()) {
        if (record.sessionId !== sessionId) continue
        const name = (await bot.chatName(record.chatId).catch(() => undefined)) ?? record.chatId
        rows.push({
          chatId: record.chatId,
          threadId: record.threadId ?? '',
          name: (record.threadId ?? '') === '' ? name : `${name} · 话题`,
        })
      }
    }
    return rows
  }

  /** Read the newest messages of a conversation this Session owns. */
  async readOwnedConversation(sessionId: string, query: string, limit: number): Promise<{
    chatId: string
    threadId: string
    chatName?: string
    messages: Array<{ sender: string; time: string; text: string; messageId: string }>
  }> {
    const target = await this.resolveOwnedConversation(sessionId, query)
    const owner = this.bots.find(bot => bot.registry.entries().some(([, record]) =>
      record.chatId === target.chatId && (record.threadId ?? '') === target.threadId))
    if (owner === undefined) throw new Error('that conversation is not bound to this Session')
    const messages = await owner.readMessages(target.chatId, target.threadId, limit)
    const chatName = await owner.chatName(target.chatId).catch(() => undefined)
    return {
      chatId: target.chatId,
      threadId: target.threadId,
      ...(chatName === undefined ? {} : { chatName }),
      messages: messages.map(row => ({
        sender: row.sender,
        time: row.time,
        text: row.text,
        messageId: row.messageId,
      })),
    }
  }

  /** The newest message this Session posted into one chat, if recent enough. */
  lastSend(sessionId: string, chatId: string): { chatId: string; threadId: string; messageId: string; at: number } | undefined {
    const entry = this.bots.map(bot => bot.lastSend(sessionId)).find(row => row !== undefined && row.chatId === chatId)
    if (entry === undefined || entry.messageId === undefined) return undefined
    return { chatId: entry.chatId, threadId: entry.threadId, messageId: entry.messageId, at: entry.at }
  }

  /** Recall the newest message this Session posted into one chat. */
  async withdrawLast(sessionId: string, chatId: string): Promise<boolean> {
    const entry = this.lastSend(sessionId, chatId)
    if (entry === undefined) return false
    const owner = this.bots.find(bot => bot.registry.entries().some(([, record]) =>
      record.chatId === entry.chatId && (record.threadId ?? '') === entry.threadId))
    if (owner === undefined) return false
    await owner.withdrawMessage(entry.messageId)
    owner.forgetLastSend(sessionId)
    return true
  }

  /** Resolve a name or id among the conversations this Session owns. */
  async resolveOwnedConversation(sessionId: string, query: string): Promise<{ chatId: string; threadId: string }> {
    const owned = this.bots.flatMap(bot => bot.registry.entries()
      .filter(([, record]) => record.sessionId === sessionId)
      .map(([, record]) => ({ chatId: record.chatId, threadId: record.threadId ?? '', bot })))
    if (owned.length === 0) throw new Error('this Session owns no Feishu conversation yet')
    const pick = (entry: { chatId: string; threadId: string }): { chatId: string; threadId: string } =>
      ({ chatId: entry.chatId, threadId: entry.threadId })
    const exact = owned.find(entry => entry.chatId === query || (entry.threadId !== '' && entry.threadId === query))
    if (exact !== undefined) return pick(exact)
    if (query === '') {
      if (owned.length === 1) return pick(owned[0]!)
      throw new Error(`which conversation? ${owned.map(entry => entry.chatId).join(', ')}`)
    }
    // Names come from the chat directory, so compare after resolving them.
    const names = await Promise.all(owned.map(async entry => ({
      entry,
      name: (await entry.bot.chatName(entry.chatId).catch(() => undefined)) ?? '',
    })))
    const byName = names.find(row => row.name !== '' && row.name === query)
      ?? names.find(row => row.name !== '' && row.name.includes(query))
    if (byName !== undefined) return pick(byName.entry)
    throw new Error(`no owned conversation matches "${query}"`)
  }

  /**
   * Post one message from a Session into a conversation it already owns.
   *
   * The binding check is the authorization: a Session may only speak into its
   * own conversations, so this cannot be used to message an arbitrary group.
   */
  async sendToChat(input: { sessionId: string; chatId: string; threadId?: string; text: string }): Promise<{ messageId?: string; chatName?: string }> {
    const threadId = input.threadId ?? ''
    const owner = this.bots.find(bot => bot.registry.entries().some(([, record]) =>
      record.chatId === input.chatId
      && (record.threadId ?? '') === threadId
      && record.sessionId === input.sessionId))
    if (owner === undefined) {
      throw Object.assign(new Error('this session does not own that conversation'), { code: 'NOT_BOUND' })
    }
    const result = await owner.sendManual({
      chatId: input.chatId,
      threadId,
      text: input.text,
      sessionId: input.sessionId,
    })
    return { ...result, botId: owner.config.botId } as { messageId?: string; chatName?: string }
  }


  async unbindChat(chatId: string, botId?: string, threadId?: string): Promise<boolean> {
    return this.pick(botId).unbindChat(chatId, threadId)
  }

  async bindChat(chatId: string, sessionId: string, botId?: string, threadId = ''): Promise<void> {
    await this.pick(botId).bindChat(chatId, sessionId, 'manual', threadId)
  }

  async assertBindableChat(chatId: string, botId?: string): Promise<void> {
    await this.pick(botId).assertBindableChat(chatId)
  }

  async allowChat(chatId: string, kind: 'group' | 'p2p' = 'group'): Promise<boolean> {
    return this.primary.allowChat(chatId)
  }

  isBotSession(sessionId: string): boolean {
    return this.bots.some(bot => bot.isBotSession(sessionId))
  }

  /** True while this Session is mid-turn on a Feishu prompt from this exact chat. */
  isAnsweringFeishuTurn(sessionId: string, chatId: string): boolean {
    return this.bots.some(bot => bot.pending.get(sessionId)?.chatId === chatId)
  }

  seedHandoffSession(sessionId: string, title: string, botId?: string): void {
    this.pick(botId).seedHandoffSession(sessionId, title)
  }

  applyPermissionPreset(sessionId: string, botId?: string): void {
    this.pick(botId).applyPermissionPreset(sessionId)
  }

  chatName(chatId: string, botId?: string): Promise<string | undefined> {
    return this.pick(botId).chatName(chatId)
  }
}

/** Services required by the bridge. */
export const inject = ['subprocess', 'sessionController', 'sessionProjections', 'tools', 'sessions', 'permissionPresets', 'webServer']


/**
 * Mount the bridge.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {unknown} config
 */
export async function apply(ctx: HostContext, config: unknown): Promise<void> {
  await ctx.sessionProjections.register(taskProjection)
  await ctx.sessionProjections.register(artifactsProjection)
  const base = normalizeConfig(config)
  const sharedRegistry = new BindingRegistry(base.stateDir, base.bots[0]?.id ?? base.botId)
  const sharedSeen = new SeenStore(join(base.stateDir, 'seen.jsonl'), { logger: ctx.logger })
  const sharedChats = new ChatDirectory(base.stateDir)
  const botNames = new Map(base.bots.map(bot => [bot.id, bot.name]))
  let notifyStatus: (() => void) | undefined
  // Held by reference so the seam can appear after the inject callback resolves,
  // without any bot reading an undeclared service off its context.
  const seam: SubagentSeam = { current: undefined }
  const bots = base.bots.map((bot, index) => new FeishuBot(ctx, {
    ...base,
    botId: bot.id,
    botName: bot.name,
    ...(bot.openId === undefined ? { botOpenId: undefined } : { botOpenId: bot.openId }),
    ...(bot.profile === undefined ? { larkProfile: undefined } : { larkProfile: bot.profile }),
    allowChats: bot.allowChats,
    approveUsers: bot.approveUsers,
    permissionPreset: bot.permissionPreset,
  }, { registry: sharedRegistry, seen: sharedSeen, chats: sharedChats, botNames, isPrimary: index === 0, onStatusChange: () => notifyStatus?.(), subagents: seam }))
  // The subagent seam is optional: bind it only when the host exposes it, so
  // long tasks keep working in the main Session when it is absent.
  ctx.effect(() => {
    ctx.inject(['subagents'], (scope: HostContext) => {
      seam.current = scope.subagents
      return () => { seam.current = undefined }
    })
  }, 'feishu-bot: subagent seam')
  const host = new BotHost(ctx, base, bots)
  notifyStatus = () => host.notifyBindings()
  sharedRegistry.onChange = () => host.notifyBindings()
  ctx.effect(() => () => { void host.dispose() }, 'habo-assistant: lifecycle')
  registerBindTool(ctx, host)
  registerSendTool(ctx, host)
  registerReadTool(ctx, host)
  registerListTool(ctx, host)
  registerBindingInfoTool(ctx, host)
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/feishu-bot/api',
    handler: (req, res) => {
      void handleFeishuApi(req, res, host).catch(error => {
        sendJson(res, 500, { ok: false, error: String(error) })
      })
    },
  }), 'feishu-bot: api route')
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/feishu-bot/events',
    handler: (req, res) => { host.serveEvents(req, res) },
  }), 'feishu-bot: event route')
  void host.start()
}

/**
 * Static guidance for answering Feishu messages. Kept in a tool description —
 * visible every request without entering the transcript — because per-message
 * headers would repeat it forever and a system-prompt section is the cached
 * prefix (changing it per turn would invalidate the whole prompt cache).
 */
function feishuReplyGuidance(config: Config): string {
  const parts: string[] = []
  if (config.replyGuidelines.trim() !== '') parts.push(`Feishu reply requirements: ${config.replyGuidelines.trim()}`)
  parts.push('The message header names the scene: 飞书群 / 飞书群话题 → answer for the group members; 飞书私聊 → a one-to-one chat, do not use 「各位」「群里」. The final answer is delivered back to that chat automatically — do not call this tool to repeat it.')
  if (config.delegateGuidance.trim() !== '') parts.push(`Delegation: ${config.delegateGuidance.trim()}`)
  return parts.join(' ')
}

/** Let the current Session hand a group to itself, or to a fork of itself. */
/**
 * Let the agent post into a Feishu conversation this Session owns.
 *
 * The user asks in natural language and the model composes the actual group
 * message, which is why this is a tool rather than a client-side forward.
 */
export function registerSendTool(ctx: HostContext, bot: BotHost): void {
  ctx.effect(() => ctx.tools.register({
    name: 'feishu_send_to_chat',
    description: `Post a message into a Feishu group or topic that this Session already owns. Use it when the user explicitly asks you to say something to that group, or to ask the people there a question. Do NOT use it to answer a question that has just been sent to you from a Feishu group — your final reply is delivered to that group automatically, so calling this would post the answer twice. The chat can be given by name (as shown in the conversation info panel) or by id. Write for people, not for a log: lead with the conclusion, use 3-5 short bullet points, keep it under 300 characters, and never wrap fewer than three lines in a code block. ${feishuReplyGuidance(bot.config)}`,
    parameters: {
      chat: {
        type: 'string',
        required: true,
        description: 'Group name, chat id (oc_...), or topic id (omt_...) of a conversation bound to this Session.',
      },
      text: {
        type: 'string',
        required: true,
        description: 'The message body to post. Write it as the final wording for a group of people: conclusion first, short bullets, no tool receipts, no message ids, no raw logs.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          chatId: { type: 'string' },
          threadId: { type: 'string' },
          chatName: { type: 'string' },
          messageId: { type: 'string' },
          deduplicated: { type: 'boolean' },
        },
        required: ['chatId', 'threadId'],
      },
      render: (_args: unknown, value: { chatId: string; threadId: string; chatName?: string; deduplicated?: boolean }) => [{
        type: 'text',
        text: value.deduplicated === true
          ? `Not posted: this turn is answering a Feishu message from ${value.chatName ?? value.chatId}, and its final answer is delivered there automatically. Do not call this tool again; just write the final answer.`
          : `Posted to ${value.chatName ?? value.chatId}${value.threadId === '' ? '' : ` (topic ${value.threadId})`}.`,
      }],
    },
    presentCall: (args: { chat?: string; text?: string }) => ({
      card: 'generic',
      title: 'Send to Feishu group',
      kind: 'other',
      rawInput: args,
    }),
    async execute(args: { chat?: unknown; text?: unknown }, exec: { agent?: { session?: { id?: string } } }) {
      const sessionId = exec.agent?.session?.id
      if (typeof sessionId !== 'string' || sessionId === '') throw new Error('feishu_send_to_chat requires an owning Session')
      const text = typeof args.text === 'string' ? args.text.trim() : ''
      if (text === '') throw new Error('text is required')
      const target = await bot.resolveOwnedConversation(sessionId, typeof args.chat === 'string' ? args.chat.trim() : '')
      if (bot.isAnsweringFeishuTurn(sessionId, target.chatId)) {
        // This turn's final answer is auto-delivered to the same chat. Posting
        // here would deliver it twice, so accept the call without sending and
        // let the model go straight to its final answer.
        return { chatId: target.chatId, threadId: target.threadId, deduplicated: true }
      }
      const sent = await bot.sendToChat({ sessionId, chatId: target.chatId, threadId: target.threadId, text })
      return {
        chatId: target.chatId,
        threadId: target.threadId,
        ...(sent.chatName === undefined ? {} : { chatName: sent.chatName }),
        ...(sent.messageId === undefined ? {} : { messageId: sent.messageId }),
      }
    },
  }), 'feishu-bot: send tool')
}

/**
 * Let the agent read a bound group's recent messages.
 *
 * Reading is separate from posting: the model may want the group's context to
 * answer here, and only sometimes to speak there.
 */
/** List the conversations this Session owns, so the model can pick one by name. */
function registerListTool(ctx: HostContext, bot: BotHost): void {
  ctx.effect(() => ctx.tools.register({
    name: 'feishu_list_chats',
    description: 'List the Feishu groups and topics this Session is bound to. Call it before feishu_read_chat or feishu_send_to_chat when you are not sure of the exact group name.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          chats: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                chatId: { type: 'string' },
                threadId: { type: 'string' },
                name: { type: 'string' },
              },
              required: ['chatId', 'threadId', 'name'],
            },
          },
        },
        required: ['chats'],
      },
      render: (_args: unknown, value: { chats: unknown[] }) => [{
        type: 'text',
        text: value.chats.length === 0
          ? 'This Session owns no Feishu conversation yet.'
          : `${value.chats.length} conversation(s) bound to this Session.`,
      }],
    },
    presentCall: () => ({ card: 'generic', title: 'List Feishu groups', kind: 'fetch' }),
    async execute(_args: unknown, exec: { agent?: { session?: { id?: string } } }) {
      const sessionId = exec.agent?.session?.id
      if (typeof sessionId !== 'string' || sessionId === '') throw new Error('feishu_list_chats requires an owning Session')
      return { chats: await bot.listOwnedConversations(sessionId) }
    },
  }), 'feishu-bot: list tool')
}

function registerReadTool(ctx: HostContext, bot: BotHost): void {
  ctx.effect(() => ctx.tools.register({
    name: 'feishu_read_chat',
    description: 'Read the most recent messages of a Feishu group or topic that this Session owns. Use it to pick up what people said in that group before answering here, or to decide whether it is worth posting there. Reading never posts anything and never changes the binding.',
    parameters: {
      chat: {
        type: 'string',
        required: true,
        description: 'Group name, chat id (oc_...), or topic id (omt_...) of a conversation bound to this Session.',
      },
      limit: {
        type: 'number',
        required: false,
        description: 'How many recent messages to read, newest last. Default 10, maximum 50.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          chatId: { type: 'string' },
          threadId: { type: 'string' },
          chatName: { type: 'string' },
          messages: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                sender: { type: 'string' },
                time: { type: 'string' },
                text: { type: 'string' },
                messageId: { type: 'string' },
              },
              required: ['sender', 'time', 'text'],
            },
          },
        },
        required: ['chatId', 'threadId', 'messages'],
      },
      // The rendered text is what the model reads, so it must carry the messages
      // themselves — a bare count would make the tool useless.
      render: (_args: unknown, value: {
        chatName?: string
        chatId: string
        messages: Array<{ sender: string; time: string; text: string }>
      }) => [{
        type: 'text',
        text: value.messages.length === 0
          ? `${value.chatName ?? value.chatId} 最近没有可读消息。`
          : [
            `${value.chatName ?? value.chatId} · 最近 ${value.messages.length} 条（旧→新）`,
            ...value.messages.map(row => `${row.time.slice(11, 16)} ${row.sender || '未知'}: ${row.text.slice(0, 300)}`),
          ].join('\n'),
      }],
    },
    presentCall: (args: { chat?: string; limit?: number }) => ({
      card: 'generic',
      title: 'Read Feishu group',
      kind: 'fetch',
      rawInput: args,
    }),
    presentResult: (value: {
      chatName?: string
      chatId: string
      messages: Array<{ sender: string; time: string; text: string }>
    }) => ({
      card: 'generic',
      title: `${value.chatName ?? value.chatId} · 最近 ${value.messages.length} 条`,
      content: [{
        type: 'text',
        text: [
          '| 时间 | 发言人 | 内容 |',
          '| --- | --- | --- |',
          ...value.messages.map(row => `| ${row.time.slice(11, 16)} | ${row.sender || '未知'} | ${row.text.replace(/\|/g, '\\|').slice(0, 200)} |`),
        ].join('\n'),
      }],
    }),
    async execute(args: { chat?: unknown; limit?: unknown }, exec: { agent?: { session?: { id?: string } } }) {
      const sessionId = exec.agent?.session?.id
      if (typeof sessionId !== 'string' || sessionId === '') throw new Error('feishu_read_chat requires an owning Session')
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : 10
      const read = await bot.readOwnedConversation(sessionId, typeof args.chat === 'string' ? args.chat.trim() : '', limit)
      return {
        chatId: read.chatId,
        threadId: read.threadId,
        ...(read.chatName === undefined ? {} : { chatName: read.chatName }),
        messages: read.messages,
      }
    },
  }), 'feishu-bot: read tool')
}

function registerBindTool(ctx: HostContext, bot: BotHost): void {
  ctx.effect(() => ctx.tools.register({
    name: 'feishu_bind_chat',
    description: 'Bind a Feishu group chat or one of its topics to a DSH Session so future @bot messages continue there. Call when the user asks to talk with people in a Feishu group from here. mode=handoff (default) creates a small new Session with the provided summary; new creates an empty Session; current reuses this Session; fork copies the full history (slow when this Session is large).',
    parameters: {
      chat_id: {
        type: 'string',
        required: true,
        description: 'Feishu group chat id (oc_...).',
      },
      mode: {
        type: 'string',
        required: false,
        enum: ['handoff', 'new', 'current', 'fork'],
        description: 'handoff (default) creates a new Session with the summary; new creates an empty Session; current keeps this Session; fork copies the full history.',
      },
      handoff: {
        type: 'string',
        required: false,
        description: 'Compact context summary for mode=handoff; a few sentences are enough.',
      },
      bot: {
        type: 'string',
        required: false,
        description: 'Bot id/name/open_id when multiple Feishu bots are configured; defaults to the primary bot.',
      },
      thread_id: {
        type: 'string',
        required: false,
        description: 'Optional Feishu topic id (omt_...). Omit to bind the group main conversation.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          chatId: { type: 'string' },
          threadId: { type: 'string' },
          sessionId: { type: 'string' },
          mode: { type: 'string' },
        },
        required: ['chatId', 'threadId', 'sessionId', 'mode'],
      },
      render: (_args: unknown, value: { chatId: string; sessionId: string; mode: string }) => [{
        type: 'text',
        text: `Feishu group ${value.chatId} is now bound to ${value.sessionId} (${value.mode}).`,
      }],
    },
    presentCall: (args: { chat_id?: string; thread_id?: string; mode?: string }) => ({
      card: 'generic',
      title: 'Bind Feishu group',
      kind: 'other',
      rawInput: args,
    }),
    async execute(args: { chat_id?: unknown; thread_id?: unknown; mode?: unknown; handoff?: unknown; bot?: unknown }, exec: { agent?: { session?: { id?: string } } }) {
      const chatId = typeof args.chat_id === 'string' ? args.chat_id.trim() : ''
      if (!/^oc_[A-Za-z0-9]+$/.test(chatId)) throw new Error('chat_id must be a Feishu group id (oc_...)')
      const botId = typeof args.bot === 'string' ? args.bot.trim() : ''
      const threadId = typeof args.thread_id === 'string' ? args.thread_id.trim() : ''
      if (threadId !== '' && !/^omt_[A-Za-z0-9]+$/.test(threadId)) throw new Error('thread_id must be a Feishu topic id (omt_...)') 
      await bot.assertBindableChat(chatId, botId)
      const current = exec.agent?.session?.id
      if (typeof current !== 'string') throw new Error('feishu_bind_chat requires an owning Session')
      if (bot.isBotSession(current)) throw new Error('this Session is already a Feishu bot Session')
      const mode = args.mode === 'current' || args.mode === 'fork' || args.mode === 'new' ? args.mode : 'handoff'
      const handoff = typeof args.handoff === 'string' ? args.handoff.trim() : ''
      await bot.allowChat(chatId)
      let sessionId = current
      const groupTitle = await bot.chatName(chatId, botId)
      const title = threadId !== ''
        ? topicSessionTitle(groupTitle ?? '', handoff)
        : groupTitle === undefined || groupTitle === '' ? `飞书·${chatId.slice(-8)}` : `飞书·${groupTitle}`
      if (mode === 'fork') {
        const forked = await bot.ctx.sessionController.fork({ sessionId: current })
        sessionId = forked.sessionId
        bot.applyPermissionPreset(sessionId, botId)
        await bot.ctx.sessionController.rename({ sessionId, title }).catch(() => {})
      } else if (mode === 'new' || mode === 'handoff') {
        const created = await bot.ctx.sessionController.create(
          bot.config.workspaceId === undefined
            ? { cwd: bot.config.cwd }
            : { workspaceId: bot.config.workspaceId },
        )
        sessionId = created.sessionId
        bot.applyPermissionPreset(sessionId, botId)
        await bot.ctx.sessionController.rename({ sessionId, title }).catch(() => {})
        if (mode === 'handoff' && handoff !== '') {
          const resolved = await bot.ctx.sessionController.resolveAgent(sessionId)
          resolved.agent?.inject({
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: handoff }],
            source: { kind: 'user' },
          })
        }
      }
      await bot.bindChat(chatId, sessionId, botId, threadId)
      if (mode === 'handoff') bot.seedHandoffSession(sessionId, title, botId)
      return { chatId, threadId, sessionId, mode }
    },
  }), 'feishu-bot: bind tool')
}


/** Read-only tool: let a bound session answer which bots own a group. */
function registerBindingInfoTool(ctx: HostContext, host: BotHost): void {
  ctx.effect(() => ctx.tools.register({
    name: 'feishu_group_bindings',
    description: 'List the Feishu bots currently bound to one group chat, including the session each bot routes into. Use this when asked how many bots are in the group or which bot owns it.',
    parameters: {
      chat_id: {
        type: 'string',
        required: true,
        description: 'Feishu group chat id (oc_...), usually the 群ID in the prompt header.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          chatId: { type: 'string' },
          bindings: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                chatId: { type: 'string' },
                botId: { type: 'string' },
                botName: { type: 'string' },
                botIds: { type: 'array', items: { type: 'string' } },
                botNames: { type: 'array', items: { type: 'string' } },
                sessionId: { type: 'string' },
                source: { type: 'string' },
                at: { type: 'number' },
              },
              required: ['chatId', 'botId', 'botName', 'botIds', 'botNames', 'sessionId', 'source', 'at'],
            },
          },
        },
        required: ['chatId', 'bindings'],
      },
      render: (_args: unknown, value: { bindings: Array<{ botName: string; botNames: string[]; sessionId: string }> }) => [{
        type: 'text',
        text: value.bindings.length === 0
          ? 'No Feishu bots are bound to this group.'
          : value.bindings.map(binding => `${binding.botNames.join(', ')} -> ${binding.sessionId}`).join('\n'),
      }],
    },
    async execute(args: { chat_id?: unknown }) {
      const chatId = typeof args.chat_id === 'string' ? args.chat_id.trim() : ''
      if (!/^oc_[A-Za-z0-9]+$/.test(chatId)) throw new Error('chat_id must be a Feishu group id (oc_...)')
      return { chatId, bindings: host.bindingsForChat(chatId) }
    },
  }), 'habo-assistant: group bindings tool')
}

/** Read a small JSON request body. */
async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += buffer.length
    if (size > 64 * 1024) throw new Error('request body is too large')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return {}
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('request body must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  if (res.writableEnded) return
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(value))
}

/** Web UI bridge for listing groups and binding the current Session. */
async function handleFeishuApi(req: IncomingMessage, res: ServerResponse, bot: BotHost): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const method = req.method ?? 'GET'
  const refresh = url.searchParams.get('refresh') === '1'
  if (method === 'GET') {
    if (url.searchParams.get('action') === 'health') {
      sendJson(res, 200, { ok: true, value: bot.status() })
      return
    }
    if (url.searchParams.get('action') === 'stats') {
      sendJson(res, 200, { ok: true, value: bot.stats() })
      return
    }
    if (url.searchParams.get('action') === 'senders') {
      sendJson(res, 200, { ok: true, value: { senders: bot.senderReport() } })
      return
    }
    if (url.searchParams.get('action') === 'chats') {
      sendJson(res, 200, { ok: true, value: { chats: await bot.availableChats(refresh) } })
      return
    }
    if (url.searchParams.get('action') === 'topics') {
      const chatId = url.searchParams.get('chatId') ?? ''
      if (!/^oc_[A-Za-z0-9]+$/.test(chatId)) {
        sendJson(res, 400, { ok: false, error: 'chatId must be a Feishu group id (oc_...)' })
        return
      }
      sendJson(res, 200, { ok: true, value: { topics: await bot.listTopics(chatId) } })
      return
    }
    if (url.searchParams.get('action') === 'group') {
      const chatId = url.searchParams.get('chatId') ?? ''
      if (!/^oc_[A-Za-z0-9]+$/.test(chatId)) {
        sendJson(res, 400, { ok: false, error: 'chatId must be a Feishu group id (oc_...)' })
        return
      }
      sendJson(res, 200, { ok: true, value: await bot.groupDetail(chatId) })
      return
    }
    sendJson(res, 200, { ok: true, value: await bot.bindingStatus(refresh) })
    return
  }
  if (method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method not allowed' })
    return
  }
  let body: Record<string, unknown>
  try {
    body = await readJsonBody(req)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String(error) })
    return
  }
  const action = typeof body.action === 'string' ? body.action : ''
  const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : ''
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
  const botId = typeof body.botId === 'string' ? body.botId.trim() : ''
  const threadId = typeof body.threadId === 'string' ? body.threadId.trim() : undefined
  if (action === 'bind') {
    if (chatId === '' || sessionId === '') {
      sendJson(res, 400, { ok: false, error: 'chatId and sessionId are required' })
      return
    }
    await bot.bindToSession(chatId, sessionId, botId, threadId ?? '')
    sendJson(res, 200, { ok: true, value: await bot.bindingStatus(true) })
    return
  }
  if (action === 'lastSend') {
    const sessionId = url.searchParams.get('sessionId') ?? ''
    const chatId = url.searchParams.get('chatId') ?? ''
    if (sessionId === '' || chatId === '') {
      sendJson(res, 400, { ok: false, error: 'sessionId and chatId are required' })
      return
    }
    const entry = bot.lastSend(sessionId, chatId)
    sendJson(res, 200, { ok: true, value: entry === undefined ? { sent: false } : { sent: true, ...entry } })
    return
  }
  if (action === 'sendToChat') {
    const text = typeof body.text === 'string' ? body.text : ''
    if (chatId === '' || sessionId === '') {
      sendJson(res, 400, { ok: false, error: 'chatId and sessionId are required' })
      return
    }
    if (text.trim() === '') {
      sendJson(res, 400, { ok: false, error: 'text is required' })
      return
    }
    try {
      const value = await bot.sendToChat({ sessionId, chatId, threadId: threadId ?? '', text })
      sendJson(res, 200, { ok: true, value })
    } catch (error) {
      const code = (error as { code?: string }).code === 'NOT_BOUND' ? 403 : 400
      sendJson(res, code, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (action === 'withdrawLast') {
    if (sessionId === '' || chatId === '') {
      sendJson(res, 400, { ok: false, error: 'sessionId and chatId are required' })
      return
    }
    try {
      const recalled = await bot.withdrawLast(sessionId, chatId)
      sendJson(res, 200, { ok: true, value: { recalled } })
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (action === 'unbind') {
    if (chatId === '') {
      sendJson(res, 400, { ok: false, error: 'chatId is required' })
      return
    }
    await bot.unbindChat(chatId, botId, threadId)
    sendJson(res, 200, { ok: true, value: await bot.bindingStatus(true) })
    return
  }
  sendJson(res, 400, { ok: false, error: 'unknown action' })
}
