import { create } from 'zustand'
import { showToast } from '../../components/base/toastState.js'
import { getAbortReason, throwIfAborted } from '../../utils/abort.js'
import { createId } from '../../utils/id.js'
import { ApiError, streamMessage } from '../api/client.js'
import {
  CLIENT_SEARCH_TOOL,
  CLIENT_STS2_TOOL,
  IS_OPENCODE,
  isChatModelId,
  modelRequiresThinking,
  modelSupportsImages,
  type ChatModelId,
} from '../api/provider.js'
import { defaultSystemPrompt } from './systemPrompt.js'
import { getExtractedFile } from '../extractedFiles.js'
import { getInlineFile } from '../inlineFiles.js'
import { searchWeb, type SearchResult } from '../api/search.js'
import { querySts2, type Sts2CardLevel, type Sts2CardTemplate } from '../api/sts2.js'
import type {
  AssistantBlockParam,
  ClientToolResultBlockParam,
  CreateMessageRequest,
  MessageParam,
  WebSearchResult,
} from '../api/types.js'
import { extractFileIds, getFileErrorCode, isRetryableApiError } from '../api/errors.js'
import {
  cancelUpload,
  checkImageFileIds,
  describeUploadError,
  uploadAttachment,
  useUploads,
} from '../attachments.js'
import { useSettings } from '../settings.js'
import { appendBranch, getVisibleMessages, normalizeSession, selectVersion } from './branches.js'
import * as db from './db.js'
import {
  clearAllDrafts,
  clearDraft,
  clearSentDraft,
  getDraft,
  prepareDraftMessage,
} from './drafts.js'
import { createLatestReminder } from './latestReminder.js'
import {
  applyEvent,
  canContinueReply,
  getContextRounds,
  settleReply,
  toRequestMessages,
} from './reply.js'
import {
  toSessionSummary,
  type AssistantMessage,
  type FileAttachment,
  type Message,
  type Session,
  type SessionSummary,
  type UserMessage,
} from './types.js'

const selectedModel = (snapshot?: string | null): ChatModelId => {
  if (snapshot && isChatModelId(snapshot)) {
    return snapshot
  }
  return useSettings.getState().chatModel
}

/** GLM-5.3 不接受图片。返回 true 表示已拦截并提示。 */
const refuseImages = (model: string | null | undefined, files: { isImage: boolean }[]) => {
  if (modelSupportsImages(selectedModel(model)) || !files.some((file) => file.isImage)) {
    return false
  }
  showToast({ key: 'glmImagesUnsupported' })
  return true
}
/** 每次请求使用的系统提示词：优先用户自定义，否则按深度思考开关生成默认值 */
const resolveSystemPrompt = (thinking: boolean): string => {
  const custom = useSettings.getState().systemPrompt?.trim()
  return custom || defaultSystemPrompt(thinking)
}
/** 保留最近打开的详情；当前会话、生成中及尚未成功保存的会话不淘汰。 */
const SESSION_CACHE_LIMIT = 5
/** 安全审核固定开启，所有请求都走扩展模式 */
const SAFETY_CHECK = { level: 'high' } as const
/** 服务端判定 file_id 失效后，重新补传并重发的最多次数（不含首次请求） */
const FILE_RETRY_LIMIT = 2
/** 退避基数，第 n 次重试等待 2^n 倍；连续失败达到上限就放弃，把原始报错展示出来 */
const FILE_RETRY_BASE_DELAY = 1000

/** 搜索/杀戮尖塔开关控制声明哪些工具；OpenCode 由前端执行后回传 tool_result。 */
const serverTools = (search: boolean, sts2: boolean): CreateMessageRequest['tools'] => {
  if (IS_OPENCODE) {
    const tools: CreateMessageRequest['tools'] = []
    if (search) {
      tools.push(CLIENT_SEARCH_TOOL)
    }
    if (sts2) {
      tools.push(CLIENT_STS2_TOOL)
    }
    return tools
  }
  const tools: CreateMessageRequest['tools'] = [
    { type: 'deepseek_read_url', name: 'deepseek_read_url' },
  ]
  if (search) {
    tools.push({ type: 'deepseek_web_search', name: 'deepseek_web_search' })
  }
  return tools
}

/** 允许自动补标题的请求；手动重命名后取消本轮标题写入，包含主动清空标题的情况。 */
const titleRequests = new Set<AbortController>()

type ChatState = {
  ready: boolean
  initError: boolean
  /** 历史导入或全部删除期间锁定交互，提交成功前仍展示原有记录。 */
  importingHistory: boolean
  /** 仅列表元数据，按 updatedAt 降序；流式消息更新不会改变此数组。 */
  sessions: SessionSummary[]
  sessionCache: Record<string, Session>
  sessionLoadErrors: Record<string, boolean>
  sessionSaveErrors: Record<string, boolean>
  /** null 表示新对话（欢迎页） */
  activeId: string | null
  /** 正在生成回复的会话 */
  streaming: Record<string, AbortController>
}

export const useChatStore = create<ChatState>(() => ({
  ready: false,
  initError: false,
  importingHistory: false,
  sessions: [],
  sessionCache: {},
  sessionLoadErrors: {},
  sessionSaveErrors: {},
  activeId: null,
  streaming: {},
}))

const { getState: get, setState: set } = useChatStore

const sortSessions = (sessions: SessionSummary[]) =>
  [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)

const getSession = (id: string) => {
  const cache = get().sessionCache
  return Object.hasOwn(cache, id) ? cache[id] : undefined
}

const getStreamController = (id: string) => {
  const streams = get().streaming
  return Object.hasOwn(streams, id) ? streams[id] : undefined
}

const sameSummary = (a: SessionSummary, b: SessionSummary) =>
  a.title === b.title && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt

const sessionAccess = new Map<string, number>()
const unsavedSessions = new Set<string>()
/** 保存失败时保留原件，重试成功后才释放。 */
const pendingFiles = new Map<string, db.StoredFile[]>()
const deletingSessions = new Set<string>()
const deletionTasks = new Set<Promise<boolean>>()
const streamFlushes = new Map<string, () => void>()
let accessSequence = 0
let historyEpoch = 0
let initTask: Promise<void> | undefined
const sessionLoads = new Map<string, { promise: Promise<void> }>()

const touchSession = (id: string) => sessionAccess.set(id, ++accessSequence)

