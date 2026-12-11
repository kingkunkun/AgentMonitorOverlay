import { useEffect, useRef, useState } from "react";
import { BackButton } from "../shell/BackButton.js";
import type { DeskInfo, ModelProfile, Session, Task, Topic, Workspace } from "@amo-studio/protocol";
import type { Scope } from "../board/Board.js";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { activeModel, sameOptions, useProfileChoices, useChoicesFor } from "../lib/choices.js";
import { samePick } from "../lib/recents.js";
import { pickFolder, shortModel, pickable } from "../lib/profiles.js";
import { StartingCover } from "../lib/StartingCover.js";
import { useSettings } from "../settings/useSettings.js";
import { nextEffort, pickLabel } from "../chat/pickers.js";
import { FastUsageHint } from "../chat/FastUsageHint.js";
import { ComposerModelPicker } from "../chat/ComposerModelPicker.js";
import { ComposerModePicker } from "../chat/CodexModePicker.js";
import { PermissionPicker } from "../chat/PermissionPicker.js";
import { SketchDialog } from "../chat/SketchDialog.js";
import { DraftTranslation } from "../chat/Translation.js";
import { AddFilesDialog } from "../attach/AddFilesDialog.js";
import { DSH_FULL_ACCESS, SandboxHint } from "../settings/SandboxHint.js";
import { draftText, startSquadDraft, submitDraft, useTaskDraft } from "./draft.js";
import { supportedChatSetup } from "./defaults.js";
import { ModelRow, tilePicks } from "./ModelRow.js";
import { visibleModelGroups } from "../chat/model-groups.js";
import { ChoicePicker } from "./ChoiceRow.js";
import { PresetChips } from "./PresetChips.js";
import { McpPick, mcpToSend, useMcpOffer } from "../mcp/McpPick.js";
import { useDraftChoices } from "./useDraftChoices.js";
import { MentionList, useComposerMentions } from "../attach/useMentions.js";
import { FileSelector } from "../attach/FileSelector.js";
import { PromptTemplateDialog } from "../attach/PromptTemplateDialog.js";
import { HashPresetButton } from "../attach/HashPresets.js";
import { SubSessionDialog } from "../attach/SubSessionDialog.js";
import { subSessionSetups } from "../attach/mentions.js";
import { useAttachments } from "../attach/useAttachments.js";
import { AttachTray } from "../attach/AttachTray.js";
import { IconPaperclip } from "../attach/icons.js";
import { withFileRefs } from "../attach/refs.js";
import { useRemote } from "../remote/remote.js";
import { RemoteDraft } from "./RemoteDraft.js";
import { remoteModeShown } from "./remoteTargets.js";
import { ResumePicker, SOURCE_LABEL } from "./ResumePicker.js";
import { relativeTime } from "../lib/status.js";
import type { OutsideSession } from "@amo-studio/protocol";
import { DraftWelcome } from "./DraftWelcome.js";
import { experimentalOn } from "../lib/features.js";
import { useDesk } from "../desk/useDesk.js";
import { deskDraft, markDesk } from "../desk/newTask.js";
import { DeskFolderRow } from "../desk/DeskFolder.js";
import { DraftSquadRow, useSquadPick } from "../desk/SquadStart.js";
import { showToast } from "../lib/toast.js";

/** 接续已有会话 runs on this profile only: the outside sessions are the local Claude Code login's. */
const CLAUDE_SUBSCRIPTION = "claude-subscription";

/** The same folder, case and slashes aside (Windows paths as the Host gives them). */
const sameDir = (a: string, b: string) => a.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase() === b.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();

