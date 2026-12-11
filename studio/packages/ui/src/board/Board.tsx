import { useEffect, useState } from "react";
import { inTurn, type RemoteState, type Session, type Task, type Topic, type Workspace } from "@amo-studio/protocol";
import { useTopicsVisible } from "../lib/topicsVisible.js";
import type { HostLink } from "../host/client.js";
import { copyStatus, grantsOf, useRemote, type CopyStatus } from "../remote/remote.js";
import { takenText, teamTaken, teamWaits, useSeenTaken, useTeamThreads } from "../teamrelay/TeamRelay.js";
import { COLUMN_NAMES, relativeTime, SESSION_LOOK, taskStatus } from "../lib/status.js";
import { unseenSessions, useSessionSeen, withGrants } from "../lib/sessionSeen.js";
import { ArchiveIcon } from "../task/Archived.js";
import { ArchivedTasks } from "./ArchivedTasks.js";
import { KindIcon } from "./KindIcon.js";
import { setBoardFilter, setBoardFolder, useBoardFilter, useBoardFolder } from "./prefs.js";
import { activityAt, byActivity, DAY_GROUP_NAMES, folderCounts, folderOf, groupByDay, matchesFilter, QUICK_FILTER_NAMES, QUICK_FILTERS, type FolderCount, type QuickFilter, type RowFacts } from "./timeline.js";
import { dutyOfTask, useDuty } from "../duty/duty.js";
import { RunIndicator } from "../lib/RunIndicator.js";

/** What the board shows: everything, one topic's tasks, or one project's. Archived tasks are never on the board. */
export type Scope = { kind: "all" } | { kind: "topic"; id: string } | { kind: "workspace"; id: string };

export function inScope(task: Task, scope: Scope): boolean {
  if (task.archivedAt) return false;
  if (scope.kind === "all") return true;
  if (scope.kind === "topic") return task.topicId === scope.id;
  return task.workspaceId === scope.id;
}

interface BoardProps {
  tasks: readonly Task[];
  sessions: readonly Session[];
  workspaces: readonly Workspace[];
  topics: readonly Topic[];
  scope: Scope;
  onOpen(task: Task): void;
  /** Mark a task in review as done. */
  onDone?(task: Task): void;
  /** Unread mail and open decisions per task id. */
  mail?: ReadonlyMap<string, number>;
  decisions?: ReadonlyMap<string, number>;
  /** Checklist progress per task id (tasks made from a pack template). */
  checklist?: ReadonlyMap<string, { done: number; total: number }>;
  /** Archive selected idle local tasks. */
  onArchive?(tasks: readonly Task[]): Promise<readonly Task[]>;
  /** 远程 (step 2): where copies of remote tasks run and whether they can be reached; what this computer granted. */
  link?: HostLink;
}

const ALL: Scope = { kind: "all" };

const EMPTY: Record<QuickFilter, string> = { all: "这里还没有任务", attention: "没有要你处理的任务", running: "没有进行中的任务", unseen: "新完成的任务都看过了" };