const trimSessionCache = () => {
  const state = get()
  const ids = Object.keys(state.sessionCache)
  if (ids.length <= SESSION_CACHE_LIMIT) {
    return
  }
  const removable = ids
    .filter(
      (id) =>
        id !== state.activeId &&
        !Object.hasOwn(state.streaming, id) &&
        !unsavedSessions.has(id) &&
        !deletingSessions.has(id)
    )
    .sort((a, b) => (sessionAccess.get(a) ?? 0) - (sessionAccess.get(b) ?? 0))
  const evicted = new Set(removable.slice(0, ids.length - SESSION_CACHE_LIMIT))
  for (const id of evicted) {
    sessionAccess.delete(id)
  }
  if (evicted.size > 0) {
    set({
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([id]) => !evicted.has(id))
      ),
    })
  }
}

const updateSession = (id: string, update: (session: Session) => Session) =>
  set((state) => {
    const previous = Object.hasOwn(state.sessionCache, id) ? state.sessionCache[id] : undefined
    if (!previous) {
      return state
    }
    const session = update(previous)
    if (session === previous) {
      return state
    }
    return {
      sessionCache: { ...state.sessionCache, [id]: session },
      sessions: sameSummary(previous, session)
        ? state.sessions
        : sortSessions(
            state.sessions.map((summary) =>
              summary.id === id ? toSessionSummary(session) : summary
            )
          ),
    }
  })

const updateReply = (sessionId: string, reply: AssistantMessage) =>
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.id === reply.id
        ? { ...reply, parentId: message.parentId, selectedChildId: message.selectedChildId }
        : message
    ),
  }))

const persist = (sessionId: string) => {
  const session = getSession(sessionId)
  if (session) {
    unsavedSessions.add(sessionId)
    if (deletingSessions.has(sessionId)) {
      return
    }
    const epoch = historyEpoch
    const files = pendingFiles.get(sessionId)
    void db
      .saveSession(session, files)
      .then(() => {
        if (epoch !== historyEpoch || !getSession(sessionId)) {
          return
        }
        if (pendingFiles.get(sessionId) === files) {
          pendingFiles.delete(sessionId)
        }
        if (getSession(sessionId) === session) {
          unsavedSessions.delete(sessionId)
          set((state) => ({
            sessionSaveErrors: Object.fromEntries(
              Object.entries(state.sessionSaveErrors).filter(([id]) => id !== sessionId)
            ),
          }))
          trimSessionCache()
        }
      })
      .catch((error: unknown) => {
        db.reportStorageError('save session')(error)
        if (epoch === historyEpoch && getSession(sessionId)) {
          set((state) => ({
            sessionSaveErrors: { ...state.sessionSaveErrors, [sessionId]: true },
          }))
        }
      })
  }
}

export const retrySaveSessions = () => {
  if (!get().importingHistory) {
    unsavedSessions.forEach(persist)
  }
}

/** 离开前先合并尚未绘制的增量；隐藏期间浏览器可能暂停动画帧。 */
export const bindChatPersistence = () => {
  const save = () => {
    if (get().importingHistory) {
      return
    }
    for (const [id, flush] of streamFlushes) {
      flush()
      persist(id)
    }
    for (const id of unsavedSessions) {
      if (!streamFlushes.has(id)) {
        persist(id)
      }
    }
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      save()
    }
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', save)
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('pagehide', save)
  }
}

/** 按当前开关创建回复：深度思考对应 thinking，搜索/杀戮尖塔控制工具声明。 */
const createReply = (force?: { search?: boolean; sts2?: boolean }): AssistantMessage => {
  const { thinking, search, sts2, thinkingEffort } = useSettings.getState()
  const model = selectedModel()
  return {
    id: createId(),
    role: 'assistant',
    createdAt: Date.now(),
    model,
    thinking: modelRequiresThinking(model) || thinking,
    thinkingEffort,
    search: force?.search ?? search,
    sts2: force?.sts2 ?? sts2,
    prefix: true,
    status: 'pending',
    blocks: [],
  }
}

/** 仍在生成中的回复（页面关闭或导出时未结束）按「已停止」处理 */
const settleInterrupted = (session: Session): Session => {
  if (
    !session.messages.some(
      (m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
    )
  ) {
    return session
  }
  return {
    ...session,
    messages: session.messages.map((m) =>
      m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
        ? settleReply(m, 'stopped', session.updatedAt)
        : m
    ),
  }
}

export const initChat = (): Promise<void> => {
  if (get().ready) {
    return Promise.resolve()
  }
  if (initTask) {
    return initTask
  }
  const epoch = historyEpoch
  set({ initError: false })
  initTask = (async () => {
    try {
      const summaries = await db.loadSessionSummaries()
      if (epoch === historyEpoch) {
        set({ ready: true, sessions: sortSessions(summaries) })
      }
    } catch (error) {
      if (epoch === historyEpoch) {
        set({ initError: true })
        db.reportStorageError('read local sessions')(error)
      }
    } finally {
      if (epoch === historyEpoch) {
        initTask = undefined
      }
    }
  })()
  return initTask
}

/** 同一会话合并并发读取；切换只改变 activeId，旧请求不会把界面切回去。 */
const ensureSessionLoaded = (id: string): Promise<void> => {
  if (getSession(id)) {
    return Promise.resolve()
  }
  const pending = sessionLoads.get(id)
  if (pending) {
    return pending.promise
  }
  const epoch = historyEpoch
  set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: false } }))
  const load = { promise: Promise.resolve() }
  sessionLoads.set(id, load)
  load.promise = (async () => {
    try {
      const stored = await db.loadSession(id)
      if (epoch !== historyEpoch || sessionLoads.get(id) !== load) {
        return
      }
      const summary = get().sessions.find((session) => session.id === id)
      if (!summary) {
        return
      }
      if (!stored) {
        throw new Error(`Session ${id} is missing from local storage`)
      }
      const settled = settleInterrupted(normalizeSession(stored))
      // 读取期间可能已在列表重命名，保留最新元数据，不能让旧读取覆盖它。
      const session = sameSummary(settled, summary) ? settled : { ...settled, ...summary }
      touchSession(id)
      set((state) => ({ sessionCache: { ...state.sessionCache, [id]: session } }))
      if (session !== stored) {
        persist(id)
      }
      trimSessionCache()
    } catch (error) {
      if (epoch === historyEpoch && sessionLoads.get(id) === load) {
        set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: true } }))
        db.reportStorageError('read session')(error)
      }
    } finally {
      if (sessionLoads.get(id) === load) {
        sessionLoads.delete(id)
      }
    }
  })()
  return load.promise
}

/** 等所有回复的收尾（落盘）完成 */
const waitForIdle = (sessionId?: string) =>
  new Promise<void>((resolve) => {
    const isIdle = (state: ChatState) =>
      sessionId === undefined
        ? Object.keys(state.streaming).length === 0
        : !Object.hasOwn(state.streaming, sessionId)
    if (isIdle(get())) {
      resolve()
      return
    }
    const unsubscribe = useChatStore.subscribe((state) => {
      if (isIdle(state)) {
        unsubscribe()
        resolve()
      }
    })
  })

