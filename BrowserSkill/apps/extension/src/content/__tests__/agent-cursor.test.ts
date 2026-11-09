import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_CURSOR, type AgentCursorMessage } from "@/lib/agent-cursor-bridge";
import { createAgentCursorController } from "../agent-cursor";

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function message(overrides: Partial<AgentCursorMessage> = {}): AgentCursorMessage {
  return {
    type: AGENT_CURSOR,
    sessionId: "aa11",
    sequence: 1,
    action: "move",
    x: 100,
    y: 50,
    ...overrides,
  };
}

function mount() {
  const container = document.createElement("div");
  document.body.append(container);
  const attachShadow = vi.spyOn(HTMLElement.prototype, "attachShadow");
  const controller = createAgentCursorController(container);
  const host = container.querySelector<HTMLElement>("bsk-agent-cursor")!;
  const shadow = attachShadow.mock.results[0]?.value as ShadowRoot;
  return { container, controller, host, shadow, attachShadow };
}

function frames() {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.spyOn(window, "matchMedia").mockReturnValue({
    matches: false,
    media: "(prefers-reduced-motion: reduce)",
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  });
  const callbacks = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    const id = nextId++;
    callbacks.set(id, callback);
    return id;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    callbacks.delete(id);
  });
  return {
    runNext(now: number) {
      const entry = callbacks.entries().next().value as [number, FrameRequestCallback] | undefined;
      if (!entry) throw new Error("no animation frame queued");
      callbacks.delete(entry[0]);
      entry[1](now);
    },
    get size() {
      return callbacks.size;
    },
  };
}

describe("agent cursor controller", () => {
  it("mounts an inert closed-shadow host that cannot receive pointer input", () => {
    const { controller, host, attachShadow } = mount();

    expect(host.isConnected).toBe(true);
    expect(host.hasAttribute("aria-hidden")).toBe(true);
    expect(host.hasAttribute("inert")).toBe(true);
    expect(host.style.pointerEvents).toBe("none");
    expect(attachShadow).toHaveBeenCalledWith({ mode: "closed" });
    controller.dispose();
  });

  it("moves, presses and ripples for a click without dispatching page events", () => {
    const raf = frames();
    vi.spyOn(performance, "now").mockReturnValue(0);
    const dispatch = vi.spyOn(document, "dispatchEvent");
    const { controller, shadow } = mount();

    controller.handle(message({ sequence: 1, x: 0, y: 0 }));
    controller.handle(message({ sequence: 2, action: "click" }));
    expect(dispatch).not.toHaveBeenCalled();
    expect(raf.size).toBe(1);
    raf.runNext(160);

    const pointer = shadow.querySelector<HTMLElement>(".pointer")!;
    expect(pointer.style.display).toBe("block");
    expect(pointer.style.transform).toBe("translate3d(100px,50px,0)");
    expect(pointer.classList.contains("pressed")).toBe(true);
    expect(shadow.querySelectorAll(".ripple")).toHaveLength(1);
    expect(shadow.querySelector(".label")?.textContent).toBe("");
    expect(shadow.querySelector("path")?.getAttribute("fill")).toBe("#101828");
    expect(shadow.querySelector("path")?.getAttribute("stroke")).toBe("white");
    controller.dispose();
  });

  it("keeps task text independent from cursor actions", () => {
    const raf = frames();
    vi.spyOn(performance, "now").mockReturnValue(0);
    const { controller, shadow } = mount();
    const label = shadow.querySelector<HTMLElement>(".label")!;

    controller.setTaskState("aa11", 1, "Clicking element");
    controller.handle(message({ sequence: 1, action: "move", x: 100, y: 50 }));
    expect(label.textContent).toBe("Clicking element");

    controller.handle(message({ sequence: 2, action: "fill", x: 20, y: 30 }));
    expect(label.textContent).toBe("Clicking element");

    controller.setTaskState("aa11", 2, "Waiting for checkout page");
    expect(label.textContent).toBe("Waiting for checkout page");
    controller.dispose();
  });

  it("ignores stale sequences and cancels the previous motion", () => {
    const raf = frames();
    vi.spyOn(performance, "now").mockReturnValue(0);
    const { controller, shadow } = mount();

    controller.handle(message({ sequence: 1, x: 0, y: 0 }));
    controller.handle(message({ sequence: 3, action: "click" }));
    controller.handle(message({ sequence: 2, x: 20, y: 30 }));
    expect(raf.size).toBe(1);

    controller.handle(message({ sequence: 4, x: 200, y: 80 }));
    expect(raf.size).toBe(1);
    raf.runNext(160);
    const pointer = shadow.querySelector<HTMLElement>(".pointer")!;
    expect(pointer.style.transform).toBe("translate3d(200px,80px,0)");
    expect(pointer.classList.contains("pressed")).toBe(false);
    expect(shadow.querySelectorAll(".ripple")).toHaveLength(0);
    controller.dispose();
  });

  it("renders drag along the supplied path and releases at the destination", () => {
    const raf = frames();
    vi.spyOn(performance, "now").mockReturnValue(0);
    const { controller, shadow } = mount();

    controller.handle(
      message({
        action: "drag",
        x: 10,
        y: 20,
        durationMs: 500,
        path: [
          { x: 10, y: 20 },
          { x: 110, y: 20 },
        ],
      }),
    );
    raf.runNext(500);
    const pointer = shadow.querySelector<HTMLElement>(".pointer")!;
    expect(pointer.style.transform).toBe("translate3d(110px,20px,0)");
    expect(pointer.classList.contains("pressed")).toBe(false);
    controller.dispose();
  });

  it("lands immediately when reduced motion is requested", () => {
    const raf = frames();
    vi.spyOn(window, "matchMedia").mockReturnValue({
      matches: true,
      media: "(prefers-reduced-motion: reduce)",
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    });
    const { controller, shadow } = mount();

    controller.handle(message({ action: "click", x: 30, y: 40 }));
    expect(raf.size).toBe(0);
    expect(shadow.querySelector<HTMLElement>(".pointer")!.style.transform).toBe(
      "translate3d(30px,40px,0)",
    );
    expect(shadow.querySelectorAll(".ripple")).toHaveLength(0);
    controller.dispose();
  });

  it("clears visual state and removes the host on disposal", () => {
    const { controller, host, shadow } = mount();
    controller.handle(message({ action: "click" }));
    controller.clear();

    const pointer = shadow.querySelector<HTMLElement>(".pointer")!;
    expect(pointer.style.display).toBe("none");
    expect(shadow.querySelectorAll(".ripple")).toHaveLength(0);
    expect(shadow.querySelector(".label")?.textContent).toBe("");
    controller.dispose();
    expect(host.isConnected).toBe(false);
  });
});
