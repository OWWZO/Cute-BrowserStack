import type { AgentCursorMessage, AgentCursorPoint } from "@/lib/agent-cursor-bridge";

const MOVE_DURATION_MS = 160;
const PRESS_DURATION_MS = 120;

const CURSOR_STYLES = `
  :host, * { box-sizing: border-box; pointer-events: none !important; }
  .pointer {
    position: fixed;
    top: 0;
    left: 0;
    display: none;
    will-change: transform;
  }
  .cursor-art {
    position: relative;
    width: 26px;
    height: 26px;
    transform-origin: 0 0;
    transition: transform 80ms ease;
  }
  svg {
    display: block;
    width: 26px;
    height: 26px;
    overflow: visible;
    filter: drop-shadow(0 1px 1px #0008);
  }
  .pointer.pressed .cursor-art { transform: scale(.8); }
  .label {
    position: absolute;
    left: 14px;
    top: 19px;
    padding: 6px 10px 7px;
    border-radius: 999px;
    background: #fff;
    color: #101828;
    box-shadow:
      0 1px 3px #0002,
      0 0 0 1px #00000014;
    font: 600 12px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    white-space: nowrap;
  }
  .label:empty { display: none; }
  .ripple {
    position: fixed;
    width: 64px;
    height: 64px;
    margin: -32px;
    border-radius: 50%;
    border: 1.5px solid #60a5fa;
    background: #60a5fa3d;
    animation: ripple .4s linear forwards;
  }
  @keyframes ripple {
    from { transform: scale(.15); opacity: .85; }
    to { transform: scale(1); opacity: 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    .cursor-art { transition: none; }
    .ripple { animation: none; }
  }
`;

const CURSOR_MARKUP = `
  <div class="pointer" aria-hidden="true">
    <div class="cursor-art">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path
          d="M0 0L14 8.5L7.5 10L4 16Z"
          fill="#101828"
          stroke="white"
          stroke-width="1.4"
          stroke-linejoin="round"
        />
      </svg>
      <span class="label"></span>
    </div>
  </div>
`;

export interface AgentCursorController {
  handle(message: AgentCursorMessage): void;
  setTaskState(sessionId: string, sequence: number, state: string): void;
  clear(): void;
  dispose(): void;
}

/**
 * Visual design adapted from vercel-labs/agent-browser
 * cli/src/native/recording-cursor.js, licensed under Apache-2.0.
 * This controller only draws DOM; it never dispatches page input events.
 */