export function Board({ tasks, sessions, workspaces, topics, scope, onOpen, onDone, mail, decisions, checklist, onArchive, link }: BoardProps) {
  const remote = useRemote(link ?? null);
  const teamThreads = useTeamThreads(link ?? null);
  const { seen: seenTaken } = useSeenTaken(teamThreads);
  const seenData = useSessionSeen();
  const topicsOn = useTopicsVisible();
  const folderPick = useBoardFolder();
  const filter = useBoardFilter();
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [archiving, setArchiving] = useState(false);
  const [archiveMessage, setArchiveMessage] = useState<{ text: string; error: boolean }>();

  // The board holds every folder's tasks (2026-11-23). Picking a project on the left, or opening a chat in one, used to
  // narrow it to that project, so a task run in another folder seemed gone; the folder bar on top narrows it now. A
  // topic's board still holds that topic's tasks.
  const boardScope: Scope = scope.kind === "topic" ? scope : ALL;
  const byTask = sessionsByTask(sessions);
  const sessionsOf = (task: Task): Session[] => byTask.get(task.id) ?? [];
  const at = new Map(tasks.map((t) => [t.id, activityAt(t, sessionsOf(t))]));
  const atOf = (task: Task): string => at.get(task.id) ?? task.updatedAt;
  const inBoard = tasks.filter((t) => inScope(t, boardScope));
  const folders = folderCounts(inBoard, workspaces, atOf);
  const folder = folderPick !== "all" && folders.some((f) => f.key === folderPick) ? folderPick : "all";
  const inFolder = (t: Task) => folder === "all" || folderOf(t, workspaces).key === folder;
  const visible = inBoard.filter(inFolder).sort((a, b) => byActivity({ at: atOf(a), id: a.id }, { at: atOf(b), id: b.id }));
  // 新完成: a reply of the task ended (or failed) since the person last looked at it, as Focus counts it.
  const unseen = new Set(unseenSessions(sessions, withGrants(seenData, tasks, sessions)).flatMap((s) => (s.taskId ? [s.taskId] : [])));
  const factsOf = new Map<string, RowFacts>(
    visible.map((t) => {
      const own = sessionsOf(t);
      return [t.id, { status: taskStatus(own), running: own.some((s) => !s.archivedAt && s.status === "running"), unseen: unseen.has(t.id), decisions: decisions?.get(t.id) ?? 0 }];
    }),
  );
  const filterCount = (f: QuickFilter) => visible.filter((t) => matchesFilter(f, factsOf.get(t.id)!)).length;
  const rows = visible.filter((t) => matchesFilter(filter, factsOf.get(t.id)!));
  const isSelectable = (task: Task) => !task.remote && !sessionsOf(task).some((s) => !s.archivedAt && inTurn(s.status));
  const selectable = selecting ? rows.filter(isSelectable) : [];
  const picked = selectable.filter((t) => selected.has(t.id));
  const scopeKey = boardScope.kind === "topic" ? boardScope.id : "";
  useEffect(() => setSelected(new Set()), [folder, filter, scopeKey]);
  function closeSelection() {
    setSelecting(false);
    setSelected(new Set());
  }
  async function archive(list: readonly Task[]) {
    if (!onArchive || !list.length || archiving) return;
    setArchiving(true);
    setArchiveMessage(undefined);
    try {
      const failed = await onArchive(list);
      const done = list.length - failed.length;
      setArchiveMessage(failed.length
        ? { error: true, text: `已归档 ${done} 项，${failed.length} 项未能归档：${failed.slice(0, 3).map((t) => t.title || "未命名任务").join("、")}${failed.length > 3 ? "等" : ""}` }
        : { error: false, text: `已归档 ${done} 项` });
      if (!failed.length) closeSelection();
      else setSelected(new Set(failed.map((t) => t.id)));
    } catch {
      setArchiveMessage({ error: true, text: "归档失败，请重试。" });
    } finally {
      setArchiving(false);
    }
  }
  function checkbox(task: Task) {
    if (!selecting) return null;
    const allowed = isSelectable(task);
    const title = allowed ? `选择 ${task.title || "未命名任务"}` : task.remote ? "远程任务不能批量归档" : "等待此任务结束后再归档";
    return <label className="board-checkbox" title={title}>
      <input type="checkbox" aria-label={title} data-testid="timeline-select" disabled={!allowed || archiving} checked={allowed && selected.has(task.id)} onChange={(e) => {
        const checked = e.currentTarget.checked;
        setSelected((old) => {
          const next = new Set(old);
          if (checked) next.add(task.id);
          else next.delete(task.id);
          return next;
        });
      }} />
    </label>;
  }
  const waitingOf = (task: Task): string[] => {
    const own = sessionsOf(task);
    return [...teamWaits(teamThreads, own), ...teamTaken(teamThreads, own, Date.now(), seenTaken).map(takenText)];
  };
  const archivedHere = <ArchivedTasks tasks={tasks.filter(inFolder)} sessions={sessions} workspaces={workspaces} topics={topics} scope={boardScope} onOpen={onOpen} />;

  const head = (
    <div className="board-head">
      <FolderBar folders={folders} total={inBoard.length} value={folder} />
      <div className="board-tools">
        <div className="board-filters" role="group" aria-label="快速筛选">
          {QUICK_FILTERS.map((f) => {
            const n = f === "all" ? visible.length : filterCount(f);
            const attn = f === "attention" && n > 0;
            return (
              <button key={f} type="button" className={["board-chip", filter === f ? "on" : "", attn ? "attn" : ""].filter(Boolean).join(" ")} aria-pressed={filter === f} onClick={() => setBoardFilter(f)} data-testid="board-filter" data-filter={f}>
                {QUICK_FILTER_NAMES[f]}
                <span className="board-chip-count">{n}</span>
              </button>
            );
          })}
        </div>
        <span className="board-tools-gap" />
        {onArchive && (selecting
          ? <button type="button" className="board-chip on" disabled={archiving} onClick={closeSelection} data-testid="board-select-clear">取消多选</button>
          : <button type="button" className="board-chip" disabled={archiving || !rows.some(isSelectable)} onClick={() => { setArchiveMessage(undefined); setSelecting(true); }} data-testid="board-select">多选</button>)}
      </div>
      {selecting && <div className="board-selection" role="group" aria-label="批量归档">
        <span data-testid="board-selection-count">已选 {picked.length} 项</span>
        <button type="button" className="board-chip" disabled={archiving || !selectable.length || picked.length === selectable.length} onClick={() => setSelected(new Set(selectable.map((t) => t.id)))} data-testid="board-select-all">全选当前列表</button>
        <span className="board-tools-gap" />
        <button type="button" className="bar-btn labeled soft-danger" disabled={archiving || !picked.length} onClick={() => void archive(picked)} data-testid="board-archive-selected"><ArchiveIcon size={14} />{archiving ? "归档中…" : "归档所选"}</button>
      </div>}
      {archiveMessage && <span className={archiveMessage.error ? "form-error" : "settings-hint"} role={archiveMessage.error ? "alert" : "status"}>{archiveMessage.text}</span>}
    </div>
  );

  return (
    <section className="board-tl" aria-label="看板" data-testid="board-timeline">
      {head}
      <div className="tl-list">
        {groupByDay(rows, atOf).map((g) => (
          <div className="tl-group" key={g.group} data-testid="timeline-group" data-group={g.group}>
            <div className="tl-group-head">
              <span className="tl-group-name">{DAY_GROUP_NAMES[g.group]}</span>
              <span className="tl-group-count">{g.rows.length}</span>
            </div>
            {g.rows.map((task) => (
              <TimelineRow
                key={task.id}
                task={task}
                selection={checkbox(task)}
                at={atOf(task)}
                sessions={sessionsOf(task)}
                facts={factsOf.get(task.id)!}
                workspaces={workspaces}
                topics={topics}
                topicsOn={topicsOn && boardScope.kind !== "topic"}
                remote={remote}
                onOpen={onOpen}
                // 待审阅 piles up (Studio moves a card there when its sessions stop and never on): 完成 takes it off.
                {...(onDone && !task.remote && task.column === "review" ? { onDone: () => onDone(task) } : {})}
                mail={mail?.get(task.id) ?? 0}
                teamWaiting={waitingOf(task)}
                {...(checklist?.get(task.id) ? { checklist: checklist.get(task.id)! } : {})}
              />
            ))}
          </div>
        ))}
        {rows.length === 0 && <div className="empty-col">{EMPTY[filter]}</div>}
        <div className="tl-archived">{archivedHere}</div>
      </div>
    </section>
  );
}

