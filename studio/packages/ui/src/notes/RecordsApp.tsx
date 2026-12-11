import { useEffect, useRef, useState } from "react";
import { MAX_ATTACHMENT_BYTES, NOTE_RECORD_MAX_FILES, SCRATCHPAD_MAX_IMAGES, SCRATCHPAD_MAX_TEXT, type NoteRecord, type NoteRecordFile, type NoteRecordList } from "@amo-studio/protocol";
import { call, copyRich, type HostLink, type NotesAbout } from "../host/client.js";
import { onHostEvent, onHostReconnect } from "../host/events.js";
import { useHostState } from "../host/useHostState.js";
import { attachable, attachmentUrl, imagesOf, uploadAttachment } from "../lib/attachments.js";
import { formatBytes } from "../lib/bytes.js";
import { applyTheme, type ThemePref } from "../lib/theme.js";
import { PadImages, PadImageViewer } from "../scratchpad/PadImages.js";
import { ScratchpadIcon } from "../scratchpad/ScratchpadApp.js";
import { scratchpadBridge } from "../scratchpad/bridge.js";
import { clipboardText } from "../scratchpad/logic.js";
import { notesCall } from "./api.js";
import { RecordFileDownload } from "./RecordFileDownload.js";

type Draft = Pick<NoteRecord, "text" | "attachments"> & { id?: string; folder: string; files: NoteRecordFile[] };
const dateFormat = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const preview = (record: NoteRecord) => record.text.replace(/\s+/g, " ").trim() || record.files?.[0]?.name || (record.attachments.length ? "图片记录" : "空记录");

function Title({ onHide }: { onHide(): void }) {
  return <header className="pad-head"><span className="pad-name"><ScratchpadIcon />记录</span><span className="spacer" />
    <button type="button" className="pad-icon pad-hide" aria-label="隐藏记录" title="隐藏（Esc）" onClick={onHide}><kbd className="pad-key">Esc</kbd>×</button>
  </header>;
}

export function RecordsApp() {
  const host = useHostState();
  return host.kind === "ready" ? <RecordsWindow link={host.link} /> : <div className="pad-root"><Title onHide={() => scratchpadBridge()?.hide?.()} />
    <div className="pad-empty">{host.kind === "connecting" ? "正在连接…" : host.reason}</div>
  </div>;
}

