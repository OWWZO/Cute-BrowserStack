export function ControlGlow() {
  return (
    <>
      {/* Paint both viewport-sized shadows once and animate only the brighter
          layer's opacity. Animating box-shadow would repaint the viewport every
          frame; opacity stays on the compositor. */}
      <style>{`
        @keyframes bsk-breathe {
          0%, 100% {
            opacity: 0.3;
          }
          50% {
            opacity: 0.78;
          }
        }

        .bsk-control-glow-pulse {
          animation: bsk-breathe 3s ease-in-out infinite;
        }

        @media (prefers-reduced-motion: reduce) {
          .bsk-control-glow-pulse {
            animation: none;
          }
        }
      `}</style>

      <div
        data-slot="control-overlay"
        aria-hidden="true"
        style={{
          position: "fixed",
          inset: 0,
          zIndex: 2147483646,
          pointerEvents: "none",
          boxShadow:
            "inset 0 0 28px 6px rgba(74,157,255,0.46), " +
            "inset 0 0 125px 42px rgba(14,86,220,0.27)",
        }}
      >
        <div
          data-slot="control-overlay-pulse"
          className="bsk-control-glow-pulse"
          style={{
            position: "absolute",
            inset: 0,
            boxShadow:
              "inset 0 0 34px 8px rgba(111,190,255,0.68), " +
              "inset 0 0 150px 52px rgba(12,98,240,0.34)",
            opacity: 0.3,
          }}
        />
      </div>
    </>
  );
}
