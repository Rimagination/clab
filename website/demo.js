// All scenes remain ordinary linked screenshots if scripting is disabled.
(() => {
  for (const tour of document.querySelectorAll('.tour')) {
    const links = [...tour.querySelectorAll('.tour-index a')];
    const scenes = links.map(link => document.getElementById(link.hash.slice(1)));
    const fromHash = () => links.findIndex(link => link.hash === location.hash);

    function choose(i) {
      links.forEach((link, n) => {
        if (n === i) link.setAttribute('aria-current', 'step');
        else link.removeAttribute('aria-current');
        scenes[n].hidden = n !== i;
      });
      tour.dispatchEvent(new Event('scenechange'));
    }
    function select(i) {
      choose(i);
      history.replaceState(null, '', links[i].hash);
    }
    // Automatic playback must not move focus, scroll the page or rewrite a shared URL.
    tour.addEventListener('nextscene', () => {
      const current = scenes.findIndex(scene => !scene.hidden);
      choose((current + 1) % scenes.length);
    });
    links.forEach((link, i) => {
      link.setAttribute('aria-controls', scenes[i].id);
      link.addEventListener('click', event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        select(i);
      });
      link.addEventListener('keydown', event => {
        const next = { ArrowRight: i + 1, ArrowLeft: i - 1, ArrowUp: i - 1, ArrowDown: i + 1,
          Home: 0, End: links.length - 1 }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        const n = (next + links.length) % links.length;
        links[n].focus({ preventScroll: true });
        select(n);
      });
    });
    function openFromLink() {
      const i = fromHash();
      if (i < 0) return;
      choose(i);
      tour.scrollIntoView({ block: 'start', behavior: 'instant' });
    }
    tour.classList.add('tour-ready');
    choose(Math.max(0, fromHash()));
    window.addEventListener('hashchange', openFromLink);
    window.addEventListener('load', openFromLink, { once: true });
  }
})();
