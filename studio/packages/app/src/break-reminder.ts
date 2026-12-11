import { BrowserWindow, screen } from "electron";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { STUDIO_DISPLAY_NAME } from "@amo-studio/protocol";

export const BREAK_INTERVAL_MS = 15 * 60_000;
export const BREAK_DURATION_MS = 30_000;

const REMINDERS = ["站起来，活动下！", "喝口水，补充水分！", "看看远处，让眼睛休息一下！"];
const PANEL_SECONDS = BREAK_DURATION_MS / REMINDERS.length / 1000;

/** Local artwork and CSS only: no preload, network, cursor reads or keyboard/mouse hooks. */
function breakReminderHtml(images: string[]): string {
  const panels = REMINDERS.map((text, i) =>
    `<div class="panel" style="--delay:${i * PANEL_SECONDS}s"><img alt="小新" src="${images[i]}"><div class="text">${text}<div class="hint">休息一下 · 30 秒后自动收起</div></div></div>`).join("");
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'none'"><title>${STUDIO_DISPLAY_NAME} · 活动提醒</title>
<style>
html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent;font-family:'Microsoft YaHei',sans-serif}
.tip{--width:min(50vh,88vw);position:absolute;left:0;top:0;width:var(--width);display:grid;animation:roam 12s linear infinite;filter:drop-shadow(0 5px 10px #0003)}
.panel{grid-area:1/1;visibility:hidden;animation:swap ${BREAK_DURATION_MS / 1000}s step-end var(--delay) forwards}
img{display:block;height:50vh;width:100%;margin:auto;object-fit:contain;border-radius:24px}
.text{margin-top:8px;padding:12px 16px;border-radius:18px;background:#fffef3f5;border:2px solid #f8bb54;color:#332416;font-weight:700;font-size:clamp(20px,3vh,38px);text-align:center}
.hint{font-size:clamp(12px,1.6vh,20px);font-weight:400;margin-top:6px}
@keyframes swap{0%{visibility:visible}${100 / REMINDERS.length}%,100%{visibility:hidden}}
@keyframes roam{0%,100%{transform:translate(4vw,4vh)}25%{transform:translate(calc(96vw - var(--width)),12vh)}50%{transform:translate(calc(90vw - var(--width)),35vh)}75%{transform:translate(5vw,30vh)}}
@media(prefers-reduced-motion:reduce){.tip{animation:none;left:calc((100vw - var(--width))/2);top:15vh}.panel{animation:none}.panel:first-child{visibility:visible}}
</style><div class="tip">${panels}</div>`;
}

export function setupBreakReminder(options: { imageDir: string; testMode: boolean; enabled(): boolean; owner(): BrowserWindow | null }) {
  let interval: ReturnType<typeof setInterval> | null = null;
  let dismiss: ReturnType<typeof setTimeout> | null = null;
  let win: BrowserWindow | null = null;
  let nextImage = 0;
  const hide = () => { if (dismiss) clearTimeout(dismiss); dismiss = null; if (win && !win.isDestroyed()) win.destroy(); win = null; };
  const show = async () => {
    if (win || !options.enabled()) return;
    const owner = options.owner();
    const area = (owner && !owner.isDestroyed() ? screen.getDisplayMatching(owner.getBounds()) : screen.getPrimaryDisplay()).workArea;
    const w = new BrowserWindow({ ...area, ...(options.testMode ? { x: -32000, y: -32000 } : {}), title: `${STUDIO_DISPLAY_NAME} · 活动提醒`, frame: false, transparent: true, backgroundColor: "#00000000", hasShadow: false, resizable: false, minimizable: false, maximizable: false, fullscreenable: false, focusable: false, skipTaskbar: true, alwaysOnTop: true, show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    win = w;
    w.setIgnoreMouseEvents(true); // No forwarding hook; every click goes straight to the underlying app.
    w.setAlwaysOnTop(true, "screen-saver");
    w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    w.webContents.on("will-navigate", (event) => event.preventDefault());
    w.once("closed", () => { if (win === w) win = null; });
    try {
      const files = readdirSync(options.imageDir, { withFileTypes: true }).filter((f) => f.isFile() && /\.(?:jpe?g|png|webp)$/i.test(f.name)).map((f) => f.name).sort();
      if (!files.length) { hide(); return; }
      const images = REMINDERS.map((_, i) => {
        const file = files[(nextImage + i) % files.length]!;
        const type = /\.webp$/i.test(file) ? "webp" : /\.png$/i.test(file) ? "png" : "jpeg";
        return `data:image/${type};base64,${readFileSync(join(options.imageDir, file)).toString("base64")}`;
      });
      await w.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(breakReminderHtml(images)));
      if (win !== w || w.isDestroyed() || !options.enabled()) return;
      nextImage = (nextImage + REMINDERS.length) % files.length;
      w.showInactive(); dismiss = setTimeout(hide, BREAK_DURATION_MS); dismiss.unref();
    } catch { if (win === w) hide(); }
  };
  return {
    start() { if (interval) clearInterval(interval); interval = null; hide(); if (options.enabled() && !options.testMode) { interval = setInterval(() => void show(), BREAK_INTERVAL_MS); interval.unref(); } },
    show, hide,
    stop() { if (interval) clearInterval(interval); interval = null; hide(); },
  };
}