function sessionsByTask(sessions: readonly Session[]): Map<string, Session[]> {
  const by = new Map<string, Session[]>();
  for (const s of sessions) {
    if (!s.taskId) continue;
    const list = by.get(s.taskId);
    if (list) list.push(s);
    else by.set(s.taskId, [s]);
  }
  return by;
}

/** 文件夹: 全部, then one chip per folder, the one with the newest activity first; a second click goes back to 全部. */
function FolderBar({ folders, total, value }: { folders: readonly FolderCount[]; total: number; value: string }) {
  return (
    <div className="board-folders" role="toolbar" aria-label="按文件夹筛选" data-testid="board-folders">
      <button type="button" className={value === "all" ? "board-chip on" : "board-chip"} aria-pressed={value === "all"} onClick={() => setBoardFolder("all")} title="所有文件夹的任务" data-testid="board-folder" data-folder-key="all">
        全部
        <span className="board-chip-count">{total}</span>
      </button>
      {folders.map((f) => (
        <button key={f.key} type="button" className={value === f.key ? "board-chip on" : "board-chip"} aria-pressed={value === f.key} onClick={() => setBoardFolder(value === f.key ? "all" : f.key)} title={f.title} data-testid="board-folder" data-folder-key={f.key}>
          <KindIcon kind="workspace" />
          <span className="board-chip-name">{f.label}</span>
          <span className="board-chip-count">{f.count}</span>
        </button>
      ))}
    </div>
  );
}