/**
 * 替换历史对话：先写入暂存，成功后原子替换旧记录；写入为空即删除全部会话与附件。
 * 期间停止生成并禁止修改会话；失败时清除暂存，保留原有记录。
 */
export const replaceHistory = async (write: () => Promise<void>): Promise<number> => {
  if (get().importingHistory) {
    throw new Error('History replacement is already in progress')
  }
  set({ importingHistory: true })
  try {
    for (const controller of Object.values(get().streaming)) {
      controller.abort()
    }
    // 已开始的单条删除先同步到内存，避免本次替换失败后列表残留已被删除的记录。
    await Promise.all(deletionTasks)
    historyEpoch += 1
    initTask = undefined
    sessionLoads.clear()
    await waitForIdle()
    await db.clearStaging()
    let summaries: SessionSummary[]
    try {
      await write()
      summaries = await db.commitStaging()
    } catch (error) {
      await db.clearStaging().catch(db.reportStorageError('clear unfinished history replacement'))
      throw error
    }
    sessionAccess.clear()
    unsavedSessions.clear()
    pendingFiles.clear()
    clearAllDrafts()
    set({
      ready: true,
      initError: false,
      sessions: sortSessions(summaries),
      sessionCache: {},
      sessionLoadErrors: {},
      sessionSaveErrors: {},
      activeId: null,
    })
    return summaries.length
  } finally {
    set({ importingHistory: false })
    retrySaveSessions()
    const { activeId, ready } = get()
    // 替换失败时恢复被取消的详情读取，原有记录继续可用。
    if (activeId !== null) {
      void ensureSessionLoaded(activeId)
    } else if (!ready) {
      void initChat()
    }
  }
}

export const newChat = () => {
  if (!get().importingHistory) {
    set({ activeId: null })
    trimSessionCache()
  }
}

export const selectSession = (id: string) => {
  if (!get().importingHistory && get().sessions.some((session) => session.id === id)) {
    touchSession(id)
    set({ activeId: id })
    void ensureSessionLoaded(id)
    trimSessionCache()
  }
}

export const renameSession = (id: string, title: string) => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return
  }
  const controller = getStreamController(id)
  if (controller) {
    titleRequests.delete(controller)
  }
  if (getSession(id)) {
    updateSession(id, (session) => ({ ...session, title }))
    persist(id)
  } else {
    set((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === id ? { ...session, title } : session
      ),
    }))
    void db.renameSession(id, title).catch(db.reportStorageError('rename session'))
  }
}

/**
 * 删除会话；本地原件仅在没有其他会话引用时清理。远端文件不删：导入、编辑、重新生成都会复用同一个附件，
 * 同一服务端文件可能被多个会话引用，不维护引用计数。
 */
export const removeSession = (id: string): Promise<boolean> => {
  const task = removeSessionData(id).finally(() => deletionTasks.delete(task))
  deletionTasks.add(task)
  return task
}

const removeSessionData = async (id: string): Promise<boolean> => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return false
  }
  const epoch = historyEpoch
  deletingSessions.add(id)
  try {
    getStreamController(id)?.abort()
    // 等本会话的流收尾，避免删除之后又被收尾保存写回来。
    await waitForIdle(id)
    if (epoch !== historyEpoch) {
      return false
    }
    await db.deleteSession(id)
    if (epoch !== historyEpoch) {
      return true
    }
    sessionLoads.delete(id)
    sessionAccess.delete(id)
    unsavedSessions.delete(id)
    pendingFiles.delete(id)
    clearDraft(id)
    set((state) => ({
      sessions: state.sessions.filter((session) => session.id !== id),
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([key]) => key !== id)
      ),
      sessionLoadErrors: Object.fromEntries(
        Object.entries(state.sessionLoadErrors).filter(([key]) => key !== id)
      ),
      sessionSaveErrors: Object.fromEntries(
        Object.entries(state.sessionSaveErrors).filter(([key]) => key !== id)
      ),
      activeId: state.activeId === id ? null : state.activeId,
    }))
    return true
  } catch (error) {
    db.reportStorageError('delete session')(error)
    return false
  } finally {
    deletingSessions.delete(id)
    // 删除失败时保留会话，并保存停止生成后的最新状态。
    if (getSession(id)) {
      if (get().importingHistory) {
        unsavedSessions.add(id)
      } else {
        persist(id)
      }
    }
  }
}

export const stopReply = (sessionId: string) => getStreamController(sessionId)?.abort()

type OutgoingFile = FileAttachment & { serverId: string; blob: Blob }

/**
 * 真正的入队：文本或附件已经准备好，追加用户消息并开始流式回答。
 * `clearComposerDraft` 只对输入框发送为 true；卡片动作不能清掉用户正在写的草稿。
 */
const submitMessage = (
  targetSessionId: string | null,
  text: string,
  files: OutgoingFile[],
  clearComposerDraft: boolean,
  force?: { search?: boolean; sts2?: boolean }
) => {
  if (get().importingHistory || !get().ready) {
    return false
  }
  if (refuseImages(null, files)) {
    return false
  }
  const now = Date.now()
  let sessionId = targetSessionId
  if (
    sessionId !== null &&
    (deletingSessions.has(sessionId) || getStreamController(sessionId) || !getSession(sessionId))
  ) {
    return false
  }
  if (sessionId === null) {
    const session: Session = {
      id: createId(),
      title: '',
      createdAt: now,
      updatedAt: now,
      messages: [],
      rootMessageId: null,
    }
    sessionId = session.id
    touchSession(session.id)
    set((state) => ({
      sessions: [toSessionSummary(session), ...state.sessions],
      sessionCache: { ...state.sessionCache, [session.id]: session },
      activeId: session.id,
    }))
  }
  const current = getSession(sessionId)
  if (!current) {
    return false
  }
  const history = getVisibleMessages(current)
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: files.map(({ id, serverId, name, size, isImage, mimeType }) => ({
      id,
      serverId,
      // 草稿附件已上传成功，每张图片都在上传前检查过长边，超限的已缩小。
      imageSizeChecked: isImage,
      name,
      size,
      isImage,
      mimeType,
    })),
    createdAt: now,
  }
  const reply = createReply(force)
  updateSession(sessionId, (session) => ({
    ...appendBranch(session, history.at(-1)?.id ?? null, [question, reply]),
    updatedAt: now,
  }))
  if (files.length > 0) {
    pendingFiles.set(sessionId, [
      ...(pendingFiles.get(sessionId) ?? []),
      ...files.map(({ id, blob }) => ({ id, blob })),
    ])
  }
  persist(sessionId)
  if (clearComposerDraft) {
    clearSentDraft(targetSessionId)
  }
  void streamReply(sessionId, reply, { history, question })
  return true
}

