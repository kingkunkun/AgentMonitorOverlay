import { useEffect, useRef, useState } from "react";
import { nameLine, remoteHeldTasks, type Session, type StateSnapshot } from "@amo-studio/protocol";
import { useHostState } from "../host/useHostState.js";
import { needsPerson } from "../lib/status.js";
import { noteFocusJump } from "../lib/focusJump.js";
import { hangsUnderOf, interruptedSince, leadsTalking, noteSeen, runningSubs, subsByParent, unseenSessions, useSessionSeen, withGrants } from "../lib/sessionSeen.js";
import { DecisionCard, squadLabel, useNotices, useOpenDecisions } from "../collab/DecisionPanel.js";
import { liveDecisions } from "../lib/decisions.js";
import { usePendingProposals } from "../planning/ProposalsPanel.js";
import { useTaskPlans } from "../taskplans/TaskPlans.js";
import { RelayCard, useRelays } from "../relays/Relays.js";
import { TeamSendCard, useTeamSends } from "../teamrelay/TeamRelay.js";
import { useLocalPending } from "../collab/useInbox.js";
import { FocusMailAsk } from "./FocusMailAsk.js";
import { useWaitingQuestionList } from "../canvas/useCallouts.js";
import { useSettings } from "../settings/useSettings.js";
import { attentionKeys, PASSTHROUGH_INTERACTIVE, pruneSeen, readFocusLocked, readFocusPassthrough, shouldAlert, writeFocusLocked, writeFocusPassthrough } from "./attention.js";
import { FocusEntry, isToReview, TO_REVIEW } from "./FocusEntry.js";
import { PinButton, PinnedEntry, WAITING_SUBS, WorkingEntry } from "./FocusWorking.js";
import { StatusWord } from "./StatusWord.js";
import { FocusNotice } from "./FocusNotice.js";
import { FocusFew, FocusLeadWords, FocusSquad, type FocusSquadBlock } from "./FocusSquad.js";
import { useStuckAcks } from "../squads/ack.js";
import { readRecap, useLeadHere, useRecaps } from "../squads/leadHere.js";
import { isStuck, isWorking, personName, squadOfSession, squadsNow } from "../squads/model.js";
import { TrackedEntry } from "./FocusTracked.js";
import { ALSO_MINE_KEY, pinnedSession, SUBS_OPEN_KEY, TRACKED_FOLDED_KEY, useTracked } from "./pins.js";
import { useStoredIds } from "../lib/storedIds.js";
import { historyRows, readHistory, updateHistory, writeHistory, type Attention, type FocusRecord } from "./history.js";
import { relativeTime, SESSION_LOOK } from "../lib/status.js";
import { FocusSettings, ICON, type SettingItem } from "./FocusSettings.js";
import { useWindowShape } from "./windowShape.js";
import { revealOpened } from "./reveal.js";
import { useRemote } from "../remote/remote.js";
import { FocusPairRequest } from "./FocusPairRequest.js";
import { FocusTaskRequest } from "./FocusTaskRequest.js";
import "./focus.css";

export { isToReview, latestSnippet, summary } from "./FocusEntry.js";

// The Focus window: "what needs me right now". Lists sessions waiting for approval or review, newest first; one entry
// opens to show its latest content, approvals can be granted in place, everything else goes back to the workbench.
// Focus keeps its normal status/approval list. Desktop pets and unattended flying reminders are disabled.

