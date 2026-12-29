// Run against the built application with the isolated API fixtures in verify-tokens.
export async function checkSubpages(ctx, base, checks) {
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  const failures = [];
  page.on('pageerror', error => failures.push(error.message));
  async function open(path, selector) {
    await page.goto(base + path, { waitUntil: 'domcontentloaded' });
    await page.addStyleTag({ content: '* { animation: none !important; transition: none !important }' });
    await page.locator(selector).first().waitFor();
  }
  async function inspect(name, selector) {
    const root = page.locator(selector).first();
    await root.waitFor();
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      await root.waitFor();
      const errors = await root.evaluate(node => {
        const scope = node.closest('.settings-shell') || node;
        const result = new Set();
        const visible = e => e.clientWidth > 0 && e.getClientRects().length > 0;
        const label = e => e.getAttribute('aria-label') || e.textContent.trim().slice(0, 24) || e.className;
        for (const e of [scope, ...scope.querySelectorAll('.settings-scroll, .settings-body, .tc-page-inner, .tc-scroll-fade, .clab-feature-body')]) {
          if (visible(e) && e.scrollWidth > e.clientWidth + 1) result.add('横向溢出 ' + e.className);
        }
        for (const e of scope.querySelectorAll('button, a[href], summary, [role="tab"]')) {
          if (!visible(e)) continue;
          const style = getComputedStyle(e);
          if (e.innerText.trim() && parseFloat(style.fontSize) < 12) result.add('交互文字过小 ' + label(e));
          if (e.matches('.tc-icon-btn')) {
            if (!e.title.trim() || !e.getAttribute('aria-label')?.trim()) result.add('图标缺少提示或名称 ' + label(e));
            if (e.offsetWidth < 32 || e.offsetHeight < 32) result.add('图标按钮不足 32px ' + label(e));
          }
        }
        for (const field of scope.querySelectorAll('.tc-search-field')) {
          if (visible(field) && field.offsetHeight !== 32) result.add('搜索框高度 ' + field.offsetHeight);
        }
        for (const title of scope.querySelectorAll('.tc-page-title')) {
          if (!visible(title) || getComputedStyle(title).fontSize !== '17px') result.add('详情标题 ' + label(title));
        }
        for (const heading of scope.querySelectorAll('[data-ext-detail-body] h2')) {
          if (heading.offsetHeight > parseFloat(getComputedStyle(heading).lineHeight) + 1) {
            result.add('扩展详情标题意外换行 ' + label(heading));
          }
        }
        return [...result];
      });
      checks.push([name + ' ' + width, errors.join('，'), '']);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
  }

  async function tabs(attribute, selector) {
    const buttons = page.locator('[' + attribute + ']');
    await buttons.first().waitFor();
    for (const button of await buttons.all()) {
      const key = await button.getAttribute(attribute);
      await button.click();
      await page.locator('[' + attribute + '="' + key + '"]:is([aria-pressed=true],[aria-selected=true])').waitFor();
      await inspect(attribute + '=' + key, selector);
    }
  }

  async function narrowMenu(selector) {
    await page.setViewportSize({ width: 390, height: 800 });
    const trigger = page.locator(selector).first();
    await trigger.click();
    const menu = page.locator('.clab-select__panel:visible').last();
    await menu.waitFor();
    const fits = await menu.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const atCorner = document.elementFromPoint(rect.right - 10, rect.bottom - 10);
      return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 &&
        rect.bottom <= innerHeight && el.contains(atCorner);
    });
    await page.keyboard.press('Escape');
    checks.push([selector + ' 窄窗菜单完整可见且关闭后恢复焦点', fits &&
      await trigger.evaluate(el => document.activeElement === el), true]);
    await page.setViewportSize({ width: 1280, height: 800 });
  }

  async function search(selector) {
    const field = page.locator(selector + ' .tc-search-field').first();
    const input = field.locator('input');
    await input.fill('demo');
    await field.locator('button.tc-icon-btn').first().click();
    checks.push([selector + ' 清空后回到搜索框', await input.evaluate(e => !e.value && document.activeElement === e), true]);
  }

  try {
    await open('/settings', '[data-settings-section]');
    const settings = await page.locator('[data-settings-section]').evaluateAll(nodes => nodes.map(n => n.dataset.settingsSection));
    await search('.settings-top');
    for (const id of settings) {
      await page.locator('[data-settings-section="' + id + '"]').click();
      const selector = '[data-settings-panel="' + id + '"]';
      await inspect('设置 ' + id, selector);
      if (id === 'knowledge') {
        await tabs('data-kb-page', selector);
        await page.locator('[data-kb-page=sources]').click();
        const kinds = page.locator('[data-kb-kind]');
        await kinds.first().waitFor();
        for (const kind of await kinds.all()) {
          const source = await kind.getAttribute('data-kb-kind');
          await kind.click();
          await inspect('资料源 ' + source, '[data-kb-source-form]');
          await page.locator('.kb-source-back').click();
        }
      }
      if (id === 'providers') {
        await page.locator('[data-sources-tab]').click();
        await inspect('模型来源', '[data-agent-sources]');
      }
      if (id === 'login') {
        await page.locator('[data-native-models-tab]').click();
        await page.locator('[data-native-models-tab][aria-pressed=true]').waitFor();
        await inspect('本机模型', selector);
      }
    }
    await page.locator('[data-settings-section=schedules]').click();
    await page.locator('[data-schedule-create]').click();
    await inspect('新建定时任务', '[data-schedule-form]');
    await narrowMenu('[data-schedule-source]');

    for (const view of ['govern:active', 'govern:assistant', 'govern:candidate', 'govern:conflicts', 'core', 'user', 'local', 'proj:D:/demo']) {
      await open('/memory?view=' + encodeURIComponent(view), '[data-memory-detail]');
      await inspect('记忆 ' + view, '[data-memory-detail]');
      if (view === 'govern:active') {
        await search('[data-memory-detail]');
        await narrowMenu('[data-memory-detail] .clab-select__trigger');
      }
    }
    for (const [path, selector] of [
      ['/settings?section=image', '[data-settings-panel=login]'],
      ['/settings?provider=add', '[data-shared-provider-settings]'],
      ['/chat/s1', '[data-chat-page]'],
      ['/contacts', '[data-contacts-list]'],
      ['/contacts?agent=wb', '[data-agent-detail-page]'],
      ['/chat/s1/knowledge?conversation=demo', '[data-library-detail]'],
      ['/chat/s1/knowledge?conversation=paper:test', '[data-paper-detail]'],
      ['/extensions/skill/demo', '[data-ext-detail="skill:demo"]'],
      ['/extensions/mcp/demo', '[data-ext-detail="mcp:demo"]'],
    ]) {
      await open(path, selector);
      await inspect(path, selector);
      if (path === '/settings?provider=add') {
        await page.locator('[data-service-more]').click();
        await inspect('更多服务商', '.ms-directory-tools');
        await search('.ms-directory-tools');
        await page.locator('[data-service-brand=custom]').click();
        await inspect('自定义服务商', '[data-shared-editor]');
      }
      if (path.startsWith('/extensions/')) {
        checks.push([path + ' 已加载正文，未产生修改',
          await page.locator('[data-ext-editor-input]').inputValue() !== '' &&
          await page.locator('[data-ext-save]').isDisabled(), true]);
      }
    }
    await open('/chat/s1/knowledge', '[data-library-panel]');
    await inspect('资料', '[data-library-panel]');
    await page.locator('[data-library-mode] button').last().click();
    await inspect('检索', '[data-library-panel]');
    await open('/attention', '.inbox-tab');
    await page.locator('.inbox-tab').last().click();
    await inspect('提醒历史', '[data-attention-inbox]');
    await open('/insights', '[data-insights-detail]');
    await tabs('data-quota-tab', '[data-insights-detail]');
    await open('/extensions', '[data-ext-panel]');
    await search('[data-ext-panel]');
    await narrowMenu('[data-ext-sources]');
    await tabs('data-ext-view', '[data-ext-panel]');
    await page.locator('[data-ext-view=all]').click();
    await page.locator('[data-ext-plugin=easyrag]').click();
    await inspect('插件详情', '[data-ext-plugin-detail]');
    await page.keyboard.press('Escape');
    await page.locator('[data-ext-plugin-detail]').waitFor({ state: 'hidden' });
    await page.locator('[data-ext-compare]').click();
    await inspect('对比来源', '[data-ext-panel]');
    await page.locator('[data-ext-updates]').click();
    await tabs('data-ext-update-tab', '[data-ext-manager]');
    checks.push(['子页面无运行时异常', failures.join('，'), '']);
  } finally {
    await page.close();
  }
}