interface NewTaskPageProps {
  link: HostLink;
  workspaces: readonly Workspace[];
  topics: readonly Topic[];
  tasks: readonly Task[];
  /** Sessions @ lists under their tasks. */
  sessions?: readonly Session[];
  profiles: readonly ModelProfile[];
  /** Where the page was opened from: preselects the project or the topic of a fresh draft. */
  scope: Scope;
  /** Opened from this topic's canvas: a task created in that topic always goes on it (S11-A). */
  canvasTopicId?: string;
  /** What "←" says: where it returns (看板 or 画布). */
  backLabel?: string;
  onBack(): void;
  /** 「小队」 picked from the start (the left column's +, R4-2); a 小队 started: its page. */
  squadFirst?: boolean;
  onSquad?(squadId: string, sessionId: string): void;
  /** `session` null: the task was only filed (放进待办). */
  onCreated(task: Task, session: Session | null): void;
  /** 远程创建 (2026-10-29): opened in 「在别的设备上」 with this device picked (the remote page's 「在它上面新建任务」). */
  remoteDevice?: { account: string; device: string };
  /** A task created on another device: its copy here, once it has come. */
  onOpenRemote?(taskId: string, sessionId: string | null): void;
  /** 工作台 (测试功能, 2026-12-02): opened in the 「工作台」 tab (from the 工作台 page). */
  deskTab?: boolean;
  /** The 工作台主控 made (or there already): the 工作台 page. */
  onDesk?(): void;
}

/**
 * 草稿任务页 (design/ui-directions/new-task.html): no dialog, the main area becomes an empty task. Projects and topics are
 * rows of chips (both may stay unpicked: no project runs in the common folder), the model is a tile, the effort a set
 * of bars, the permissions a segmented control. Enter starts, Ctrl+Enter files the task in 待办. The draft is kept.
 */