/**
 * 提交指定会话的最新草稿；null 表示新建会话。
 * 同步接收成功才清空草稿，附件原件由会话接管；保存失败仍通过保存入口重试。
 */
export const sendMessage = (targetSessionId: string | null) => {
  if (get().importingHistory || !get().ready) {
    return false
  }
  const prepared = prepareDraftMessage(getDraft(targetSessionId), useUploads.getState().tasks)
  if (!prepared) {
    return false
  }
  return submitMessage(targetSessionId, prepared.text, prepared.files, true)
}

/**
 * 卡片动作入口：把 A2UI action 适配出的文本作为一条普通用户消息发送。
 * 与输入框发送共用同一条流式链路，但不清空草稿。
 */
export const sendPrompt = (
  targetSessionId: string | null,
  text: string,
  force?: { search?: boolean; sts2?: boolean }
) => {
  const content = text.trim()
  if (!content) {
    return false
  }
  return submitMessage(targetSessionId, content, [], false, force)
}

/** 重新生成当前路径上的回答：在原问题下新增版本，不覆盖旧回答和后续对话。 */
export const regenerateReply = (sessionId: string, messageId?: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index =
    messageId === undefined ? path.length - 1 : path.findIndex((m) => m.id === messageId)
  const question = path[index - 1]
  if (question?.role !== 'user' || path[index]?.role !== 'assistant') {
    return
  }
  if (refuseImages(null, question.files)) {
    return
  }
  const history = path.slice(0, index - 1)
  const reply = createReply()
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, question.id, [reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history, question })
}

/** 编辑提问后新增同父版本，保留原文件；旧问题的所有回答与后续对话仍可切回。 */
export const editMessage = (sessionId: string, messageId: string, content: string): boolean => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return false
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return false
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const previous = path[index]
  const text = content.trim()
  if (previous?.role !== 'user' || (!text && previous.files.length === 0)) {
    return false
  }
  if (refuseImages(null, previous.files)) {
    return false
  }
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: previous.files,
    createdAt: Date.now(),
  }
  const reply = createReply()
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, path[index - 1]?.id ?? null, [question, reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index), question })
  return true
}

export const selectMessageVersion = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  if (getStreamController(sessionId)) {
    return
  }
  updateSession(sessionId, (session) => selectVersion(session, messageId))
  persist(sessionId)
}

/** 继续最后一条未完成的回答：保留原消息与开关，仅将新流的内容追加到原块之后。 */
export const continueReply = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const question = path.at(-2)
  const previous = path.at(-1)
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.id !== messageId ||
    !canContinueReply(previous)
  ) {
    return
  }
  const { thinking, search, sts2, thinkingEffort } = useSettings.getState()
  const model = selectedModel(previous.model)
  if (refuseImages(model, question.files)) {
    return
  }
  const reply: AssistantMessage = {
    ...previous,
    // 未记录请求配置的回复，续写时使用当前模型和当前开关。
    model,
    thinking: modelRequiresThinking(model) || (previous.thinking ?? thinking),
    thinkingEffort: previous.thinkingEffort ?? thinkingEffort,
    search: previous.search ?? search,
    sts2: previous.sts2 ?? sts2,
    status: 'pending',
    stopReason: undefined,
    stopDetails: undefined,
    error: undefined,
  }
  updateReply(sessionId, reply)
  updateSession(sessionId, (s) => ({ ...s, updatedAt: Date.now() }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, -2), question, prefix: previous })
}

/** 附件补传失败后重试：保留原回答位置，重新补传并请求 */
export const retryUpload = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const question = path[index - 1]
  const previous = path[index]
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.error?.kind !== 'upload'
  ) {
    return
  }
  if (refuseImages(previous.model, question.files)) {
    return
  }
  const reply: AssistantMessage = { ...previous, status: 'pending', error: undefined }
  updateReply(sessionId, reply)
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index - 1), question })
}

type Request = { history: Message[]; question: UserMessage; prefix?: AssistantMessage }

/**
 * 将 serverId 写回所有引用同一附件的消息。传入 null 会清除超限旧图的 ID，触发补传。
 * 尺寸标记随有效 ID 保存，因为本地保留的是原图，刷新后可以直接复用已检查的上传副本。
 */
const saveServerIds = (sessionId: string, serverIds: ReadonlyMap<string, string | null>) => {
  if (serverIds.size === 0) {
    return
  }
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.role === 'user' && message.files.some((file) => serverIds.has(file.id))
        ? {
            ...message,
            files: message.files.map((file) => {
              const serverId = serverIds.get(file.id)
              return serverId === undefined
                ? file
                : { ...file, serverId, imageSizeChecked: file.isImage && serverId !== null }
            }),
          }
        : message
    ),
  }))
  persist(sessionId)
}

/**
 * 附件的服务端 id：已有直接用；正在上传的等待同一任务；否则读取本地原件补传。
 * 本地也没有原件（导入的文档附件只有元数据）时返回 null，该附件只展示、不进入请求。
 */
const ensureServerId = async (apiKey: string, file: FileAttachment): Promise<string | null> => {
  if (IS_OPENCODE) {
    // 图片走 base64 缓存，文档走文本提取缓存；刷新后缓存丢失则从 IndexedDB 重建
    const serverId = `${file.isImage ? 'inline' : 'extract'}:${file.id}`
    const cached = file.isImage ? getInlineFile(serverId) : getExtractedFile(serverId)
    if (cached) {
      return serverId
    }
    const task = useUploads.getState().tasks[file.id]
    if (task?.status === 'done' && task.serverId) {
      return task.serverId
    }
    const blob = await db.loadFile(file.id)
    if (!blob) {
      return null
    }
    return uploadAttachment(apiKey, file.id, blob, file.name, file.isImage)
  }
  if (file.serverId) {
    return file.serverId
  }
  const task = useUploads.getState().tasks[file.id]
  if (task?.status === 'done') {
    return task.serverId
  }
  const blob = await db.loadFile(file.id)
  if (!blob) {
    return null
  }
  return uploadAttachment(apiKey, file.id, blob, file.name, file.isImage)
}

/** 用会话里的最新消息替换请求快照：重传前会重置附件的 serverId，快照必须跟着更新 */
const refreshRequest = (sessionId: string, request: Request): Request => {
  const session = getSession(sessionId)
  if (!session) {
    return request
  }
  const byId = new Map(session.messages.map((message) => [message.id, message]))
  const pick = <T extends Message>(message: T): T =>
    (byId.get(message.id) as T | undefined) ?? message
  return {
    history: request.history.map(pick),
    question: pick(request.question),
    prefix: request.prefix,
  }
}

