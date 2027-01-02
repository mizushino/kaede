// A turn can finish speaking long before (or after) the physical movement.
// Sample the animation on the browser clock, independently of the render rate.
export function ease(t) {
  const x = Math.min(1, Math.max(0, t));
  return x * x * (3 - 2 * x);
}

export function sample(values, progress, initial = 0) {
  if (progress <= 0) return initial;
  if (progress >= 1) return values.at(-1) / 100;
  const t = progress * values.length;
  const i = Math.floor(t);
  const from = i ? values[i - 1] / 100 : initial;
  return from + (values[i] / 100 - from) * ease(t - i);
}

const origin = { x: 0, z: 0 };
function destination(point, move) {
  const { x, z } = point;
  switch (move) {
    case 'back': return { x, z: Math.max(-1.1, z - .22) };
    case 'forward': return { x, z: Math.min(.4, z + .22) };
    case 'left': return { x: Math.min(.2, x + .12), z };
    case 'right': return { x: Math.max(-.2, x - .12), z };
    case 'home': return origin;
    default: return point;
  }
}

export function choreography() {
  let active, queued, location = origin;

  function begin(data, start, speech, { pose, position }) {
    const { tracks, moves } = data;
    const duration = tracks.length || moves.length ? data.durationMs : 0;
    const path = [position];
    for (const move of moves) path.push(destination(path.at(-1), move));
    active = {
      data, start, duration, pose, path,
      span: moves.length ? duration / moves.length : 0,
      speech: data.release === 'afterSpeech' && !speech?.aborted ? speech : undefined,
      releaseAt: data.release === 'hold' ? Infinity : start + duration + data.holdMs,
    };
  }

  function state(now) {
    if (!active) return { pose: {}, position: location };
    const { data, start, duration, span, path } = active;
    const elapsed = Math.max(0, now - start);
    const progress = duration ? Math.min(1, elapsed / duration) : 0;
    if (active.speech?.aborted) {
      active.releaseAt = Math.max(active.releaseAt, now + data.holdMs);
      active.speech = undefined;
    }
    const weight = active.speech ? 1 : 1 - ease((now - active.releaseAt) / data.returnMs);
    if (!weight) {
      location = path.at(-1);
      active = undefined;
      return { pose: {}, position: location };
    }

    // Take the currently visible pose as the first key of the new gesture.
    // An explicit return has no new keys, so fade all previous tracks together.
    const pose = {};
    const blend = duration ? ease(elapsed / Math.min(700, duration)) : 0;
    for (const [part, value] of Object.entries(active.pose)) {
      if (blend < 1) pose[part] = value * (1 - blend);
    }
    for (const { part, values } of data.tracks) {
      pose[part] = sample(values, progress, active.pose[part] ?? 0);
    }
    for (const key in pose) pose[key] *= weight;
    if (span && elapsed < duration) {
      const i = Math.floor(elapsed / span);
      const move = data.moves[i];
      // Preserve takeoff and landing speed when the AI asks for a long pose.
      const length = Math.min(span, move.startsWith('jump') ? 1600 : 2600);
      const local = elapsed - i * span;
      if (local >= length) return { pose, position: path[i + 1] };
      const phase = local / length;
      const from = path[i], to = path[i + 1];
      const dx = to.x - from.x, dz = to.z - from.z;
      const position = { x: from.x + dx * ease(phase), z: from.z + dz * ease(phase) };
      return { pose, position, dx, dz, move, phase, moveEnd: start + i * span + length };
    }
    return { pose, position: path.at(-1) };
  }

  // Let a jump land and a turn finish before switching to a new reply.
  function frame(now) {
    if (queued && now >= queued.at) {
      const { next, speech, at } = queued;
      queued = undefined;
      begin(next, at, speech, state(at));
    }
    return state(now);
  }

  function play(data, now = performance.now(), speech) {
    if (!data) { active = queued = undefined; location = origin; return; }
    const previous = frame(now);
    if (!data.moves.length && !data.tracks.length && data.release === 'hold' && active) {
      queued = undefined;
      if (now <= active.releaseAt) {
        active.releaseAt = Infinity;
        return;
      }
    }
    if (previous.move) queued = { next: data, at: previous.moveEnd, speech };
    else begin(data, now, speech, previous);
  }
  return { play, frame };
}