function RecordsWindow({ link }: { link: HostLink }) {
  const [doc, setDoc] = useState<NoteRecordList | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [about, setAbout] = useState<NotesAbout | null>(null);
  const [imported, setImported] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);
  const loadId = useRef(0);
  const pending = useRef(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const actions = useRef<(e: KeyboardEvent) => void>(() => undefined);
  const folder = doc?.folder;
  const picked = doc?.records.filter((entry) => selected.has(entry.id)).map((entry) => entry.id) ?? [];
  const canCopy = !!draft && !!(draft.text.trim() || draft.attachments.length);
  const validDraft = !!draft && (canCopy || !!draft.files.length || !!draft.id);

  useEffect(() => {
    let live = true;
    const sync = () => {
      if (document.hidden) return;
      void notesCall<{ theme: ThemePref }>(link, "GET", "/appearance").then(({ theme }) => {
        if (live) applyTheme(theme);
      }).catch(() => undefined);
    };
    sync();
    const timer = window.setInterval(sync, 1500);
    document.addEventListener("visibilitychange", sync);
    return () => { live = false; window.clearInterval(timer); document.removeEventListener("visibilitychange", sync); };
  }, [link]);

  useEffect(() => {
    const read = () => {
      const id = ++loadId.current;
      void notesCall<NoteRecordList>(link, "GET", "/records").then((next) => {
        if (id === loadId.current && !pending.current) setDoc(next);
      }).catch((err: unknown) => { if (id === loadId.current && !pending.current) setError(String(err)); });
      void notesCall(link, "GET", "").then(({ settings }) => {
        if (id === loadId.current) setImported(!!settings.importedAt && !settings.importNoticeSeen);
      }).catch(() => undefined);
    };
    read();
    const offEvent = onHostEvent((event) => { if (event.type === "scratchpad.updated") read(); });
    const offReconnect = onHostReconnect(read);
    return () => { loadId.current++; offEvent(); offReconnect(); };
  }, [link]);
  useEffect(() => window.amo?.notes?.onAbout?.(() => void window.amo?.notes?.aboutInfo?.().then(setAbout).catch(() => undefined)), []);
  useEffect(() => { setSelecting(false); setSelected(new Set()); setConfirm(false); }, [folder]);
  useEffect(() => { if (draft) area.current?.focus(); }, [!!draft]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => actions.current(event);
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  function cancelSelection() { setConfirm(false); setSelecting(false); setSelected(new Set()); }
  function showDraft(entry?: NoteRecord) {
    if (!folder) return;
    setError("");
    setDraft({ folder, text: entry?.text ?? "", attachments: entry?.attachments ?? [], files: entry?.files ?? [], ...(entry ? { id: entry.id } : {}) });
  }
  async function run(fn: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try { await fn(); } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { pending.current = false; setBusy(false); }
  }
  function save() {
    if (!draft || !validDraft) return;
    void run(async () => {
      const { id, files, ...data } = draft;
      const next = await notesCall<NoteRecordList>(link, id ? "PATCH" : "POST", id ? `/records/${encodeURIComponent(id)}` : "/records", { ...data, fileIds: files.map((file) => file.id) });
      setDoc(next);
      setDraft(null);
    });
  }
  function remove() {
    if (!picked.length || !folder) return;
    void run(async () => {
      setDoc(await notesCall<NoteRecordList>(link, "POST", "/records/remove", { folder, ids: picked }));
      cancelSelection();
    });
  }
  function toggle(id: string) {
    setConfirm(false);
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function paste(data: DataTransfer, event: { preventDefault(): void }) {
    const files = imagesOf(data);
    if (!draft || !files.length) return;
    event.preventDefault();
    addAttachments([], files);
  }
  function addAttachments(files: readonly File[], images: readonly File[] = []) {
    if (!draft || pending.current || (!files.length && !images.length)) return;
    if (draft.attachments.length + images.length > SCRATCHPAD_MAX_IMAGES) { setError(`每条记录最多 ${SCRATCHPAD_MAX_IMAGES} 张图片。`); return; }
    if (draft.files.length + files.length > NOTE_RECORD_MAX_FILES) { setError(`每条记录最多上传 ${NOTE_RECORD_MAX_FILES} 个文件。`); return; }
    const tooBig = files.find((file) => file.size > MAX_ATTACHMENT_BYTES);
    if (tooBig) { setError(`「${tooBig.name}」超过 ${formatBytes(MAX_ATTACHMENT_BYTES)}。`); return; }
    void run(async () => {
      for (const file of files) {
        const query = new URLSearchParams({ folder: draft.folder, name: file.name });
        const saved = await notesCall<NoteRecordFile>(link, "POST", `/files?${query}`, file);
        setDraft((current) => current && { ...current, files: [...current.files, saved] });
      }
      for (const image of images) {
        const { id } = await uploadAttachment(link, image);
        setDraft((current) => current && { ...current, attachments: [...current.attachments, id] });
      }
    });
  }
  function copy(text: string, attachments: readonly string[], hide: boolean) {
    void run(async () => {
      const safe = await call(link, "GET /api/settings").then((s) => s.scratchpadSafeNewlines).catch(() => false);
      const images = await Promise.all(attachments.map(async (id) => {
        const res = await fetch(attachmentUrl(link, id));
        if (!res.ok) throw new Error("有图片无法读取。");
        return new Uint8Array(await res.arrayBuffer());
      }));
      await copyRich(clipboardText(text, safe), images);
      if (hide) scratchpadBridge()?.hide?.();
    });
  }
  actions.current = (event) => {
    if (event.isComposing || event.defaultPrevented || pending.current) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (about) setAbout(null);
      else if (confirm) setConfirm(false);
      else if (selecting) cancelSelection();
      else scratchpadBridge()?.hide?.();
    } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && draft && canCopy) {
      event.preventDefault();
      copy(draft.text, draft.attachments, true);
    }
  };

  return <div className="pad-root records" onDragOver={(e) => { if ([...e.dataTransfer.types].includes("Files")) e.preventDefault(); }}
    onDrop={(e) => {
      if (![...e.dataTransfer.types].includes("Files")) return;
      e.preventDefault();
      const files = [...e.dataTransfer.files];
      addAttachments(files.filter((file) => !attachable(file)), files.filter(attachable));
    }}>
    <Title onHide={() => scratchpadBridge()?.hide?.()} />
    <div className="pad-rule" />
    {about && <div className="pad-notice" role="status" data-testid="pad-about"><span><b>AMO 记录</b> {about.version ? `版本 ${about.version}` : ""}{about.dev ? "（开发版）" : ""}{about.viaStudio ? ` · 随 合流工作台 ${about.viaStudio} 运行` : ""}</span>
      <button type="button" className="pad-icon" aria-label="关闭关于" onClick={() => setAbout(null)}>×</button></div>}
    {imported && <div className="pad-notice" role="status" data-testid="pad-imported"><span>已从合流工作台搬过来原来的便签和图片。</span>
      <button type="button" className="pad-icon" aria-label="知道了" onClick={() => { setImported(false); void notesCall(link, "PATCH", "/settings", { importNoticeSeen: true }).catch(() => setImported(true)); }}>×</button></div>}
    {draft ? <>
      <div className="pad-body"><textarea ref={area} className="pad-text" aria-label="记录内容" placeholder="写点什么，粘贴图片或拖入文件…" spellCheck={false}
        maxLength={SCRATCHPAD_MAX_TEXT} value={draft.text} onChange={(e) => { const text = e.target.value; setDraft((old) => old && { ...old, text }); }} onPaste={(e) => paste(e.clipboardData, e)} /></div>
      <PadImages link={link} ids={draft.attachments} onOpen={setViewing} onCopy={(id) => copy("", [id], false)}
        {...(!busy ? { onRemove: (id: string) => setDraft((old) => old && { ...old, attachments: old.attachments.filter((attachment) => attachment !== id) }) } : {})} />
      {draft.files.length > 0 && <ul className="record-files" aria-label="文件附件">
        {draft.files.map((file) => <li key={file.id}>
          <button type="button" className="record-file-name record-text" title={`在 Review 中预览 ${file.name}`} aria-label={`预览 ${file.name}`} disabled={busy}
            onClick={() => void run(async () => {
              const notes = window.amo?.notes;
              if (!notes?.openAttachment) throw new Error("请退出并重新打开「记录」，更新 Review 预览功能。");
              await notes.openAttachment(file.id, draft.folder);
            })}>{file.name}</button>
          <span className="record-meta">{formatBytes(file.size)}</span>
          <RecordFileDownload link={link} file={file} folder={draft.folder} />
          <button type="button" className="btn-ghost small" aria-label={`移除 ${file.name}`} title="保存后从记录移除" disabled={busy}
            onClick={() => setDraft((old) => old && { ...old, files: old.files.filter((f) => f.id !== file.id) })}>移除</button>
        </li>)}
      </ul>}
      <div className="pad-rule" />
      <footer className="pad-foot"><span className="pad-status">{draft.id ? "编辑记录" : "新记录"}</span><span className="spacer" />
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => {
          const files = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = "";
          addAttachments(files);
        }} />
        <button type="button" className="btn-ghost small" disabled={busy || draft.files.length >= NOTE_RECORD_MAX_FILES} onClick={() => fileInput.current?.click()}>上传文件</button>
        <button type="button" className="btn-ghost small" disabled={busy || !canCopy} onClick={() => copy(draft.text, draft.attachments, true)} title="复制并隐藏（Ctrl+Enter）">复制</button>
        <button type="button" className="btn-ghost small" disabled={busy} onClick={() => { setDraft(null); setError(""); }}>返回列表</button>
        <button type="button" className="btn-primary small" disabled={busy || !validDraft} onClick={save}>保存</button>
      </footer>
    </> : <>
      <div className="record-toolbar">
        <button type="button" className="btn-primary small" disabled={!doc || selecting} onClick={() => showDraft()}>＋ 新增记录</button><span className="spacer" />
        {selecting ? <>
          <span className="pad-status" aria-live="polite">已选 {picked.length} 条</span>
          <button type="button" className="btn-ghost small" disabled={busy} onClick={cancelSelection}>取消多选</button>
          <button type="button" className="btn-ghost small soft-danger" disabled={busy || !picked.length} onClick={() => setConfirm(true)}>移除所选</button>
        </> : <button type="button" className="btn-ghost small" disabled={!doc?.records.length} onClick={() => setSelecting(true)}>多选</button>}
      </div>
      {confirm && <div className="record-toolbar record-confirm" role="group" aria-label="确认移除记录"><span>移除所选 {picked.length} 条记录？</span><span className="spacer" />
        <button type="button" className="btn-ghost small" disabled={busy} onClick={() => setConfirm(false)}>返回</button>
        <button type="button" className="btn-ghost small soft-danger" disabled={busy || !picked.length} onClick={remove}>确认移除</button>
      </div>}
      {!doc?.records.length ? <div className="pad-empty">{doc ? "还没有记录" : error ? "无法读取记录" : "正在读取…"}</div>
        : <ul className="record-list" aria-label="记录列表">{doc.records.map((entry) => <li key={entry.id}>
          {selecting ? <label className="record-row"><input type="checkbox" aria-label={`选择 ${preview(entry)}`} checked={selected.has(entry.id)} disabled={busy} onChange={() => toggle(entry.id)} /><RecordPreview entry={entry} /></label>
            : <button type="button" className="record-row" onClick={() => showDraft(entry)}><RecordPreview entry={entry} /></button>}
        </li>)}</ul>}
    </>}
    {error && <div className="record-error form-error" role="alert">{error}</div>}
    {viewing && <PadImageViewer link={link} id={viewing} onClose={() => setViewing(null)} />}
  </div>;
}

function RecordPreview({ entry }: { entry: NoteRecord }) {
  return <><span className="record-text" title={entry.text}>{preview(entry)}</span>
    {entry.attachments.length > 0 && <span className="record-meta">{entry.attachments.length} 图</span>}
    {!!entry.files?.length && <span className="record-meta">{entry.files.length} 个文件</span>}
    <time className="record-meta" dateTime={entry.createdAt ?? undefined}>{entry.createdAt ? dateFormat.format(new Date(entry.createdAt)) : "旧便签"}</time></>;
}
