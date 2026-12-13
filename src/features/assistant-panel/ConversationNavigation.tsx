import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MouseEvent } from "react";
import { Clock3, Loader2, MoreHorizontal, Plus, RotateCcw, Trash2, X } from "lucide-react";
import type { Conversation } from "../../types";
import {
  formatConversationActivity,
  nextConversationTabScrollLeft,
  sortArchivedConversations,
} from "./conversationNavigationHelpers";

type Props = {
  activeConversations: Conversation[];
  archivedConversations: Conversation[];
  activeConversationId: number | null;
  view: "chat" | "history";
  deletingConversationIds: number[];
  isBusy: (conversationId: number) => boolean;
  onCreate: () => void;
  onSelect: (conversationId: number) => void;
  onArchive: (conversationId: number) => void;
  onToggleHistory: () => void;
  onOpenArchived: (conversationId: number) => void;
  onDeleteArchived: (conversationId: number) => void;
};

type ContextMenuState = { conversation: Conversation; x: number; y: number } | null;

export function ConversationNavigation({
  activeConversations,
  archivedConversations,
  activeConversationId,
  view,
  deletingConversationIds,
  isBusy,
  onCreate,
  onSelect,
  onArchive,
  onToggleHistory,
  onOpenArchived,
  onDeleteArchived,
}: Props) {
  const [contextMenu, setContextMenu] = useState<ContextMenuState>(null);
  const tabListRef = useRef<HTMLDivElement>(null);
  const archived = sortArchivedConversations(archivedConversations);
  const revealTabRef = useCallback((selectedTab: HTMLButtonElement | null) => {
    const tabList = tabListRef.current;
    if (!tabList || !selectedTab) return;

    const viewport = tabList.getBoundingClientRect();
    const tabContainer = selectedTab.closest<HTMLElement>(".assistant-conversation-tab") ?? selectedTab;
    const tab = tabContainer.getBoundingClientRect();
    const nextScrollLeft = nextConversationTabScrollLeft({
      currentScrollLeft: tabList.scrollLeft,
      viewportLeft: viewport.left + tabList.clientLeft,
      viewportWidth: tabList.clientWidth,
      tabLeft: tab.left,
      tabRight: tab.right,
    });
    tabList.scrollLeft = nextScrollLeft;
    tabContainer.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, []);

  useEffect(() => {
    if (!contextMenu) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setContextMenu(null);
    };
    const closeOnPointer = () => setContextMenu(null);
    window.addEventListener("keydown", closeOnEscape);
    window.addEventListener("pointerdown", closeOnPointer);
    return () => {
      window.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener("pointerdown", closeOnPointer);
    };
  }, [contextMenu]);

  useLayoutEffect(() => {
    const tabList = tabListRef.current;
    if (!tabList) return;

    const revealSelectedTab = () => {
      revealTabRef(tabList.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]'));
    };

    revealSelectedTab();
    const grid = tabList.closest(".content-grid");
    window.addEventListener("resize", revealSelectedTab);
    window.addEventListener("pointerup", revealSelectedTab);
    grid?.addEventListener("transitionend", revealSelectedTab);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(revealSelectedTab);
    observer?.observe(tabList);
    return () => {
      window.removeEventListener("resize", revealSelectedTab);
      window.removeEventListener("pointerup", revealSelectedTab);
      grid?.removeEventListener("transitionend", revealSelectedTab);
      observer?.disconnect();
    };
  }, [activeConversationId, activeConversations, revealTabRef]);

  function showContextMenu(event: MouseEvent, conversation: Conversation) {
    event.preventDefault();
    event.stopPropagation();
    setContextMenu({
      conversation,
      x: Math.min(event.clientX, window.innerWidth - 190),
      y: Math.min(event.clientY, window.innerHeight - 100),
    });
  }

  function showContextMenuAtButton(event: MouseEvent<HTMLButtonElement>, conversation: Conversation) {
    event.stopPropagation();
    const bounds = event.currentTarget.getBoundingClientRect();
    setContextMenu({
      conversation,
      x: Math.min(bounds.right - 8, window.innerWidth - 190),
      y: Math.min(bounds.bottom, window.innerHeight - 100),
    });
  }

  return (
    <>
      <div className="assistant-conversation-tabs" role="tablist" aria-label="Agent 会话">
        <div className="assistant-conversation-tab-list" ref={tabListRef}>
          {activeConversations.map((conversation) => {
            const selected = conversation.id === activeConversationId;
            const busy = isBusy(conversation.id);
            const deleting = deletingConversationIds.includes(conversation.id);
            return (
              <div
                key={conversation.id}
                className={`assistant-conversation-tab${selected ? " is-active" : ""}`}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  title={conversation.title}
                  ref={selected ? revealTabRef : undefined}
                  onClick={() => onSelect(conversation.id)}
                >
                  {busy && <Loader2 size={12} className="spin" aria-label="运行中" />}
                  <span className="assistant-conversation-tab-title">{conversation.title}</span>
                </button>
                <button
                  type="button"
                  className="assistant-conversation-close"
                  disabled={deleting}
                  title="归档会话"
                  aria-label={`归档会话 ${conversation.title}`}
                  onClick={() => onArchive(conversation.id)}
                >
                  <X size={12} />
                </button>
              </div>
            );
          })}
        </div>
        <div className="assistant-conversation-controls">
          <button
            type="button"
            className="assistant-conversation-icon-button"
            title="新建会话"
            aria-label="新建会话"
            onClick={onCreate}
          ><Plus size={16} /></button>
          <button
            type="button"
            className={`assistant-conversation-icon-button${view === "history" ? " is-active" : ""}`}
            title={view === "history" ? "返回会话" : "历史会话"}
            aria-label={view === "history" ? "返回会话" : "历史会话"}
            aria-pressed={view === "history"}
            onClick={onToggleHistory}
          ><Clock3 size={15} /></button>
        </div>
      </div>

      {view === "history" && (
        <section className="assistant-conversation-history" aria-label="历史会话">
          <div className="assistant-conversation-history-heading">
            <strong>历史会话</strong>
            <span>按最后交互时间排列</span>
          </div>
          {archived.length === 0 ? (
            <div className="assistant-conversation-history-empty">暂无历史会话</div>
          ) : (
            <div className="assistant-conversation-history-list">
              {archived.map((conversation) => {
                const busy = isBusy(conversation.id);
                const deleting = deletingConversationIds.includes(conversation.id);
                return (
                  <div
                    className="assistant-conversation-history-row"
                    key={conversation.id}
                    title={conversation.title}
                    onContextMenu={(event) => showContextMenu(event, conversation)}
                  >
                    <button
                      type="button"
                      className="assistant-conversation-history-open"
                      disabled={deleting}
                      onClick={() => onOpenArchived(conversation.id)}
                    >
                      <span className="assistant-conversation-history-main">
                        <strong>{conversation.title}</strong>
                        <small>{formatConversationActivity(conversation.updated_at)}</small>
                      </span>
                    </button>
                    {busy && <span className="assistant-history-running"><Loader2 size={12} className="spin" /> 运行中</span>}
                    <button
                      type="button"
                      className="assistant-conversation-menu-button"
                      aria-label={`打开会话 ${conversation.title} 的菜单`}
                      aria-haspopup="menu"
                      title="更多操作"
                      disabled={deleting}
                      onClick={(event) => showContextMenuAtButton(event, conversation)}
                    ><MoreHorizontal size={15} /></button>
                  </div>
                );
              })}
            </div>
          )}
          {contextMenu && (
            <div
              className="assistant-conversation-context-menu"
              role="menu"
              style={{ left: contextMenu.x, top: contextMenu.y }}
              onPointerDown={(event) => event.stopPropagation()}
            >
              <button type="button" role="menuitem" onClick={() => {
                const id = contextMenu.conversation.id;
                setContextMenu(null);
                onOpenArchived(id);
              }}>
                <RotateCcw size={13} /> 恢复并打开
              </button>
              <button type="button" role="menuitem" className="is-danger" onClick={() => {
                const id = contextMenu.conversation.id;
                setContextMenu(null);
                onDeleteArchived(id);
              }}>
                <Trash2 size={13} /> 永久删除
              </button>
            </div>
          )}
        </section>
      )}
    </>
  );
}
