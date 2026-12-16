import fs from "fs";
import path from "path";
import sharp from "sharp";
import type { ComparisonTable, ScriptScene } from "./types";

// Draws the pictures for each scene of a review video (server only):
//  - a background (photo, blurred photo or brand gradient), drawn at twice the
//    video size so FFmpeg's slow zoom stays smooth;
//  - a transparent overlay with the scene's text, at the video size.

export type VideoFormat = "landscape" | "portrait";

export const FORMATS: Record<VideoFormat, { width: number; height: number; label: string }> = {
  landscape: { width: 1920, height: 1080, label: "16:9" },
  portrait: { width: 1080, height: 1920, label: "9:16" },
};

/** Backgrounds are this many times the video size. */
export const BG_SCALE = 2;

// Colours from the Race Auto India logo.
const COLOURS = {
  ink: "#0F141A",
  accent: "#FFC60B", // yellow
  pro: "#5DC2A8", // teal
  con: "#F2545B", // red
  blue: "#3F8CCB",
  white: "#FFFFFF",
  muted: "#D5DCE3",
};

/** This folder (lib/reviewVideo), which holds fonts/ and brand/. */
function findAssetDir(): string {
  const candidates = [
    typeof __dirname === "string" ? __dirname : "",
    path.join(process.cwd(), "lib", "reviewVideo"),
  ].filter(Boolean);
  return (
    candidates.find((dir) => fs.existsSync(path.join(dir, "fonts", "Inter-Bold.ttf"))) ||
    candidates[candidates.length - 1]
  );
}
const ASSET_DIR = findAssetDir();
const FONT_DIR = path.join(ASSET_DIR, "fonts");
/** Logo for the watermark and the closing card: a transparent PNG that reads on dark backgrounds. */
const LOGO_PATH = path.join(ASSET_DIR, "brand", "logo.png");

const logoCache = new Map<string, Buffer | null>();

/** The logo scaled to the given height (null if the file is missing). */
async function logoAt(height: number, opacity = 1): Promise<{ data: Buffer; width: number; height: number } | null> {
  const cacheKey = `${height}:${opacity}`;
  if (!logoCache.has(cacheKey)) {
    try {
      const data = await sharp(LOGO_PATH)
        .ensureAlpha()
        .resize({ height })
        .linear([1, 1, 1, opacity], [0, 0, 0, 0])
        .png()
        .toBuffer();
      logoCache.set(cacheKey, data);
    } catch {
      logoCache.set(cacheKey, null);
    }
  }
  const data = logoCache.get(cacheKey);
  if (!data) return null;
  const meta = await sharp(data).metadata();
  return { data, width: meta.width || height, height: meta.height || height };
}

// ---------------------------------------------------------------------------
// Photos

export type Photo = { data: Buffer; width: number; height: number };

/** Normalises an article photo (orientation, size, format). Null if unreadable. */
export async function preparePhoto(raw: Buffer): Promise<Photo | null> {
  try {
    const { data, info } = await sharp(raw, { failOn: "none" })
      .rotate()
      .resize(4000, 4000, { fit: "inside", withoutEnlargement: true })
      .flatten({ background: COLOURS.ink })
      .jpeg({ quality: 92 })
      .toBuffer({ resolveWithObject: true });
    if (info.width < 50 || info.height < 50) return null;
    return { data, width: info.width, height: info.height };
  } catch {
    return null;
  }
}

export type Rect = { x: number; y: number; w: number; h: number };

async function gradientBackground(w: number, h: number): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
  <defs>
    <linearGradient id="base" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#0B1118"/>
      <stop offset="1" stop-color="#16283C"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.85" cy="0.15" r="0.75">
      <stop offset="0" stop-color="${COLOURS.blue}" stop-opacity="0.30"/>
      <stop offset="1" stop-color="${COLOURS.blue}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="100%" height="100%" fill="url(#base)"/>
  <rect width="100%" height="100%" fill="url(#glow)"/>
</svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 92 }).toBuffer();
}

/** The photo, heavily blurred and darkened, filling the frame. */
async function blurredBackground(photo: Photo, w: number, h: number, brightness: number): Promise<Buffer> {
  // Blurring a small copy and scaling it up is much faster than blurring at full size.
  const small = await sharp(photo.data)
    .resize(Math.round(w / 8), Math.round(h / 8), { fit: "cover" })
    .blur(6)
    .modulate({ brightness })
    .toBuffer();
  return sharp(small).resize(w, h).blur(3).jpeg({ quality: 90 }).toBuffer();
}

