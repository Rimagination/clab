// Resolve the actual cells in the sidebar and header. Uploaded portraits,
// presets and members beyond the ninth tile have no geometry to animate.
export function signalMember(sessionId: string, target: string, sources: string[] = []) {
  if (typeof document === 'undefined' || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  requestAnimationFrame(() => {
    for (const collage of document.querySelectorAll<HTMLElement>('[data-collage-session]')) {
      if (collage.dataset.collageSession !== sessionId || !collage.offsetWidth) continue;
      const cells = new Map(Array.from(collage.querySelectorAll<HTMLElement>('[data-group-avatar-cell]'),
        cell => [cell.dataset.groupAvatarCell, cell] as const));
      const receiver = cells.get(target);
      if (!receiver) continue;
      const end = receiver.getBoundingClientRect();
      let delay = 0;
      for (const source of new Set(sources)) {
        const start = cells.get(source)?.getBoundingClientRect();
        if (!start || source === target) continue;
        const dx = start.x - end.x, dy = start.y - end.y;
        const spark = document.createElement('span');
        spark.className = 'tc-handoff-light';
        spark.ariaHidden = 'true';
        receiver.append(spark);
        const flight = spark.animate([
          { translate: dx + 'px ' + dy + 'px', opacity: 0, scale: '.65' },
          { opacity: 1, scale: '1', offset: .2 },
          { translate: dx * .5 + 'px ' + (dy * .5 - 2) + 'px', offset: .5 },
          { translate: '0 0', opacity: 0, scale: '.5' },
        ], { duration: 410, delay, easing: 'ease-in-out' });
        flight.onfinish = flight.oncancel = () => spark.remove();
        delay += 55;
      }
      if (sources.length && !delay) continue;
      receiver.animate([{ scale: '1' }, { scale: '1.13' }, { scale: '1' }],
        { duration: 320, delay: delay ? 255 + delay : 0, easing: 'ease-out' });
    }
  });
}