export function needsMe(state: StateSnapshot): Session[] {
  return state.sessions
    .filter((s) => !s.archivedAt && needsPerson(s.status))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

const NO_LINK = { url: "", token: "" };

/** 小队 whose running sessions show in Focus (folded: only what wants the person). */
const SQUADS_OPEN_KEY = "amo.focusSquadsOpen";

export function FocusApp() {
  const host = useHostState();
  const [compact, setCompact] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  // The entry folded by a click on its title: it stays folded (the newest otherwise opens by itself, 2026-10-26).
  const [folded, setFolded] = useState<string | null>(null);
  const [locked, setLocked] = useState(readFocusLocked);
  const [moving, setMoving] = useState(false);
  // 拖拽调整大小 (2026-11-06; the user: 选中之后可以拖拽，关闭后不可拖拽): a switch in 「Focus 设置」. While on, the panel
  // fills the window under a dashed frame and its top-left corner has a grip; a drag of it resizes the window, its
  // bottom-right corner staying (app/src/focus-window.ts focusResizer), and the size is kept for the next start. Not kept
  // on itself: while on, Focus may take focus like 移动位置, which it should not do for good.
  const [sizing, setSizing] = useState(false);
  const gripDrag = useRef<{ frame: number | null } | null>(null);
  const [pop, setPop] = useState(false);
  const [passthrough, setPassthrough] = useState(readFocusPassthrough);
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set());
  const decisions = useOpenDecisions(host.kind === "ready" ? host.link : NO_LINK);
  const openNotices = useNotices(host.kind === "ready" ? host.link : NO_LINK);
  const pending = usePendingProposals(host.kind === "ready" ? host.link : NO_LINK);
  const settings = useSettings(host.kind === "ready" ? host.link : NO_LINK);
  // Scheduler proposals belong to the planning feature (设置 → 功能).
  const proposals = settings?.disabledFeatures.includes("planning") ? [] : pending;
  // 拆任务提案 (stage 16): a 主控 waits for the person to accept or dismiss them.
  const plans = useTaskPlans(host.kind === "ready" ? host.link : NO_LINK).filter((p) => p.state === "open");
  // 传话 (stage 16): answered here in place, like an approval.
  const pendingRelays = useRelays(host.kind === "ready" ? host.link : NO_LINK).filter((r) => r.state === "pending");
  // 会话里用中转 (2026-10-30): a session wants to ask someone on the team; it waits for the person.
  const teamSends = useTeamSends(host.kind === "ready" ? host.link : null).filter((s) => s.state === "pending");
  // 等放行的留言 (2026-11-25, plans/mail-release.md): one entry each. The 「待我处理 N 条」 row (协作 @ 你, 在等你, 知会…)
  // is gone and not counted (the user 11-25: 有要看的就还在 relay 里看; GET /api/pending stays for the AI side).
  const mailAsks = useLocalPending(host.kind === "ready" ? host.link : NO_LINK).asks;
  // 画布审阅 (2026-10-27): topics whose canvas has questions waiting for the person, oldest question first.
  const questionsByTopic = useWaitingQuestionList(host.kind === "ready" ? host.link : null);
  // 远程 (2026-10-29): someone asks to pair with this computer — answered here, like an approval.
  const remote = useRemote(host.kind === "ready" ? host.link : null);
  const pairAsks = remote?.incoming ?? [];
  // 远程 step 4: another computer asks this one to run a task.
  const taskAsks = remote?.taskRequests ?? [];
  // 远程 step 2 (用户 10-28: 提醒只给 B): a task granted to a device that is online (or went less than 5 minutes ago)
  // reminds there, not here. Re-read by the clock too, so 刚失联 turns back into this computer's after 5 minutes.
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    if (!remote?.grants.length) return;
    const t = setInterval(() => setClock(Date.now()), 30_000);
    return () => clearInterval(t);
  }, [remote?.grants.length]);
  const held = remoteHeldTasks(remote, clock);
  // 2026-11-02 (问题 #8): 进行中 and the 运行中 count follow this too — the device that sent the work is the one watching
  // it; 「我也关心」 on the task page (ALSO_MINE_KEY) keeps a task listed here as usual.
  const alsoMine = useStoredIds(ALSO_MINE_KEY);
  const mine = (s: Session) => !s.taskId || !held.has(s.taskId) || alsoMine.has(s.taskId);
  const canvasAsks = Object.entries(questionsByTopic)
    .filter(([topicId]) => host.kind !== "ready" || host.state.topics.some((t) => t.id === topicId && !t.archivedAt))
    .map(([topicId, w]) => ({ topicId, ...w }))
    .sort((a, b) => a.first.createdAt.localeCompare(b.first.createdAt));

  useWindowShape();
  // Each press the page sees, so the main process knows no click was dropped (app/src/focus-clicks.ts).
  useEffect(() => {
    const pressed = () => window.amo?.focus?.pressed?.();
    document.addEventListener("pointerdown", pressed, true);
    return () => document.removeEventListener("pointerdown", pressed, true);
  }, []);
  // 点击穿透: the window lets clicks through, and takes them back while the pointer is over a button (the pointer's
  // moves still reach the page). Moving and the settings box always take clicks.
  const through = passthrough && !moving && !pop && !sizing;
  useEffect(() => {
    // Only changes go out: pointerover fires on every element the pointer crosses.
    let last: boolean | null = null;
    const set = (ignore: boolean) => {
      if (ignore === last) return;
      last = ignore;
      window.amo?.focus?.setIgnoreMouse(ignore);
    };
    if (!through) {
      set(false);
      return;
    }
    set(true);
    const onOver = (e: PointerEvent) => set(!(e.target as Element | null)?.closest?.(PASSTHROUGH_INTERACTIVE));
    document.addEventListener("pointerover", onOver);
    return () => {
      document.removeEventListener("pointerover", onOver);
      set(false);
    };
  }, [through]);
  // 移动位置: the window may activate while it lasts, so a drag of the frame moves it (app/src/main.ts, 10-22).
  useEffect(() => {
    if (!moving) return;
    window.amo?.focus?.setMoving?.(true);
    return () => window.amo?.focus?.setMoving?.(false);
  }, [moving]);
  useEffect(() => {
    if (!sizing) return;
    window.amo?.focus?.setSizing?.(true);
    return () => window.amo?.focus?.setSizing?.(false);
  }, [sizing]);
  // A right-click on the title row (a window drag area) only reaches the main process, which passes it on.
  useEffect(() => window.amo?.focus?.onContextMenu?.(() => setPop(true)), []);

  const seenHere = useSessionSeen();
  const live = host.kind === "ready" ? host.state : null;
  // A granted task's sessions: what they had before the grant is not to review here (lib/sessionSeen.ts withGrants).
  const seenData = live ? withGrants(seenHere, live.tasks, live.sessions) : seenHere;
  // 置顶 and which sessions show their subagents (2026-10-21); forgotten once their task or session is gone.
  const tracking = useTracked();
  const pins = tracking.tasks;
  const trackedFolded = useStoredIds(TRACKED_FOLDED_KEY);
  // A tracked session's field has the keyboard: Focus may activate and stays open meanwhile.
  const [typing, setTypingState] = useState(false);
  const setTyping = (on: boolean) => {
    if (on || typing) window.amo?.focus?.setTyping?.(on);
    setTypingState(on);
  };
  const subsOpen = useStoredIds(SUBS_OPEN_KEY);
  const liveTasksId = live ? live.tasks.filter((t) => !t.archivedAt).map((t) => t.id).join("|") : null;
  const liveSessionsId = live ? live.sessions.filter((s) => !s.archivedAt).map((s) => s.id).join("|") : null;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- follows the ids by content
  useEffect(() => void (liveTasksId !== null && pins.keepOnly(new Set(liveTasksId.split("|")))), [liveTasksId]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- follows the ids by content
  useEffect(() => void (liveTasksId !== null && alsoMine.keepOnly(new Set(liveTasksId.split("|")))), [liveTasksId]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- follows the ids by content
  useEffect(() => {
    if (liveSessionsId === null) return;
    const there = new Set(liveSessionsId.split("|"));
    for (const list of [subsOpen, tracking.own, trackedFolded]) list.keepOnly(there);
  }, [liveSessionsId]);
  const subs = live ? subsByParent(live.sessions) : new Map<string, Session[]>();
  const waiting = live ? needsMe(live).filter(mine) : [];
  const finished = live ? leadsTalking(unseenSessions(live.sessions, seenData), live.squads, seenData).filter((s) => !waiting.includes(s) && mine(s)) : [];
  // Seen means reviewed (我知道了, 在工作台打开, or looked at in the workbench) and it leaves at once, open or not
  // (2026-10-26: an entry kept while open looked unreviewed for half an hour after 在工作台打开, then vanished when its
  // title folded it). Opening it here no longer counts as seeing it.
  const list = [...waiting, ...finished];
  const asks = live ? liveDecisions(decisions, live.sessions) : [];
  // 知会 (R4-23): listed, not counted as 需要你, and the robot does not call for them; the folded tile has a dot.
  const notices = live ? liveDecisions(openNotices, live.sessions) : [];
  // A 传话 for a task since archived cannot go in: not counted, not listed (2026-11-25).
  const relays = live ? pendingRelays.filter((r) => live.tasks.some((t) => t.id === r.toTaskId && !t.archivedAt)) : [];
  // The waiting messages with an entry of their own here (a 传话's is its card).
  const mails = mailAsks.filter((m) => !m.relayId);
  // 领队告诉你 (R4-14) not seen yet: 知道了 here, or being at the 领队's conversation.
  const leadHere = useLeadHere();
  const told = (live?.squads ?? []).flatMap((q) => (q.lead.told ?? []).filter((t) => t.at > (leadHere[q.lead.sessionId]?.at ?? "")).map((t) => ({ ...t, squadId: q.id, id: `told:${q.id}:${t.key}:${t.at}` })));
  const recaps = useRecaps(host.kind === "ready" ? host.link : null, live?.squads ?? []);
  const keys = attentionKeys([...waiting, ...finished], asks.map((d) => d.id), [...told.map((t) => t.id), ...proposals.map((p) => p.id), ...plans.map((p) => p.id), ...relays.map((r) => r.id), ...teamSends.map((s) => s.id), ...canvasAsks.map((q) => q.first.id), ...pairAsks.map((r) => r.id), ...taskAsks.map((r) => r.id), ...mails.map((m) => `mail:${m.id}`)]);
  const keysId = keys.join("|");
  // Forget what was handled, so it alerts again if it comes back.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- follows the keys by content
  useEffect(() => setSeen((s) => pruneSeen(s, keys)), [keysId]);
  // 历史 (2026-10-20): what needed the person lately, dealt with or not. Only with the Host's state (while it connects
  // nothing is listed, which would mark everything handled).
  const [history, setHistory] = useState<FocusRecord[]>(readHistory);
  const [showHistory, setShowHistory] = useState(false);
  useEffect(() => {
    if (!live) return;
    const now: Attention[] = [
      ...[...waiting, ...finished].map((s) => ({
        key: `s:${s.id}`,
        sessionId: s.id,
        taskId: s.taskId ?? null,
        label: isToReview(s, waiting) ? "完成待审核" : SESSION_LOOK[s.status].label,
      })),
      ...asks.map((d) => ({ key: `d:${d.id}`, sessionId: d.sessionId, taskId: d.taskId ?? null, label: "等你决定" })),
    ];
    setHistory((h) => {
      const next = updateHistory(h, now, undefined, (r) => live.sessions.some((s) => s.id === r.sessionId && (s.status === "running" || runningSubs(s.id, subs).length > 0)));
      writeHistory(next);
      return next;
    });
  }, [keysId, !!live]); // eslint-disable-line react-hooks/exhaustive-deps -- follows the keys by content
  // 小队 (R4-2, 2026-12-07): none with 工作台 off. 卡住 counts as needing the person, but the robot does not call for it:
  // its 领队 was woken for it already.
  const acked = useStuckAcks();
  const squadsOpen = useStoredIds(SQUADS_OPEN_KEY);
  const squads = live ? squadsNow(live, acked) : [];
  const squadOf = (sessionId: string) => squadOfSession(live?.squads, sessionId, live?.sessions);
  const stuckOf = (id: string) => squads.find((q) => q.squad.id === id)!.needs.filter((x) => isStuck(x) && x.s && squadOf(x.s.id) === id && mine(x.s) && !list.includes(x.s) && !asks.some((d) => d.sessionId === x.s!.id));
  const stuck = squads.reduce((n, q) => n + stuckOf(q.squad.id).length, 0);
  const alerting = shouldAlert(keys, seen);
  const toReview = [...waiting, ...finished].filter((s) => isToReview(s, waiting));
  const reviewKeys = new Set(attentionKeys(toReview, [], []));
  // Green when everything new is finished work to look at.
  const calm = alerting && keys.every((k) => seen.has(k) || reviewKeys.has(k));
  // Retire any flight started by a renderer from before this upgrade, including on renderer reload.
  useEffect(() => { window.amo?.focus?.land?.(); return () => window.amo?.focus?.land?.(); }, []);
  const acknowledge = () => setSeen(new Set(keys));

  const togglePassthrough = () => {
    writeFocusPassthrough(!passthrough);
    setPassthrough(!passthrough);
  };
  const toggleLock = () => {
    writeFocusLocked(!locked);
    setLocked(!locked);
    if (!locked) setMoving(false);
  };

  if (host.kind !== "ready") {
    return (
      <div className="focus-root">
        <div className="focus-panel">
          <div className="focus-head">
            <span className="focus-name">Focus</span>
            <span className="focus-dim">{host.kind === "connecting" ? "正在连接 Host…" : "未连接 Host"}</span>
          </div>
        </div>
      </div>
    );
  }

  const { state, link } = host;
  const needs = waiting.length + finished.length + asks.length + proposals.length + plans.length + relays.length + teamSends.length + canvasAsks.length + pairAsks.length + taskAsks.length + mails.length + stuck + told.length;
  const running = state.sessions.filter((s) => !s.archivedAt && s.status === "running" && mine(s)).length;
  // 置顶 (2026-10-21): one session of each pinned task, on top; listed nowhere else. Its task's other sessions do not
  // show under 进行中 either (10-22).
  const pinned = pins.ids.flatMap((id) => {
    const task = state.tasks.find((t) => t.id === id && !t.archivedAt);
    const session = task && pinnedSession(task, state.sessions);
    return session ? [session] : [];
  });
  // 追踪 of a 小队's session (R4-30): by itself, as it has no task. Its questions are with it, and a 领队's 告诉你 and 小结.
  const tracked = tracking.own.ids.flatMap((id) => {
    const now = squads.find((q) => q.squad.id === squadOf(id));
    const x = now?.people.find((p) => p.p.sessionId === id);
    return now && x?.s && !x.s.taskId && mine(x.s) ? [{ x, s: x.s, now }] : [];
  });
  const isTracked = (sessionId: string) => tracked.some((t) => t.s.id === sessionId);
  const isPinned = (s: Session) => pinned.includes(s) || isTracked(s.id);
  const pinnedTask = (s: Session) => !!s.taskId && pinned.some((p) => p.taskId === s.taskId);
  // 进行中 (2026-10-20): what is working now, so the open panel tells what goes on, not only what waits. Also a session
  // waiting for subagents of its own (2026-10-21).
  const under = hangsUnderOf(state.sessions);
  const working = state.sessions
    .filter((s) => !s.archivedAt && s.kind !== "sub" && !under(s) && (s.status === "running" || runningSubs(s.id, subs).length > 0) && !needsPerson(s.status) && !pinnedTask(s) && !squadOf(s.id) && mine(s))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const shown = list.filter((s) => !isPinned(s));
  // A block for each 小队 with something going on: what is its is there and nowhere else (a pinned task's session is on top).
  const blocks: FocusSquadBlock[] = squads
    .map((now) => ({ now, working: now.people.filter((x) => isWorking(x) && x.s && squadOf(x.s.id) === now.squad.id && mine(x.s) && !isPinned(x.s)), stuck: stuckOf(now.squad.id).filter((x) => !isTracked(x.p.sessionId)) }))
    // (With only tracked ones at work its head still counts them.)
    .filter((b) => b.working.length || b.stuck.length || shown.some((s) => squadOf(s.id) === b.now.squad.id) || asks.some((d) => squadOf(d.sessionId) === b.now.squad.id) || (!isTracked(b.now.squad.lead.sessionId) && (recaps.has(b.now.squad.id) || told.some((t) => t.squadId === b.now.squad.id))) || tracked.some((t) => t.now === b.now && (isWorking(t.x) || t.x.needs)));
  const openId = open && shown.some((s) => s.id === open) ? open : shown[0] && shown[0].id !== folded ? shown[0].id : null;
  const pinOf = (s: Session) => (s.taskId || squadOf(s.id) ? () => tracking.toggle(s) : undefined);
  const toggleSubs = (s: Session) => () => subsOpen.toggle(s.id);
  // Without a task (a 小队's session, R3-25) its own name stands where the task's would; a topic's as before.
  const alone = (s: Session) => !s.taskId && !s.topicId;
  /** In a 小队: the 事项 it is on, else its own name. */
  const inSquad = (s: Session) => squads.flatMap((q) => q.people).find((x) => x.p.sessionId === s.id);
  const title = (s: Session) => (inSquad(s) ? personName(inSquad(s)!.p).main : alone(s) ? nameLine(s.title, "会话") : state.tasks.find((t) => t.id === s.taskId)?.title || "未命名任务");
  /** A line on what the task is about: its 说明, else the session's name. */
  const brief = (s: Session) => (alone(s) ? (s.squadId ? "小队的会话" : "会话") : "") || state.tasks.find((t) => t.id === s.taskId)?.description?.split("\n").find((l) => l.trim())?.trim() || s.title || "会话";
  /** A 小队's session goes without its task: the workbench opens the 小队's page (App.tsx openInSquad). */
  const goTo = (sessionId: string, taskId: string | null | undefined) => void window.amo?.openInWorkbench?.({ ...(taskId && !squadOf(sessionId) ? { taskId } : {}), sessionId });
  /** To deal with it there: the workbench offers 「按 ↑ 回到本轮回复开始」 (lib/focusJump.ts). */
  const goToDeal = (sessionId: string, taskId: string | null | undefined) => {
    noteFocusJump(sessionId);
    goTo(sessionId, taskId);
  };

  const askCard = (d: (typeof asks)[number]) => {
    const s = state.sessions.find((x) => x.id === d.sessionId)!;
    return (
      <div key={d.id} className="focus-entry open" data-tone="att" data-testid="focus-decision">
        <DecisionCard
          link={link}
          decision={d}
          sessionTitle={alone(s) || inSquad(s) ? title(s) : `${title(s)} · ${nameLine(s.title, "会话")}`}
          className="focus-detail focus-decision"
          onWriteElsewhere={() => goToDeal(d.sessionId, d.taskId)}
        />
      </div>
    );
  };
  const leadWords = (now: (typeof squads)[number]) => (
    <FocusLeadWords squad={now.squad} told={told.filter((t) => t.squadId === now.squad.id)} recap={recaps.get(now.squad.id)?.recap} onOpen={() => goTo(now.squad.lead.sessionId, null)} onAck={() => readRecap(now.squad.lead.sessionId)} />
  );
  /** A 领队's last words in the chat, not its reply to a 队员. */
  const chatWords = (s: Session) => (s.status === "idle" || s.status === "completed" ? state.squads?.find((q) => q.lead.sessionId === s.id)?.lead.chat?.text : undefined);
  const entry = (s: Session) => (
    <FocusEntry
      key={s.id}
      link={link}
      session={s}
      title={title(s)}
      open={s.id === openId}
      finished={!waiting.includes(s)}
      toReview={isToReview(s, waiting)}
      // The row only opens and folds (2026-10-26: a click on a 完成待审核 title took it off the list, as if
      // reviewed). Only 我知道了 and 在工作台打开 count as reviewed.
      onToggle={() => {
        setOpen(s.id === openId ? null : s.id);
        setFolded(s.id === openId ? s.id : null);
      }}
      onDone={() => {
        noteSeen([s.id]);
        setOpen(null);
      }}
      pin={pinOf(s) && <PinButton pinned={false} onToggle={pinOf(s)!} />}
      onOpen={squadOf(s.id) ? () => goTo(s.id, null) : undefined}
      cut={interruptedSince(s, state.sessions, seenData).length}
      words={chatWords(s)}
    />
  );
  const panelClass = ["focus-panel", locked ? "locked" : "", moving ? "moving" : "", sizing ? "sizing" : "", alerting ? "alerting" : "", passthrough ? "passthrough" : ""].filter(Boolean).join(" ");
  /** The grip's drag: the main process reads the pointer itself; moves go at most once a frame. */
  const grip = {
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      gripDrag.current = { frame: null };
      window.amo?.focus?.resize?.("start");
    },
    onPointerMove: () => {
      const d = gripDrag.current;
      if (!d || d.frame !== null) return;
      d.frame = requestAnimationFrame(() => {
        d.frame = null;
        if (gripDrag.current === d) window.amo?.focus?.resize?.("move");
      });
    },
    onLostPointerCapture: () => {
      const d = gripDrag.current;
      if (!d) return;
      if (d.frame !== null) cancelAnimationFrame(d.frame);
      gripDrag.current = null;
      window.amo?.focus?.resize?.("end");
    },
  };
  return (
    <div className={calm ? "focus-root calm" : "focus-root"}>
      {pop && (
        <FocusSettings
          onClose={() => setPop(false)}
          items={[
            { label: moving ? "完成移动" : "移动位置", icon: ICON.move, disabled: locked, hint: locked ? "先取消锁定位置" : "拖动 Focus 到别处", close: true, onPick: () => setMoving(!moving), testId: "focus-menu-move" },
            { label: "拖拽调整大小", icon: ICON.resize, checked: sizing, hint: "开着时拖面板左上角改大小，关掉就不能拖", onPick: () => setSizing(!sizing), testId: "focus-menu-resize" },
            { label: "锁定位置", icon: ICON.lock, checked: locked, hint: "锁定后标题栏不能拖动", onPick: toggleLock, testId: "focus-menu-lock" },
            { label: "点击穿透", icon: ICON.through, checked: passthrough, hint: "点在 Focus 上会落到下面的窗口，只有按钮能点", onPick: togglePassthrough, testId: "focus-menu-through" },
            { label: compact ? "展开会话列表" : "收起成一行", icon: compact ? ICON.expand : ICON.collapse, close: true, onPick: () => setCompact(!compact), testId: "focus-menu-compact" },
            { label: "打开 Studio 主窗口", icon: ICON.window, close: true, onPick: () => void window.amo?.openInWorkbench?.({ show: true }), testId: "focus-menu-open" },
            { label: "主窗口回到屏幕中央", icon: ICON.center, hint: "主窗口拖到屏幕外找不到时：放回 Focus 所在屏幕的正中", close: true, onPick: () => void window.amo?.focus?.centerMain?.(), testId: "focus-menu-center" },
            { label: "隐藏 Focus", icon: ICON.hide, hint: "可以在设置 → 界面重新打开", close: true, onPick: () => void window.amo?.focus?.set(false), testId: "focus-menu-hide" },
          ]}
        />
      )}
      <div
        className={panelClass}
        data-testid="focus-panel"
        data-locked={locked}
        data-passthrough={passthrough}
        onContextMenu={(e) => {
          e.preventDefault();
          setPop(true);
        }}
      >
        {sizing && <div className="focus-grip" role="separator" aria-label="拖动调整 Focus 的大小" title="拖动调整大小（右下角不动）" {...grip} data-testid="focus-resize-grip" />}
        <div className="focus-head">
          {/* Always takes clicks (a button, even under 点击穿透): brings the main window forward, where it is. The icon
              and the name are one button (2026-10-19). */}
          <button type="button" className="focus-home" aria-label="打开 AMO 主窗口" title="打开 AMO 主窗口" onClick={() => void window.amo?.openInWorkbench?.({ show: true })} data-testid="focus-home">
            <img src="./icon.svg" alt="" aria-hidden="true" />
            <span className="focus-name">Focus</span>
          </button>
          <span className={needs ? "focus-needs" : "focus-dim"} data-testid="focus-needs">
            {needs ? `需要你 ${needs}` : "没有待处理"}
          </span>
          <span className="focus-dim">· 运行中 {running}</span>
          <span className="spacer" />
          {passthrough && (
            <span className="focus-lock" title="点击穿透：只有按钮能点（在 Focus 设置里关掉）" aria-label="点击穿透已开" data-testid="focus-passthrough">
              {ICON.through}
            </span>
          )}
          {locked && (
            <span className="focus-lock" title="位置已锁定（在 Focus 设置里解锁）" aria-label="位置已锁定" data-testid="focus-locked">
              {ICON.lock}
            </span>
          )}
          <button type="button" className="focus-icon" aria-label="Focus 设置" title="Focus 设置（右键也能打开）" aria-expanded={pop} onClick={() => setPop(!pop)} data-testid="focus-settings-toggle">
            {ICON.gear}
          </button>
          <button
            type="button"
            className="focus-icon"
            aria-label={compact ? "展开会话列表" : "收起成一行"}
            title={compact ? "展开会话列表" : "收起成一行"}
            onClick={() => setCompact(!compact)}
            data-testid="focus-compact"
          >
            {compact ? ICON.expand : ICON.collapse}
          </button>
        </div>
        {sizing && (
          <div className="focus-sizing-bar" data-testid="focus-sizing-bar">
            <span>拖左上角的角标调整大小</span>
            <button type="button" className="focus-sizing-done" onClick={() => setSizing(false)} data-testid="focus-sizing-done">
              完成
            </button>
          </div>
        )}
        {!compact && (needs > 0 || working.length > 0 || pinned.length + tracked.length > 0 || blocks.length > 0 || notices.length > 0) && (
          <div className="focus-list" onClickCapture={acknowledge} onClick={(e) => revealOpened(e.currentTarget, e.target)} data-testid="focus-list">
            {/* A click acknowledges the alert, on click rather than on press: changing the panel
                grow, which moved the buttons between press and release and lost the click (2026-10-20). */}
            {/* On top: Focus grows upwards from the bottom of the screen, so what starts and stops working here does not
                move the buttons below it (2026-10-20: a decision's buttons jumped as a session finished). */}
            {pinned.length + tracked.length > 0 && (
              <div className="focus-group" data-testid="focus-pinned-group">
                <div className="focus-group-head">置顶 {pinned.length + tracked.length}</div>
                {tracked.map(({ x, s, now }) => {
                  const own = asks.filter((d) => d.sessionId === s.id);
                  return (
                    <TrackedEntry
                      key={s.id}
                      link={link}
                      x={x}
                      session={s}
                      squadName={now.squad.name}
                      words={chatWords(s)}
                      asking={own.length > 0}
                      toReview={finished.includes(s) && isToReview(s, waiting)}
                      subs={runningSubs(s.id, subs)}
                      subsOpen={subsOpen.has(s.id)}
                      onToggleSubs={toggleSubs(s)}
                      // What waits for the person is out, folded or not.
                      open={!trackedFolded.has(s.id) || waiting.includes(s)}
                      onFold={() => trackedFolded.toggle(s.id)}
                      onUntrack={() => tracking.toggle(s)}
                      goTo={goToDeal}
                      onTyping={setTyping}
                    >
                      {x.p.role === "lead" && leadWords(now)}
                      {own.map(askCard)}
                    </TrackedEntry>
                  );
                })}
                {pinned.map((s) => {
                  const running = runningSubs(s.id, subs);
                  const review = !waiting.includes(s) && finished.includes(s);
                  const waitsSubs = s.status !== "running" && running.length > 0 && !needsPerson(s.status);
                  const look = review && isToReview(s, waiting) ? TO_REVIEW : waitsSubs ? WAITING_SUBS : SESSION_LOOK[s.status];
                  return (
                    <PinnedEntry
                      key={s.id}
                      link={link}
                      session={s}
                      title={title(s)}
                      brief={brief(s)}
                      look={look}
                      ring={waitsSubs}
                      subs={running}
                      subsOpen={subsOpen.has(s.id)}
                      onToggleSubs={toggleSubs(s)}
                      onUnpin={() => s.taskId && pins.toggle(s.taskId)}
                      detail={waiting.includes(s)}
                      goTo={review || waiting.includes(s) ? goToDeal : goTo}
                    />
                  );
                })}
              </div>
            )}
            {working.length > 0 && (
              <div className="focus-group" data-testid="focus-working">
                <div className="focus-group-head">进行中 {working.length}</div>
                {working.map((s) => (
                  <WorkingEntry
                    key={s.id}
                    session={s}
                    title={title(s)}
                    brief={brief(s)}
                    subs={runningSubs(s.id, subs)}
                    subsOpen={subsOpen.has(s.id)}
                    onToggleSubs={toggleSubs(s)}
                    onPin={pinOf(s)}
                    goTo={goTo}
                  />
                ))}
              </div>
            )}
            {notices.length > 0 && (
              <div className="focus-group" data-testid="focus-notices">
                <div className="focus-group-head">知会 {notices.length}</div>
                {notices.map((d) => {
                  const s = state.sessions.find((x) => x.id === d.sessionId)!;
                  return <FocusNotice key={d.id} link={link} notice={d} from={squadLabel(d) ?? title(s)} onOpen={() => goTo(d.sessionId, d.taskId)} />;
                })}
              </div>
            )}
            {blocks.map((b) => {
              const id = b.now.squad.id;
              const first = b.now.lead ?? b.now.people[0];
              return (
                <FocusSquad key={id} block={b} open={squadsOpen.has(id)} onToggle={() => squadsOpen.toggle(id)} onOpen={() => first && goTo(first.p.sessionId, null)} goTo={(x) => goToDeal(x.p.sessionId, null)} goToSession={goToDeal} onPin={(x) => x.s && tracking.toggle(x.s)}>
                  {!isTracked(b.now.squad.lead.sessionId) && leadWords(b.now)}
                  <FocusFew rows={asks.filter((d) => squadOf(d.sessionId) === id && !isTracked(d.sessionId)).map(askCard)} />
                  {shown.filter((s) => squadOf(s.id) === id).map(entry)}
                </FocusSquad>
              );
            })}
            {proposals.length > 0 && (
              // A proposal needs its prompt read (and maybe edited): only the count here, handled on the board.
              <div className="focus-entry" data-tone="att" data-testid="focus-proposals">
                <button type="button" className="focus-row" onClick={() => void window.amo?.openInWorkbench?.({ taskId: "" })}>
                  <StatusWord tone="att" word="提案" />
                  <span className="focus-row-text">
                    <span className="focus-title">{proposals.length} 条调度提案</span>
                    <span className="focus-sub">在工作台处理</span>
                  </span>
                </button>
              </div>
            )}
            {canvasAsks.map((q) => (
              // A question an agent pinned on a canvas card: the workbench opens that canvas with the oldest one open.
              <div key={q.topicId} className="focus-entry" data-tone="att" data-testid="focus-canvas-ask">
                <button type="button" className="focus-row" onClick={() => void window.amo?.openInWorkbench?.({ topicId: q.topicId, calloutId: q.first.id })} title="在工作台打开这个专题的画布，并打开最早的那个问题">
                  <StatusWord tone="att" word="提问" />
                  <span className="focus-row-text">
                    <span className="focus-title">
                      画布问题 · {state.topics.find((t) => t.id === q.topicId)?.title ?? "专题"}
                      {q.count > 1 ? ` · ${q.count} 个` : ""}
                    </span>
                    <span className="focus-sub">{q.first.text}</span>
                  </span>
                </button>
              </div>
            ))}
            {pairAsks.map((r) => (
              <FocusPairRequest key={r.id} link={link} request={r} />
            ))}
            {taskAsks.map((r) => (
              <FocusTaskRequest key={r.id} link={link} request={r} />
            ))}
            {mails.map((m) => (
              <FocusMailAsk key={m.id} link={link} names={{ sessions: state.sessions, tasks: state.tasks, topics: state.topics, profiles: state.profiles }} mail={m} />
            ))}
            {relays.map((r) => (
              <div key={r.id} className="focus-entry open" data-tone="att" data-testid="focus-relay">
                <RelayCard link={link} relay={r} tasks={state.tasks} className="focus-detail focus-relay" />
              </div>
            ))}
            {teamSends.map((s) => {
              const from = state.sessions.find((x) => x.id === s.sessionId);
              const person = squads.flatMap((q) => q.people).find((x) => x.p.sessionId === s.sessionId);
              return (
                <div key={s.id} className="focus-entry open" data-tone="att" data-testid="focus-teamsend">
                  <TeamSendCard link={link} send={s} from={state.tasks.find((t) => t.id === from?.taskId)?.title || (person && personName(person.p).main)} className="focus-detail focus-teamsend teamsend-card" />
                </div>
              );
            })}
            {plans.map((p) => (
              // Read and changed on the 主控's task page (or its topic's canvas): here only that it waits.
              <div key={p.id} className="focus-entry" data-tone="att" data-testid="focus-plan">
                <button type="button" className="focus-row" onClick={() => void window.amo?.openInWorkbench?.({ ...(p.fromTaskId ? { taskId: p.fromTaskId } : {}), sessionId: p.fromSessionId })}>
                  <StatusWord tone="att" word="拆分" />
                  <span className="focus-row-text">
                    <span className="focus-title">拆任务提案 · {p.tasks.length} 个任务</span>
                    <span className="focus-sub">{state.tasks.find((t) => t.id === p.fromTaskId)?.title || "主控"} · {p.summary.split("\n")[0]}</span>
                  </span>
                </button>
              </div>
            ))}
            {asks.filter((d) => !squadOf(d.sessionId)).map(askCard)}
            {shown.filter((s) => !squadOf(s.id)).map(entry)}
          </div>
        )}
        {!compact && history.length > 0 && (
          <div className="focus-history" data-testid="focus-history">
            <button type="button" className="focus-history-toggle" aria-expanded={showHistory} onClick={() => setShowHistory(!showHistory)} data-testid="focus-history-toggle">
              历史 {historyRows(history).length} {showHistory ? "▴" : "▾"}
            </button>
            {showHistory &&
              historyRows(history).map(({ record: r, count, handled, at }) => {
                const s = state.sessions.find((x) => x.id === r.sessionId);
                const name = s ? title(s) : "（会话已不在）";
                // 置顶 from here too (10-22), while the task (the 小队's session) is there.
                const pinnable = s && (s.taskId ? state.tasks.some((t) => t.id === s.taskId && !t.archivedAt) : !s.archivedAt && !!squadOf(s.id));
                return (
                  <div key={`${r.key}@${r.at}`} className="focus-entry" data-tone={handled ? "wait" : "att"} data-testid="focus-history-entry" data-handled={handled ? "" : undefined}>
                    <div className="focus-row-line">
                      <button type="button" className="focus-row" disabled={!s} onClick={() => goToDeal(r.sessionId, r.taskId)} title={s ? "在工作台打开" : undefined}>
                        <StatusWord tone={handled ? "done" : "att"} word={handled ? "已办" : "未办"} />
                        <span className="focus-row-text">
                          <span className="focus-title">{name}</span>
                          <span className="focus-sub">
                            {r.label} · {handled ? "已处理" : "未处理"}
                            {count > 1 ? ` · ${count} 次` : ""}
                            {s?.title ? ` · ${nameLine(s.title)}` : ""}
                          </span>
                        </span>
                        <span className="focus-time">{relativeTime(at)}</span>
                      </button>
                      {pinnable && <PinButton pinned={tracking.has(s)} onToggle={() => tracking.toggle(s)} />}
                    </div>
                  </div>
                );
              })}
          </div>
        )}
        {moving && (
          // The whole panel is the window's drag area while moving; 完成 is the one thing that is not.
          <div className="focus-move" data-testid="focus-move">
            <span className="focus-move-badge">
              {ICON.move}
              拖动这里移动 Focus
            </span>
            <button type="button" className="focus-move-done" onClick={() => setMoving(false)} data-testid="focus-move-done">
              完成
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