/**
 * Photo background. If the photo's shape is close to the frame's, it is
 * cropped to fill the frame; otherwise it sits whole on a blurred copy of itself
 * (e.g. a landscape photo in the 9:16 video).
 */
async function photoBackground(
  photo: Photo,
  W: number,
  H: number
): Promise<{ data: Buffer; rect: Rect; mode: "cover" | "fill" }> {
  const w = W * BG_SCALE;
  const h = H * BG_SCALE;
  const shapeRatio = photo.width / photo.height / (W / H);
  if (shapeRatio >= 0.7 && shapeRatio <= 1 / 0.7) {
    const data = await sharp(photo.data).resize(w, h, { fit: "cover" }).jpeg({ quality: 92 }).toBuffer();
    return { data, rect: { x: 0, y: 0, w: W, h: H }, mode: "cover" };
  }

  const base = await blurredBackground(photo, w, h, 0.5);
  const fitted = await sharp(photo.data)
    .resize(w, h, { fit: "inside" })
    .toBuffer({ resolveWithObject: true });
  const fw = fitted.info.width;
  const fh = fitted.info.height;
  const left = Math.round((w - fw) / 2);
  const centreY = W > H ? h / 2 : h * 0.38;
  const top = Math.max(0, Math.min(h - fh, Math.round(centreY - fh / 2)));
  const data = await sharp(base)
    .composite([{ input: fitted.data, left, top }])
    .jpeg({ quality: 92 })
    .toBuffer();
  return {
    data,
    rect: { x: left / BG_SCALE, y: top / BG_SCALE, w: fw / BG_SCALE, h: fh / BG_SCALE },
    mode: "fill",
  };
}

// ---------------------------------------------------------------------------
// Text

type TextImage = { data: Buffer; width: number; height: number };

type TextStyle = {
  size: number;
  width: number;
  bold?: boolean;
  colour?: string;
  align?: "left" | "centre";
  letterSpacing?: number;
};

