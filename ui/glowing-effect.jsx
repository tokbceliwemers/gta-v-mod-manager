// Aceternity UI Glowing Effect, scoped to the search surface.
// https://ui.aceternity.com/components/glowing-effect
import { useEffect, useRef } from 'react';
import { animate } from 'motion';

export function GlowingEffect({ surface }) {
  const borderRef = useRef(null);

  useEffect(() => {
    const border = borderRef.current;
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
    let angle = 0;
    let frame = 0;
    let animation;
    let pointer;

    function hideGlow() {
      pointer = null;
      cancelAnimationFrame(frame);
      frame = 0;
      animation?.stop();
      border.dataset.active = 'false';
    }

    function followPointer() {
      frame = 0;
      const { left, top, width, height } = surface.getBoundingClientRect();
      const horizontal = pointer.x - left - width / 2;
      const vertical = pointer.y - top - height / 2;
      const inactiveRadius = 0.28 * Math.min(width, height);
      if (Math.hypot(horizontal, vertical) < inactiveRadius) {
        border.dataset.active = 'false';
        return;
      }

      const targetAngle = Math.atan2(vertical, horizontal) * 180 / Math.PI + 90;
      const turn = ((targetAngle - angle) % 360 + 540) % 360 - 180;
      border.dataset.active = 'true';
      animation?.stop();
      animation = animate(angle, angle + turn, {
        duration: 0.26,
        ease: [0.16, 1, 0.3, 1],
        onUpdate(value) {
          angle = value;
          border.style.setProperty('--glow-angle', value + 'deg');
        }
      });
    }

    function queuePointer(event) {
      if (reducedMotion.matches || event.pointerType === 'touch') return;
      pointer = { x: event.clientX, y: event.clientY };
      if (!frame) frame = requestAnimationFrame(followPointer);
    }

    surface.addEventListener('pointermove', queuePointer, { passive: true });
    surface.addEventListener('pointerleave', hideGlow);
    reducedMotion.addEventListener('change', hideGlow);
    return () => {
      hideGlow();
      surface.removeEventListener('pointermove', queuePointer);
      surface.removeEventListener('pointerleave', hideGlow);
      reducedMotion.removeEventListener('change', hideGlow);
    };
  }, [surface]);

  return <div ref={borderRef} className="aceternity-glowing-effect" />;
}
