import WheelGestures from "wheel-gestures";

type Direction = -1 | 1;
type Sample = { dx: number; time: number };

export const WHEEL_BURST_RESET_MS = 220;

export function isInteractiveWheelTarget(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest(
    "button, input, textarea, select, [contenteditable], [role='slider'], .player-controls, .player-diagnostics",
  );
}

// WheelEvent has no device identity. Preserve coarse/line mouse-wheel zoom.
export function isTrackpadWheelEvent(event: WheelEvent): boolean {
  return event.deltaMode === 0 && (event.deltaX !== 0 || Math.abs(event.deltaY) < 50 || !Number.isInteger(event.deltaY));
}

// Port of Folio's paginated wheel controller and sheet-release thresholds, limited to horizontal navigation.
export function createTrackpadSwipe(onNavigate: (direction: Direction) => void) {
  const gestures = WheelGestures({ preventWheelAction: false, reverseSign: false });
  const gain = 1.1;
  let axis: "x" | "y" | null = null;
  let settled = false;
  let travel = 0;
  let width = 0;
  let release: ReturnType<typeof setTimeout> | undefined;
  const samples: Sample[] = [];

  function cancel() {
    clearTimeout(release);
    settled = true;
    travel = 0;
    samples.length = 0;
  }

  function finish(velocity = 0) {
    const direction = Math.sign(travel);
    const distance = Math.abs(travel);
    const speed = velocity * gain * direction;
    const threshold = Math.min(width * 0.25, 280);
    cancel();
    if (direction && speed >= -0.35 && (
      distance >= threshold ||
      (distance >= 16 && distance + speed * 220 >= threshold) ||
      (distance >= 10 && speed >= 0.35)
    )) onNavigate(direction > 0 ? 1 : -1);
  }

  const unsubscribe = gestures.on("wheel", state => {
    if (state.isEnding) return;
    if (state.isStart && (axis !== "x" || settled)) {
      axis = null;
      settled = false;
    }
    if (settled) return;

    const now = performance.now();
    if (state.isMomentum) {
      if (axis !== "x") return;
      const active = samples.filter(sample => now - sample.time <= 85);
      const latest = active.at(-1);
      const velocity = latest && now - latest.time <= 70
        ? active.reduce((sum, sample) => sum + sample.dx, 0) / Math.max(16, latest.time - active[0].time)
        : 0;
      finish(velocity);
      return;
    }

    const [dx, dy] = state.axisDelta;
    const [mx, my] = state.axisMovement;
    let delta = dx;
    if (!axis) {
      if (
        (Math.abs(mx) >= 3 && Math.abs(mx) >= Math.abs(my) * 1.1) ||
        (Math.abs(dx) >= 3 && Math.abs(dx) >= Math.abs(dy) * 1.1)
      ) {
        axis = "x";
        delta = Math.abs(mx) >= Math.abs(dx) && Math.abs(mx) <= 80 ? mx : dx;
      } else if (Math.abs(my) >= 12 && Math.abs(my) > Math.abs(mx) * 1.2) {
        axis = "y";
      }
    }
    if (axis !== "x") return;

    travel = Math.max(-width, Math.min(width, travel + delta * gain));
    if (delta !== 0) samples.push({ dx: delta, time: now });
    while (samples.length && now - samples[0].time > 85) samples.shift();

    clearTimeout(release);
    // A slow release may end without emitting any momentum events.
    release = setTimeout(finish, 165);
  });

  return {
    consume(event: WheelEvent, viewportWidth: number) {
      if (!viewportWidth || event.deltaMode !== 0) return;
      width = viewportWidth;
      gestures.feedWheel(event);
      if (event.cancelable && (axis === "x" || Math.abs(event.deltaX) > Math.abs(event.deltaY))) {
        event.preventDefault();
      }
    },
    cancel,
    disconnect() {
      cancel();
      unsubscribe();
    },
  };
}

export type TrackpadSwipe = ReturnType<typeof createTrackpadSwipe>;
