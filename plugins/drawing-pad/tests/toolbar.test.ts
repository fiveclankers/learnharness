import assert from "node:assert/strict";
import { it } from "node:test";
import type { PluginButtonProps, PluginFrontendContext } from "learnharness-plugin-api";
import { mountSheet } from "../src/sheet.ts";
import { Sheets } from "../src/state.ts";
import { PEN_COLORS, PEN_SIZES } from "../src/strokes.ts";

class FakeElement {
  readonly children: FakeElement[] = [];
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Set<{ fn: (event: unknown) => void; once?: boolean }>>();
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  parent: FakeElement | undefined;
  className = "";
  tabIndex = 0;
  hidden = false;
  disabled = false;
  type = "";
  title = "";
  textContent = "";
  alt = "";
  draggable = false;
  width = 0;
  height = 0;
  clientWidth = 800;
  clientHeight = 600;
  private capturedPointers = new Set<number>();
  readonly paintCalls: { strokeStyle: string; lineWidth: number }[] = [];
  readonly ownerDocument = { documentElement: {} };
  closest(): FakeElement | null { return null; }

  constructor(readonly tagName: string) {}
  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }
  remove(): void {
    if (!this.parent) return;
    const index = this.parent.children.indexOf(this);
    if (index >= 0) this.parent.children.splice(index, 1);
    this.parent = undefined;
  }
  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  removeAttribute(name: string): void { this.attributes.delete(name); }
  toggleAttribute(name: string, force?: boolean): boolean {
    const next = force ?? !this.attributes.has(name);
    if (next) this.attributes.set(name, ""); else this.attributes.delete(name);
    return next;
  }
  addEventListener(type: string, fn: (event: unknown) => void, options?: { signal?: AbortSignal; once?: boolean }): void {
    if (options?.signal?.aborted) return;
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    const entry = { fn, once: options?.once };
    set.add(entry);
    options?.signal?.addEventListener("abort", () => { set!.delete(entry); }, { once: true });
  }
  removeEventListener(type: string, fn: (event: unknown) => void): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const entry of set) if (entry.fn === fn) set.delete(entry);
  }
  dispatchEvent(event: { type: string } & Record<string, unknown>): void {
    const set = this.listeners.get(event.type);
    if (!set) return;
    for (const entry of [...set]) {
      if (entry.once) set.delete(entry);
      entry.fn(event);
    }
  }
  click(): void {
    if (this.disabled) return;
    this.dispatchEvent({ type: "click" });
  }
  focus(): void {}
  getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight }; }
  setPointerCapture(id: number): void { this.capturedPointers.add(id); }
  hasPointerCapture(id: number): boolean { return this.capturedPointers.has(id); }
  releasePointerCapture(id: number): void { this.capturedPointers.delete(id); }
  getContext() {
    const self = this;
    return {
      canvas: self,
      globalCompositeOperation: "",
      strokeStyle: "",
      fillStyle: "",
      lineCap: "",
      lineJoin: "",
      lineWidth: 0,
      isContextLost: () => false,
      resetTransform() {},
      clearRect() {},
      setTransform() {},
      beginPath() {},
      arc() { self.paintCalls.push({ strokeStyle: String(this.strokeStyle), lineWidth: this.lineWidth }); },
      fill() {},
      moveTo() {},
      lineTo() {},
      stroke() { self.paintCalls.push({ strokeStyle: String(this.strokeStyle), lineWidth: this.lineWidth }); },
    };
  }
  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (el: FakeElement) => {
      if (predicate(el)) out.push(el);
      for (const child of el.children) visit(child);
    };
    visit(this);
    return out;
  }
}

