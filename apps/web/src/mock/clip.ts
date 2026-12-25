/**
 * Mock mode only: a short, playable sample "screen recording" so the review player has something real to
 * play. Drawn on a canvas because this is a fixture generator, not the evidence recorder (which records the
 * display stream directly).
 */
let clip: Promise<string | null> | null = null;
const CACHE = "proba-mock-clip-v2";

/** The clip is cached in localStorage, so only the very first load waits about 2.5 s to record it. */
export function sampleClipUrl(): Promise<string | null> {
  clip ??= fromCache() ?? makeClip().catch(() => null);
  return clip;
}

function fromCache(): Promise<string | null> | null {
  try {
    const raw = localStorage.getItem(CACHE);
    if (!raw) return null;
    const [type, b64] = raw.split("|");
    const bin = atob(b64 ?? "");
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    return Promise.resolve(URL.createObjectURL(new Blob([bytes], { type: type ?? "video/webm" })));
  } catch {
    return null;
  }
}

async function remember(blob: Blob): Promise<void> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  try {
    localStorage.setItem(CACHE, `${blob.type}|${btoa(bin)}`);
  } catch {
    // Too big for storage: regenerate next time.
  }
}

async function makeClip(): Promise<string | null> {
  if (typeof MediaRecorder === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = 960;
  canvas.height = 600;
  const ctx = canvas.getContext("2d");
  if (!ctx || typeof canvas.captureStream !== "function") return null;
  const type = ["video/webm;codecs=vp8", "video/webm", "video/mp4"].find((t) => MediaRecorder.isTypeSupported(t));
  if (!type) return null;
  const stream = canvas.captureStream(15);
  const rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 600_000 });
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const start = performance.now();
  const frame = () => {
    const t = (performance.now() - start) / 1000;
    draw(ctx, t);
  };
  frame();
  const timer = setInterval(frame, 1000 / 15);
  rec.start(250);
  await new Promise((r) => setTimeout(r, 2400));
  await new Promise<void>((resolve) => {
    rec.onstop = () => resolve();
    rec.stop();
  });
  clearInterval(timer);
  stream.getTracks().forEach((tr) => tr.stop());
  const blob = new Blob(chunks, { type });
  void remember(blob);
  return URL.createObjectURL(blob);
}

function draw(ctx: CanvasRenderingContext2D, t: number) {
  const W = 960;
  const H = 600;
  ctx.fillStyle = "#dfe3e1";
  ctx.fillRect(0, 0, W, H);
  // Browser chrome with the URL bar visible.
  ctx.fillStyle = "#f3f4f3";
  ctx.fillRect(0, 0, W, 64);
  ctx.fillStyle = "#ffffff";
  roundRect(ctx, 120, 16, 620, 32, 16);
  ctx.fillStyle = "#47524e";
  ctx.font = "16px system-ui, sans-serif";
  ctx.fillText(t < 1.2 ? "proba.example/tasks" : "harbor-pay.example/signup", 140, 38);
  ["#e5675c", "#f2bd4f", "#5fc160"].forEach((c, i) => {
    ctx.fillStyle = c;
    ctx.beginPath();
    ctx.arc(28 + i * 22, 32, 7, 0, Math.PI * 2);
    ctx.fill();
  });
  if (t < 1.2) {
    ctx.fillStyle = "#18201d";
    ctx.fillRect(0, 64, W, H - 64);
    ctx.fillStyle = "#9fb3ab";
    ctx.font = "600 22px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("Sample recording", 480, 250);
    ctx.fillStyle = "#ffffff";
    ctx.font = "700 64px ui-monospace, monospace";
    ctx.fillText("SAMPLE", 480, 340);
    ctx.textAlign = "start";
  } else {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 64, W, H - 64);
    ctx.fillStyle = "#18201d";
    ctx.font = "700 34px system-ui, sans-serif";
    ctx.fillText("Create your Harbor Pay account", 220, 190);
    ctx.fillStyle = "#e6e9e7";
    roundRect(ctx, 300, 240, 360, 48, 10);
    roundRect(ctx, 300, 304, 360, 48, 10);
    ctx.fillStyle = "#0d6b57";
    roundRect(ctx, 300, 380, 360 * Math.min(1, (t - 1.2) / 1), 52, 10);
  }
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  ctx.fill();
}

