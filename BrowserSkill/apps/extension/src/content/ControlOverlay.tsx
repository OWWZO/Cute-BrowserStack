import { useTranslation } from "@browser-skill/i18n/react";
import {
  RiAlertLine,
  RiHand,
  RiPauseLine,
  RiRefreshLine,
  RiTimeLine,
} from "@remixicon/react";
import {
  type ComponentType,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { COOPERATION_CONTROL, type CooperationView } from "@/cooperation/types";
import type { ControllerInfo } from "@/lib/controller-info";
import { ControlGlow } from "./ControlGlow";
import { ControlInputBlocker } from "./ControlInputBlocker";

const DRAG_MARGIN = 12;

interface DragState {
  pointerId: number;
  startX: number;
  startY: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest("button, a, input, textarea, select, [contenteditable='true']") !== null
  );
}

function AgentControlIcon({ size = 20 }: { size?: number | string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <g fill="currentColor">
        <rect x="10.7" y="2" width="2.6" height="4.7" rx="1.3" />
        <rect
          x="10.7"
          y="2"
          width="2.6"
          height="4.7"
          rx="1.3"
          transform="rotate(51.4 12 12)"
        />
        <rect
          x="10.7"
          y="2"
          width="2.6"
          height="4.7"
          rx="1.3"
          transform="rotate(102.8 12 12)"
        />
        <rect
          x="10.7"
          y="2"
          width="2.6"
          height="4.7"
          rx="1.3"
          transform="rotate(154.2 12 12)"
        />
        <rect
          x="10.7"
          y="2"
          width="2.6"
          height="4.7"
          rx="1.3"
          transform="rotate(205.6 12 12)"
        />
        <rect
          x="10.7"
          y="2"
          width="2.6"
          height="4.7"
          rx="1.3"
          transform="rotate(257 12 12)"
        />
        <rect
          x="10.7"
          y="2"
          width="2.6"
          height="4.7"
          rx="1.3"
          transform="rotate(308.4 12 12)"
        />
      </g>
      <path
        d="M11.8 9.9 21 14.8l-4.2 1.2-1.8 4.1z"
        fill="#fff"
        stroke="#07101f"
        strokeWidth=".55"
        strokeLinejoin="round"
      />
    </svg>
  );
}

const statusIcons: Record<
  CooperationView["mode"],
  ComponentType<{ size?: number | string }>
> = {
  ready: AgentControlIcon,
  acting: AgentControlIcon,
  human: RiHand,
  held: RiPauseLine,
  yielding: RiTimeLine,
  syncing: RiRefreshLine,
  unavailable: RiAlertLine,
};

function AgentTarget({
  target,
  name = "Agent",
}: {
  target?: CooperationView["target"];
  name?: string;
}) {
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    setExpired(false);
    if (!target) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, target.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [target]);
  if (!target || expired || target.expires <= Date.now()) return null;
  return (
    <div
      className="bsk-cooperation-target"
      aria-hidden="true"
      style={{ left: target.x, top: target.y }}
    >
      <span>{name}</span>
    </div>
  );
}

export interface ControlOverlayProps {
  sessionId?: string | null;
  controller?: ControllerInfo;
  visible: boolean;
  state?: CooperationView;
  interrupting: boolean;
  automationBypass: boolean;
  onInterrupt(): void;
}

