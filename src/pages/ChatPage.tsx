import type { Dispatch, RefObject, SetStateAction } from 'react'
import { useImeGuard } from '../core/ime'
import type { ModelSetting, ProviderSetting, Settings } from '../core/settings'
import type { ImageAttachment } from '../core/images'
import type { OutboxItem } from '../core/outbox'
import type { Message } from '../core/types'
import { ChatMap } from '../ui/ChatMap'
import { EditableTitle } from '../ui/EditableTitle'
import { Icon } from '../ui/Icon'
import { MessageRow } from '../ui/Message'
import { useHeartspeech } from '../ui/useHeartspeech'

export function ChatPage({
  title,
  titleKey,
  canRename,
  onRename,
  messages,
  settings,
  setSettings,
  refreshAll,
  mapOpen,
  setMapOpen,
  toolErrorCount,
  toolCount,
  toolNames,
  onOpenMcp,
  messagesRef,
  onMessagesScroll,
  input,
  setInput,
  inputRef,
  focusMessageId,
  copiedId,
  following,
  copyMessage,
  regenerate,
  editAndRerun,
  branchFrom,
  scrollToBottom,
  dragging,
  setDragging,
  addImages,
  pendingImages,
  setPendingImages,
  fileInputRef,
  busy,
  send,
  interrupt,
  queued,
  onRemoveQueued,
  onEditQueued,
  stop,
  loadingConversation,
  activeModel,
  activeProvider,
  contextLabel,
  genLabel,
  onCompact,
  canCompact,
  compacting,
  suggestions,
  onSuggestionClick,
  onOpenNav,
}: {
  title: string
  titleKey: string
  canRename: boolean
  onRename: (next: string) => Promise<void>
  messages: Message[]
  settings: Settings
  setSettings: Dispatch<SetStateAction<Settings>>
  refreshAll: () => Promise<void>
  mapOpen: boolean
  setMapOpen: Dispatch<SetStateAction<boolean>>
  toolErrorCount: number
  toolCount: number
  toolNames: string[]
  onOpenMcp: () => void
  messagesRef: RefObject<HTMLDivElement | null>
  onMessagesScroll: () => void
  input: string
  setInput: Dispatch<SetStateAction<string>>
  inputRef: RefObject<HTMLTextAreaElement | null>
  focusMessageId: string
  copiedId: string
  following: boolean
  copyMessage: (m: Message) => Promise<void>
  regenerate: () => Promise<void>
  editAndRerun: (id: string, text: string) => Promise<void>
  branchFrom: (id: string) => Promise<void>
  scrollToBottom: () => void
  dragging: boolean
  setDragging: Dispatch<SetStateAction<boolean>>
  addImages: (files: File[]) => Promise<void>
  pendingImages: ImageAttachment[]
  setPendingImages: Dispatch<SetStateAction<ImageAttachment[]>>
  fileInputRef: RefObject<HTMLInputElement | null>
  busy: boolean
  send: () => Promise<void>
  interrupt: () => Promise<void>
  queued: OutboxItem[]
  onRemoveQueued: (id: string) => void
  onEditQueued: (id: string) => void
  stop: () => void
  loadingConversation: boolean
  activeModel: ModelSetting | undefined
  activeProvider: ProviderSetting | undefined
  contextLabel: string
  genLabel: string
  onCompact: () => void
  canCompact: boolean
  compacting: boolean
  suggestions: string[]
  onSuggestionClick: (text: string) => void
  /** Opens the Android/mobile navigation drawer (recent conversations + pages). */
  onOpenNav: () => void
}) {
  const ime = useImeGuard()
  const hs = useHeartspeech()
  const phone =
    typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches

  const modelSelect = (
    <select
      value={settings.activeModelId}
      onChange={(e) => setSettings({ ...settings, activeModelId: e.target.value })}
    >
      {settings.providers.every((p) => p.models.length === 0) && (
        <option value="">未配置模型</option>
      )}
      {settings.providers.map((p) => (
        <optgroup key={p.id} label={p.name}>
          {p.models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.model || '未命名模型'}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  )

  const toolTitle =
    toolCount > 0
      ? toolNames.join('\n')
      : toolErrorCount > 0
        ? 'MCP 连接失败，点开查看原因'
        : '没有可用工具'

  const thread = (
    <div className="thread">
      {messages.map((m, index) => (
        <MessageRow
          key={m.id}
          message={m}
          streaming={m.id === 'streaming'}
          focus={m.id === focusMessageId}
          copied={copiedId === m.id}
          isLast={index === messages.length - 1}
          follow={following}
          onCopy={() => void copyMessage(m)}
          onRegenerate={() => void regenerate()}
          onEdit={(text) => void editAndRerun(m.id, text)}
          onBranch={() => void branchFrom(m.id)}
        />
      ))}
    </div>
  )
  return (
          <div className="chat">
            <header className="chat-mobile-header">
              <div className="chat-mobile-row">
                <button
                  type="button"
                  className="icon-btn mobile-menu-btn"
                  aria-label="打开导航与最近对话"
                  onClick={onOpenNav}
                >
                  <Icon name="menu" size={20} />
                </button>
                <div className="chat-mobile-title">
                  {canRename ? (
                    <EditableTitle key={titleKey} className="chat-title" title={title} onSave={onRename} />
                  ) : (
                    <div className="chat-title">{title}</div>
                  )}
                </div>
              </div>
              <div className="chat-mobile-row chat-mobile-models">
                <label className="control">
                  <Icon name="cpu" size={15} />
                  {modelSelect}
                </label>
              </div>
            </header>

            <header className="chat-header">
              <div className="chat-heading">
                {canRename ? (
                  <EditableTitle key={titleKey} className="chat-title" title={title} onSave={onRename} />
                ) : (
                  <div className="chat-title">{title}</div>
                )}
                <div className="chat-sub">
                  {messages.length > 0 ? `${messages.length} 条消息` : '开始一段新对话'}
                  {contextLabel && (
                    <span className="chat-context" title="按字符粗估；图片按每张约 1k token 预留，工具定义按字符估算">
                      {' · '}
                      {contextLabel}
                    </span>
                  )}
                  {compacting && (
                    <span className="chat-context">
                      {contextLabel ? ' · ' : ''}正在压缩…
                    </span>
                  )}
                </div>
              </div>
              <div className="chat-controls">
                <label className="control">
                  <Icon name="cpu" size={15} />
                  {modelSelect}
                </label>
                <button className="icon-btn" title="刷新工具" onClick={() => void refreshAll()}>
                  <Icon name="refresh" size={16} />
                </button>
                <button
                  className={`icon-btn${hs.flags.layer ? ' active' : ''}`}
                  title={
                    hs.flags.layer
                      ? '心声流：开（点击切回旧版对话页）'
                      : '心声流：关（点击启用）'
                  }
                  aria-label={hs.flags.layer ? '切换回旧版对话页' : '启用心声流对话页'}
                  aria-pressed={hs.flags.layer}
                  onClick={hs.toggleLayer}
                >
                  <Icon name="brain" size={16} />
                </button>
                <button
                  className={`icon-btn${mapOpen ? ' active' : ''}`}
                  title="对话大纲"
                  aria-label="对话大纲"
                  onClick={() => setMapOpen((v) => !v)}
                >
                  <Icon name="list" size={16} />
                </button>
                <button
                  className="icon-btn"
                  title={
                    compacting
                      ? '正在压缩…'
                      : busy
                        ? '生成中，稍后再试'
                        : messages.length < 2
                          ? '对话太短（至少 2 条消息）'
                          : '压缩较早的对话历史'
                  }
                  aria-label={compacting ? '正在压缩上下文' : '压缩上下文'}
                  disabled={!canCompact || compacting}
                  onClick={() => void onCompact()}
                >
                  {compacting ? <span className="spinner" /> : <Icon name="spark" size={16} />}
                </button>
                <button
                  className={`control static${toolErrorCount > 0 ? ' warn' : ''}`}
                  onClick={onOpenMcp}
                  title={toolTitle}
                >
                  <Icon name="plug" size={15} />
                  <span>工具 {toolCount}</span>
                </button>
              </div>
            </header>

            <div className="thread-wrap">
              <ChatMap
                messages={messages}
                containerRef={messagesRef}
                open={mapOpen}
                onClose={() => setMapOpen(false)}
              />
              <div className="messages" ref={messagesRef} onScroll={onMessagesScroll}>
              {messages.length === 0 ? (
                <div className="empty">
                  <div className="empty-mark">B</div>
                  <h1>今天想聊点什么？</h1>
                  <p>模型、MCP 工具和长期记忆都已就位。</p>
                  <div className="suggestions">
                    {suggestions.map((s, index) => (
                      <button key={`${index}:${s}`} onClick={() => onSuggestionClick(s)}>
                        <Icon name="spark" size={14} />
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              ) : hs.flags.layer ? (
                <div className="thread-shell">{thread}</div>
              ) : (
                thread
              )}
              </div>
              {!following && messages.length > 0 && (
                <button className="to-bottom" onClick={scrollToBottom} aria-label="回到底部">
                  <Icon name="chevron" size={14} />
                  回到底部
                </button>
              )}
            </div>

            <div
              className="composer-wrap"
              onDragOver={(e) => {
                if (Array.from(e.dataTransfer.types).includes('Files')) {
                  e.preventDefault()
                  setDragging(true)
                }
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault()
                setDragging(false)
                if (e.dataTransfer.files.length > 0) void addImages(Array.from(e.dataTransfer.files))
              }}
            >
              {pendingImages.length > 0 && (
                <div className="attach-strip">
                  {pendingImages.map((image) => (
                    <div className="attach-thumb" key={image.id}>
                      <img src={image.dataUrl} alt={image.name ?? '图片'} />
                      <button
                        className="attach-remove"
                        aria-label="移除图片"
                        onClick={() =>
                          setPendingImages((prev) => prev.filter((item) => item.id !== image.id))
                        }
                      >
                        <Icon name="x" size={11} />
                      </button>
                      <span className="attach-size">
                        {Math.max(1, Math.round(image.bytes / 1024))} KB
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {queued.length > 0 && (
                <div className="queue-strip">
                  <div className="queue-head">
                    {busy ? '排队中' : '待发送'} · {queued.length}
                  </div>
                  {queued.map((item, index) => (
                    <div className="queue-item" key={item.id}>
                      <span className="queue-index">{index + 1}</span>
                      <span
                        className="queue-text"
                        title={item.text || '图片'}
                      >
                        {item.text || `[${item.images.length} 张图片]`}
                      </span>
                      <button
                        className="icon-btn queue-action"
                        title="取回编辑"
                        aria-label="取回编辑排队消息"
                        onClick={() => onEditQueued(item.id)}
                      >
                        <Icon name="refresh" size={13} />
                      </button>
                      <button
                        className="icon-btn queue-action danger"
                        title="删除"
                        aria-label="删除排队消息"
                        onClick={() => onRemoveQueued(item.id)}
                      >
                        <Icon name="trash" size={13} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <div className={`composer${dragging ? ' dragging' : ''}`}>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  multiple
                  hidden
                  onChange={(e) => {
                    if (e.target.files?.length) void addImages(Array.from(e.target.files))
                    e.target.value = ''
                  }}
                />
                <button
                  className="icon-btn attach-btn"
                  title="添加图片"
                  aria-label="添加图片"
                  disabled={compacting}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Icon name="image" size={17} />
                </button>
                <textarea
                  ref={inputRef}
                  value={input}
                  rows={1}
                  onChange={(e) => setInput(e.target.value)}
                  onCompositionStart={ime.onCompositionStart}
                  onCompositionEnd={ime.onCompositionEnd}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter') return
                    if (ime.isComposing(e)) return
                    if (e.ctrlKey || e.metaKey) {
                      e.preventDefault()
                      void interrupt()
                      return
                    }
                    if (e.shiftKey) return
                    e.preventDefault()
                    void send()
                  }}
                  onPaste={(e) => {
                    const files = Array.from(e.clipboardData.files)
                    if (files.length > 0) {
                      e.preventDefault()
                      void addImages(files)
                    }
                  }}
                  placeholder={
                    busy
                      ? phone
                        ? '生成中，输入下一条…'
                        : '生成中，输入下一条，Enter 加入队列'
                      : pendingImages.length > 0
                        ? '给这些图片补充说明（可留空）'
                        : phone
                          ? '输入消息…'
                          : '输入消息，Enter 发送'
                  }
                />
                <div className="send-cluster">
                  {busy && (input.trim() || pendingImages.length > 0) && (
                    <button
                      className="send-btn queue"
                      onClick={() => void send()}
                      aria-label="加入队列"
                      title="加入队列（Enter）"
                    >
                      <Icon name="send" size={16} />
                    </button>
                  )}
                  {busy ? (
                    <button className="send-btn stop" onClick={stop} aria-label="停止生成">
                      <Icon name="stop" size={18} />
                    </button>
                  ) : (
                    <button
                      className="send-btn"
                      disabled={
                        (!input.trim() && pendingImages.length === 0) ||
                        loadingConversation ||
                        compacting
                      }
                      onClick={() => void send()}
                      aria-label="发送"
                    >
                      <Icon name="send" size={18} />
                    </button>
                  )}
                </div>
              </div>
              <div className="mobile-quickbar" role="toolbar" aria-label="对话快捷操作">
                <button type="button" onClick={() => void refreshAll()} title="刷新工具">
                  <Icon name="refresh" size={15} />
                  <span>刷新</span>
                </button>
                <button
                  type="button"
                  className={hs.flags.layer ? 'active' : ''}
                  aria-pressed={hs.flags.layer}
                  title={hs.flags.layer ? '心声流：开' : '心声流：关'}
                  onClick={hs.toggleLayer}
                >
                  <Icon name="brain" size={15} />
                  <span>心流</span>
                </button>
                <button
                  type="button"
                  className={mapOpen ? 'active' : ''}
                  aria-pressed={mapOpen}
                  title="对话大纲"
                  onClick={() => setMapOpen((v) => !v)}
                >
                  <Icon name="list" size={15} />
                  <span>大纲</span>
                </button>
                <button
                  type="button"
                  disabled={!canCompact || compacting}
                  title={
                    compacting
                      ? '正在压缩…'
                      : busy
                        ? '生成中，稍后再试'
                        : messages.length < 2
                          ? '对话太短（至少 2 条消息）'
                          : '压缩较早的对话历史'
                  }
                  onClick={() => void onCompact()}
                >
                  {compacting ? <span className="spinner" /> : <Icon name="spark" size={15} />}
                  <span>{compacting ? '压缩中' : '压缩'}</span>
                </button>
                <button type="button" onClick={onOpenMcp} title={toolTitle}>
                  <Icon name="plug" size={15} />
                  <span>工具 {toolCount}</span>
                </button>
              </div>
              <div className="composer-hint">
                <span>
                  {phone
                    ? busy
                      ? '生成中，可继续输入'
                      : '可粘贴或选择图片'
                    : busy
                      ? 'Enter 加入队列 · Ctrl+Enter 打断并发送 · Shift+Enter 换行'
                      : 'Enter 发送 · Shift+Enter 换行 · 可粘贴或拖入图片'}
                </span>
                <span
                  title={
                    genLabel
                      ? 'TTFT：发出请求到首个输出 token；tok/s：首个到最后一个 token 的估算速度'
                      : undefined
                  }
                >
                  {activeModel ? activeModel.model || activeProvider?.name : '未选择模型'}
                  {genLabel ? ` · ${genLabel}` : ''}
                </span>
              </div>
            </div>
          </div>
  )
}