function escapeMarkup(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Renders wrapped text to a transparent PNG trimmed to the ink. An invisible
 * "|" is added at the end so every line ends at the same depth, which keeps
 * the spacing between stacked items even.
 */
async function renderText(text: string, style: TextStyle): Promise<TextImage | null> {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return null;
  const spacing = style.letterSpacing
    ? ` letter_spacing="${Math.round(style.letterSpacing * 1024)}"`
    : "";
  const markup = `<span foreground="${style.colour || COLOURS.white}"${spacing}>${escapeMarkup(clean)}<span fgalpha="1">|</span></span>`;
  const { data, info } = await sharp({
    text: {
      text: markup,
      font: `Inter ${style.bold ? "Bold " : ""}${style.size}`,
      fontfile: path.join(FONT_DIR, style.bold ? "Inter-Bold.ttf" : "Inter-Regular.ttf"),
      width: Math.round(style.width),
      dpi: 72, // so font size is in pixels
      rgba: true,
      wrap: "word-char",
      align: style.align === "centre" ? "centre" : "left",
    },
  })
    .png()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/** Calls build() with a smaller size until the result fits maxHeight. */
async function fit<T extends { height: number } | null>(
  build: (size: number) => Promise<T>,
  size: number,
  minSize: number,
  maxHeight: number
): Promise<T> {
  for (;;) {
    const result = await build(size);
    if (!result || result.height <= maxHeight || size <= minSize) return result;
    size = Math.max(minSize, Math.floor(size * 0.9));
  }
}

// ---------------------------------------------------------------------------
// Layout blocks: text images and shapes positioned relative to a block's top-left.

type Shape = { x: number; y: number; w: number; h: number; fill: string; radius?: number; opacity?: number };
type Placed = { image: TextImage; x: number; y: number };
type Block = { texts: Placed[]; shapes: Shape[]; width: number; height: number };

const emptyBlock = (): Block => ({ texts: [], shapes: [], width: 0, height: 0 });

function textBlock(image: TextImage | null, x = 0): Block {
  if (!image) return emptyBlock();
  return { texts: [{ image, x, y: 0 }], shapes: [], width: x + image.width, height: image.height };
}

function moved(block: Block, dx: number, dy: number): Block {
  return {
    texts: block.texts.map((t) => ({ ...t, x: t.x + dx, y: t.y + dy })),
    shapes: block.shapes.map((s) => ({ ...s, x: s.x + dx, y: s.y + dy })),
    width: block.width,
    height: block.height,
  };
}

/** Stacks blocks top to bottom, skipping empty ones. */
function stack(blocks: Block[], gap: number): Block {
  const out = emptyBlock();
  for (const block of blocks) {
    if (block.height <= 0) continue;
    const y = out.height > 0 ? out.height + gap : 0;
    const m = moved(block, 0, y);
    out.texts.push(...m.texts);
    out.shapes.push(...m.shapes);
    out.height = y + block.height;
    out.width = Math.max(out.width, block.width);
  }
  return out;
}

/** Places blocks side by side in columns of equal width. */
function columns(blocks: Block[], columnWidth: number, gap: number): Block {
  const out = emptyBlock();
  blocks.forEach((block, i) => {
    const m = moved(block, i * (columnWidth + gap), 0);
    out.texts.push(...m.texts);
    out.shapes.push(...m.shapes);
    out.height = Math.max(out.height, block.height);
  });
  out.width = blocks.length * columnWidth + Math.max(0, blocks.length - 1) * gap;
  return out;
}

async function bulletList(items: string[], size: number, width: number, colour: string): Promise<Block> {
  const indent = Math.round(size * 0.9);
  const marker = Math.max(8, Math.round(size * 0.26));
  const rows: Block[] = [];
  for (const item of items) {
    const image = await renderText(item, { size, width: width - indent });
    if (!image) continue;
    // Centre the marker on the first line's capitals.
    const markerY = Math.round(size * 0.4 - marker / 2);
    rows.push({
      texts: [{ image, x: indent, y: 0 }],
      shapes: [{ x: 0, y: markerY, w: marker, h: marker, fill: colour, radius: 2 }],
      width,
      height: image.height,
    });
  }
  return stack(rows, Math.round(size * 0.55));
}

// ---------------------------------------------------------------------------
// Overlay canvas

class Overlay {
  private shapes: Shape[] = [];
  private texts: Placed[] = [];
  private fades: { fromY: number; opacity: number }[] = [];

  constructor(
    private readonly W: number,
    private readonly H: number
  ) {}

  add(block: Block, x: number, y: number) {
    const m = moved(block, Math.round(x), Math.round(y));
    this.texts.push(...m.texts);
    this.shapes.push(...m.shapes);
  }

  /** Darkens the frame from fromY down to the bottom edge, for text legibility. */
  fadeToBottom(fromY: number, opacity: number) {
    this.fades.push({ fromY: Math.max(0, Math.round(fromY)), opacity });
  }

  async render(): Promise<Buffer> {
    const defs = this.fades
      .map(
        (f, i) =>
          `<linearGradient id="fade${i}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stop-color="#000" stop-opacity="0"/>
            <stop offset="0.45" stop-color="#000" stop-opacity="${(f.opacity * 0.6).toFixed(2)}"/>
            <stop offset="1" stop-color="#000" stop-opacity="${f.opacity.toFixed(2)}"/>
          </linearGradient>`
      )
      .join("");
    const fadeRects = this.fades
      .map((f, i) => `<rect x="0" y="${f.fromY}" width="${this.W}" height="${this.H - f.fromY}" fill="url(#fade${i})"/>`)
      .join("");
    const shapeRects = this.shapes
      .map(
        (s) =>
          `<rect x="${Math.round(s.x)}" y="${Math.round(s.y)}" width="${Math.round(s.w)}" height="${Math.round(s.h)}" rx="${s.radius || 0}" fill="${s.fill}"${s.opacity != null ? ` fill-opacity="${s.opacity}"` : ""}/>`
      )
      .join("");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${this.W}" height="${this.H}"><defs>${defs}</defs>${fadeRects}${shapeRects}</svg>`;

    const layers: sharp.OverlayOptions[] = [{ input: Buffer.from(svg), left: 0, top: 0 }];
    for (const t of this.texts) {
      if (t.image.width > this.W || t.image.height > this.H) continue;
      layers.push({
        input: t.image.data,
        left: Math.max(0, Math.min(this.W - t.image.width, Math.round(t.x))),
        top: Math.max(0, Math.min(this.H - t.image.height, Math.round(t.y))),
      });
    }
    return sharp({
      create: { width: this.W, height: this.H, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .composite(layers)
      .png()
      .toBuffer();
  }
}

// ---------------------------------------------------------------------------
// Scene layouts

type Layout = {
  W: number;
  H: number;
  portrait: boolean;
  marginX: number;
  /** Width for body text. */
  textWidth: number;
  /** Text stays between these lines (the 9:16 values leave room for app buttons). */
  top: number;
  bottom: number;
};

/** With burned-in subtitles, scene text stops higher to leave the subtitle strip clear. */
function layoutFor(format: VideoFormat, subtitles: boolean): Layout {
  return format === "portrait"
    ? { W: 1080, H: 1920, portrait: true, marginX: 80, textWidth: 880, top: 300, bottom: subtitles ? 1300 : 1520 }
    : { W: 1920, H: 1080, portrait: false, marginX: 120, textWidth: 1500, top: 110, bottom: subtitles ? 870 : 980 };
}

/** Small logo: top-right in 16:9, top-centre in 9:16 (clear of the Shorts/Reels buttons). */
async function drawWatermark(o: Overlay, L: Layout) {
  const logo = await logoAt(L.portrait ? 100 : 84);
  if (!logo) return;
  const x = L.portrait ? Math.round((L.W - logo.width) / 2) : L.W - 48 - logo.width;
  const y = L.portrait ? 150 : 44;
  // A soft dark disc behind the round logo keeps it readable on bright photos.
  const d = Math.round(logo.height * 1.04);
  o.add(
    {
      texts: [{ image: logo, x: Math.round((d - logo.width) / 2), y: Math.round((d - logo.height) / 2) }],
      shapes: [{ x: 0, y: 0, w: d, h: d, fill: "#000000", radius: d / 2, opacity: 0.35 }],
      width: d,
      height: d,
    },
    x - Math.round((d - logo.width) / 2),
    y - Math.round((d - logo.height) / 2)
  );
}

const CARD_HEADINGS: Partial<Record<ScriptScene["type"], string>> = {
  specs: "Key specifications",
  price: "Price",
  comparison: "How it compares",
  pros_cons: "Pros and cons",
  verdict: "Verdict",
  outro: "Read the full review",
};

/**
 * Positions a text block over a photo scene: under the photo when it sits on
 * a blurred background in the 9:16 video, otherwise along the bottom edge.
 */
function placeOverPhoto(o: Overlay, L: Layout, block: Block, rect: Rect | null, mode: string, fade: number) {
  if (L.portrait && mode === "fill" && rect) {
    const photoBottom = rect.y + rect.h;
    o.fadeToBottom(photoBottom, 0.5);
    o.add(block, L.marginX, Math.min(photoBottom + 70, L.bottom - block.height));
  } else {
    o.fadeToBottom(L.bottom - block.height - (L.portrait ? 360 : 260), fade);
    o.add(block, L.marginX, L.bottom - block.height);
  }
}

async function drawIntro(o: Overlay, L: Layout, scene: ScriptScene, videoTitle: string, rect: Rect | null, mode: string) {
  const title = await fit(
    (size) => renderText(scene.heading || videoTitle, { size, width: L.portrait ? L.textWidth : 1480, bold: true }),
    L.portrait ? 84 : 92,
    52,
    L.portrait ? 360 : 300
  );
  const tagText = await renderText("REVIEW", { size: 30, width: 400, bold: true, colour: COLOURS.ink, letterSpacing: 3 });
  const tag: Block = tagText
    ? {
        texts: [{ image: tagText, x: 18, y: 12 }],
        shapes: [{ x: 0, y: 0, w: tagText.width + 36, h: tagText.height + 24, fill: COLOURS.accent, radius: 6 }],
        width: tagText.width + 36,
        height: tagText.height + 24,
      }
    : emptyBlock();
  placeOverPhoto(o, L, stack([tag, textBlock(title)], 30), rect, mode, 0.85);
}

async function drawCaption(o: Overlay, L: Layout, scene: ScriptScene, rect: Rect | null, mode: string) {
  const width = (L.portrait ? L.textWidth : 1300) - 32;
  const heading = await fit(
    (size) => renderText(scene.heading, { size, width, bold: true }),
    L.portrait ? 62 : 64,
    40,
    L.portrait ? 200 : 140
  );
  const points: Block[] = [];
  for (const point of scene.points.slice(0, 3)) {
    points.push(textBlock(await renderText(point, { size: 38, width, colour: COLOURS.muted }), 32));
  }
  if (!heading && points.length === 0) return;
  const head: Block = heading
    ? {
        texts: [{ image: heading, x: 32, y: 0 }],
        shapes: [{ x: 0, y: 0, w: 8, h: heading.height, fill: COLOURS.accent }],
        width: 32 + heading.width,
        height: heading.height,
      }
    : emptyBlock();
  placeOverPhoto(o, L, stack([head, stack(points, 12)], 22), rect, mode, 0.8);
}

async function cardHeader(L: Layout, text: string): Promise<Block> {
  const heading = await fit(
    (size) => renderText(text, { size, width: L.textWidth, bold: true }),
    L.portrait ? 70 : 76,
    44,
    L.portrait ? 240 : 190
  );
  const rule: Block = {
    texts: [],
    shapes: [{ x: 0, y: 0, w: 120, h: 8, fill: COLOURS.accent, radius: 4 }],
    width: 120,
    height: 8,
  };
  return stack([textBlock(heading), rule], 26);
}

/** Header plus body, centred vertically (slightly high) between the layout's top and bottom. */
function placeCard(o: Overlay, L: Layout, header: Block, body: Block, gap: number) {
  const block = stack([header, body], gap);
  const room = L.bottom - L.top;
  const y = L.top + Math.max(0, Math.round((room - block.height) * 0.4));
  o.add(block, L.marginX, y);
}

async function drawListCard(o: Overlay, L: Layout, scene: ScriptScene) {
  const header = await cardHeader(L, scene.heading || CARD_HEADINGS[scene.type] || "");
  const gap = L.portrait ? 70 : 60;
  const maxHeight = L.bottom - L.top - header.height - gap;
  const startSize =
    scene.type === "price" ? (L.portrait ? 56 : 60) : scene.type === "verdict" ? (L.portrait ? 54 : 58) : (L.portrait ? 50 : 54);
  const items = scene.points;

  let body: Block;
  if (!L.portrait && items.length > 6) {
    const columnWidth = Math.floor((L.W - 2 * L.marginX - 100) / 2);
    const half = Math.ceil(items.length / 2);
    body = await fit(
      async (size) =>
        columns(
          [
            await bulletList(items.slice(0, half), size, columnWidth, COLOURS.accent),
            await bulletList(items.slice(half), size, columnWidth, COLOURS.accent),
          ],
          columnWidth,
          100
        ),
      startSize,
      26,
      maxHeight
    );
  } else {
    body = await fit((size) => bulletList(items, size, L.textWidth, COLOURS.accent), startSize, 26, maxHeight);
  }
  placeCard(o, L, header, body, gap);
}

async function drawProsCons(o: Overlay, L: Layout, scene: ScriptScene) {
  const header = await cardHeader(L, scene.heading || CARD_HEADINGS.pros_cons!);
  const gap = L.portrait ? 70 : 60;
  const maxHeight = L.bottom - L.top - header.height - gap;
  const columnWidth = L.portrait ? L.textWidth : Math.floor((L.W - 2 * L.marginX - 100) / 2);

  const column = async (title: string, items: string[], colour: string, size: number) => {
    if (!items.some((item) => item.trim())) return emptyBlock();
    const label = await renderText(title, {
      size: Math.round(size * 0.7),
      width: columnWidth,
      bold: true,
      colour,
      letterSpacing: 3,
    });
    return stack([textBlock(label), await bulletList(items, size, columnWidth, colour)], Math.round(size * 0.6));
  };

  const body = await fit(
    async (size) => {
      const pros = await column("PROS", scene.points, COLOURS.pro, size);
      const cons = await column("CONS", scene.cons, COLOURS.con, size);
      return L.portrait ? stack([pros, cons], Math.round(size * 1.3)) : columns([pros, cons], columnWidth, 100);
    },
    L.portrait ? 50 : 52,
    28,
    maxHeight
  );
  placeCard(o, L, header, body, gap);
}

/** Comparison card: a table in 16:9; one block per model in 9:16, where a table would be too narrow. */
async function drawComparison(o: Overlay, L: Layout, scene: ScriptScene) {
  const table = scene.table;
  if (!table) return drawListCard(o, L, scene);
  const header = await cardHeader(L, scene.heading || CARD_HEADINGS.comparison!);
  const gap = L.portrait ? 60 : 50;
  const maxHeight = L.bottom - L.top - header.height - gap;
  const body = await fit(
    (size) => (L.portrait ? comparisonStack(table, size, L.textWidth) : comparisonTable(table, size, L.W - 2 * L.marginX)),
    L.portrait ? 46 : 44,
    22,
    maxHeight
  );
  placeCard(o, L, header, body, gap);
}

async function comparisonTable(table: ComparisonTable, size: number, width: number): Promise<Block> {
  const n = table.columns.length;
  const firstW = Math.round(width * (n > 3 ? 0.3 : 0.36));
  const otherW = Math.floor((width - firstW) / (n - 1));
  const colX = (i: number) => (i === 0 ? 0 : firstW + (i - 1) * otherW);
  const colW = (i: number) => (i === 0 ? firstW : otherW);
  const padX = Math.round(size * 0.5);
  const padY = Math.round(size * 0.42);

  const row = async (
    cells: string[],
    style: (column: number) => Omit<TextStyle, "width">,
    shapes: (height: number) => Shape[]
  ): Promise<Block> => {
    const texts: Placed[] = [];
    let tallest = 0;
    for (let i = 0; i < n; i++) {
      const image = await renderText(cells[i] || "—", { ...style(i), width: colW(i) - 2 * padX });
      if (!image) continue;
      texts.push({ image, x: colX(i) + padX, y: padY });
      tallest = Math.max(tallest, image.height);
    }
    const height = tallest + 2 * padY;
    return { texts, shapes: shapes(height), width, height };
  };

  const head = await row(
    table.columns.map((c) => c.toUpperCase()),
    () => ({ size: Math.round(size * 0.6), bold: true, colour: COLOURS.muted, letterSpacing: 2 }),
    (h) => [{ x: 0, y: h - 3, w: width, h: 3, fill: COLOURS.accent, opacity: 0.8 }]
  );
  const rows: Block[] = [];
  for (let r = 0; r < table.rows.length; r++) {
    const cells = table.rows[r];
    const ours = r === 0;
    rows.push(
      await row(
        cells,
        (i) => ({ size, bold: i === 0 || ours, colour: i === 0 && ours ? COLOURS.accent : COLOURS.white }),
        (h) =>
          ours
            ? [
                { x: 0, y: 0, w: width, h, fill: COLOURS.accent, opacity: 0.14, radius: 10 },
                { x: 0, y: 0, w: 8, h, fill: COLOURS.accent, radius: 4 },
              ]
            : [{ x: 0, y: h - 2, w: width, h: 2, fill: COLOURS.white, opacity: 0.15 }]
      )
    );
  }
  return stack([head, ...rows], Math.round(size * 0.2));
}

async function comparisonStack(table: ComparisonTable, size: number, width: number): Promise<Block> {
  const blocks: Block[] = [];
  for (let r = 0; r < table.rows.length; r++) {
    const cells = table.rows[r];
    const ours = r === 0;
    const name = await renderText(cells[0], { size, width: width - 32, bold: true, colour: ours ? COLOURS.accent : COLOURS.white });
    const figures = table.columns
      .slice(1)
      .map((label, i) => `${label}: ${cells[i + 1] || "—"}`)
      .join("   ·   ");
    const detail = await renderText(figures, { size: Math.round(size * 0.78), width: width - 32, colour: COLOURS.muted });
    const block = stack([textBlock(name, 32), textBlock(detail, 32)], Math.round(size * 0.3));
    block.shapes.push({ x: 0, y: 0, w: 8, h: block.height, fill: ours ? COLOURS.accent : COLOURS.muted, radius: 4, opacity: ours ? 1 : 0.5 });
    blocks.push(block);
  }
  return stack(blocks, Math.round(size * 0.9));
}

async function drawOutro(o: Overlay, L: Layout, scene: ScriptScene) {
  const heading = await fit(
    (size) =>
      renderText(scene.heading || CARD_HEADINGS.outro!, {
        size,
        width: L.portrait ? 900 : 1400,
        bold: true,
        align: "centre",
      }),
    L.portrait ? 70 : 76,
    44,
    L.portrait ? 320 : 240
  );
  const site = await renderText("raceautoindia.com", {
    size: L.portrait ? 72 : 88,
    width: L.W - 100,
    bold: true,
    colour: COLOURS.accent,
    align: "centre",
  });

  const ruleW = 120;
  const parts: { height: number; draw: (y: number) => void }[] = [];
  const logo = await logoAt(L.portrait ? 220 : 200);
  if (logo) {
    parts.push({ height: logo.height, draw: (y) => o.add(textBlock(logo), (L.W - logo.width) / 2, y) });
  }
  if (heading) {
    parts.push({ height: heading.height, draw: (y) => o.add(textBlock(heading), (L.W - heading.width) / 2, y) });
  }
  parts.push({
    height: 8,
    draw: (y) =>
      o.add({ texts: [], shapes: [{ x: 0, y: 0, w: ruleW, h: 8, fill: COLOURS.accent, radius: 4 }], width: ruleW, height: 8 }, (L.W - ruleW) / 2, y),
  });
  if (site) {
    parts.push({ height: site.height, draw: (y) => o.add(textBlock(site), (L.W - site.width) / 2, y) });
  }
  const gap = 44;
  const total = parts.reduce((sum, p) => sum + p.height, 0) + gap * (parts.length - 1);
  let y = Math.round(L.H * (L.portrait ? 0.42 : 0.5) - total / 2);
  for (const part of parts) {
    part.draw(y);
    y += part.height + gap;
  }
}

// ---------------------------------------------------------------------------

export type SceneArt = {
  /** JPEG at BG_SCALE times the video size. */
  background: Buffer;
  /** Transparent PNG at the video size. */
  overlay: Buffer;
  /**
   * Where the photo sits, at the video size, on intro and photo scenes that have
   * one: "cover" fills the frame, "fill" is the whole photo on a blurred copy.
   * A video clip scene is laid out the same way, from a still of the clip.
   */
  placement?: { mode: "cover" | "fill"; rect: Rect };
};

/** Draws one scene for one format. */
export async function drawScene(
  scene: ScriptScene,
  photo: Photo | null,
  videoTitle: string,
  format: VideoFormat,
  options: { subtitles: boolean } = { subtitles: false }
): Promise<SceneArt> {
  const L = layoutFor(format, options.subtitles);
  const bgW = L.W * BG_SCALE;
  const bgH = L.H * BG_SCALE;
  const overlay = new Overlay(L.W, L.H);
  const isPhotoScene = scene.type === "intro" || scene.type === "photo";

  let background: Buffer;
  let rect: Rect | null = null;
  let mode = "none";
  let placement: SceneArt["placement"];
  if (isPhotoScene && photo) {
    const bg = await photoBackground(photo, L.W, L.H);
    background = bg.data;
    rect = bg.rect;
    mode = bg.mode;
    placement = { mode: bg.mode, rect: bg.rect };
  } else if (photo) {
    background = await blurredBackground(photo, bgW, bgH, 0.33);
  } else {
    background = await gradientBackground(bgW, bgH);
  }

  switch (scene.type) {
    case "intro":
      await drawIntro(overlay, L, scene, videoTitle, rect, mode);
      break;
    case "photo":
      await drawCaption(overlay, L, scene, rect, mode);
      break;
    case "pros_cons":
      await drawProsCons(overlay, L, scene);
      break;
    case "comparison":
      await drawComparison(overlay, L, scene);
      break;
    case "outro":
      await drawOutro(overlay, L, scene);
      break;
    default:
      await drawListCard(overlay, L, scene);
  }

  // The closing card shows the large logo instead.
  if (scene.type !== "outro") await drawWatermark(overlay, L);

  return { background, overlay: await overlay.render(), ...(placement ? { placement } : {}) };
}

// ---------------------------------------------------------------------------
// Subtitles

export type SubtitleImage = { data: Buffer; x: number; y: number };

/**
 * One subtitle: white text on a translucent dark box, centred near the bottom
 * (16:9) or just above the app-button area (9:16).
 */
export async function drawSubtitle(text: string, format: VideoFormat): Promise<SubtitleImage | null> {
  const portrait = format === "portrait";
  const { width: W, height: H } = FORMATS[format];
  const image = await fit(
    (size) => renderText(text, { size, width: portrait ? 900 : 1560, bold: true, align: "centre" }),
    50,
    32,
    portrait ? 150 : 120
  );
  if (!image) return null;
  const padX = 26;
  const padY = 14;
  const w = image.width + padX * 2;
  const h = image.height + padY * 2;
  const box = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" rx="12" fill="#000000" fill-opacity="0.62"/></svg>`;
  const data = await sharp(Buffer.from(box))
    .composite([{ input: image.data, left: padX, top: padY }])
    .png()
    .toBuffer();
  const bottom = portrait ? 1500 : H - 54;
  return { data, x: Math.round((W - w) / 2), y: bottom - h };
}