export function ControlOverlay({
  sessionId,
  controller,
  visible,
  state,
  interrupting,
  automationBypass,
  onInterrupt,
}: ControlOverlayProps) {
  const { t } = useTranslation("extension");
  const [pending, setPending] = useState(false);
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);

  useEffect(() => {
    if (!position) return;
    const keepInsideViewport = () => {
      const rect = toolbarRef.current?.getBoundingClientRect();
      if (!rect) return;
      setPosition((current) =>
        current
          ? {
              x: clamp(
                current.x,
                DRAG_MARGIN,
                window.innerWidth - rect.width - DRAG_MARGIN,
              ),
              y: clamp(
                current.y,
                DRAG_MARGIN,
                window.innerHeight - rect.height - DRAG_MARGIN,
              ),
            }
          : current,
      );
    };
    window.addEventListener("resize", keepInsideViewport);
    return () => window.removeEventListener("resize", keepInsideViewport);
  }, [position !== null]);

  if (!visible) return null;
  const control = async (action: "hold" | "resume") => {
    if (!state) return;
    setPending(true);
    try {
      await chrome.runtime.sendMessage({
        kind: COOPERATION_CONTROL,
        revision: state.revision,
        action,
      });
    } finally {
      setPending(false);
    }
  };
  const status = state?.editing && state.mode === "human" ? "editing" : state?.mode;
  const resuming = state?.mode === "held" || state?.mode === "human";
  const StatusIcon = state ? statusIcons[state.mode] : AgentControlIcon;
  const stopping = !state && interrupting;
  const humanHasControl =
    state?.mode === "held" ||
    state?.mode === "human" ||
    state?.mode === "yielding";
  const actionLabel = resuming
    ? controller
      ? t("controlOverlay.resumeController", { name: controller.name })
      : t("cooperation.resume")
    : t("controlOverlay.takeOver");
  const title = sessionId ?? controller?.name ?? t("popup.brandName");

  const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if (isInteractiveTarget(event.target)) {
      // Keep page-field focus intact while preserving the button click.
      event.preventDefault();
      return;
    }
    const toolbar = event.currentTarget;
    const rect = toolbar.getBoundingClientRect();
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      left: rect.left,
      top: rect.top,
      width: rect.width || toolbar.offsetWidth,
      height: rect.height || toolbar.offsetHeight,
    };
    setDragging(true);
    toolbar.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  };

  const moveDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setPosition({
      x: clamp(
        drag.left + event.clientX - drag.startX,
        DRAG_MARGIN,
        window.innerWidth - drag.width - DRAG_MARGIN,
      ),
      y: clamp(
        drag.top + event.clientY - drag.startY,
        DRAG_MARGIN,
        window.innerHeight - drag.height - DRAG_MARGIN,
      ),
    });
    event.preventDefault();
  };

  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    dragRef.current = null;
    setDragging(false);
  };

  return (
    <>
      <ControlGlow />
      {!humanHasControl && <ControlInputBlocker automationBypass={automationBypass} />}
      <AgentTarget target={state?.target} name={controller?.name} />
      <div
        ref={toolbarRef}
        className="bsk-cooperation"
        data-slot={state ? "cooperation-toolbar" : "control-overlay-card"}
        data-mode={state?.mode}
        data-dragging={dragging ? "true" : undefined}
        role="toolbar"
        aria-label={t("cooperation.label")}
        style={
          position
            ? {
                left: position.x,
                top: position.y,
                right: "auto",
                bottom: "auto",
                marginLeft: 0,
                marginRight: 0,
              }
            : undefined
        }
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onLostPointerCapture={() => {
          dragRef.current = null;
          setDragging(false);
        }}
      >
        <div className="bsk-cooperation-details">
          <span className="bsk-cooperation-grip" aria-hidden="true" />
          <span className="bsk-cooperation-icon" aria-hidden="true">
            <StatusIcon size={21} />
          </span>
          <div className="bsk-cooperation-copy">
            <div className="bsk-cooperation-title-row">
              <bdi className="bsk-cooperation-title" title={title}>
                {title}
              </bdi>
            </div>
            <div className="bsk-cooperation-status" role="status" aria-live="polite">
              <span className="bsk-cooperation-dot" aria-hidden="true" />
              <span>{status ? t(`cooperation.${status}`) : t("controlOverlay.status")}</span>
              {status && (
                <span className="bsk-cooperation-hint">{t(`cooperation.hints.${status}`)}</span>
              )}
            </div>
            <dl className="bsk-controller-details bsk-cooperation-meta">
              {controller && (
                <div>
                  <dt>Agent</dt>
                  <dd>
                    <bdi className="bsk-controller-name" title={controller.name}>
                      {controller.name}
                    </bdi>
                  </dd>
                </div>
              )}
              {controller?.project && (
                <div>
                  <dt>{t("controlOverlay.project")}</dt>
                  <dd>
                    <bdi>{controller.project}</bdi>
                  </dd>
                </div>
              )}
              {!controller && (
                <div>
                  <dt>Agent</dt>
                  <dd>{t("popup.brandName")}</dd>
                </div>
              )}
            </dl>
          </div>
        </div>
        <div className="bsk-cooperation-actions">
          {state && (
            <button
              className="bsk-cooperation-primary"
              type="button"
              disabled={pending || state.mode === "yielding"}
              onClick={() => void control(resuming ? "resume" : "hold")}
            >
              <span className="bsk-controller-action" title={actionLabel}>
                {actionLabel}
              </span>
            </button>
          )}
          <button
            className="bsk-cooperation-stop"
            data-slot="control-overlay-stop-all"
            type="button"
            disabled={stopping}
            onClick={onInterrupt}
          >
            {t(stopping ? "controlOverlay.interrupting" : "cooperation.stop")}
          </button>
        </div>
      </div>
    </>
  );
}
