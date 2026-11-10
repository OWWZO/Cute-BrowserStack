import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControlOverlay } from "../ControlOverlay";

describe("ControlOverlay fallback", () => {
  const sendMessage = vi.fn();
  beforeEach(() => {
    sendMessage.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal("chrome", { runtime: { sendMessage } });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("renders the agent, project and session as text and names the control action", () => {
    const props = { visible: true, interrupting: false, automationBypass: false, onInterrupt() {} };
    const { getByText, getByRole, rerender, container } = render(
      <ControlOverlay
        {...props}
        sessionId="aaaa"
        controller={{ name: "Codex", project: "<b>Search</b>", color: "#2563eb" }}
        state={{ mode: "ready", editing: false, revision: 1 }}
      />,
    );
    expect(getByText("Codex")).toBeTruthy();
    expect(getByText("<b>Search</b>")).toBeTruthy();
    expect(getByText("aaaa")).toBeTruthy();
    expect(getByRole("button", { name: "接管" })).toBeTruthy();
    expect(container.querySelector(".bsk-controller-details b")).toBeNull();
    rerender(
      <ControlOverlay
        {...props}
        sessionId="aaab"
        controller={{ name: "Claude" }}
        state={{ mode: "held", editing: false, revision: 2 }}
      />,
    );
    expect(getByRole("button", { name: "交给 Claude" })).toBeTruthy();
    expect(container.textContent).not.toContain("Codex");
    expect(container.textContent).not.toContain("Search");
    rerender(<ControlOverlay {...props} sessionId="legacy" />);
    expect(getByText("BrowserSkill")).toBeTruthy();
    expect(getByText("legacy")).toBeTruthy();
  });

  it("keeps page blocker none under automationBypass but Interrupt stays clickable", () => {
    const { container, getByRole, queryByRole } = render(
      <ControlOverlay
        visible={true}
        interrupting={false}
        automationBypass={true}
        onInterrupt={() => {}}
      />,
    );

    const blocker = container.querySelector("[data-slot='control-overlay-blocker']");
    expect(blocker).toBeTruthy();
    expect((blocker as HTMLElement).style.pointerEvents).toBe("none");

    expect(container.querySelector("[data-slot='control-overlay-card']")).not.toBeNull();
    expect(getByRole("status").textContent).toBe("Agent 正在控制");
    expect((getByRole("button", { name: "终止任务" }) as HTMLButtonElement).disabled).toBe(false);
    expect(queryByRole("button", { name: "暂停 Agent" })).toBeNull();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("uses pointer-events auto on blocker when automationBypass is false", () => {
    const { container } = render(
      <ControlOverlay
        visible={true}
        interrupting={false}
        automationBypass={false}
        onInterrupt={() => {}}
      />,
    );

    const blocker = container.querySelector("[data-slot='control-overlay-blocker']");
    expect(blocker).toBeTruthy();
    expect((blocker as HTMLElement).style.pointerEvents).toBe("auto");
  });

  it("calls onInterrupt from the stop button", () => {
    const onInterrupt = vi.fn();
    const { container } = render(
      <ControlOverlay
        visible={true}
        interrupting={false}
        automationBypass={false}
        onInterrupt={onInterrupt}
      />,
    );

    const stopBtn = container.querySelector("[data-slot='control-overlay-stop-all']");
    (stopBtn as HTMLButtonElement).click();

    expect(onInterrupt).toHaveBeenCalledTimes(1);
  });

  it("keeps stop disabled while interrupting without sending cooperation messages", () => {
    const onInterrupt = vi.fn();
    const { getByRole } = render(
      <ControlOverlay visible interrupting automationBypass={false} onInterrupt={onInterrupt} />,
    );
    const stop = getByRole("button", { name: "中断中…" }) as HTMLButtonElement;
    expect(stop.disabled).toBe(true);
    fireEvent.click(stop);
    expect(onInterrupt).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("keeps page input blocked until the user explicitly takes over", () => {
    const props = {
      visible: true,
      interrupting: false,
      automationBypass: false,
      onInterrupt: vi.fn(),
    };
    const { container, getByRole, rerender } = render(<ControlOverlay {...props} />);
    const card = getByRole("toolbar");
    const glow = container.querySelector('[data-slot="control-overlay"]');
    const scroll = (type: string) => window.dispatchEvent(new Event(type, { cancelable: true }));
    expect(scroll("wheel")).toBe(false);
    expect(scroll("touchmove")).toBe(false);

    rerender(<ControlOverlay {...props} state={{ mode: "ready", editing: false, revision: 23 }} />);
    expect(getByRole("toolbar")).toBe(card);
    expect(container.querySelector('[data-slot="control-overlay"]')).toBe(glow);
    expect(container.querySelector('[data-slot="control-overlay-blocker"]')).not.toBeNull();
    expect(scroll("wheel")).toBe(false);
    expect(scroll("touchmove")).toBe(false);

    rerender(<ControlOverlay {...props} state={{ mode: "held", editing: false, revision: 24 }} />);
    expect(container.querySelector('[data-slot="control-overlay-blocker"]')).toBeNull();
    expect(scroll("wheel")).toBe(true);
    expect(scroll("touchmove")).toBe(true);

    rerender(<ControlOverlay {...props} state={{ mode: "ready", editing: false, revision: 25 }} />);
    expect(container.querySelector('[data-slot="control-overlay-blocker"]')).not.toBeNull();
    expect(scroll("wheel")).toBe(false);
    expect(scroll("touchmove")).toBe(false);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("restores fallback scroll blocking after bypass and removes it when hidden or unmounted", () => {
    const props = {
      visible: true,
      interrupting: false,
      automationBypass: false,
      onInterrupt: vi.fn(),
    };
    const { container, rerender, unmount } = render(<ControlOverlay {...props} />);
    const scroll = () => window.dispatchEvent(new Event("wheel", { cancelable: true }));
    expect(scroll()).toBe(false);
    rerender(<ControlOverlay {...props} automationBypass />);
    expect(scroll()).toBe(true);
    rerender(<ControlOverlay {...props} />);
    expect(scroll()).toBe(false);
    rerender(<ControlOverlay {...props} visible={false} />);
    expect(container.childElementCount).toBe(0);
    expect(scroll()).toBe(true);
    rerender(<ControlOverlay {...props} />);
    expect(scroll()).toBe(false);
    unmount();
    expect(scroll()).toBe(true);
  });

  it("drags the toolbar inside the viewport without triggering its actions", () => {
    const onInterrupt = vi.fn();
    const { container, getByText } = render(
      <ControlOverlay
        visible
        interrupting={false}
        automationBypass={false}
        onInterrupt={onInterrupt}
      />,
    );
    const toolbar = container.querySelector<HTMLElement>("[data-slot='control-overlay-card']")!;
    vi.spyOn(toolbar, "getBoundingClientRect").mockReturnValue({
      x: 102,
      y: 650,
      left: 102,
      top: 650,
      right: 802,
      bottom: 718,
      width: 700,
      height: 68,
      toJSON: () => {},
    });

    fireEvent.pointerDown(toolbar, {
      button: 0,
      pointerId: 1,
      clientX: 200,
      clientY: 700,
    });
    fireEvent.pointerMove(toolbar, {
      pointerId: 1,
      clientX: 250,
      clientY: 660,
    });

    expect(toolbar.style.left).toBe("152px");
    expect(toolbar.style.top).toBe("610px");
    expect(toolbar.dataset.dragging).toBe("true");
    expect(sendMessage).not.toHaveBeenCalled();
    expect(onInterrupt).not.toHaveBeenCalled();

    fireEvent.pointerUp(toolbar, { pointerId: 1, clientX: 250, clientY: 660 });
    expect(toolbar.dataset.dragging).toBeUndefined();
    expect(getByText("Agent 正在控制")).toBeTruthy();
  });

  it("keeps toolbar buttons clickable instead of starting a drag", () => {
    const onInterrupt = vi.fn();
    const { getByRole } = render(
      <ControlOverlay
        visible
        interrupting={false}
        automationBypass={false}
        onInterrupt={onInterrupt}
      />,
    );
    const toolbar = getByRole("toolbar");
    const stop = getByRole("button", { name: "终止任务" });

    fireEvent.pointerDown(stop, {
      button: 0,
      pointerId: 2,
      clientX: 400,
      clientY: 700,
    });
    fireEvent.pointerMove(toolbar, {
      pointerId: 2,
      clientX: 100,
      clientY: 200,
    });

    expect(toolbar.style.left).toBe("");
    expect(toolbar.dataset.dragging).toBeUndefined();
    fireEvent.click(stop);
    expect(onInterrupt).toHaveBeenCalledTimes(1);
  });

  it("pulls a dragged toolbar back inside the viewport after a resize", () => {
    const innerWidth = vi.spyOn(window, "innerWidth", "get").mockReturnValue(1200);
    const { getByRole } = render(
      <ControlOverlay
        visible
        interrupting={false}
        automationBypass={false}
        onInterrupt={() => {}}
      />,
    );
    const toolbar = getByRole("toolbar");
    vi.spyOn(toolbar, "getBoundingClientRect").mockReturnValue({
      x: 500,
      y: 650,
      left: 500,
      top: 650,
      right: 1100,
      bottom: 718,
      width: 600,
      height: 68,
      toJSON: () => {},
    });

    fireEvent.pointerDown(toolbar, {
      button: 0,
      pointerId: 3,
      clientX: 600,
      clientY: 700,
    });
    fireEvent.pointerMove(toolbar, {
      pointerId: 3,
      clientX: 650,
      clientY: 700,
    });
    expect(toolbar.style.left).toBe("550px");

    innerWidth.mockReturnValue(800);
    act(() => window.dispatchEvent(new Event("resize")));
    expect(toolbar.style.left).toBe("188px");
  });

  describe("control glow", () => {
    function renderGlow() {
      const { container } = render(
        <ControlOverlay
          visible={true}
          interrupting={false}
          automationBypass={false}
          onInterrupt={() => {}}
        />,
      );
      const rules = Array.from(container.querySelectorAll("style")).flatMap((style) =>
        Array.from(style.sheet?.cssRules ?? []),
      );
      return {
        container,
        rules,
        glow: container.querySelector<HTMLElement>("[data-slot='control-overlay']")!,
        pulse: container.querySelector<HTMLElement>("[data-slot='control-overlay-pulse']")!,
      };
    }

    const animationsFor = (element: Element, rules: CSSRule[]) =>
      rules
        .filter(
          (rule): rule is CSSStyleRule =>
            rule instanceof CSSStyleRule && element.matches(rule.selectorText),
        )
        .map((rule) => rule.style.animation);

    it("paints the glow once and breathes only a pre-painted layer's opacity", () => {
      const { container, rules, glow, pulse } = renderGlow();

      // The viewport-sized shadows are static paint, never animated themselves.
      expect(glow.style.boxShadow).toContain("inset");
      expect(glow.style.animation).toBe("");
      expect(pulse.style.boxShadow).toContain("inset");
      expect(pulse.style.opacity).toBe("0.3");

      const keyframes = rules.filter(
        (rule): rule is CSSKeyframesRule => rule instanceof CSSKeyframesRule,
      );
      expect(keyframes).not.toHaveLength(0);
      for (const frame of keyframes.flatMap((rule) => Array.from(rule.cssRules))) {
        const { style } = frame as CSSKeyframeRule;
        expect(Array.from({ length: style.length }, (_, i) => style.item(i))).toEqual(["opacity"]);
      }

      expect(animationsFor(pulse, rules)).toEqual(["bsk-breathe 3s ease-in-out infinite"]);
      expect(container.querySelector('[data-slot="control-overlay-pulse"]')).toBe(pulse);
    });

    it("keeps only the static glow under prefers-reduced-motion", () => {
      const { rules, glow, pulse } = renderGlow();
      const reduced = rules
        .filter(
          (rule): rule is CSSMediaRule =>
            rule instanceof CSSMediaRule &&
            rule.media.mediaText.includes("prefers-reduced-motion: reduce"),
        )
        .flatMap((rule) => Array.from(rule.cssRules));

      expect(animationsFor(pulse, reduced)).toEqual(["none"]);
      expect(glow.style.boxShadow).toContain("inset");
    });
  });
});