function withDom<T>(fn: () => T): T {
  const originals = ["document", "window", "ResizeObserver", "MutationObserver", "requestAnimationFrame", "cancelAnimationFrame"].map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: { createElement: (tag: string) => new FakeElement(tag) } },
    window: { configurable: true, value: { devicePixelRatio: 1 } },
    ResizeObserver: { configurable: true, value: class { observe() {} disconnect() {} } },
    MutationObserver: { configurable: true, value: class { observe() {} disconnect() {} } },
    requestAnimationFrame: { configurable: true, value: () => 1 },
    cancelAnimationFrame: { configurable: true, value: () => {} },
  });
  try {
    return fn();
  } finally {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

it("renders color swatches and stroke sizes, toggles aria-pressed, switches tool to pen, and captures stroke attributes", () => withDom(() => {
  const container = new FakeElement("div");
  const sheets = new Sheets(() => {}, () => {});
  const state = sheets.session("s", "teaching");
  sheets.create(state, { background: "", backgroundColor: "#141414", width: 0, height: 0, pixelRatio: 1, palette: "dark" });

  const mountedButtons = new Map<string, PluginButtonProps>();
  const ctx = {
    ui: {
      mountButton(target: unknown, props: PluginButtonProps) {
        const el = target as FakeElement;
        const btn = new FakeElement("button");
        btn.setAttribute("aria-label", props.label);
        el.append(btn);
        let current = props;
        mountedButtons.set(props.label, current);
        return {
          update(next: Partial<PluginButtonProps>) { current = { ...current, ...next }; mountedButtons.set(props.label, current); },
          dispose() { btn.remove(); },
        };
      },
    },
  } as unknown as PluginFrontendContext;

  const controller = new AbortController();
  const mounted = mountSheet(container as unknown as HTMLElement, ctx, sheets, state, { type: "text" } as never, controller.signal);
  try {
    const swatches = container.findAll(el => el.className === "drawing-pad-swatch");
    const sizes = container.findAll(el => el.className === "drawing-pad-size");
    assert.equal(swatches.length, PEN_COLORS.length);
    assert.equal(sizes.length, PEN_SIZES.length);
    assert.deepEqual(swatches.map(s => s.getAttribute("aria-label")), PEN_COLORS.map(p => p.label));
    assert.deepEqual(sizes.map(s => s.getAttribute("aria-label")), PEN_SIZES.map(p => p.label));

    // Initial state: Default ink and Medium stroke pressed; Default swatch dot uses draft.color (#ffffff).
    assert.deepEqual(swatches.map(s => s.getAttribute("aria-pressed")), ["true", "false", "false", "false", "false", "false"]);
    assert.deepEqual(sizes.map(s => s.getAttribute("aria-pressed")), ["false", "true", "false", "false"]);
    assert.equal(swatches[0]!.children[0]!.style.backgroundColor, "#ffffff");
    for (const sizeBtn of sizes) assert.equal(sizeBtn.children[0]!.style.backgroundColor, "#ffffff");

    // Theme/default-ink change updates Default swatch dot & size dots when Default ink is active.
    sheets.setColor("#111111");
    assert.equal(swatches[0]!.children[0]!.style.backgroundColor, "#111111");
    assert.equal(sizes[1]!.children[0]!.style.backgroundColor, "#111111");

    // Pen-tablet pointerdown on Red while on Hand switches immediately to Pen and updates size dot colors.
    sheets.setTool(state, "hand");
    assert.equal(state.tool, "hand");
    let prevented = false;
    swatches[1]!.dispatchEvent({ type: "pointerdown", button: 0, pointerType: "pen", preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(state.tool, "pen");
    assert.equal(sheets.penColor, "#ef4444");
    assert.deepEqual(swatches.map(s => s.getAttribute("aria-pressed")), ["false", "true", "false", "false", "false", "false"]);
    for (const sizeBtn of sizes) assert.equal(sizeBtn.children[0]!.style.backgroundColor, "#ef4444");

    // Selecting Heavy via pointerdown while on Eraser switches back to Pen and updates aria-pressed.
    sheets.setTool(state, "eraser");
    sizes[3]!.dispatchEvent({ type: "pointerdown", button: 0, pointerType: "pen", preventDefault() {} });
    assert.equal(state.tool, "pen");
    assert.equal(sheets.penSize, 2.6);
    assert.deepEqual(sizes.map(s => s.getAttribute("aria-pressed")), ["false", "false", "false", "true"]);

    // Drawing a stroke captures color and size and paints live segments with them.
    const canvas = container.findAll(el => el.className === "drawing-pad-ink")[0]!;
    canvas.paintCalls.length = 0;
    const baseEvent = { pointerId: 1, pointerType: "pen", button: 0, buttons: 1, pressure: 0.5, preventDefault() {} };
    canvas.dispatchEvent({ ...baseEvent, type: "pointerdown", clientX: 100, clientY: 100 });
    canvas.dispatchEvent({ ...baseEvent, type: "pointermove", clientX: 140, clientY: 120 });
    canvas.dispatchEvent({ ...baseEvent, type: "pointerup", clientX: 140, clientY: 120 });

    assert.equal(state.draft!.strokes.length, 1);
    assert.equal(state.draft!.strokes[0]!.color, "#ef4444");
    assert.equal(state.draft!.strokes[0]!.size, 2.6);
    assert.deepEqual(canvas.paintCalls, [
      { strokeStyle: "#ef4444", lineWidth: 3 * 2.6 },
      { strokeStyle: "#ef4444", lineWidth: 3 * 2.6 },
    ]);

    // Switching back to Default ink & Medium omits explicit color/size on new strokes.
    swatches[0]!.click();
    sizes[1]!.click();
    canvas.dispatchEvent({ ...baseEvent, type: "pointerdown", clientX: 10, clientY: 10 });
    canvas.dispatchEvent({ ...baseEvent, type: "pointerup", clientX: 20, clientY: 20 });
    assert.equal(state.draft!.strokes.length, 2);
    assert.equal("color" in state.draft!.strokes[1]!, false);
    assert.equal("size" in state.draft!.strokes[1]!, false);
  } finally {
    mounted.dispose();
  }
}));

it("disables color swatches and stroke size buttons while preparing", () => withDom(() => {
  const container = new FakeElement("div");
  const sheets = new Sheets(() => {}, () => {});
  const state = sheets.session("pending", "teaching");
  const ctx = {
    ui: {
      mountButton(target: unknown, props: PluginButtonProps) {
        const btn = new FakeElement("button");
        (target as FakeElement).append(btn);
        return { update() {}, dispose() { btn.remove(); } };
      },
    },
  } as unknown as PluginFrontendContext;

  const controller = new AbortController();
  const mounted = mountSheet(container as unknown as HTMLElement, ctx, sheets, state, { type: "unavailable" } as never, controller.signal);
  try {
    const swatches = container.findAll(el => el.className === "drawing-pad-swatch");
    const sizes = container.findAll(el => el.className === "drawing-pad-size");
    for (const el of [...swatches, ...sizes]) assert.equal(el.disabled, true);
    swatches[1]!.click();
    assert.equal(sheets.penColor, undefined);
  } finally {
    controller.abort();
    mounted.dispose();
  }
}));