/**
 * 发送前补齐附件的 serverId。
 * - 本轮提问的附件并行补齐，任一失败则整体失败，已成功的照常写回，重试时复用成功结果；
 * - 历史轮次（仅进入上下文的）中没有 serverId 的附件，多为导入的图片：从最新的消息往前逐张补传，
 *   失败静默跳过，该附件不进入本次请求，下次发送时再试。
 */
const prepareFiles = async (sessionId: string, request: Request, signal: AbortSignal) => {
  const epoch = historyEpoch
  // 服务端判定 file_id 失效时会清掉会话里的 serverId，先用最新消息替换请求快照，
  // 否则快照里仍是旧 id，补传会直接复用它。
  request = refreshRequest(sessionId, request)
  const apiKey = useSettings.getState().apiKey ?? ''
  const serverIds = new Map<string, string>()
  // 停止生成立即生效；上传本身不取消（输入框与其他消息可能共用同一任务），完成后照常写回 serverId
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(getAbortReason(signal)), { once: true })
  })
  // 旧图片超限时先清除 ID，交给下方已有的附件补传流程。
  const files = [
    ...request.question.files,
    ...getContextRounds(request.history).flatMap(([user]) => user.files),
  ]
  const checked = await Promise.race([checkImageFileIds(files, signal), aborted])
  if (checked.size > 0) {
    saveServerIds(sessionId, checked)
    request = refreshRequest(sessionId, request)
  }
  const uploads = Promise.allSettled(
    request.question.files.map(async (file) => {
      const serverId = await ensureServerId(apiKey, file)
      if (serverId && serverId !== file.serverId) {
        serverIds.set(file.id, serverId)
      }
    })
  )
  void uploads.then(() => {
    if (epoch === historyEpoch) {
      saveServerIds(sessionId, serverIds)
    }
  })
  const results = await Promise.race([uploads, aborted])
  const failed = results.find((result) => result.status === 'rejected')
  if (failed) {
    throw failed.reason
  }

  const pending = new Map<string, FileAttachment>()
  for (const [user] of getContextRounds(request.history).reverse()) {
    for (const file of user.files) {
      // OpenCode 的附件即使已有 inline:/extract: 前缀，也要检查缓存是否还在
      if ((IS_OPENCODE || !file.serverId) && !serverIds.has(file.id) && !pending.has(file.id)) {
        pending.set(file.id, file)
      }
    }
  }
  for (const file of pending.values()) {
    throwIfAborted(signal)
    try {
      const serverId = await Promise.race([ensureServerId(apiKey, file), aborted])
      if (serverId) {
        serverIds.set(file.id, serverId)
        saveServerIds(sessionId, new Map([[file.id, serverId]]))
      }
    } catch {
      throwIfAborted(signal)
    }
  }

  // 用补齐后的会话重新取历史与提问，保证请求里都是 serverId
  const session = getSession(sessionId)
  const resolve = <T extends Message>(message: T): T =>
    (session?.messages.find((m) => m.id === message.id) as T | undefined) ?? message
  return {
    history: request.history.map(resolve),
    question: resolve(request.question),
    prefix: request.prefix,
  }
}

/** 本次请求实际会用到的服务端 file_id */
const collectServerFileIds = (request: Request): Set<string> => {
  const ids = new Set<string>()
  const add = (files: FileAttachment[]) => {
    for (const file of files) {
      if (file.serverId) {
        ids.add(file.serverId)
      }
    }
  }
  add(request.question.files)
  for (const [user] of getContextRounds(request.history)) {
    add(user.files)
  }
  return ids
}

/**
 * 服务端判定 file_id 失效时，清掉对应附件的 serverId 并丢弃旧的上传任务，
 * 下一次补齐会重新读取本地原件上传。报错里点名了 file_id 就只重置这些，
 * 没点名（如 invalid file_id）则重置本次请求用到的全部附件。
 */
const reuploadInvalidatedFiles = (sessionId: string, request: Request, error: unknown): boolean => {
  if (!(error instanceof ApiError) || !getFileErrorCode(error)) {
    return false
  }
  const mentioned = extractFileIds(error.message)
  // 重试时原始快照里还是上一轮已被清掉的 serverId，先换成会话里的最新消息
  const targets =
    mentioned.length > 0
      ? new Set(mentioned)
      : collectServerFileIds(refreshRequest(sessionId, request))
  const session = getSession(sessionId)
  if (targets.size === 0 || !session) {
    return false
  }
  const localIds: string[] = []
  const messages = session.messages.map((message) => {
    if (message.role !== 'user') {
      return message
    }
    let changed = false
    const files = message.files.map((file) => {
      if (!file.serverId || !targets.has(file.serverId)) {
        return file
      }
      localIds.push(file.id)
      changed = true
      return { ...file, serverId: null }
    })
    return changed ? { ...message, files } : message
  })
  if (localIds.length === 0) {
    return false
  }
  updateSession(sessionId, (current) => ({ ...current, messages }))
  // 上传任务里可能还留着同一个失效的 serverId，清掉后 ensureServerId 才会重新上传
  localIds.forEach(cancelUpload)
  persist(sessionId)
  return true
}

/** 重传前的退避等待；停止生成时立即返回，由调用方按已停止收尾 */
const waitForRetry = (attempt: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    function onAbort() {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      FILE_RETRY_BASE_DELAY * 2 ** attempt
    )
    signal.addEventListener('abort', onAbort, { once: true })
  })

/**
 * OpenCode Go 不支持服务端标题扩展，成功后用首条提问在本地生成标题。
 * 已有标题（手动重命名或历史导入）时保持不动。
 */
const applyLocalTitle = (sessionId: string) => {
  if (!IS_OPENCODE) {
    return
  }
  const session = getSession(sessionId)
  if (!session || session.title) {
    return
  }
  const first = session.messages.find(
    (message): message is UserMessage => message.role === 'user' && message.content.trim() !== ''
  )
  if (!first) {
    return
  }
  const title = first.content.trim().replace(/\s+/g, ' ').slice(0, 40)
  updateSession(sessionId, (current) => (current.title ? current : { ...current, title }))
}

/** 单条回复最多执行几轮客户端工具，避免模型无限调用 */
const MAX_TOOL_ROUNDS = 3
/** 回传给模型的搜索结果上限，防止上下文膨胀 */
const MAX_TOOL_RESULT_CHARS = 12000
/** 按用户问题推断卡片层级：1 简洁、2 标准、3 详细 */
const inferCardLevel = (question: string): Sts2CardLevel => {
  const text = question.toLowerCase()
  if (/详细|完整|全部|每一局|所有|深入|分析|对比|趋势|逐局|展开/.test(text)) {
    return 3
  }
  if (/简单|一句|概览|多少|是什么|排名|前几|top|简要/.test(text)) {
    return 1
  }
  return 2
}

