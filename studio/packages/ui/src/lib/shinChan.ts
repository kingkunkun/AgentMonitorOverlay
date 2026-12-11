import { useEffect, useState } from "react";

const IMAGES = ["03-kindergarten.jpeg", "01-cap.jpeg", "02-garden.webp", "04-snack.jpeg", "05-run.jpeg", "06-eat.jpeg"];

export function useShinChanFrame(interval: number, initialFrame = 0): string {
  const [frame, setFrame] = useState(initialFrame);
  useEffect(() => {
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let timer: number | undefined;
    const update = () => {
      window.clearInterval(timer);
      if (!motion.matches) timer = window.setInterval(() => setFrame(i => (i + 1) % IMAGES.length), interval);
    };
    update();
    motion.addEventListener("change", update);
    return () => { motion.removeEventListener("change", update); window.clearInterval(timer); };
  }, [interval]);
  return `./shin-chan/${IMAGES[frame % IMAGES.length]}`;
}
