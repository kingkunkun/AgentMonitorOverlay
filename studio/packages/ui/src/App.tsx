import { useEffect, useLayoutEffect, useState, useRef } from "react";
import { OPEN_SETTINGS_EVENT } from "./mcp/shared.js";
import type { Session } from "@amo-studio/protocol";
import type { Scope } from "./board/Board.js";
import { ScopeNav } from "./board/ScopeNav.js";
import { useTopicsVisible, topicsVisible } from "./lib/topicsVisible.js";
import { beginNewChatDraft } from "./newtask/draft.js";
import { useHostState } from "./host/useHostState.js";
import type { Passage } from "./host/client.js";
import { QuickStart } from "./newtask/QuickStart.js";
import { CoworkHandoffs } from "./teamrelay/Cowork.js";
import { CoworkStarts } from "./teamrelay/CoworkStart.js";
import { needsPerson, taskSessions, taskStatus } from "./lib/status.js";
import { useUnreadMail } from "./collab/useInbox.js";
import { useOpenDecisions } from "./collab/DecisionPanel.js";
import { liveDecisions } from "./lib/decisions.js";
import { onGoSession } from "./lib/goSession.js";
import { useChecklist } from "./collab/ChecklistPanel.js";
import { usePendingProposals } from "./planning/ProposalsPanel.js";
import { useTodos } from "./planning/TodoTab.js";
import { SettingsDialog, type SettingsPage, type SettingsTarget } from "./settings/SettingsDialog.js";
import { useSettings } from "./settings/useSettings.js";
import { DevUiBar } from "./settings/DevUi.js";
import { setQuickModels } from "./lib/recents.js";
import { TopBar, ViewBar } from "./shell/TopBar.js";
import { HOME, withOrigin, type View, type ViewContext, type ViewDef } from "./shell/views.js";
import { useDraftReport } from "./shell/draftReport.js";
import { readPlace, savePlace } from "./shell/lastPlace.js";
import { SearchBox } from "./shell/SearchBox.js";
import type { SearchHit } from "./shell/search.js";
import { VIEWS } from "./features.js";
import { experimentalOn, featureOn, FeaturesProvider } from "./lib/features.js";
import { navHistory, useNavHistory } from "./shell/navHistory.js";
import { openReview } from "./gitreview/open.js";
import { openViewer } from "./viewer/open.js";
import { mainSessionId } from "./viewer/owner.js";
import { readIds } from "./lib/storedIds.js";
import { remoteProjectPath } from "./remote/reviewer.js";
import { ALSO_MINE_KEY } from "./focus/pins.js";
import { onHostEvent } from "./host/events.js";
import { setDutyOpener, useDuty, useDutyWatch } from "./duty/duty.js";
import { useDutyTopbarVisible } from "./duty/topbarPref.js";
import { DutyDialog } from "./duty/DutyDialog.js";
import { HostErrorToast, PaneBoundary } from "./lib/ErrorBoundary.js";
import { useSessionSeen, withGrants } from "./lib/sessionSeen.js";
import { remoteButton, useRemote } from "./remote/remote.js";
import { useDesk } from "./desk/useDesk.js";
import { useDeskLead } from "./desk/LeadPop.js";
import { openSessionWindow, withoutTaskWaiting } from "./desk/windows/openSession.js";
import { useStuckAcks } from "./squads/ack.js";
import { isStuck, squadOfSession, squadsNow } from "./squads/model.js";
import { NavSquads } from "./squads/NavSquads.js";
import { renameSquad } from "./squads/parts.js";
import { useDeskWindows } from "./desk/windows/useDeskWindows.js";
import { RemoteDialog } from "./remote/RemoteDialog.js";

// The shell: the Host connection, the scope and the view in front, the top bar and the left column. Pages come from
// the features (features.ts); the data several of them share is loaded here once.

/** Placeholder until the Host is connected (hooks run before the early return). */
const NO_LINK = { url: "", token: "" };

