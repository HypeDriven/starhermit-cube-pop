import * as draw from "starhermit:draw";
import * as ui from "starhermit:ui";
import type { Episode, Progress } from "./classic.ts";

interface Box { x: number; y: number; width: number; height: number }

export function episodeCount(episode: Episode, completed: Progress["completed"]): number {
  return episode.levels.filter((level) => completed[level.id]).length;
}

/** Five distinct pieces are drawn from that episode's saved board completions. */
export function episodeScene(episode: Episode, completed: Progress["completed"], width: number, height: number): void {
  const parts = episode.levels.map((level) => Boolean(completed[level.id]));
  ui.widget("", { role: "none", size: { width, height }, draw: (r) => {
    if (episode.id === "music-box") workshop(r, parts);
    else lanternDock(r, parts);
  } });
}

function painter(r: Box) {
  const x = (value: number): number => r.x + value * r.width;
  const y = (value: number): number => r.y + value * r.height;
  const fill = (left: number, top: number, width: number, height: number, color: string): void =>
    draw.rect(x(left), y(top), width * r.width, height * r.height, color);
  const disc = (cx: number, cy: number, radius: number, color: string): void =>
    draw.circle(x(cx), y(cy), radius * r.height, color);
  const line = (x1: number, y1: number, x2: number, y2: number, color: string, weight = 0.02): void =>
    draw.line(x(x1), y(y1), x(x2), y(y2), color, Math.max(1, weight * r.height));
  const shape = (points: readonly (readonly [number, number])[], color: string): void =>
    draw.polygon(points.map(([px, py]) => [x(px), y(py)] as [number, number]), color);
  return { fill, disc, line, shape };
}

function workshop(r: Box, parts: boolean[]): void {
  const { fill, disc, line, shape } = painter(r);
  fill(0, 0, 1, 1, "#3a6356");
  fill(0, 0.72, 1, 0.28, "#744e3b");
  fill(0, 0.72, 1, 0.025, "#be9072");
  disc(0.5, 0.4, 0.34, "#527969");
  const caseColor = parts[0] ? "#ae6748" : "#536953";
  shape([[0.24, 0.46], [0.31, 0.36], [0.69, 0.36], [0.76, 0.46], [0.76, 0.77], [0.24, 0.77]], caseColor);
  if (parts[0]) fill(0.28, 0.5, 0.44, 0.21, "#543928");
  if (parts[1]) {
    disc(0.37, 0.6, 0.08, "#e5aa50"); disc(0.42, 0.61, 0.056, "#f8cd80");
    disc(0.37, 0.6, 0.025, "#69503b"); disc(0.42, 0.61, 0.02, "#69503b");
  }
  if (parts[2]) {
    const spring = "#dbe5cb";
    line(0.47, 0.6, 0.49, 0.52, spring); line(0.49, 0.52, 0.51, 0.66, spring);
    line(0.51, 0.66, 0.53, 0.52, spring); line(0.53, 0.52, 0.55, 0.66, spring);
    line(0.55, 0.66, 0.57, 0.58, spring);
  }
  if (parts[3]) {
    for (let i = 0; i < 5; i++) fill(0.6 + i * 0.018, 0.51 + i * 0.021, 0.011, 0.15 - i * 0.014, "#f0d7a7");
  }
  if (parts[4]) {
    line(0.77, 0.59, 0.87, 0.56, "#e5aa50", 0.04);
    disc(0.88, 0.53, 0.065, "#f1c678"); disc(0.88, 0.53, 0.028, "#3a6356");
    disc(0.18, 0.32, 0.028, "#f6db95"); disc(0.22, 0.24, 0.018, "#f6db95");
  }
}

function lanternDock(r: Box, parts: boolean[]): void {
  const { fill, disc, line, shape } = painter(r);
  fill(0, 0, 1, 1, "#293a58");
  disc(0.22, 0.24, 0.12, "#e8c998");
  fill(0, 0.5, 1, 0.5, "#365570");
  for (let i = 0; i < 5; i++) line(0.07 + i * 0.18, 0.69 + (i % 2) * 0.15, 0.18 + i * 0.18, 0.69 + (i % 2) * 0.15, "#54758a", 0.013);
  if (parts[0]) {
    shape([[0, 0.56], [0.46, 0.56], [0.56, 0.66], [0, 0.73]], "#9a684e");
    line(0, 0.71, 0.55, 0.66, "#ca9771");
  }
  if (parts[1]) {
    fill(0.24, 0.52, 0.028, 0.24, "#774d40"); fill(0.43, 0.53, 0.027, 0.2, "#774d40");
  }
  if (parts[2]) {
    for (const x of [0.26, 0.45]) {
      line(x, 0.34, x, 0.56, "#d39b66");
      disc(x, 0.34, 0.09, "#f1ae6955"); disc(x, 0.34, 0.035, "#ffda86");
    }
  }
  if (parts[3]) {
    shape([[0.6, 0.69], [0.85, 0.69], [0.8, 0.82], [0.65, 0.82]], "#db9a68");
    shape([[0.69, 0.69], [0.72, 0.43], [0.79, 0.69]], "#eacb97");
  }
  if (parts[4]) {
    disc(0.92, 0.34, 0.13, "#eaa66455");
    fill(0.907, 0.38, 0.028, 0.23, "#bd8062");
    disc(0.92, 0.34, 0.047, "#ffdd8e");
    line(0.88, 0.64, 0.97, 0.64, "#e4ac68"); line(0.9, 0.82, 0.95, 0.82, "#ca9964");
  }
}
