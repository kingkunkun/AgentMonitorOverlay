import { useEffect, useState } from "react";
import { call, type HostLink } from "../host/client.js";
import { useShinChanFrame } from "../lib/shinChan.js";

const LOCAL_TIPS = [
  "把健康放进日程，先留十分钟走一走。",
  "做完手头这一件事，起身活动一下肩膀。",
  "今天挑一条喜欢的路线，出门走一小圈。",
  "忙起来也留一点空白，喝口水，看看远处。",
  "大事先迈一小步，忙完再给自己一点休息。",
  "给今天的运动留个位置，哪怕只有五分钟。",
];
let nextTip = Math.floor(Math.random() * LOCAL_TIPS.length);

export function DraftWelcome({ link }: { link: HostLink }) {
  const [frame] = useState(() => nextTip++ % LOCAL_TIPS.length);
  const [tip, setTip] = useState<string | null>(null);
  const src = useShinChanFrame(6_000, frame);

  useEffect(() => {
    let active = true;
    // Do not start a request when someone opens and immediately leaves the page.
    const timer = window.setTimeout(() => {
      void call(link, "POST /api/new-chat/welcome-tip").then(({ text }) => { if (active && text) setTip(text); }).catch(() => undefined);
    }, 150);
    return () => { active = false; window.clearTimeout(timer); };
  }, [link]);

  return (
    <div className="draft-welcome">
      <img key={src} className="draft-welcome-mark" src={src} width="64" height="64" alt="蜡笔小新" data-testid="draft-welcome-avatar" />
      <h1 className="draft-ask">今天想做些什么？</h1>
      <p className="draft-welcome-tip" data-testid="draft-welcome-tip">
        <span className="draft-tip-label">{tip ? "NEON 建议" : "今日小建议"}</span>
        <span>{tip ?? LOCAL_TIPS[frame]}</span>
      </p>
    </div>
  );
}