export function App() {
  const host = useHostState();
  // Where the workbench was left, again after a restart or reload (2026-10-15; shell/lastPlace).
  const topicsOn = useTopicsVisible();
  const [scope, setScope] = useState<Scope>(() => { const saved = readPlace().scope; return !topicsVisible() && saved.kind === "topic" ? { kind: "all" } : saved; });
  useEffect(() => { if (!topicsOn && scope.kind === "topic") setScope({ kind: "all" }); }, [scope, topicsOn]);
  const [view, setShownView] = useState<View>(() => readPlace().view);
  useEffect(() => savePlace(view, scope), [view, scope]);
  // 后退 / 前进 (2026-10-19): every place shown is a step, except the one a step back or forward just restored.
  // Noted as it is drawn, not after: an Alt+← in between went back from the place before, so two steps (R4-10, 2026-12-08).
  const restoring = useRef(false);
  useLayoutEffect(() => {
    if (restoring.current) {
      restoring.current = false;
      return;
    }
    navHistory.visit({ view, scope });
  }, [view, scope]);
  const nav = useNavHistory();
  const go = (dir: -1 | 1) => {
    const tasks = host.kind === "ready" ? host.state.tasks : [];
    const place = navHistory.step(dir, (p) => p.view.kind !== "task" || tasks.some((t) => t.id === (p.view as { taskId: string }).taskId));
    if (!place) return;
    restoring.current = true;
    setScope(place.scope);
    // A task page opens again (nav), on that session, read to where it was.
    setShownView(place.view.kind === "task" ? { ...place.view, nav: Date.now(), ...(place.scroll !== undefined ? { scroll: place.scroll } : {}) } : place.view.kind === "squad" && place.scroll !== undefined ? { kind: "squad", squadId: place.view.squadId, ...(place.view.sessionId ? { sessionId: place.view.sessionId } : {}), scroll: place.scroll } : { ...place.view });
  };
  const goRef = useRef(go);
  goRef.current = go;
  // Alt+← / Alt+→, and the mouse's back and forward buttons, as in VS Code and a browser.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
      e.preventDefault();
      goRef.current(e.key === "ArrowLeft" ? -1 : 1);
    };
    const onMouse = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return;
      e.preventDefault();
      goRef.current(e.button === 3 ? -1 : 1);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mouseup", onMouse);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mouseup", onMouse);
    };
  }, []);
  // Pages that stay once opened (ViewDef.keep: 工作台, R3-21 A), by kind.
  const opened = useRef(new Set<View["kind"]>());
  // A task or new-task page remembers where it was opened from (stage 14), whoever opens it: its "←" goes back there.
  const setView = (next: View) => setShownView((current) => withOrigin(next, current));
  const stuckAcks = useStuckAcks();
  const unreadMail = useUnreadMail(host.kind === "ready" ? host.link : NO_LINK);
  const openDecisions = useOpenDecisions(host.kind === "ready" ? host.link : NO_LINK);
  const checklist = useChecklist(host.kind === "ready" ? host.link : NO_LINK);
  const proposals = usePendingProposals(host.kind === "ready" ? host.link : NO_LINK);
  const { todos } = useTodos(host.kind === "ready" ? host.link : NO_LINK);
  const settings = useSettings(host.kind === "ready" ? host.link : NO_LINK);
  // 工作台 (测试功能, 2026-12-02): the 主控弹窗 and its 「主控」 button, on every page once there is a 主控 (desk/LeadPop.tsx).
  const deskInfo = useDesk(host.kind === "ready" ? host.link : NO_LINK, host.kind === "ready" && experimentalOn(settings?.experimentalFeatures, "desk"));
  const deskTask = host.kind === "ready" && deskInfo?.taskId ? host.state.tasks.find((t) => t.id === deskInfo.taskId && !t.archivedAt) : undefined;
  // 工作台窗口 (R3-6): the pinned ones back after a restart; all gone when 工作台 is turned off; the ones sessions open (desk/windows/).
  useDeskWindows(host.kind === "ready" ? host.link : null, host.kind === "ready" && settings ? experimentalOn(settings.experimentalFeatures, "desk") : null, deskTask?.id);
  const deskLead = useDeskLead(host.kind === "ready" ? { link: host.link, state: host.state } : null, deskTask, (next) => setView(next));
  // 远程 (2026-10-29): the top bar's button — 「远程 · N 在线」, a dot while something waits.
  const remoteState = useRemote(host.kind === "ready" ? host.link : null);
  // 值守 (2026-10-31): kept live for the top bar, its dialog and the marks on tasks and sessions.
  useDraftReport(host.kind === "ready" ? host.link : null);
  useDutyWatch(host.kind === "ready" ? host.link : null);
  const duty = useDuty();
  const dutyTopbarVisible = useDutyTopbarVisible();
  const [dutyOpen, setDutyOpen] = useState(false);
  useEffect(() => {
    setDutyOpener(() => setDutyOpen(true));
    return () => setDutyOpener(null);
  }, []);
  // Open, and on which page when something asked for one; `at` remounts it there.
  const [settingsOpen, setSettingsOpen] = useState<false | (SettingsTarget & { at: number })>(false);
  // 设置 on a page asked for from deep inside (the composer's MCP tray: 管理 MCP…).
  useEffect(() => {
    const open = (e: Event) => {
      const { detail } = e as CustomEvent<SettingsPage | SettingsTarget>;
      setSettingsOpen({ ...(typeof detail === "string" ? { page: detail } : detail), at: Date.now() });
    };
    window.addEventListener(OPEN_SETTINGS_EVENT, open);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, open);
  }, []);
  // 远程 (2026-10-29 evening, the user): a dialog over whatever is in front, opened from the top bar or by Focus.
  const [remoteOpen, setRemoteOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);

  // The tilde key opens the board outside editors and modal dialogs.
  useEffect(() => {
    if (host.kind !== "ready" || view.kind === "board") return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.key !== "~" && e.key !== "`") || e.ctrlKey || e.altKey || e.metaKey || e.isComposing || e.defaultPrevented || e.repeat) return;
      const target = e.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select, [role='textbox']"))) return;
      if (document.querySelector("[aria-modal='true'], .modal-backdrop")) return;
      e.preventDefault();
      setShownView({ kind: "board" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [host.kind, view.kind]);

  // Ctrl N: the quick bar from anywhere; Ctrl Shift N: the draft task page.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== "n") return;
      e.preventDefault();
      if (e.shiftKey) {
        setQuickOpen(false);
        setView({ kind: "new" });
      } else setQuickOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Bookmarks are disabled for this fork; keep stored data for compatibility.
  // 外部打开 Review (2026-10-18): another tool asked the Host (POST /api/review/open); this window opens the review window.
  // An event replayed after a reconnect is not a new request.
  useEffect(
    () =>
      onHostEvent((e) => {
        if (e.type !== "review.open" || Date.now() - Date.parse(e.at) > 60_000) return;
        // 远程 Reviewer (2026-11-02): a turn the device a task is granted to started shows here only with 「我也关心」 ticked.
        if (e.onlyIfAlsoMine && !readIds(ALSO_MINE_KEY).includes(e.onlyIfAlsoMine)) return;
        const remote = e.target.remote;
        // A session's AI asked (R4-20): its own window, not brought to the front. Another program, or amo-review without
        // a session: as before, one per project, in front.
        const own = e.target.sessionId ? { sessionId: mainSessionId(sessionsNow.current, e.target.sessionId), background: true } : {};
        if (remote && e.target.mode === "file" && e.target.file) {
          openViewer({ path: remoteProjectPath(e.target.file), remote, ...own, ...(e.target.line ? { line: e.target.line, ...(e.target.endLine ? { endLine: e.target.endLine } : {}) } : {}) });
          return;
        }
        if (e.target.mode === "file" && e.target.file) {
          openViewer({ path: e.target.file, workspaceId: e.target.workspaceId, line: e.target.line, endLine: e.target.endLine, ...own });
          return;
        }
        openReview({ ...e.target, ...own, nonce: `ext-${e.seq}` });
      }),
    [],
  );
  // 在 Studio 里打开 (2026-11-05, plans/done/relay-round-2026-11-05.md J1): AMO 中转 asked the Host to show the session that sent
  // one of its threads; the workbench goes there and comes forward, as Focus's 在工作台打开 does.
  useEffect(
    () =>
      onHostEvent((e) => {
        if (e.type !== "ui.open" || Date.now() - Date.parse(e.at) > 60_000) return;
        void window.amo?.openInWorkbench?.({ taskId: e.taskId, sessionId: e.sessionId });
      }),
    [],
  );
  // 查看包 (2026-10-23): an agent handed the person something to look at (view_open); its session's viewer window shows
  // it, without coming to the front (R4-20).
  useEffect(
    () =>
      onHostEvent((e) => {
        if (e.type !== "viewpack.open" || Date.now() - Date.parse(e.at) > 60_000) return;
        if (e.onlyIfAlsoMine && !readIds(ALSO_MINE_KEY).includes(e.onlyIfAlsoMine)) return;
        openViewer({ path: "", pack: e.packId, background: true, ...(e.sessionId ? { sessionId: mainSessionId(sessionsNow.current, e.sessionId) } : {}), ...(e.itemId ? { item: e.itemId } : {}), ...(e.remote ? { remote: e.remote } : {}) });
      }),
    [],
  );

  // Where the window was when Focus asked it to go somewhere (2026-10-26: 「在工作台打开」 that seemed to do nothing).
  const viewNow = useRef(view);
  viewNow.current = view;
  const sessionsNow = useRef<readonly Session[]>([]);
  sessionsNow.current = host.kind === "ready" ? host.state.sessions : [];
  // 小队 (R4-2, 2026-12-07): a session of one opens on its 小队's page, from Focus, 「需要你」 and 搜索 alike; false when it
  // is in none (or 工作台 is off).
  const openInSquad = useRef((_sessionId: string, _passage?: Passage): boolean => false);
  openInSquad.current = (sessionId, passage) => {
    const squadId = squadOfSession(host.kind === "ready" ? host.state.squads : undefined, sessionId, sessionsNow.current);
    if (!squadId) return false;
    setView({ kind: "squad", squadId, sessionId, nav: Date.now(), ...(passage ? { passage } : {}) });
    return true;
  };
  useEffect(
    () =>
      // From Focus: a task (and session), or the board when no task is named (scheduler proposals).
      // From the bookmarks window too: a passage to scroll to and flash.
      window.amo?.onNavigate?.(({ taskId, sessionId, passage, topicId, calloutId, settings: settingsPage }) => {
        // 远程 (2026-10-29): Focus's 「去处理」 on a pairing or task request → the 远程 dialog (设置 → 远程 before it was its
        // own; the shell still asks with `settings: "remote"`).
        if (settingsPage === "remote") {
          setSettingsOpen(false);
          setRemoteOpen(true);
          return;
        }
        const was = viewNow.current;
        const modal = document.querySelector<HTMLElement>("[aria-modal='true'], .modal-backdrop");
        window.amo?.trace?.({
          where: "#main navigate",
          to: { taskId, sessionId: sessionId ?? null },
          from: was.kind === "task" ? { task: was.taskId, session: was.sessionId ?? null } : was.kind,
          modal: modal ? (modal.getAttribute("aria-label") ?? modal.querySelector("[aria-label]")?.getAttribute("aria-label") ?? modal.className) : null,
          visible: document.visibilityState,
        });
        // 画布审阅 (2026-10-27): a topic's canvas, a question on it opened.
        if (!taskId && topicId) {
          setScope({ kind: "topic", id: topicId });
          setView({ kind: "canvas", ...(calloutId ? { callout: calloutId } : {}), nav: Date.now() });
          return;
        }
        // Focus names a 小队's session without its task, also one that has one: its 小队's page.
        if (!taskId && sessionId && openInSquad.current(sessionId, passage)) return;
        // A session without a task (R3-25): its window, the workbench staying where it is. A topic's own: home, as before.
        const alone = !taskId && sessionId ? sessionsNow.current.find((s) => s.id === sessionId) : undefined;
        if (alone && !alone.topicId) return alone.taskId ? setView({ kind: "task", taskId: alone.taskId, sessionId: alone.id, nav: Date.now() }) : openSessionWindow(alone.id);
        setView(taskId ? { kind: "task", taskId, ...(sessionId ? { sessionId } : {}), ...(sessionId && passage ? { passage } : {}), nav: Date.now() } : HOME);
      }),
    [],
  );
  // A session named in a conversation (R5-8: a 队员's message, a card's work): its 小队's page, its task, or its window.
  useEffect(
    () =>
      onGoSession((sessionId) => {
        if (openInSquad.current(sessionId)) return;
        const s = sessionsNow.current.find((x) => x.id === sessionId);
        if (s?.taskId) setView({ kind: "task", taskId: s.taskId, sessionId: s.id, nav: Date.now() });
        else if (s && !s.topicId) openSessionWindow(s.id);
      }),
    [],
  );

  // A place come back to that is gone (a deleted task, an archived topic or project): the board, everything in scope.
  const ready = host.kind === "ready" ? host.state : null;
  // The pet still controls the operating system's window icon.
  const seenHere = useSessionSeen();
  const seen = ready ? withGrants(seenHere, ready.tasks, ready.sessions) : seenHere;
  useEffect(() => window.amo?.setAppIcon?.(null), []);
  useEffect(() => {
    if (!ready) return;
    if (view.kind === "task" && !ready.tasks.some((t) => t.id === view.taskId)) setShownView(HOME);
    const gone =
      (scope.kind === "topic" && !ready.topics.some((t) => t.id === scope.id && !t.archivedAt)) ||
      (scope.kind === "workspace" && !ready.workspaces.some((w) => w.id === scope.id && !w.archivedAt));
    if (gone) setScope({ kind: "all" });
  }, [ready, view, scope]);

  if (host.kind !== "ready") {
    return (
      <div className="app">
        <TopBar onView={() => undefined} needs={0} scopeName="" />
        <ViewBar views={VIEWS.filter((d) => !d.experimental)} view={view} scope={scope} onView={() => undefined} onNew={() => undefined} search={<SearchBox state={null} onOpen={() => undefined} disabled />} disabled />
        <div className="placeholder" data-testid="host-status">
          {host.kind === "connecting" ? "正在连接 Host…" : `未连接：${host.reason}`}
        </div>
      </div>
    );
  }

  const { state, link, live } = host;
  const disabled = settings?.disabledFeatures ?? [];
  // 设置 → 模型 → 快速选择, for every model row of this window.
  setQuickModels(settings?.quickModels);
  // 测试功能 (2026-11-01): their tabs and pages are there only while turned on; until the settings arrive, none are.
  const experimental = settings?.experimentalFeatures ?? [];
  const views = VIEWS.filter((d) => (topicsOn || (d.kind !== "canvas" && d.kind !== "panorama")) && featureOn(disabled, d.feature) && experimentalOn(experimental, d.experimental));
  const planning = featureOn(disabled, "planning");
  const decisionsByTask = new Map<string, number>();
  for (const d of liveDecisions(openDecisions, state.sessions)) if (d.taskId) decisionsByTask.set(d.taskId, (decisionsByTask.get(d.taskId) ?? 0) + 1);
  // A task needs the person when a session waits for approval or review, or an agent asked for a decision.
  // Pending scheduler proposals wait for the person too (one each: they are not tasks yet).
  // A session without a task (a 小队's, R3-25) is on no list: counted by itself.
  // With its 卡住 ones (R4-2) and those with a message to send or let in (R4-32), as its 小队 counts them.
  const asksNow = withoutTaskWaiting(state.sessions, openDecisions);
  const aloneNeeds = squadsNow(state, stuckAcks).flatMap((q) => q.needs.flatMap((x) => ((isStuck(x) || x.wait) && x.s && !x.s.taskId ? [x.s] : [])));
  const aloneWaiting = [...asksNow, ...aloneNeeds.filter((s) => !asksNow.includes(s))];
  const otherNeeds =
    state.tasks.filter((t) => !t.archivedAt).filter((t) => needsPerson(taskStatus(taskSessions(t, state.sessions))) || decisionsByTask.has(t.id)).length +
    (planning ? proposals.length : 0);
  const needs = aloneWaiting.length + otherNeeds;
  // The list shows what waits in the tasks and, with their 小队, in those (R4-2). Only 小队 wait: the first one's page. One
  // in neither has its window.
  const onNeeds = () => {
    const lost = aloneWaiting.find((s) => !squadOfSession(state.squads, s.id));
    if (!lost && !otherNeeds && aloneWaiting[0] && openInSquad.current(aloneWaiting[0].id)) return;
    setView(HOME);
    if (lost) openSessionWindow(lost.id);
  };
  const scopeName =
    scope.kind === "topic" ? (state.topics.find((t) => t.id === scope.id)?.title ?? "") : scope.kind === "workspace" ? (state.workspaces.find((w) => w.id === scope.id)?.name ?? "") : "";
  const ctx: ViewContext = {
    link,
    state,
    scope,
    data: { unreadMail, openDecisions, decisionsByTask, checklist, proposals, todos },
    disabled,
    experimental,
    setView,
    front: true,
  };
  // A page of a feature that was just turned off falls back to the list.
  const shown: View = views.some((d) => d.kind === view.kind) ? view : HOME;
  // A task opened from a 小队's page counts as in it.
  const squadPlace = shown.kind === "squad" ? shown : "back" in shown && shown.back?.kind === "squad" ? shown.back : null;
  const squadInFront = squadPlace?.squadId ?? null;
  const def = views.find((d) => d.kind === shown.kind) as ViewDef<typeof shown.kind> | undefined;
  if (def?.keep) opened.current.add(shown.kind);
  // Turned off: gone for good, not back behind the others when turned on again.
  for (const kind of opened.current) if (!views.some((d) => d.kind === kind)) opened.current.delete(kind);
  // "+ 新任务" over a canvas works as the canvas's own: the task goes into that topic and "←" returns to the canvas.
  const liveTopics = state.topics.filter((t) => !t.archivedAt);
  const canvasTopic = shown.kind === "canvas" ? ((scope.kind === "topic" ? liveTopics.find((t) => t.id === scope.id) : undefined) ?? liveTopics[0]) : undefined;
  // 搜索: a task, a task's session, or a topic's own session (on that topic's canvas).
  const openHit = (hit: SearchHit) => {
    if (hit.kind === "task") setView({ kind: "task", taskId: hit.id, nav: Date.now() });
    else if (openInSquad.current(hit.id)) return;
    else if (hit.taskId) setView({ kind: "task", taskId: hit.taskId, sessionId: hit.id, nav: Date.now() });
    else if (hit.topicId) {
      setScope({ kind: "topic", id: hit.topicId });
      setView({ kind: "canvas" });
    } else openSessionWindow(hit.id);
  };

  return (
    <FeaturesProvider disabled={disabled}>
    <div className="app">
      <TopBar
        onView={setView}
        needs={needs}
        onNeeds={onNeeds}
        scopeName={scopeName}
        cooperationLink={link}
        nav={{ ...nav, go }}
        remote={{ ...remoteButton(remoteState), current: remoteOpen, open: () => setRemoteOpen(true) }}
        {...(dutyTopbarVisible ? { duty: { on: duty?.items.filter((i) => i.enabled).length ?? 0, total: duty?.items.length ?? 0, running: (duty?.running.length ?? 0) > 0, open: () => setDutyOpen(true) } } : {})}
      />
      <DevUiBar link={link} dir={settings?.devUiDir ?? null} />
      <div className="body">
        <ScopeNav
          link={link}
          workspaces={state.workspaces}
          topics={state.topics}
          tasks={state.tasks}
          sessions={state.sessions}
          scope={scope}
          live={live}
          onScope={(s) => {
            setScope(s);
            setView(HOME);
          }}
          onSettings={() => setSettingsOpen({ at: Date.now() })}
          currentChat={shown.kind === "task" ? shown.taskId : undefined}
          onOpenChat={(id) => { const t = state.tasks.find((t) => t.id === id); if (t) setScope({ kind: "workspace", id: t.workspaceId }); setView({ kind: "task", taskId: id }); }}
          onNewChat={(id) => { const projectId = id ?? (scope.kind === "workspace" ? scope.id : null); beginNewChatDraft(state.profiles, projectId); if (projectId) setScope({ kind: "workspace", id: projectId }); setView({ kind: "new" }); }}
          // 全景 (11-04): from the left column, not a tab; a task opened from it counts as in it.
          desk={views.some((d) => d.kind === "desk") ? { current: shown.kind === "desk" || ("back" in shown && shown.back?.kind === "desk"), open: () => setView({ kind: "desk" }) } : undefined}
          squads={
            state.squads && views.some((d) => d.kind === "squad")
              ? {
                  current: squadInFront !== null,
                  section: (drag) => <NavSquads squads={state.squads ?? []} sessions={state.sessions} current={squadInFront} onOpen={(squadId) => setView({ kind: "squad", squadId })} onNew={() => setView({ kind: "new", squad: true })} onRename={(id, name) => renameSquad(link, id, name)} drag={drag} />,
                }
              : undefined
          }
          panorama={views.some((d) => d.kind === "panorama") ? { current: shown.kind === "panorama" || ("back" in shown && shown.back?.kind === "panorama"), open: () => setView({ kind: "panorama" }) } : undefined}
        />
        <div className="main-col">
          <ViewBar
            views={views}
            view={shown}
            scope={scope}
            onView={setView}
            onNew={() => { beginNewChatDraft(state.profiles, scope.kind === "workspace" ? scope.id : null); setView(canvasTopic ? { kind: "new", topicId: canvasTopic.id, back: { kind: "canvas" } } : { kind: "new" }); }}
            search={<SearchBox state={state} onOpen={openHit} />}
            lead={deskLead.button}
            data={ctx.data}
          />
          {/* A page that fails to render says so; the title bar, the left column and the sessions carry on. */}
          <div className="main-stack">
            {!def?.keep && (
              <main className="main">
                <PaneBoundary resetKey={JSON.stringify(shown)}>{def?.render(shown as never, ctx)}</PaneBoundary>
              </main>
            )}
            {/* The same element in front and behind (a new one would load its frame again). */}
            {views
              .filter((d) => d.keep && opened.current.has(d.kind))
              .map((d) => {
                const front = d.kind === shown.kind;
                return (
                  <div key={d.kind} className="main kept" data-front={front} {...(front ? { role: "main" } : { "aria-hidden": true })}>
                    <PaneBoundary resetKey={String(front)}>{d.render((front ? shown : { kind: d.kind }) as never, { ...ctx, front })}</PaneBoundary>
                  </div>
                );
              })}
          </div>
        </div>
      </div>
      <HostErrorToast />
      {deskLead.pop}
      {settingsOpen && (
        <SettingsDialog
          key={settingsOpen.at}
          link={link}
          state={state}
          settings={settings}
          {...(settingsOpen.page ? { page: settingsOpen.page } : {})}
          {...(settingsOpen.modelView ? { modelView: settingsOpen.modelView } : {})}
          onClose={() => setSettingsOpen(false)}
          onOpenRemote={() => {
            setSettingsOpen(false);
            setRemoteOpen(true);
          }}
        />
      )}
      {dutyOpen && (
        <DutyDialog
          link={link}
          state={state}
          onClose={() => setDutyOpen(false)}
          onOpenTask={(taskId, sessionId) => {
            setDutyOpen(false);
            setView({ kind: "task", taskId, ...(sessionId ? { sessionId } : {}), nav: Date.now() });
          }}
          onSettings={() => {
            setDutyOpen(false);
            setSettingsOpen({ page: "duty", at: Date.now() });
          }}
        />
      )}
      {remoteOpen && (
        <RemoteDialog
          link={link}
          tasks={state.tasks}
          profiles={state.profiles}
          workspaces={state.workspaces}
          topics={state.topics}
          onClose={() => setRemoteOpen(false)}
          onOpenTask={(taskId) => {
            setRemoteOpen(false);
            setView({ kind: "task", taskId, nav: Date.now() });
          }}
          // 远程创建 (2026-10-29): the new-task page in 「在别的设备上」.
          onNewTaskOn={(peer) => {
            setRemoteOpen(false);
            setView({ kind: "new", remote: peer });
          }}
        />
      )}
      {/* 转到我的会话 (2026-11-23): a 子会话 the 中转 client handed to Studio here asks which session takes it. */}
      <CoworkHandoffs link={link} tasks={state.tasks} sessions={state.sessions} workspaces={state.workspaces} topics={state.topics} profiles={state.profiles} />
      {/* 从对话里拉起协作 (2026-11-26): an AI's cowork_start opens the 开启协作 window; while one waits, a line with 打开. */}
      <CoworkStarts link={link} world={{ tasks: state.tasks, sessions: state.sessions, workspaces: state.workspaces, topics: state.topics }} profiles={state.profiles} />
      {quickOpen && (
        <QuickStart
          link={link}
          workspaces={state.workspaces}
          topics={state.topics}
          tasks={state.tasks}
          sessions={state.sessions}
          profiles={state.profiles}
          onClose={() => setQuickOpen(false)}
          onExpand={() => {
            setQuickOpen(false);
            setView({ kind: "new" });
          }}
          onCreated={(task, session) => {
            setQuickOpen(false);
            // A task only filed leaves the person where they were.
            if (session) setView({ kind: "task", taskId: task.id, sessionId: session.id, created: true });
          }}
        />
      )}
    </div>
    </FeaturesProvider>
  );
}