/** Mock mode only: a sample phone screenshot for the review screens. */
const pictures = new Map<string, string>();
export function samplePicture(n: number, app: "game" | "trails" = "game"): string {
  const known = pictures.get(`${app}:${n}`);
  if (known) return known;
  const canvas = document.createElement("canvas");
  canvas.width = 390;
  canvas.height = 720;
  const ctx = canvas.getContext("2d")!;
  if (app === "trails") {
    trails(ctx, n);
    const url = canvas.toDataURL("image/png");
    pictures.set(`${app}:${n}`, url);
    return url;
  }
  ctx.fillStyle = "#f6f3ec";
  ctx.fillRect(0, 0, 390, 720);
  ctx.fillStyle = "#18201d";
  ctx.font = "700 26px system-ui, sans-serif";
  ctx.fillText(n === 0 ? "Level one complete" : "Your result page", 28, 90);
  ctx.font = "600 80px system-ui, sans-serif";
  ctx.fillText(n === 0 ? "4,120" : "Rank 18", 28, 220);
  ctx.fillStyle = "#47524e";
  ctx.font = "18px system-ui, sans-serif";
  ctx.fillText("Tester code SAMPLE", 28, 270);
  ctx.fillStyle = n === 0 ? "#0d6b57" : "#b4552d";
  roundRect(ctx, 28, 600, 334, 56, 14);
  ctx.fillStyle = "#e4dfd3";
  for (let i = 0; i < 4; i++) roundRect(ctx, 28, 320 + i * 62, 334 - i * 40, 40, 10);
  const url = canvas.toDataURL("image/png");
  pictures.set(`${app}:${n}`, url);
  return url;
}

/** A hiking log: a small map with today's route, and the week's trails under it. */
function trails(ctx: CanvasRenderingContext2D, n: number) {
  const names = [["Fern Ridge", "6.2 km"], ["Mill Creek", "3.8 km"], ["Old Quarry", "9.1 km"], ["Lakeside", "4.4 km"], ["Pine Gap", "7.5 km"], ["Heron Loop", "5.0 km"]] as const;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 390, 720);
  ctx.fillStyle = "#1f3327";
  ctx.font = "700 28px system-ui, sans-serif";
  ctx.fillText(names[n % 6]![0], 28, 72);
  ctx.fillStyle = "#e4eee2";
  roundRect(ctx, 28, 100, 334, 260, 18);
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(28, 100, 334, 260, 18);
  ctx.clip();
  ctx.strokeStyle = "#c4d8c1";
  ctx.lineWidth = 2;
  for (let i = 0; i < 4; i++) {
    ctx.beginPath();
    ctx.ellipse(120 + ((n * 47) % 150), 230, 40 + i * 34, 26 + i * 24, 0.4, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.strokeStyle = "#d1622f";
  ctx.lineWidth = 6;
  ctx.lineJoin = "round";
  ctx.beginPath();
  for (let i = 0; i <= 8; i++) ctx.lineTo(56 + i * 34, 230 + Math.sin(i * 0.9 + n * 1.3) * 62);
  ctx.stroke();
  ctx.restore();
  ctx.font = "600 20px system-ui, sans-serif";
  for (let i = 0; i < 4; i++) {
    const [name, km] = names[(n + i + 1) % 6]!;
    ctx.fillStyle = "#f3f6f2";
    roundRect(ctx, 28, 386 + i * 76, 334, 62, 12);
    ctx.fillStyle = "#1f3327";
    ctx.fillText(name, 48, 424 + i * 76);
    ctx.fillStyle = "#5c7263";
    ctx.fillText(km, 280, 424 + i * 76);
  }
}