export function createAgentCursorController(mount: HTMLElement): AgentCursorController {
  let disposed = false;
  let sessionId: string | null = null;
  let cursorSequence = 0;
  let taskSequence = 0;
  let frame: number | undefined;
  let pressTimer: number | undefined;
  let hasPosition = false;
  const position = { x: 0, y: 0 };

  const host = document.createElement("bsk-agent-cursor");
  host.setAttribute("data-bsk-agent-cursor", "");
  host.setAttribute("aria-hidden", "true");
  host.setAttribute("inert", "");
  host.style.cssText =
    "all:initial!important;position:fixed!important;inset:0!important;" +
    "z-index:2147483647!important;pointer-events:none!important;" +
    "overflow:visible!important;contain:layout style!important;";
  const shadow = host.attachShadow({ mode: "closed" });
  const style = document.createElement("style");
  style.textContent = CURSOR_STYLES;
  shadow.append(style);
  const template = document.createElement("template");
  template.innerHTML = CURSOR_MARKUP;
  shadow.append(template.content.cloneNode(true));
  const pointer = shadow.querySelector<HTMLElement>(".pointer");
  if (!pointer) throw new Error("agent cursor markup is missing its pointer");
  const label = shadow.querySelector<HTMLElement>(".label");
  if (!label) throw new Error("agent cursor markup is missing its label");
  mount.append(host);

  const reducedMotion = (): boolean =>
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function setPosition(x: number, y: number): void {
    position.x = x;
    position.y = y;
    hasPosition = true;
    pointer!.style.transform = `translate3d(${x}px,${y}px,0)`;
  }

  function cancelMotion(): void {
    if (frame === undefined) return;
    window.cancelAnimationFrame(frame);
    frame = undefined;
  }

  function clearPressed(): void {
    pointer!.classList.remove("pressed");
    if (pressTimer !== undefined) {
      window.clearTimeout(pressTimer);
      pressTimer = undefined;
    }
  }

  function rippleAt(x: number, y: number): void {
    if (reducedMotion()) return;
    const ripple = document.createElement("div");
    ripple.className = "ripple";
    ripple.style.left = `${x}px`;
    ripple.style.top = `${y}px`;
    ripple.addEventListener("animationend", () => ripple.remove(), { once: true });
    shadow.insertBefore(ripple, pointer);
  }

  function animateTo(target: AgentCursorPoint, durationMs: number, onComplete?: () => void): void {
    cancelMotion();
    if (
      !hasPosition ||
      reducedMotion() ||
      document.visibilityState === "hidden" ||
      durationMs <= 0
    ) {
      setPosition(target.x, target.y);
      onComplete?.();
      return;
    }

    const start = { ...position };
    const startedAt = performance.now();
    const tick = (now: number) => {
      const progress = Math.min(1, Math.max(0, (now - startedAt) / durationMs));
      const eased = 1 - (1 - progress) ** 3;
      setPosition(start.x + (target.x - start.x) * eased, start.y + (target.y - start.y) * eased);
      if (progress < 1) {
        frame = window.requestAnimationFrame(tick);
      } else {
        frame = undefined;
        onComplete?.();
      }
    };
    frame = window.requestAnimationFrame(tick);
  }

  function animatePath(
    points: AgentCursorPoint[],
    durationMs: number,
    onComplete?: () => void,
  ): void {
    cancelMotion();
    if (points.length === 0) {
      onComplete?.();
      return;
    }
    if (
      !hasPosition ||
      points.length === 1 ||
      reducedMotion() ||
      document.visibilityState === "hidden" ||
      durationMs <= 0
    ) {
      const last = points[points.length - 1];
      setPosition(last.x, last.y);
      onComplete?.();
      return;
    }

    const distances: number[] = [];
    let totalDistance = 0;
    for (let index = 1; index < points.length; index += 1) {
      const dx = points[index].x - points[index - 1].x;
      const dy = points[index].y - points[index - 1].y;
      const distance = Math.hypot(dx, dy);
      distances.push(distance);
      totalDistance += distance;
    }
    if (totalDistance === 0) {
      setPosition(points[points.length - 1].x, points[points.length - 1].y);
      onComplete?.();
      return;
    }

    const startedAt = performance.now();
    const tick = (now: number) => {
      const progress = Math.min(1, Math.max(0, (now - startedAt) / durationMs));
      let remaining = totalDistance * progress;
      let segment = 0;
      while (segment < distances.length - 1 && remaining > distances[segment]) {
        remaining -= distances[segment];
        segment += 1;
      }
      const ratio = distances[segment] === 0 ? 1 : remaining / distances[segment];
      const from = points[segment];
      const to = points[segment + 1];
      setPosition(from.x + (to.x - from.x) * ratio, from.y + (to.y - from.y) * ratio);
      if (progress < 1) {
        frame = window.requestAnimationFrame(tick);
      } else {
        frame = undefined;
        onComplete?.();
      }
    };
    frame = window.requestAnimationFrame(tick);
  }

  function clear(): void {
    cancelMotion();
    clearPressed();
    for (const ripple of shadow.querySelectorAll(".ripple")) ripple.remove();
    pointer!.style.display = "none";
    hasPosition = false;
    label!.textContent = "";
    cursorSequence = 0;
    taskSequence = 0;
    sessionId = null;
  }

  function handle(message: AgentCursorMessage): void {
    if (disposed) return;
    if (sessionId !== message.sessionId) {
      clear();
      sessionId = message.sessionId;
    }
    if (message.sequence <= cursorSequence) return;
    cursorSequence = message.sequence;
    clearPressed();
    pointer!.style.display = "block";

    if (message.action === "click") {
      animateTo(message, MOVE_DURATION_MS, () => {
        pointer!.classList.add("pressed");
        rippleAt(message.x, message.y);
        pressTimer = window.setTimeout(() => {
          pointer!.classList.remove("pressed");
          pressTimer = undefined;
        }, PRESS_DURATION_MS);
      });
      return;
    }

    if (message.action === "drag") {
      const path = message.path?.length
        ? message.path
        : [{ x: message.x, y: message.y } satisfies AgentCursorPoint];
      if (!hasPosition) setPosition(path[0].x, path[0].y);
      const points = [{ ...position }, ...path];
      pointer!.classList.add("pressed");
      animatePath(points, message.durationMs ?? MOVE_DURATION_MS, clearPressed);
      return;
    }

    animateTo(message, MOVE_DURATION_MS);
  }

  function setTaskState(nextSessionId: string, sequence: number, state: string): void {
    if (disposed) return;
    if (sessionId !== nextSessionId) {
      clear();
      sessionId = nextSessionId;
    }
    if (sequence <= taskSequence) return;
    taskSequence = sequence;
    label!.textContent = state;
  }

  return {
    handle,
    setTaskState,
    clear,
    dispose() {
      if (disposed) return;
      disposed = true;
      clear();
      host.remove();
    },
  };
}