type RunTimelineEntry = {
  floor?: number
  room_type?: string
  room_type_display_name?: { zh?: string; en?: string }
  hp_before?: number
  hp_after?: number
  combat?: {
    encounter?: string
    encounter_display_name?: { zh?: string; en?: string }
    turns?: number
    won?: boolean
    total_dmg_taken?: number
    total_dmg_dealt?: number
  }
}

type RunDetailLike = {
  run?: {
    run_id?: number
    player_name?: string
    display_name?: { zh?: string; en?: string }
    ascension?: number
    is_victory?: boolean
    abandoned?: boolean
    death_cause?: string
    death_cause_name?: { zh?: string; en?: string }
    floor_reached?: number
    duration_sec?: number
    game_version?: string
    created_at?: string
  }
  combats?: {
    floor?: number
    encounter?: string
    encounter_display_name?: { zh?: string; en?: string }
    type?: string
    enc_type?: string
    turns?: number
    won?: boolean
  }[]
  floor_timeline?: RunTimelineEntry[]
  final_relics?: { relic_id?: string; display_name?: { zh?: string; en?: string } }[]
  detail_expired?: boolean
  detail_window_days?: number
}

/**
 * 把对局数据压成给模型看的文本摘要。
 * 卡片只能给用户看，模型看不到卡片内部的 JSON，所以这里必须包含
 * 足以做归因分析的楼层时间线、战斗和最终遗物。
 */
const formatRunDigest = (data: RunDetailLike) => {
  const run = data.run
  if (!run) {
    return ''
  }
  const lines = [
    `对局 #${run.run_id ?? '—'}：${run.player_name ?? ''} ${run.display_name?.zh ?? ''} A${run.ascension ?? 0}`,
    `结果：${run.is_victory ? '胜利' : run.abandoned ? '放弃' : '失败'}，${run.floor_reached ?? 0} 层，时长 ${Math.round((run.duration_sec ?? 0) / 60)} 分钟，${String(run.created_at ?? '').slice(0, 10)}${run.game_version ? `，版本 ${run.game_version}` : ''}`,
  ]
  if (run.death_cause) {
    lines.push(`死因：${run.death_cause_name?.zh ?? run.death_cause}`)
  }
  const relics = (data.final_relics ?? [])
    .map((relic) => relic.display_name?.zh ?? relic.relic_id)
    .filter((name): name is string => Boolean(name))
  if (relics.length > 0) {
    lines.push(`最终遗物（${relics.length}）：${relics.join('、')}`)
  }
  const timeline = data.floor_timeline ?? []
  if (timeline.length > 0) {
    lines.push('', `楼层时间线（${timeline.length} 层）：`)
    for (const entry of timeline) {
      const parts = [
        `${entry.floor ?? '—'}层`,
        entry.room_type_display_name?.zh ?? entry.room_type ?? '—',
      ]
      if (entry.combat) {
        const name =
          entry.combat.encounter_display_name?.zh ?? entry.combat.encounter ?? '战斗'
        parts.push(`${name} ${entry.combat.turns ?? '—'} 回合 ${entry.combat.won ? '胜' : '负'}`)
        if (entry.combat.total_dmg_taken) {
          parts.push(`受伤 ${entry.combat.total_dmg_taken}`)
        }
      }
      if (entry.hp_before !== undefined || entry.hp_after !== undefined) {
        parts.push(`HP ${entry.hp_before ?? '—'}→${entry.hp_after ?? '—'}`)
      }
      lines.push(`- ${parts.join(' · ')}`)
    }
  } else if ((data.combats?.length ?? 0) > 0) {
    lines.push('', `战斗记录（${data.combats?.length ?? 0} 场）：`)
    for (const combat of data.combats ?? []) {
      const name = combat.encounter_display_name?.zh ?? combat.encounter ?? '战斗'
      lines.push(
        `- ${combat.floor ?? '—'}层 ${name} ${combat.type ?? combat.enc_type ?? ''} ${combat.turns ?? '—'} 回合 ${combat.won ? '胜' : '负'}`
      )
    }
  }
  if (data.detail_expired) {
    lines.push(
      '',
      `注：该对局超过 ${data.detail_window_days ?? 3} 天，逐场战斗统计可能已过期；以上楼层时间线仍可用于判断掉血节点和路线。`
    )
  }
  return lines.join('\n')
}

/** 杀戮尖塔命令的中文展示名 */
const STS2_COMMAND_LABELS: Record<string, string> = {
  overview: '总览',
  cards: '卡牌排名',
  card: '卡牌详情',
  relics: '遗物排名',
  monsters: '怪物数据',
  curses: '诅咒统计',
  upgrades: '升级价值',
  encounters: '对局数据',
  leaderboard: '排行榜',
  'player-search': '玩家搜索',
  'player-profile': '玩家档案',
  run: '对局详情',
  versions: '版本',
}

