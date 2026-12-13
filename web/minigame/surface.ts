type Touch = { clientX?: number; clientY?: number; x?: number; y?: number };
type TouchEvent = { changedTouches?: Touch[]; touches?: Touch[] };
type WindowInfo = {
  windowWidth: number;
  windowHeight: number;
  pixelRatio: number;
  safeArea?: { top: number; bottom: number };
};

export type GameCanvas = HTMLCanvasElement & { createImage?: () => HTMLImageElement };
export type Platform = {
  createCanvas: () => GameCanvas;
  createImage?: () => HTMLImageElement;
  getWindowInfo?: () => WindowInfo;
  getSystemInfoSync: () => WindowInfo;
  getMenuButtonBoundingClientRect?: () => { bottom: number };
  onWindowResize?: (handler: () => void) => void;
  onTouchStart: (handler: (event: TouchEvent) => void) => void;
  onTouchEnd: (handler: (event: TouchEvent) => void) => void;
  onHide?: (handler: () => void) => void;
  onShow?: (handler: () => void) => void;
};

export const palette = {
  background: "#111925",
  panel: "#1b2838",
  ink: "#f7e9d4",
  muted: "#b1bac7",
  border: "#48586c",
  gold: "#eac183",
  teal: "#7bc8b5",
  red: "#f99881",
};

type Hit = { x: number; y: number; w: number; h: number; activate: () => void };

function position(touch: Touch) {
  return { x: touch.clientX ?? touch.x ?? 0, y: touch.clientY ?? touch.y ?? 0 };
}

export class Surface {
  readonly canvas: GameCanvas;
  readonly ctx: CanvasRenderingContext2D;
  width = 0;
  height = 0;
  top = 0;
  bottom = 0;
  visible = true;
  private ratio = 1;
  private hits: Hit[] = [];
  private portraits = new Map<number, HTMLImageElement>();
  private readyPortraits = new Set<number>();
  private gesture?: { x: number; y: number };

  constructor(
    private readonly sdk: Platform,
    private readonly update: () => void,
    onSwipe: (distance: number) => void,
  ) {
    this.canvas = sdk.createCanvas();
    const ctx = this.canvas.getContext("2d");
    if (!ctx) throw new Error("当前环境无法初始化 Canvas 2D");
    this.ctx = ctx;
    this.resize();
    sdk.onWindowResize?.(() => { this.resize(); update(); });
    sdk.onHide?.(() => { this.visible = false; });
    sdk.onShow?.(() => { this.visible = true; this.resize(); update(); });
    sdk.onTouchStart((event) => {
      const touch = event.touches?.[0] ?? event.changedTouches?.[0];
      this.gesture = touch ? position(touch) : undefined;
    });
    sdk.onTouchEnd((event) => {
      const touch = event.changedTouches?.[0];
      const start = this.gesture;
      this.gesture = undefined;
      if (!touch || !start || !this.visible) return;
      const { x, y } = position(touch);
      const dy = y - start.y;
      if (Math.abs(dy) > 18) { onSwipe(dy); return; }
      if (Math.abs(x - start.x) > 18) return;
      for (let i = this.hits.length - 1; i >= 0; i--) {
        const hit = this.hits[i];
        if (x >= hit.x && x <= hit.x + hit.w && y >= hit.y && y <= hit.y + hit.h) {
          hit.activate();
          return;
        }
      }
    });
  }

  private resize() {
    const info = this.sdk.getWindowInfo?.() ?? this.sdk.getSystemInfoSync();
    this.width = info.windowWidth;
    this.height = info.windowHeight;
    this.ratio = Math.max(1, Math.min(2, info.pixelRatio || 1));
    this.top = Math.max(10, info.safeArea?.top ?? 0, this.sdk.getMenuButtonBoundingClientRect?.().bottom ?? 0) + 8;
    this.bottom = Math.min(info.safeArea?.bottom || this.height, this.height) - 10;
    this.canvas.width = Math.round(this.width * this.ratio);
    this.canvas.height = Math.round(this.height * this.ratio);
  }

  begin() {
    this.hits = [];
    this.ctx.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
    this.rect(0, 0, this.width, this.height, palette.background);
  }

  clearHits() { this.hits = []; }

  rect(x: number, y: number, w: number, h: number, fill: string, stroke?: string) {
    this.ctx.fillStyle = fill;
    this.ctx.fillRect(x, y, w, h);
    if (stroke) {
      this.ctx.strokeStyle = stroke;
      this.ctx.lineWidth = 1;
      this.ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    }
  }

  text(label: string, x: number, y: number, size = 14, color: string = palette.ink, width = this.width, weight = 500) {
    const ctx = this.ctx;
    ctx.font = `${weight} ${size}px sans-serif`;
    ctx.fillStyle = color;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(this.fit(label, width), x, y);
  }

  private fit(label: string, width: number) {
    if (this.ctx.measureText(label).width <= width) return label;
    let shortened = label;
    while (shortened.length && this.ctx.measureText(shortened + "…").width > width) shortened = shortened.slice(0, -1);
    return shortened + "…";
  }

  wrapped(label: string, x: number, y: number, width: number, size = 14, color: string = palette.muted, maxLines = 4) {
    this.ctx.font = `500 ${size}px sans-serif`;
    let line = "";
    let lines = 0;
    for (const char of label) {
      if (this.ctx.measureText(line + char).width > width || char === "\n") {
        if (++lines >= maxLines) {
          this.text(line + "…", x, y, size, color, width);
          return;
        }
        this.text(line, x, y, size, color, width);
        y += size + 5;
        line = "";
      }
      if (char !== "\n") line += char;
    }
    if (line) this.text(line, x, y, size, color, width);
  }

  hit(x: number, y: number, w: number, h: number, activate?: () => void) {
    if (activate) this.hits.push({ x, y, w, h, activate });
  }

  button(label: string, x: number, y: number, w: number, h: number, activate?: () => void, primary = false) {
    const fill = primary && activate ? palette.gold : palette.panel;
    const ink = primary && activate ? "#1d202a" : activate ? palette.ink : palette.muted;
    this.rect(x, y, w, h, fill, primary && activate ? undefined : palette.border);
    this.ctx.font = "650 14px sans-serif";
    const textWidth = Math.min(this.ctx.measureText(label).width, w - 16);
    this.text(label, x + (w - textWidth) / 2, y + h / 2, 14, ink, w - 16, 650);
    this.hit(x, y, w, h, activate);
  }

  portrait(id: number, x: number, y: number, size: number, fallback: string, color: string) {
    const ctx = this.ctx;
    let image = this.portraits.get(id);
    const makeImage = () => this.sdk.createImage?.() ?? this.canvas.createImage?.();
    if (!image) {
      image = makeImage();
      if (image) {
        this.portraits.set(id, image);
        image.onload = () => { this.readyPortraits.add(id); this.update(); };
        image.src = `portraits/${id}.webp`;
      }
    }
    if (image && this.readyPortraits.has(id)) {
      ctx.drawImage(image, x, y, size, size);
    } else {
      this.rect(x, y, size, size, palette.panel, color);
      this.text(fallback.slice(0, 1), x + size * 0.26, y + size * 0.5, Math.max(13, size * 0.48), color, size);
    }
  }
}
