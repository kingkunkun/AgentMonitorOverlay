import { useEffect, useState } from "react";
import type { NoteRecordFile } from "@amo-studio/protocol";
import { discoverHost, type HostLink } from "../host/client.js";
import { FileContent, RenderedToggle, type Loaded } from "../files/FilePreview.js";
import { applyTheme, type ThemePref } from "../lib/theme.js";
import { notesCall } from "../notes/api.js";
import { RecordFileDownload, recordFileUrl } from "../notes/RecordFileDownload.js";

const MAX_TEXT_PREVIEW = 2 * 1024 * 1024;
type Kind = "markdown" | "html" | "text";

function previewKind(name: string): Kind | undefined {
  if (/\.(md|markdown)$/i.test(name)) return "markdown";
  if (/\.html?$/i.test(name)) return "html";
  if (/\.(txt|log|csv|tsv|jsonc?|ya?ml|xml|ini|toml|css|js|ts|py|cs|sh|ps1|sql)$/i.test(name)) return "text";
  return undefined;
}

function staticHtml(source: string): string {
  // Templates parse without loading resources. Remove navigation and nested documents before showing the result.
  const template = document.createElement("template");
  template.innerHTML = source;
  for (const el of template.content.querySelectorAll("*")) {
    const tag = el.localName.toLowerCase();
    if (/^(base|link|meta|script|noscript|iframe|frame|object|embed|portal|fencedframe|template|animate|animatemotion|animatetransform|set|discard)$/.test(tag)) el.remove();
    else if (tag === "a" || tag === "area") {
      el.removeAttribute("href");
      el.removeAttribute("xlink:href");
      el.removeAttribute("ping");
    }
  }
  // The sandbox blocks scripts, forms, and access to the parent. The policy also blocks network loads from styles and images.
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'"><meta name="viewport" content="width=device-width, initial-scale=1">${template.innerHTML}`;
}

export function RecordAttachmentReview() {
  const [hash, setHash] = useState(location.hash);
  const [link, setLink] = useState<HostLink | null>();
  useEffect(() => {
    const change = () => setHash(location.hash);
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) window.close();
    };
    window.addEventListener("hashchange", change);
    window.addEventListener("keydown", close);
    void discoverHost().then(setLink, () => setLink(null));
    return () => { window.removeEventListener("hashchange", change); window.removeEventListener("keydown", close); };
  }, []);
  useEffect(() => {
    if (!link) return;
    let live = true;
    const sync = () => void notesCall<{ theme: ThemePref }>(link, "GET", "/appearance").then(({ theme }) => { if (live) applyTheme(theme); }).catch(() => undefined);
    sync();
    window.addEventListener("focus", sync);
    return () => { live = false; window.removeEventListener("focus", sync); };
  }, [link]);
  const target = new URLSearchParams(hash.slice(hash.indexOf("?") + 1));
  const id = target.get("id"), name = target.get("name"), folder = target.get("folder"), size = Number(target.get("size"));
  return link && id && name && folder ? <AttachmentDocument key={hash} link={link} id={id} name={name} folder={folder} size={size} />
    : <div className="fp-empty" role="status">{link === undefined ? "正在连接记录…" : "找不到此记录附件。"}</div>;
}

function AttachmentDocument({ link, id, name, size, folder }: NoteRecordFile & { link: HostLink; folder: string }) {
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [html, setHtml] = useState("");
  const [rendered, setRendered] = useState(true);
  const kind = previewKind(name);
  useEffect(() => { document.title = `${name} — Review`; }, [name]);
  useEffect(() => {
    if (!kind || size > MAX_TEXT_PREVIEW) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch(recordFileUrl(link, { id, name, size }, folder), { headers: { authorization: `Bearer ${link.token}` }, signal: controller.signal });
        if (!res.ok) throw new Error("attachment unavailable");
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (controller.signal.aborted) return;
        if (bytes.byteLength > MAX_TEXT_PREVIEW) {
          setLoaded({ state: "error", message: "文件超过 2 MB，请下载后查看。" });
          return;
        }
        const encoding = bytes[0] === 255 && bytes[1] === 254 ? "utf-16le" : bytes[0] === 254 && bytes[1] === 255 ? "utf-16be" : "utf-8";
        const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
        if (text.includes("\0")) throw new Error("not text");
        if (kind === "html") setHtml(staticHtml(text));
        setLoaded({ state: "ok", file: { text, path: name, size: bytes.byteLength, modifiedAt: "" } });
      } catch {
        if (!controller.signal.aborted) setLoaded({ state: "error", message: "无法预览此文件，请尝试下载后查看。" });
      }
    })();
    return () => controller.abort();
  }, [link, id, name, size, folder, kind]);

  const message = !kind ? "此文件格式暂不支持预览，请下载后查看。" : size > MAX_TEXT_PREVIEW ? "文件超过 2 MB，请下载后查看。" : null;
  return <main className="vw-app" data-testid="record-attachment-review">
    <header className="vw-head">
      <div className="vw-title"><strong className="vw-name" title={name}>{name}</strong></div>
      <div className="vw-actions">
        {(kind === "html" || kind === "markdown") && loaded.state === "ok" &&
          <RenderedToggle rendered={rendered} onChange={setRendered} label={kind === "html" ? "HTML" : "Markdown"} />}
        <RecordFileDownload link={link} file={{ id, name, size }} folder={folder} />
        <button type="button" className="btn-ghost small" onClick={() => window.close()}>关闭预览</button>
      </div>
    </header>
    <div className="vw-body vw-content">
      {message ? <div className="fp-empty" role="status">{message}</div>
        : kind === "html" && rendered && loaded.state === "ok" ? <iframe className="vw-frame" title={name} sandbox="" referrerPolicy="no-referrer" srcDoc={html} />
          : <FileContent link={link} file={{ path: name }} loaded={loaded} rendered={rendered} reload={id} />}
    </div>
  </main>;
}