export function NewTaskPage({ link, workspaces, topics, tasks, sessions = [], profiles, scope, canvasTopicId, backLabel = "看板", onBack, onCreated, remoteDevice, onOpenRemote, deskTab, onDesk, squadFirst = false, onSquad }: NewTaskPageProps) {
  const { draft: savedDraft, update, reset } = useTaskDraft(profiles);
  const runtime = profiles.find((p) => p.id === savedDraft.pick.profileId)?.runtime;
  const { choices } = useProfileChoices(link, savedDraft.pick.profileId);
  const draft = { ...savedDraft, ...supportedChatSetup(savedDraft.pick, savedDraft.options, choices, runtime) };
  // 「在这台电脑上 | 在别的设备上」 (4.1): shown with remote on, logged in, and a device that allowed this computer.
  const remote = useRemote(link);
  const [side, setSide] = useState<"here" | "remote" | "desk">(remoteDevice ? "remote" : deskTab ? "desk" : "here");
  const remoteShown = remoteModeShown(remote);
  const remoteMode = remoteShown && side === "remote" && !!remote;
  // 「工作台」 (测试功能, 2026-12-02, plans/desk.md): the 工作台主控 is made here, in the 工作台's own project.
  const deskShown = experimentalOn(useSettings(link)?.experimentalFeatures ?? [], "desk");
  const desk = useDesk(link, deskShown);
  const deskMode = deskShown && side === "desk";
  // 「小队」 (R3-4 第二批): not kept in the draft — a template may be gone or broken by the next time.
  const squadPicker = useSquadPick(link);
  const [squadOn, setSquadOn] = useState(squadFirst);
  // The left column's + while this page is in front.
  useEffect(() => {
    if (squadFirst) setSquadOn(true);
  }, [squadFirst]);
  const rows = useDraftChoices({ draft, update, workspaces, topics, tasks });
  const projects = rows.projects;
  const [drawer, setDrawer] = useState(false);
  const [modelPopup, setModelPopup] = useState(false);
  const [addMenu, setAddMenu] = useState(false);
  const [modeMenu, setModeMenu] = useState(false);
  const isCodex = runtime === "codex";
  const [addingFiles, setAddingFiles] = useState(false);
  const [sketching, setSketching] = useState(false);
  const addBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!addMenu && !modeMenu) return;
    const close = (e: Event) => { if (e instanceof KeyboardEvent ? e.key === "Escape" : !addBox.current?.contains(e.target as Node)) { setAddMenu(false); setModeMenu(false); } };
    window.addEventListener("mousedown", close); window.addEventListener("keydown", close);
    return () => { window.removeEventListener("mousedown", close); window.removeEventListener("keydown", close); };
  }, [addMenu, modeMenu]);
  const draftProfiles = pickable(profiles, draft.pick.profileId);
  const draftChoices = useChoicesFor(link, modelPopup ? draftProfiles.map((p) => p.id) : []);
  const [projectPicker, setProjectPicker] = useState(false);
  const [busy, setBusy] = useState(false);
  // 正在启动: the page is covered while the first session starts (filing in 待办 is quick).
  const [starting, setStarting] = useState<string | null>(null);
  const [error, setError] = useState("");
  // "显示在画布上" for a task in a topic: off unless the page was opened from that topic's canvas (then always on).
  const [showOnCanvas, setShowOnCanvas] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  // Images and files pasted, dropped or picked go with the first sentence (2026-10-19); they are not kept in the draft.
  const attach = useAttachments(link);
  const picker = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const settings = useSettings(link);
  const presets = settings?.presets ?? [];
  const model = choices ? activeModel(choices, draft.pick.model ? { model: draft.pick.model } : {}) : undefined;
  const modelChoices = visibleModelGroups(
    draftProfiles.map((p) => ({ profileId: p.id, label: p.label, models: (p.id === draft.pick.profileId ? choices : draftChoices.get(p.id))?.models ?? [], loading: p.id !== draft.pick.profileId && !draftChoices.has(p.id) })),
    settings?.hiddenModels,
    { profileId: draft.pick.profileId, model: model?.id },
  );
  // MCP of the first session (2026-11-17: the same choices as 新会话 and 分支), for the project and model picked; what the
  // person changes is kept in the draft's options, and only names of the list as read now go.
  const mcpOffer = useMcpOffer(!remoteMode && draft.pick.profileId ? () => call(link, "GET /api/mcp/offer", {}, undefined, { profile: draft.pick.profileId, ...(draft.projectId ? { workspace: draft.projectId } : {}) }) : null, `${draft.projectId ?? ""} ${draft.pick.profileId}`);
  // 接续已有会话 (2026-11-05): the outside session picked; not kept in the draft (it may be taken on elsewhere meanwhile).
  const [resume, setResume] = useState<OutsideSession | null>(null);
  const [pickingResume, setPickingResume] = useState(false);
  const subscription = profiles.find((p) => p.id === CLAUDE_SUBSCRIPTION && !p.hidden && !p.unavailable);

  // A fresh draft starts where the page was opened from (in a topic, with its one preferred project); a draft with text
  // keeps its own choices.
  useEffect(() => {
    if (!draft.text.trim()) {
      const projectId = scope.kind === "workspace" ? scope.id : null;
      update({ projectId, ...rows.topicPatch(scope.kind === "topic" ? scope.id : null, projectId) });
    }
    input.current?.focus();
    // Only when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const topic = rows.topic;
  const fromCanvas = !!topic && topic.id === canvasTopicId;
  const onCanvas = !!topic && (fromCanvas || showOnCanvas);
  // 找文件 from the @ list: the picked project's files.
  const [finding, setFinding] = useState<{ query: string } | null>(null);

  // @ refers to a project, a task or one of its sessions, or (once a project is picked) a file, as in a session's
  // composer (2026-10-29); it never sets the task's own project or topic.
  const mentions = useComposerMentions({
    link,
    text: draft.text,
    setText: (text) => update({ text }),
    tasks,
    sessions,
    current: null,
    projects,
    projectsAlways: true,
    workspaceId: draft.projectId,
    picks: { value: new Map(Object.entries(draft.refs ?? {})), set: (next) => update({ refs: Object.fromEntries(next) }) },
    onFile: (path) => attach.addFiles([path]),
    onFind: (query) => setFinding({ query }),
    onMark: (ref) => attach.addRefs([ref]),
    // 2026-11-05: the task's first session may start sub-sessions, so 开子会话… is offered here too.
    subsession: true,
  });

  const squad = deskShown && !deskMode && squadOn && !resume ? squadPicker.body() : null;
  const projectName = projects.find((w) => w.id === draft.projectId)?.name;

  async function submit(file: boolean) {
    if (busy) return;
    if (resume && file) return setError("接续的会话不能放进待办：直接点「接续」，第一句话可以不写。");
    if (resume && draft.pick.profileId !== CLAUDE_SUBSCRIPTION) return setError("接续已有会话只能用 Claude 订阅：先在下面选回它。");
    if (!resume && !draft.text.trim()) return setError(file ? "写一句话再放进待办。" : "写一句话再开始。");
    if (!file && !draft.pick.profileId) return setError("先选一个模型。");
    if (file && squad) return setError("小队不能放进待办：直接开始，或者小队选「不起」。");
    if (file && !attach.empty) return setError("放进待办不带图片和文件：先移除它们，或者直接开始。");
    // A 子会话设定 lives with the session it is sent to: a filed task has none yet (2026-11-05).
    if (file && Object.entries(draft.refs ?? {}).some(([name, r]) => r.kind === "subsession" && draft.text.includes(`@${name}`))) return setError("放进待办不带子会话设定：直接开始，或者先去掉 @子会话。");
    if (attach.uploading) return setError("图片还在上传，稍等一下。");
    if (attach.failed) return setError("有图片上传失败，移除后再开始。");
    setBusy(true);
    if (!file) setStarting(resume ? "正在接续会话…" : `正在启动 ${shortModel(profiles.find((p) => p.id === draft.pick.profileId))}…`);
    setError("");
    try {
      const text = withFileRefs(draftText(draft), attach.files.map(attach.refOf));
      const images = attach.images.flatMap((i) => (i.id ? [i.id] : []));
      const setups = draft.refs ? subSessionSetups(draft.text, new Map(Object.entries(draft.refs))) : [];
      const { refs: _refs, ...rest } = draft;
      const { mcp: _mcp, ...others } = rest.options;
      const mcp = file ? undefined : mcpToSend(mcpOffer, draft.options.mcp ?? {});
      const plain = { ...rest, options: { ...others, ...(mcp ? { mcp } : {}) }, title: "", lead: false, text, ...(resume && !rest.title.trim() ? { title: resume.title } : {}) };
      if (squad) {
        // A 小队 is no task (R3-25): its page opens on its 领队 (R4-2; its window before).
        const made = await startSquadDraft(link, plain, squad, images, setups);
        attach.reset();
        reset({ projectId: draft.projectId, topicId: draft.topicId });
        showToast({ text: `小队「${made.squad.name}」起好了，领队是「${made.session.title}」` });
        return onSquad ? onSquad(made.squad.id, made.session.id) : onBack();
      }
      const created = await submitDraft(link, deskMode ? await deskDraft(link, plain) : plain, file, deskMode ? false : onCanvas, images, resume?.id, setups, draft.text.trim());
      if (deskMode) {
        await markDesk(link, created.task.id);
        attach.reset();
        reset({ projectId: draft.projectId, topicId: draft.topicId });
        return onDesk ? onDesk() : onCreated(created.task, created.session);
      }
      setResume(null);
      attach.reset();
      reset({ projectId: draft.projectId, topicId: draft.topicId });
      onCreated(created.task, created.session);
    } catch (err) {
      setError(err instanceof HostApiError ? err.message : String(err));
      setBusy(false);
      setStarting(null);
    }
  }

  /** A session picked in 接续已有会话: the task's name and project from it, the Claude subscription as the model. */
  function pickResume(s: OutsideSession) {
    setPickingResume(false);
    setResume(s);
    setError("");
    update({ title: s.title.slice(0, 100), ...(subscription ? { pick: { profileId: subscription.id, model: null } } : {}) });
    if (s.workspaceId) rows.pickProject(s.workspaceId);
    requestAnimationFrame(() => input.current?.focus());
  }

  async function addProject(path?: string) {
    const dir = path ?? (await pickFolder());
    if (!dir) return;
    try {
      const ws = await call(link, "POST /api/workspaces", {}, { path: dir });
      rows.pickProject(ws.id);
    } catch (err) {
      setError(err instanceof HostApiError ? err.message : String(err));
    }
  }

  // Alt 1–6: the 常用 tiles; Alt E: one effort up.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Not in 「在别的设备上」: its models are the other computer's.
      if (!e.altKey || e.ctrlKey || remoteMode) return;
      if (/^[1-6]$/.test(e.key)) {
        const t = tilePicks(profiles, draft.pick, settings?.hiddenModels)[Number(e.key) - 1];
        if (t) {
          e.preventDefault();
          update({ pick: t });
        }
      } else if (e.key.toLowerCase() === "e" && model) {
        e.preventDefault();
        const next = nextEffort(model.efforts, draft.options.effort ?? model.defaultEffort);
        if (next) update({ options: { ...draft.options, effort: next } });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [profiles, draft, model, update, remoteMode]);

  return (
    <section className="draft-page" aria-label="新聊天">
      <div className="draft-navigation">
        <BackButton label={backLabel} onClick={onBack} />
      </div>
      <div className="draft-wrap">
        <div className="draft">
          <DraftWelcome link={link} />
          <div className="draft-entry">
          <div className="draft-context">
            {(remoteShown || deskShown) ? (
              <span className="perm" role="group" aria-label="在哪台电脑上" data-testid="draft-side">
                <button type="button" aria-pressed={!remoteMode && !deskMode} onClick={() => setSide("here")}>
                  在这台电脑上
                </button>
                {remoteShown && (
                  <button type="button" aria-pressed={remoteMode} onClick={() => setSide("remote")} data-testid="draft-side-remote">
                    在别的设备上
                  </button>
                )}
                {deskShown && (
                  <button type="button" aria-pressed={deskMode} onClick={() => setSide("desk")} data-testid="draft-side-desk" title="工作台主控：整个 AMO 的工作台，在工作台文件夹里工作，替你在各个项目里派活（测试功能）">
                    工作台
                  </button>
                )}
              </span>
            ) : (
              <span className="draft-device">
                <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 11V4h10v7M2 11h12l1 2H1z" /></svg>
                此计算机
              </span>
            )}
            {!remoteMode && !deskMode && <div className="draft-project-control">
              <button type="button" className="compact-choice" aria-label="选择项目" aria-haspopup="dialog" aria-expanded={projectPicker} title={projectName} onClick={() => setProjectPicker(true)}>
                <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 5V4h5l1.5 2H14v7H2z" /></svg>
                <span className="draft-project-name">{projectName ?? "选择项目"}</span><span aria-hidden="true">⌄</span>
              </button>
              <button type="button" className="compact-choice draft-project-add" disabled={busy} onClick={() => void addProject()}><span aria-hidden="true">+</span> 添加项目</button>
            </div>}
            {false && !remoteMode && subscription && (
              <button type="button" className="btn-ghost small draft-resume-btn" onClick={() => setPickingResume(true)} title="把终端或 Claude 桌面版里开的 Claude 会话接过来，在这里接着做" data-testid="draft-resume-open">
                接续已有会话…
              </button>
            )}
          </div>

          {remoteMode ? (
            <>
            <p className="draft-remote-lede">任务建在你的另一台电脑上，会话使用那台电脑的模型账号和远程设置。</p>
            <RemoteDraft
              link={link}
              remote={remote}
              {...(remoteDevice ? { initialDevice: remoteDevice } : {})}
              tasks={tasks}
              draft={draft}
              update={update}
              onDone={() => reset({ projectId: draft.projectId, topicId: draft.topicId })}
              onOpenTask={(taskId, sessionId) => onOpenRemote?.(taskId, sessionId)}
            />
            </>
          ) : (
          <>
          {deskMode && <DeskWhere link={link} desk={desk} existing={desk?.taskId ? (tasks.find((t) => t.id === desk.taskId)?.title ?? "工作台主控") : null} onOpen={onDesk} />}
          {deskShown && !deskMode && !resume && <DraftSquadRow picker={squadPicker} on={squadOn} onToggle={setSquadOn} busy={busy} />}
          {resume && (
            <div className="draft-resume" data-testid="draft-resume">
              <div className="draft-resume-head">
                <span className="pick-lab">接续</span>
                <span className="draft-resume-title">{resume.title}</span>
                <span className="draft-resume-sub">
                  {SOURCE_LABEL[resume.source]} · {relativeTime(resume.lastModified)}
                </span>
                <button type="button" className="link-btn" onClick={() => setPickingResume(true)}>
                  换一个
                </button>
                <button type="button" className="link-btn" onClick={() => setResume(null)} data-testid="draft-resume-clear">
                  不接续了
                </button>
              </div>
              {(() => {
                const project = projects.find((w) => w.id === draft.projectId);
                if (project && sameDir(project.path, resume.cwd)) return null;
                return (
                  <span className="draft-resume-note" data-testid="draft-resume-where">
                    原来在 <code>{resume.cwd}</code> 里工作，接过来后在{project ? <>项目目录 <code>{project.path}</code></> : "公共目录"}里继续。
                    {!resume.workspaceId && (
                      <>
                        {" "}
                        <button type="button" className="link-btn" onClick={() => void addProject(resume.cwd)} data-testid="draft-resume-add-project">
                          把原目录添加为项目
                        </button>
                      </>
                    )}
                  </span>
                );
              })()}
              <span className="draft-resume-note">接过来的是一份副本，原会话不动。第一句话可以不写：不写就只接过来，等你发消息。</span>
            </div>
          )}

          <div
            className={dragging ? "draft-composer dropping" : "draft-composer"}
            onDragOver={(e) => {
              if (attach.onDragOver(e)) setDragging(true);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
            }}
            onDrop={(e) => {
              setDragging(false);
              attach.onDrop(e);
            }}
          >
            <AttachTray attach={attach} />
            <textarea
              ref={input}
              value={draft.text}
              rows={3}
              aria-label="第一句话"
              placeholder={draft.asGoal ? "写下希望 Codex 持续完成的目标，发送后开始" : "向合流工作台提问，输入 # 使用预设任务，@ 引用项目或文件"}
              onChange={(e) => {
                update({ text: e.target.value });
                mentions.track(e.target);
              }}
              onSelect={(e) => mentions.track(e.currentTarget)}
              onPaste={attach.onPaste}
              onKeyDown={(e) => {
                if (mentions.onKeyDown(e)) return;
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void submit(e.ctrlKey || e.metaKey);
                }
              }}
            />
            <MentionList mentions={mentions} />
            <div className="cbar">
              <div className="draft-add-tools" ref={addBox}>
                <button type="button" className="composer-tools-trigger" aria-label="添加" aria-expanded={addMenu} disabled={busy} onClick={() => { setModeMenu(false); setAddMenu(!addMenu); }}>+</button>
                {addMenu && <div className="composer-popover composer-add-menu" role="dialog" aria-label="添加"><div className="composer-popover-heading">添加</div>
                  <button type="button" onClick={() => { setAddMenu(false); setAddingFiles(true); }}>文件和文件夹</button>
                  {isCodex && <button type="button" onClick={() => { setAddMenu(false); setModeMenu(true); }}>切换模式 <small>执行、计划或目标</small></button>}
                  <button type="button" onClick={() => { setAddMenu(false); setSketching(true); }}>绘图 <small>绘制草图</small></button>
                </div>}
                {isCodex && <ComposerModePicker mode={draft.asGoal ? "goal" : draft.options.plan ? "plan" : "execute"} open={modeMenu} onOpen={on => { setAddMenu(false); setModeMenu(on); }} disabled={busy} onPick={m => { update({ asGoal: m === "goal", options: { ...draft.options, plan: m === "plan" } }); setModeMenu(false); input.current?.focus(); }} note="选择目标模式后，发送的第一句话也会作为本次目标。" />}
                {choices?.geminiPlanning && <ComposerModePicker gemini mode={(draft.options.plan ?? draft.options.permission === "plan") ? "plan" : "execute"} open={modeMenu} onOpen={on => { setAddMenu(false); setModeMenu(on); }} disabled={busy} onPick={m => { update({ options: { ...draft.options, plan: m === "plan" } }); setModeMenu(false); input.current?.focus(); }} />}
              </div>
              <DraftTranslation link={link} input={input} text={draft.text} disabled={busy} onReplace={text => update({ text })} />
              <HashPresetButton link={link} onPick={(text) => update({ text: `${text}${draft.text.trim() ? `\n\n${draft.text}` : ""}` })} />
              <button type="button" className="round-btn attach" aria-label="添加图片或文件" title="添加图片或文件（也可以粘贴或拖进来）" onClick={() => picker.current?.click()}>
                <IconPaperclip />
              </button>
              <input
                ref={picker}
                type="file"
                multiple
                hidden
                data-testid="draft-attach-input"
                onChange={(e) => {
                  attach.addDropped([...(e.currentTarget.files ?? [])]);
                  e.currentTarget.value = "";
                }}
              />
              {choices && <PermissionPicker permissions={choices.permissions} value={draft.options.permission ?? choices.defaultPermission} planning={!!choices.geminiPlanning && draft.options.plan === true && draft.options.permission !== "plan"} disabled={busy} onPick={(permission) => update({ options: { ...draft.options, permission } })} />}
              <ComposerModelPicker profileId={draft.pick.profileId} groups={modelChoices.groups} hidden={modelChoices.hidden}
                onProfileModel={(profileId, model) => { update({ pick: { profileId, model } }); setModelPopup(false); }}
                models={choices?.models ?? []} model={model} label={pickLabel(profiles.find((p) => p.id === draft.pick.profileId), model?.id ?? draft.pick.model, choices?.models).main}
                effort={draft.options.effort} fast={draft.options.fast} disabled={busy || !choices} fastUsage={<FastUsageHint link={link} profileId={draft.pick.profileId} />} open={modelPopup} onOpen={setModelPopup}
                orchestrator={draft.options.orchestrator} onOrchestrator={(orchestrator) => { update({ options: { ...draft.options, orchestrator: orchestrator ?? undefined } }); setModelPopup(false); }}
                onModel={(model) => { update({ pick: { ...draft.pick, model } }); setModelPopup(false); }} onEffort={(effort) => update({ options: { ...draft.options, effort: effort ?? undefined } })} onFast={(fast) => update({ options: { ...draft.options, fast } })}
                footer={<button type="button" className="composer-other-accounts" onClick={() => { setModelPopup(false); setDrawer(true); }}>更多账号与模型 ›</button>} />
              <button type="button" className="btn-primary draft-send" aria-label="发送并开始新聊天" title="发送" onClick={() => void submit(false)} disabled={busy || !draft.pick.profileId || (deskMode && !!desk?.taskId) || (!draft.text.trim() && attach.empty)} data-testid="draft-start">{busy ? "…" : "↑"}</button>
            </div>
            {drawer && <div className="draft-account-picker"><button type="button" className="link-btn" onClick={() => setDrawer(false)}>收起账号列表</button><ModelRow link={link} profiles={profiles} pick={draft.pick} onPick={(pick) => { update({ pick }); setDrawer(false); }} drawer /></div>}
            {/* DeepSeek · DSH with 工作区可写 in a project not set up for its sandbox (2026-10-23). */}
            <SandboxHint
              link={link}
              workspaceId={draft.projectId ?? workspaces.find((w) => w.builtin === "common")?.id}
              active={profiles.find((p) => p.id === draft.pick.profileId)?.runtime === "dsh" && !!choices && (draft.options.permission ?? choices.defaultPermission) === "workspace-write"}
              onUseFull={() => update({ options: { ...draft.options, permission: DSH_FULL_ACCESS } })}
            />
            <div className="cbar draft-mcp" data-testid="draft-mcp">
              <span className="pick-lab">MCP</span>
              <McpPick state={mcpOffer} want={draft.options.mcp ?? {}} onWant={(mcp) => update({ options: { ...draft.options, mcp } })} disabled={busy} />
            </div>
            <PresetChips presets={presets} profiles={profiles} pick={draft.pick} options={draft.options} onPick={(pick, options) => update({ pick, options })} />
          </div>

          {error && (
            <span className="form-error" role="alert">
              {error}
            </span>
          )}
          </>
          )}
          </div>
        </div>
      </div>
      {projectPicker && <ChoicePicker noun="项目" choices={rows.projectChoices} selected={draft.projectId} noneLabel="不指定项目" onPick={(id) => { rows.pickProject(id); setProjectPicker(false); }} onClose={() => setProjectPicker(false)} />}
      {addingFiles && <AddFilesDialog attach={attach} onFind={() => setFinding({ query: "" })} onClose={() => setAddingFiles(false)} />}
      {sketching && <SketchDialog onAdd={(file) => attach.addImages([file])} onClose={() => setSketching(false)} />}
      {finding && (draft.projectId || workspaces.find((w) => w.builtin === "common")?.id) && (
        <FileSelector
          link={link}
          workspaceId={draft.projectId ?? workspaces.find((w) => w.builtin === "common")!.id}
          initialQuery={finding.query}
          onPick={(path) => attach.addFiles([path])}
          onClose={() => {
            setFinding(null);
            requestAnimationFrame(() => input.current?.focus());
          }}
        />
      )}
      {mentions.askingTemplate && (
        <PromptTemplateDialog
          link={link}
          workspaceId={draft.projectId}
          projects={projects}
          onDone={(body) => {
            const caret = mentions.finishTemplate(body);
            requestAnimationFrame(() => {
              input.current?.focus();
              if (caret !== null) input.current?.setSelectionRange(caret, caret);
            });
          }}
        />
      )}
      {mentions.askingSubsession && (
        <SubSessionDialog
          link={link}
          profiles={profiles}
          defaultPick={draft.pick}
          notes={settings?.subsessionNotes ?? []}
          onDone={(spec) => {
            const caret = mentions.finishSubsession(spec);
            requestAnimationFrame(() => {
              input.current?.focus();
              if (caret !== null) input.current?.setSelectionRange(caret, caret);
            });
          }}
        />
      )}
      {pickingResume && <ResumePicker link={link} projects={projects} projectId={draft.projectId} onPick={pickResume} onClose={() => setPickingResume(false)} />}
      {starting && <StartingCover label={starting} />}
    </section>
  );
}

/** The 「工作台」 tab's line instead of the topic and project: where the 主控 works, or that there is one already. */
function DeskWhere({ link, desk, existing, onOpen }: { link: HostLink; desk: DeskInfo | null; existing: string | null; onOpen: (() => void) | undefined }) {
  if (existing)
    return (
      <p className="draft-desk-where" data-testid="draft-desk-exists">
        已经有工作台主控「{existing}」了：在工作台页面里和它说话，要分管别的事就在它的任务里再开一个会话。{" "}
        {onOpen && (
          <button type="button" className="link-btn" onClick={onOpen}>
            打开工作台
          </button>
        )}
      </p>
    );
  return (
    <div className="draft-desk-where" data-testid="draft-desk-where">
      <span>在工作台文件夹里运行（项目「工作台」，第一次会建好文件夹和本机 git 历史）：</span>
      {/* R3-1 (2026-12-02): where it will be made, and 换位置… before it is. */}
      {desk ? <DeskFolderRow link={link} info={desk} compact /> : <code>…</code>}
    </div>
  );
}
