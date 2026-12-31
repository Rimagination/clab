import { SearchField } from './SearchField';
import { useEffect, useRef, useState } from 'react';
import { Archive, Network, Cable, CalendarClock, ChevronLeft, Database, FlaskConical, Info, KeyRound, Lightbulb, MessageSquare,
  MonitorSmartphone, Palette, PanelsTopLeft, Settings2, Shield, X, type LucideIcon } from 'lucide-react';
import { useTranslation, type MessageKey } from '../i18n';
import { EnumSelect } from './EnumSelect';
import { useOverflowY } from '../hooks/useOverflowY';
import { desktopMonitor } from '../monitor/bridge';

type Target = { label: MessageKey; selector: string; terms: string };
function target(label: MessageKey, selector: string, terms: string): Target {
  return { label, selector, terms };
}

// Index labels and public keywords only. Never index account values, tokens or chat content.
type SectionLabel = Extract<MessageKey, `settings.section.${string}`>;
type Key = { [L in SectionLabel]: L extends `settings.section.${infer K}` ? `settings.section.${K}Hint` extends SectionLabel ? K : never : never }[SectionLabel];
function section<K extends Key>(key: K, Icon: LucideIcon, targets: Target[] = [], terms = '') {
  return { key, Icon, label: `settings.section.${key}` as MessageKey, hint: `settings.section.${key}Hint` as MessageKey, targets, terms };
}
const groups = [
  { key: 'general', items: [
    section('profile', Settings2, [
      target('settings.agents.onDemand', '[data-agent-connection-setting]', '连接 按需 启动 预热 探测 后台 进程 agent startup on demand'),
      target('settings.profile.nickname', '[data-profile] .settings-identity', '昵称 我的资料 profile nickname'),
      target('settings.profile.avatar', '[data-profile] details', '头像 上传 avatar upload'),
      target('settings.closeBehavior.label', '[data-close-behavior-setting]', '关闭 窗口 退出 托盘 悬浮窗 悬浮球 悬浮条 最小化 tray exit window'),
      ...(desktopMonitor?.preferences ? [
        target('settings.fold.label', '[data-minimize-setting]', '最小化 任务栏 悬浮球 悬浮条 托盘 minimize bar ball tray'),
        target('settings.fold.edge', '[data-edge-setting]', '贴边 隐藏 吸附 悬浮球 edge hide'),
      ] : []),
      ...(desktopMonitor?.startupMode ? [target('settings.launch.label', '[data-startup-setting]', '启动模式 完整 协同 轻量 悬浮条 startup launch full combined lightweight')] : []),
      ...(desktopMonitor ? [target('settings.monitor', '[data-monitor-setting]', '桌面 悬浮条 监控 任务 托盘 HUD desktop monitor')] : []),
      ...(desktopMonitor?.createShortcut ? [target('settings.launch.shortcut', '[data-lightweight-shortcut]', '轻量模式 桌面快捷方式 lightweight desktop shortcut')] : []),
      target('settings.linkOpen.label', '[data-link-open-setting]', '链接 浏览器 网页 browser link'),
      target('settings.sounds.title', '[data-sound-settings]', '声音 音效 提醒 试听 音量 静音 子对话 木盒 任务完成 鸟鸣 蛙鸣 蒸汽朋克 黄铜 拨杆 发条 棘轮 蒸汽阀 sound volume mute alert preview bird frog wood brass steampunk ratchet valve'),
      target('settings.shortcuts', '[data-shortcuts]', '快捷键 全局搜索 键盘 keyboard bindings shortcuts'),
    ]),
    section('appearance', Palette, [
      target('settings.theme', '[data-themes]', '深色 浅色 系统 明暗 theme dark light'),
      target('settings.appearance.accentPreset', '[data-accent-cards]', '主题色 颜色 石墨 紫藤 竹青 赤陶 深海 accent color'),
      target('settings.type.title', '[data-typography]', '字号 字体 大小 文字 气泡 聊天 对话 正文 代码 界面 行距 行高 font size type spacing chat code'),
      target('settings.interfaceLanguage.label', '[data-interface-language-setting]', '语言 中文 英文 language locale'),
      target('settings.answerLanguage.label', '[data-answer-language-setting]', '语言 中文 英文 reply language'),
      target('settings.transparency.label', '[data-transparency]', '透明 玻璃 transparency opacity'),
      target('settings.glow.label', '[data-pointer-glow]', '鼠标 光斑 亮度 glow pointer'),
    ]),
    section('chat', MessageSquare, [
      target('settings.sendKey', '[data-send-key]', '发送 快捷键 回车 换行 ctrl enter shortcut send'),
      target('settings.suggestions.title', '[data-prompt-suggestion-setting]', '预测 建议 补全 推荐 下一句 tab suggestions'),
      target('settings.pureMode.title', '[data-pure-mode-setting]', '纯净 注入 pi pure mode'),
    ]),
    section('workspace', PanelsTopLeft, [
      target('settings.panes', '[data-pane-widths]', '面板 侧栏 列表 宽度 sidebar width layout'),
      target('nav.extensions', '[data-extensions-entry]', '技能 插件 工具 skills mcp tools extensions EasyRAG 研究工作台'),
      target('organize.automatic', '[data-auto-organize]', '会话 自动归档 空闲 工作树 清理 PR settle archive cleanup'),
    ]),
    section('schedules', CalendarClock, [], '定时 计划 自动化 最近运行 schedule cron automation'),
    section('archived', Archive),
  ] },
  { key: 'models', items: [
    section('login', KeyRound, [
      target('settings.section.models', '[data-model-catalog]', '模型列表 模型 刷新 缓存 refresh catalog'),
      target('settings.modelRoute.title', '[data-model-route-settings]', '模型与路由 自定义模型路由 route model routing'),
      target('settings.section.image', '[data-image-service]', '智谱 生图 图像 图片 画图 生成 绘图 尺寸 cogview zhipu image /image'),
      target('settings.login.agentCredentials', '[data-agent-credentials-title]', '账号与服务 登录 密钥 凭据 api key token cli login credentials accounts services'),
      target('settings.wbProfile.title', '[data-credential-row="workbuddy"]', 'workbuddy 版本 国内 国际 codebuddy'),
    ]),
    section('providers', Network, [
      target('service.sources', '[data-agent-sources]', '模型来源 共享模型 共享模型设置 订阅 OpenCode 切换 原有配置 原有登录 shared models shared model settings'),
      target('service.providers', '[data-shared-provider-settings]', 'API 服务商 模型服务商 模型服务 共享 密钥 服务商 provider openai anthropic deepseek API 套餐 第三方 model services'),
      target('service.manage', '[data-service-list]', '助手绑定 使用助手 模型来源 订阅 OpenCode 直接对话 Claude Code Codex Pi ZCode agent bindings'),
      target('service.fallback', '[data-service-fallback]', '自动 备用 fallback'),
      target('service.import', '[data-service-import]', '导入 已有配置 扫描 发现 服务商 配置文件 import discover'),
      target('service.add', '[data-provider-add]', '添加服务 预设 自定义 厂商 直接对话 百炼 火山方舟 智谱 小米 套餐 provider base url token plan coding plan'),
    ]),
  ] },
  { key: 'data', items: [
    section('memory', Lightbulb),
    section('knowledge', Database, [
      target('settings.kb.indexTitle', '[data-kb-index-section]', '索引 回填 重建 index rebuild'),
      target('settings.kb.page.sources', '[data-kb-sources-section]', '知识库 资料源 sources'),
      target('settings.kb.addSourceTitle', '.kb-source-catalog', '文件夹 笔记 文献 PDF'),
      target('settings.kb.kind.zotero', '[data-kb-kind="zotero"]', 'zotero.sqlite'),
      target('settings.kb.kind.endnote', '[data-kb-kind="endnote"]', '.enl'),
      target('settings.kb.kind.mendeley', '[data-kb-kind="mendeley"]', 'Mendeley Desktop'),
      target('settings.kb.kind.citavi', '[data-kb-kind="citavi"]', '.ctv6'),
      target('settings.kb.kind.notion', '[data-kb-kind="notion"]', 'notion.db'),
      target('settings.kb.kind.obsidian', '[data-kb-kind="obsidian"]', 'Obsidian Markdown'),
      target('settings.kb.kind.feishu', '[data-kb-kind="feishu"]', '飞书 应用密钥 只读授权 Feishu Lark App ID App Secret'),
      target('settings.kb.scopeTitle', '[data-kb-policy-section]', '知识库 范围 检索 scope'),
      target('settings.kb.excludedTitle', '[data-kb-excluded-section]', '知识库 排除 恢复 excluded'),
      target('settings.kb.toolTitle', '[data-kb-tool-section]', '知识库 主动检索 agent tools'),
    ]),
    section('permission', Shield, [
      target('settings.permission.groupRules', '[data-permission-rules-panel]', '权限 规则 命令 rules permission'),
      target('settings.permissionMgr.title', '[data-permission-mgr]', '权限 授权 撤销 permissions grants'),
      target('settings.remote.title', '[data-remote-approval]', '通知 远程审批 webhook 飞书 企业微信 钉钉 notifications approval'),
    ]),
  ] },
  { key: 'system', items: [
    section('collab', MonitorSmartphone, [
      target('remoteAccess.title', '[data-remote-access-settings], [data-hosted-connect-settings]', '远程 配对 手机 设备 访客分享 connect remote devices guest iOS Android'),
      target('sshHosts.title', '[data-ssh-hosts-summary]', 'ssh 主机 服务器 hosts'),
    ]),
    section('channels', Cable, [
      target('wechatSettings.title', '[data-wechat-binding]', '微信 私人助理 wechat'),
      target('settings.collab.interop', '[data-interop]', '多机协作 节点 互联 a2a agent'),
    ]),
    section('labs', FlaskConical, [
      target('settings.labs.evaluation', '[data-team-lab]', '评测 历史评测 四组 对照 盲评 评分 协作 实验室 labs team evaluation benchmark'),
    ]),
    section('about', Info, [
      target('settings.about.groupAbout', '[data-about-version-line]', '更新 版本 反馈 日志 update version feedback'),
      target('settings.about.privacyPromise', '[data-about-privacy]', '隐私 数据 privacy'),
    ]),
  ] },
] as const;