/** 时间线的一行: status, title, folder, column, when it last moved; 完成 beside it while it waits in 待审阅. */
function TimelineRow({
  task,
  selection,
  at,
  sessions,
  facts,
  workspaces,
  topics,
  topicsOn,
  remote,
  onOpen,
  onDone,
  mail,
  teamWaiting,
  checklist,
}: {
  task: Task;
  selection: React.ReactNode;
  /** Its latest activity (timeline.activityAt). */
  at: string;
  sessions: Session[];
  facts: RowFacts;
  workspaces: readonly Workspace[];
  topics: readonly Topic[];
  topicsOn: boolean;
  remote: RemoteState | null;
  onOpen(t: Task): void;
  onDone?(): void;
  mail: number;
  teamWaiting: string[];
  checklist?: { done: number; total: number };
}) {
  const { status, unseen, decisions } = facts;
  const look = status ? SESSION_LOOK[status] : null;
  const duty = dutyOfTask(useDuty(), task.id);
  const copy: CopyStatus | null = copyStatus(task, remote);
  const off = !!copy && (copy.state === "offline" || copy.state === "revoked");
  const granted = grantsOf(remote, task.id);
  const folder = folderOf(task, workspaces);
  const topic = topicsOn && task.topicId ? (topics.find((t) => t.id === task.topicId)?.title ?? null) : null;
  const live = sessions.filter((s) => !s.archivedAt);
  const mains = live.filter((s) => s.kind === "main").length;
  const meta = [mains ? `${mains} 个会话` : task.firstMessage ? "第一句话已写好" : "还没有会话", checklist ? `清单 ${checklist.done}/${checklist.total}` : ""].filter(Boolean).join(" · ");
  const asks = [decisions ? `${decisions} 个待决策` : "", mail ? `${mail} 条留言` : "", ...teamWaiting].filter(Boolean).join(" · ");
  const className = ["tl-row", unseen ? "unseen" : "", off ? "remote-off" : ""].filter(Boolean).join(" ");

  return (
    <div className={className} data-testid="timeline-row" data-task-id={task.id}>
      {selection}
      <button type="button" className="tl-card" onClick={() => onOpen(task)} data-testid="task-card" data-task-id={task.id} {...(copy ? { "data-remote": copy.state } : {})}>
        <span className="tl-status">{facts.running ? <RunIndicator status="running" /> : <span className="dot" style={{ background: look?.dot ?? "var(--muted-dot)" }} />}</span>
        <span className="tl-main">
          <span className="tl-title">
            {unseen && (
              <span className="new-badge" title="有回复结束了，你还没看过" data-testid="card-new">
                新完成
              </span>
            )}
            {task.lead && (
              <span className="lead-badge" title="主控：协调这个专题（或项目）的任务" data-testid="lead-badge">
                主控
              </span>
            )}
            {duty.length > 0 && (
              <span className="duty-chip" title={`值守开着：${duty.map((i) => i.title).join("、")}`} data-testid="card-duty">
                值守
              </span>
            )}
            <span className="tl-title-text">{task.title || "未命名任务"}</span>
          </span>
          <span className="tl-sub">
            <span className="tl-folder" title={copy ? `在 ${copy.name} 上运行` : folder.title} data-testid="card-folder">
              {copy ? <span className="remote-badge">远程</span> : <KindIcon kind="workspace" />}
              <span className="tl-folder-name">{copy ? (off ? copy.label : (task.remote?.project ?? copy.name)) : folder.label}</span>
            </span>
            {topic && (
              <span className="card-topic" title={`专题：${topic}`}>
                <KindIcon kind="topic" />
                {topic}
              </span>
            )}
            <span className="tl-state" style={look ? { color: look.text } : undefined}>
              {look?.label ?? "未开始"}
            </span>
            <span className={`tl-column col-${task.column}`}>{COLUMN_NAMES[task.column]}</span>
            <span className="tl-meta">{meta}</span>
            {asks && (
              <span className="card-asks" data-testid="card-asks">
                {asks}
              </span>
            )}
            {granted.length > 0 && (
              <span className="card-granted" data-testid="card-granted" title="这个任务授权给了你的其他设备远程使用">
                已授权给 {granted.map((g) => g.name).join("、")}
              </span>
            )}
          </span>
        </span>
        <span className="tl-time" title={new Date(at).toLocaleString()}>
          {relativeTime(at)}
        </span>
      </button>
      {onDone && (
        <button type="button" className="bar-btn labeled tl-done" onClick={onDone} title="看过了：移到「完成」，它就不再待审阅" data-testid="timeline-done">
          完成
        </button>
      )}
    </div>
  );
}