/** 没有站点 Logo 时生成首字母头像，避免搜索结果只显示链接占位图标 */
const letterIcon = (label: string): string => {
  const char = (label.trim()[0] || '?').toUpperCase()
  const safe = char.replace(/[<>&'"]/g, '') || '?'
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
    '<rect width="64" height="64" rx="32" fill="#e8edf7"/>' +
    `<text x="32" y="43" font-size="30" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif" text-anchor="middle" fill="#6b7a99">${safe}</text>` +
    '</svg>'
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

/** 把搜索代理的结果转换成 SearchPanel 可渲染的 web_search_result 块 */
const toSearchDisplayResults = (results: SearchResult[]): WebSearchResult[] =>
  results.map((result) => ({
    type: 'web_search_result',
    title: result.title || result.url,
    url: result.url,
    snippet: result.snippet,
    site_icon: result.logo || letterIcon(result.site || result.title),
    site_name: result.site || null,
    encrypted_content: '',
    page_age: result.published || null,
  }))

/** 回传给模型的 tool_result 文本 */
const toToolResultText = (results: SearchResult[]): string => {
  if (results.length === 0) {
    return '没有搜索到相关结果，请直接告诉用户未能获取实时信息。'
  }
  const payload = JSON.stringify(
    results.map(({ title, url, snippet, site, published }) => ({
      title,
      url,
      snippet,
      site,
      published,
    }))
  )
  return `联网搜索结果（请基于这些结果回答，引用时保留链接）：\n${payload}`.slice(
    0,
    MAX_TOOL_RESULT_CHARS
  )
}

/**
 * 请求并消费流：先补齐附件的 serverId，再发请求；流式增量按动画帧刷新内存，完成、失败或停止后落盘。
 * 补传失败时回复记为 upload 错误，可重试。
 * 服务端判定 file_id 失效时重新补传后重发，退避重试且次数有上限，超过则按原始报错收尾。
 */
const streamReply = async (sessionId: string, initial: AssistantMessage, request: Request) => {
  const controller = new AbortController()
  if (!getSession(sessionId)?.title) {
    titleRequests.add(controller)
  }
  set((state) => ({ streaming: { ...state.streaming, [sessionId]: controller } }))
  let reply = initial
  let frame = 0
  const flush = () => {
    cancelAnimationFrame(frame)
    frame = 0
    updateReply(sessionId, reply)
  }
  streamFlushes.set(sessionId, flush)

  try {
    for (let attempt = 0; ; attempt += 1) {
      /** 附件补齐前出错属于上传失败，请求还没有发出 */
      let preparing = true
      let receivedContent = false
      try {
        const prepared = await prepareFiles(sessionId, request, controller.signal)
        preparing = false
        // 附件就绪后获取本轮信息；续写沿用原回答快照，重新生成的快照独立保存。
        const latestReminder = prepared.prefix
          ? prepared.prefix.latestReminder
          : createLatestReminder(useSettings.getState())
        reply = { ...reply, latestReminder }
        updateReply(sessionId, reply)
        persist(sessionId)
        const messages: MessageParam[] = toRequestMessages(
          prepared.history,
          prepared.question,
          prepared.prefix,
          initial.thinking ?? false,
          latestReminder
        )
        const apiKey = useSettings.getState().apiKey ?? ''
        const questionText = prepared.question.content
        const blockIndexes = new Map<number, number>()
        // 客户端工具循环：search_web / sts2_query 可能连续调用多次
        for (let round = 0; ; round += 1) {
          const allowClientTool =
            IS_OPENCODE &&
            ((initial.search ?? false) || (initial.sts2 ?? false)) &&
            round < MAX_TOOL_ROUNDS
          const tools = IS_OPENCODE
            ? allowClientTool
              ? serverTools(initial.search ?? false, initial.sts2 ?? false)
              : []
            : serverTools(initial.search ?? false, false)
          const pendingTools = new Map<
            number,
            { id: string; name: string; json: string; input: unknown }
          >()
          let roundText = ''
          const model = selectedModel(initial.model)
          const thinkingOn = modelRequiresThinking(model) || Boolean(initial.thinking)
          const events = streamMessage(
            apiKey,
            {
              model,
              system: resolveSystemPrompt(thinkingOn),
              messages,
              thinking: { type: thinkingOn ? 'enabled' : 'disabled' },
              effort: initial.thinkingEffort ?? useSettings.getState().thinkingEffort,
              safety_check: SAFETY_CHECK,
              tools,
              ...(titleRequests.has(controller) ? { title: { enabled: true } } : {}),
            },
            controller.signal
          )
          for await (const event of events) {
            receivedContent ||= event.type === 'content_block_start'
            if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') {
              pendingTools.set(event.index, {
                id: event.content_block.id,
                name: event.content_block.name,
                json: '',
                input: event.content_block.input,
              })
            } else if (
              event.type === 'content_block_delta' &&
              event.delta.type === 'input_json_delta'
            ) {
              const pending = pendingTools.get(event.index)
              if (pending) {
                pending.json += event.delta.partial_json
              }
            } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
              roundText += event.delta.text
            }
            if (
              event.type === 'message_delta' &&
              (event.delta.stop_reason === 'end_turn' ||
                event.delta.stop_reason === 'max_tokens') &&
              event.delta.title?.trim() &&
              titleRequests.has(controller) &&
              !controller.signal.aborted &&
              !get().importingHistory
            ) {
              const title = event.delta.title.trim()
              updateSession(sessionId, (session) =>
                session.title ? session : { ...session, title }
              )
              titleRequests.delete(controller)
            }
            reply = applyEvent(reply, event, Date.now(), blockIndexes)
            if (document.visibilityState === 'hidden') {
              flush()
            } else {
              frame ||= requestAnimationFrame(flush)
            }
          }

          const toolCalls = [...pendingTools.values()]
          if (toolCalls.length === 0 || !allowClientTool) {
            break
          }

          const assistantContent: AssistantBlockParam[] = []
          if (roundText.trim()) {
            assistantContent.push({ type: 'text', text: roundText })
          }
          const toolResults: ClientToolResultBlockParam[] = []

          for (const call of toolCalls) {
            let input: Record<string, unknown> = {}
            try {
              input = JSON.parse(call.json || '{}') as Record<string, unknown>
            } catch {
              input =
                call.input && typeof call.input === 'object'
                  ? (call.input as Record<string, unknown>)
                  : {}
            }
            assistantContent.push({
              type: 'tool_use',
              id: call.id,
              name: call.name,
              input,
            })

            if (call.name === 'search_web') {
              const query = typeof input.query === 'string' ? input.query.trim().slice(0, 200) : ''
              if (!query) {
                toolResults.push({
                  type: 'tool_result',
                  tool_use_id: call.id,
                  content: '缺少 query 参数。',
                  is_error: true,
                })
                continue
              }

              // 先插入搜索调用块，SearchPanel 在结果到达前显示「搜索中」
              const toolUseId = `local_${call.id}`
              reply = {
                ...reply,
                blocks: [
                  ...reply.blocks,
                  {
                    type: 'server_tool_use',
                    id: toolUseId,
                    name: 'deepseek_web_search',
                    input: { action: 'search', queries: [query] },
                    caller: { type: 'direct' },
                    kind: 'search',
                  },
                ],
              }
              updateReply(sessionId, reply)
              persist(sessionId)

              let results: SearchResult[] = []
              try {
                results = await searchWeb(query, controller.signal)
              } catch {
                results = []
              }

              reply = {
                ...reply,
                blocks: [
                  ...reply.blocks,
                  {
                    type: 'web_search_tool_result',
                    tool_use_id: toolUseId,
                    content:
                      results.length > 0
                        ? toSearchDisplayResults(results)
                        : [
                            {
                              type: 'web_search_tool_result_error',
                              error_code: 'unavailable',
                            },
                          ],
                    kind: 'search',
                  },
                ],
              }
              updateReply(sessionId, reply)
              persist(sessionId)

              toolResults.push({
                type: 'tool_result',
                tool_use_id: call.id,
                content: toToolResultText(results),
                is_error: results.length === 0,
              })
              continue
            }

            // 非搜索工具：先插入展示块，让链条显示「查询中」
            const labelParts: string[] = [call.name === 'sts2_query' ? '杀戮尖塔' : call.name]
            if (call.name === 'sts2_query') {
              if (typeof input.command === 'string' && input.command.trim()) {
                const command = input.command.trim()
                labelParts.push(STS2_COMMAND_LABELS[command] ?? command)
              }
              for (const key of ['character', 'sort', 'name'] as const) {
                const value = input[key]
                if (typeof value === 'string' && value.trim()) {
                  labelParts.push(value.trim())
                }
              }
              if (typeof input.page_size === 'number') {
                labelParts.push(`${input.page_size} 条`)
              }
              if (typeof input.run_id === 'number') {
                labelParts.push(`#${input.run_id}`)
              }
            }
            const toolBlockId = `client_${call.id}`
            reply = {
              ...reply,
              blocks: [
                ...reply.blocks,
                {
                  type: 'client_tool',
                  id: toolBlockId,
                  name: call.name,
                  label: labelParts.join(' · '),
                  input,
                  startedAt: Date.now(),
                },
              ],
            }
            updateReply(sessionId, reply)
            persist(sessionId)

            let text = ''
            let ok = false
            let card:
              | { id: string; template: Sts2CardTemplate; level: Sts2CardLevel; data: unknown }
              | undefined
            if (call.name === 'sts2_query') {
              const command = typeof input.command === 'string' ? input.command.trim() : ''
              // 把扁平参数翻译成 sts2_api.py 的 CLI 参数，避免模型自己拼 flag
              const args: string[] = []
              const addText = (flag: string, value: unknown) => {
                if (typeof value === 'string' && value.trim()) {
                  args.push(flag, value.trim())
                }
              }
              addText('--character', input.character)
              addText('--sort', input.sort)
              addText('--version', input.version)
              addText('--name', input.name)
              addText('--type', input.type)
              addText('--mode', input.mode)
              if (typeof input.run_id === 'number' && Number.isFinite(input.run_id)) {
                args.push('--id', String(Math.trunc(input.run_id)))
              }
              for (const [key, flag] of [
                ['page_size', '--page-size'],
                ['page', '--page'],
                ['asc_min', '--asc-min'],
                ['asc_max', '--asc-max'],
              ] as const) {
                const value = input[key]
                if (typeof value === 'number' && Number.isFinite(value)) {
                  args.push(flag, String(Math.trunc(value)))
                }
              }
              if (input.asc === true) {
                args.push('--asc')
              }
              try {
                const result = await querySts2(command, args, controller.signal)
                text = result.text
                ok = result.ok
                const template = command === 'player-profile' ? 'profile' : command
                if (
                  result.data &&
                  ['profile', 'cards', 'relics', 'run', 'overview'].includes(template)
                ) {
                  const requested = input.level
                  const level: Sts2CardLevel =
                    requested === 1 || requested === 2 || requested === 3
                      ? requested
                      : inferCardLevel(questionText)
                  const cardId = `sts2-${call.id}`
                  const data = result.data as Record<string, unknown>
                  const run = data.run as { run_id?: number } | undefined
                  const title =
                    template === 'profile'
                      ? String(data.player_name ?? '玩家档案')
                      : template === 'cards'
                        ? '卡牌排行'
                        : template === 'relics'
                          ? '遗物排行'
                          : template === 'run'
                            ? `对局 #${run?.run_id ?? '—'}`
                            : '环境总览'
                  card = {
                    id: cardId,
                    template: template as Sts2CardTemplate,
                    level,
                    data: result.data,
                  }
                  const cardField = JSON.stringify({ id: cardId, template, level, title })
                  if (command === 'run') {
                    const digest = formatRunDigest(result.data as RunDetailLike)
                    text = digest || text.slice(0, 6000)
                  }
                  text +=
                    `\n\n[card] ${cardField}\n` +
                    `这张卡片会编译成 A2UI 1.0 surface。如果需要在回答中展示，请在正文最后单独输出 [[sts2-card:${cardId}]]；不需要展示就不要输出，也不要生成 HTML 或重复表格。`
                }
              } catch (error) {
                text = `杀戮尖塔数据查询失败：${
                  error instanceof Error ? error.message : String(error)
                }`
              }
            } else {
              text = `未知工具：${call.name}`
            }

            const output = text || (ok ? '没有返回数据。' : '工具调用失败。')
            reply = {
              ...reply,
              blocks: reply.blocks.map((block) =>
                block.type === 'client_tool' && block.id === toolBlockId
                  ? { ...block, output, isError: !ok, endedAt: Date.now() }
                  : block
              ),
            }
            updateReply(sessionId, reply)
            persist(sessionId)

            if (card) {
              reply = {
                ...reply,
                blocks: [
                  ...reply.blocks,
                  {
                    type: 'sts2_card',
                    id: card.id,
                    template: card.template,
                    level: card.level,
                    data: card.data,
                  },
                ],
              }
              updateReply(sessionId, reply)
              persist(sessionId)
            }

            toolResults.push({
              type: 'tool_result',
              tool_use_id: call.id,
              content: output,
              is_error: !ok,
            })
          }

          messages.push({ role: 'assistant', content: assistantContent })
          messages.push({ role: 'user', content: toolResults })
        }
        reply = settleReply(reply, 'done', Date.now())
        break
      } catch (error) {
        if (controller.signal.aborted) {
          reply = settleReply(reply, 'stopped', Date.now())
          break
        }
        if (preparing) {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'upload',
            message: '',
            localMessage: describeUploadError(error),
            retryable: isRetryableApiError(error),
          })
          break
        }
        // 附件失效：重新补传后重发。收到过内容块（含丢弃的客户端工具）后不自动重发。
        if (
          attempt < FILE_RETRY_LIMIT &&
          !receivedContent &&
          reuploadInvalidatedFiles(sessionId, request, error)
        ) {
          await waitForRetry(attempt, controller.signal)
          if (controller.signal.aborted) {
            reply = settleReply(reply, 'stopped', Date.now())
            break
          }
          continue
        }
        if (error instanceof ApiError && error.kind === 'interrupted' && reply.stopReason) {
          // 已收到 message_delta 的结束原因，只是缺了结尾的 message_stop
          reply = settleReply(reply, 'done', Date.now())
        } else if (error instanceof ApiError) {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: error.kind,
            message: error.message,
            status: error.status,
            localMessage: error.localMessage,
          })
        } else {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'protocol',
            message: error instanceof Error ? error.message : String(error),
          })
        }
        break
      }
    }
  } finally {
    titleRequests.delete(controller)
    streamFlushes.delete(sessionId)
    cancelAnimationFrame(frame)
    if (reply.status === 'done') {
      applyLocalTitle(sessionId)
    }
    updateReply(sessionId, reply)
    set((state) => ({
      streaming: Object.fromEntries(
        Object.entries(state.streaming).filter(([id]) => id !== sessionId)
      ),
    }))
    persist(sessionId)
  }
}
