// Offline demonstrations only. No connection to a visitor's Clab account.
(() => {
  const monitor = document.querySelector('#monitor');
  const demo = monitor.querySelector('.monitor-demo');
  const views = monitor.querySelectorAll('[data-view]');
  const notes = {
    ball: '示例任务 · 点一下小螃蟹，查看谁在等你。',
    strip: '示例任务 · 1 项运行中，1 项待处理，1 项已完成。',
    tasks: '示例任务 · Claude Code 在等你确认升级方式。',
  };
  let view = 'ball';
  let hover;
  function show(next) {
    clearTimeout(hover);
    view = next;
    const state = next === 'peek' ? 'strip' : next;
    for (const button of views) button.setAttribute('aria-pressed', String(button.dataset.view === state));
    for (const part of demo.children) part.hidden = !part.classList.contains('demo-' + state);
    demo.setAttribute('aria-expanded', String(state === 'tasks'));
    demo.setAttribute('aria-label', state === 'tasks' ? '收起示例任务列表' : '展开示例任务列表');
    monitor.querySelector('.preview-note').textContent = notes[state];
  }
  for (const button of views) button.addEventListener('click', () => show(button.dataset.view));
  demo.addEventListener('pointerenter', event => {
    if (event.pointerType === 'mouse' && view === 'ball') hover = setTimeout(() => show('peek'), 250);
  });
  demo.addEventListener('pointerleave', () => {
    clearTimeout(hover);
    if (view === 'peek') show('ball');
  });
  demo.addEventListener('click', () => show(view === 'tasks' ? 'ball' : 'tasks'));
  demo.addEventListener('keydown', event => {
    if (event.key === 'Escape') show('ball');
  });
  monitor.querySelector('.preview-options').hidden = false;
  demo.hidden = false;

  const usage = document.querySelector('#usage');
  const metrics = usage.querySelectorAll('[data-metric]');
  const image = usage.querySelector('.usage-preview img');
  for (const button of metrics) {
    button.addEventListener('click', () => {
      for (const item of metrics) item.setAttribute('aria-pressed', String(item === button));
      const src = 'assets/demo-usage-' + button.dataset.metric + '.png';
      image.src = src;
      image.alt = '近 7 天示例数据，展示' + button.textContent + '趋势与三个模型的对比';
      for (const link of usage.querySelectorAll('a')) link.href = src;
      usage.querySelector('.preview-note span').textContent = button.dataset.summary;
    });
  }
  usage.querySelector('.preview-options').hidden = false;
})();
