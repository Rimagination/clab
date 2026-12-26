(() => {
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const dialog = document.querySelector('#product-dialog');
  const large = dialog.querySelector('video');
  const tours = [...document.querySelectorAll('.tour')];
  const auto = () => !motion.matches && !navigator.connection?.saveData && 'IntersectionObserver' in window;

  // The static host can return 200 for a Range request, leaving the first
  // playback unseekable. Share one seekable copy per short clip, on demand.
  const sources = new WeakMap();
  function prepare(clip) {
    if (!sources.has(clip)) {
      const url = clip.dataset.clip;
      const source = fetch(url)
        .then(async response => response.ok ? URL.createObjectURL(await response.blob()) : url)
        .catch(() => url)
        .then(src => { clip.src = src; });
      sources.set(clip, source);
    }
    return sources.get(clip);
  }

  for (const tour of tours) {
    const panel = tour.querySelector('.tour-panels');
    const bar = panel.querySelector('.player-actions');
    const play = bar.querySelector('[data-play]');
    const original = bar.querySelector('a');
    const zoom = bar.querySelector('[data-zoom]');
    let visible = !('IntersectionObserver' in window);
    let video;
    let preference;
    let activeLink;
    let expanded = false;
    const enabled = () => preference ?? auto();
    const next = () => tour.dispatchEvent(new Event('nextscene'));

    function progress(clip) {
      if (clip.duration > 0) activeLink.style.setProperty('--progress', clip.currentTime / clip.duration);
    }

    async function showLarge(start, resume) {
      dialog.querySelector('strong').textContent = activeLink.lastElementChild.textContent;
      large.poster = original.href;
      const current = video;
      if (!current.hasAttribute('src')) {
        large.removeAttribute('src');
        large.load();
        await prepare(current);
        if (!expanded || !dialog.open || current !== video) return;
      }
      large.src = current.src;
      large.currentTime = start;
      if (resume) large.play().catch(() => {});
    }

    function update() {
      const playing = enabled() && !video.error;
      play.toggleAttribute('data-playing', playing);
      play.querySelector('span').textContent = playing ? '暂停' : '播放';
      if (!playing || !visible || document.hidden || dialog.open) {
        video.pause();
        return;
      }
      if (video.ended) return next();
      if (!video.hasAttribute('src')) {
        prepare(video).then(update);
        return;
      }
      if (video.paused) {
        const current = video;
        video.play().catch(error => {
          if (error.name === 'AbortError' || current !== video) return;
          preference = false;
          update();
        });
      }
    }

    function change() {
      const scene = panel.querySelector('.scene:not([hidden])');
      if (video === scene.querySelector('video')) return;
      if (video) {
        video.pause();
        video.classList.remove('has-frame');
        activeLink.style.removeProperty('--progress');
      }
      video = scene.querySelector('video');
      if (video.hasAttribute('src')) video.currentTime = 0;
      original.href = scene.querySelector('img').src;
      activeLink = tour.querySelector('[aria-current]');
      const title = activeLink.lastElementChild.textContent;
      original.setAttribute('aria-label', '查看原图，' + title);
      zoom.setAttribute('aria-label', '放大演示，' + title);
      if (expanded) showLarge(0, true);
      update();
    }
    for (const clip of panel.querySelectorAll('video')) {
      clip.addEventListener('playing', () => {
        if (clip === video) clip.classList.add('has-frame');
      });
      clip.addEventListener('timeupdate', () => {
        if (clip === video && !expanded) progress(clip);
      });
      clip.addEventListener('ended', () => {
        if (clip === video && enabled() && visible && !document.hidden && !dialog.open) next();
      });
      clip.addEventListener('error', () => {
        clip.classList.remove('has-frame');
        if (clip === video) update();
      });
    }
    play.addEventListener('click', () => {
      preference = !enabled() || !!video.error;
      if (video.error) video.load();
      update();
    });
    zoom.addEventListener('click', () => {
      expanded = true;
      dialog.showModal();
      update();
      showLarge(video.currentTime, enabled());
    });
    large.addEventListener('timeupdate', () => { if (expanded) progress(large); });
    large.addEventListener('ended', () => { if (expanded && dialog.open) next(); });
    dialog.addEventListener('close', () => {
      if (expanded) {
        expanded = false;
        if (large.readyState && !large.error) {
          const playing = !large.paused;
          if (playing !== enabled()) preference = playing;
          video.preload = 'auto';
          video.currentTime = large.currentTime;
          video.classList.add('has-frame');
        }
      }
      update();
    });
    document.addEventListener('visibilitychange', update);
    tour.addEventListener('scenechange', change);
    motion.addEventListener('change', () => {
      preference = undefined;
      if (motion.matches) {
        large.pause();
        panel.querySelectorAll('video').forEach(clip => clip.classList.remove('has-frame'));
      }
      update();
    });
    change();
    bar.hidden = false;
    if ('IntersectionObserver' in window) {
      const observer = new IntersectionObserver(([entry]) => {
        visible = entry.isIntersecting && entry.intersectionRatio >= .3;
        update();
      }, { threshold: [0, .3] });
      observer.observe(panel);
    }
  }
  dialog.addEventListener('close', () => {
    large.pause();
    large.removeAttribute('src');
    large.load();
  });
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close();
  });
})();