export const sections = groups.flatMap(group => [...group.items]);
export type SettingsSectionKey = typeof sections[number]['key'];
type Result = { item: typeof sections[number]; target?: Target };

export function SettingsNavigation({ current, onSelect, onClose, onBack }: {
  current: SettingsSectionKey;
  onSelect: (key: SettingsSectionKey, selector?: string) => void;
  onClose?: () => void;
  onBack?: () => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const { ref, el, overflowing } = useOverflowY<HTMLElement>();
  const text = query.trim().toLowerCase();
  const words = text.split(/\s+/);
  const matches = (value: string) => words.every(word => value.toLowerCase().includes(word));
  const results: Result[] = [];
  if (text) for (const item of sections) {
    const label = t(item.label);
    const hits = item.targets.filter(row => {
      if (row.label === 'settings.glow.label' || row.label === 'settings.transparency.label') {
        if (document.documentElement.dataset.clabGlass !== '1') return false;
      }
      return matches([label, t(row.label), row.terms].join(' '));
    });
    if (matches(label) || (!hits.length && matches([label, t(item.hint), item.terms].join(' ')))) results.push({ item });
    for (const hit of hits) {
      if (hit.label !== item.label && (t(hit.label) !== label || !matches(label))) results.push({ item, target: hit });
    }
  }
  const active = Math.min(index, results.length - 1);
  const clear = () => { setQuery(''); setIndex(0); };
  const select = ({ item, target }: Result) => {
    clear();
    input.current?.blur();
    onSelect(item.key, target?.selector);
  };
  useEffect(() => {
    if (!text) el?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    else el?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [el, current, text, active]);

  useEffect(() => {
    function find(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && !e.altKey && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
    }
    window.addEventListener('keydown', find);
    return () => window.removeEventListener('keydown', find);
  }, []);

  return <aside className="settings-rail" data-searching={text ? 'true' : undefined}
    onKeyDown={event => {
      if (event.key === 'Escape' && query) {
        event.stopPropagation(); event.preventDefault(); clear(); input.current?.focus();
      }
    }}>
    <div className="settings-top">
      {onBack && <button type="button" className="tc-icon-btn h-8 w-8" aria-label={t('settings.back')} title={t('settings.back')} onClick={onBack}>
        <ChevronLeft size={16} />
      </button>}
      <h1>{t('settings.title')}</h1>
      <SearchField className="settings-find" inputRef={input} type="text" role="combobox" aria-autocomplete="list" aria-expanded={!!text}
          label={t('settings.search')} aria-controls={text ? 'settings-results' : undefined}
          aria-activedescendant={text && active >= 0 ? 'settings-hit-' + active : undefined}
          value={query} onChange={value => { setQuery(value); setIndex(0); }}
          onKeyDown={e => {
            if (!text || e.nativeEvent.isComposing || active < 0) return;
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault(); setIndex((active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
            } else if (e.key === 'Enter') { e.preventDefault(); select(results[active]); }
          }} />
      {onClose && <button type="button" className="tc-icon-btn size-8" aria-label={t('settings.close')} title={t('settings.close')}
        onClick={onClose} data-settings-close><X size={16} /></button>}
    </div>
    {!text && <div className="settings-mobile-section">
      <EnumSelect<SettingsSectionKey> label={t('settings.sections')} align="start" size="field" value={current}
        triggerAttrs={{ 'data-settings-jump': '' }}
        options={sections.map(({ key, label, Icon }) => ({ value: key, label: t(label), Icon }))}
        onChange={key => onSelect(key)} />
    </div>}
    <nav ref={ref} aria-label={t('settings.sections')} className="settings-sections tc-scroll-fade" data-fade={overflowing ? '1' : undefined}>
      {text ? <div id="settings-results" role="listbox" aria-label={t('settings.search')}>
        {results.map(({ item, target }, i) => <button type="button" key={item.key + (target?.label ?? '')}
          role="option" aria-selected={active === i} tabIndex={-1} id={'settings-hit-' + i}
          onClick={() => select({ item, target })}>
          <item.Icon size={16} aria-hidden />
          <span>{t(target?.label ?? item.label)}{target && <small>{t(item.label)}</small>}</span>
        </button>)}
        {!results.length && <p role="status">{t('settings.noResults')}</p>}
      </div> : groups.map(group => <div key={group.key} data-settings-group={group.key}>
        <div className="settings-group-name">{t(`settings.group.${group.key}`)}</div>
        {group.items.map(item => <button key={item.key} type="button" title={t(item.hint)} data-settings-section={item.key}
          aria-current={current === item.key ? 'page' : undefined} onClick={() => select({ item })}>
          <item.Icon size={16} aria-hidden />
          <span>{t(item.label)}</span>
        </button>)}
      </div>)}
    </nav>
  </aside>;
}
