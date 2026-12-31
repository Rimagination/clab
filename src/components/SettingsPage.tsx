import { useRef, useState, useEffect, useLayoutEffect, useCallback, type CSSProperties, type ReactNode } from 'react';
import { SettingsNavigation, sections, type SettingsSectionKey } from './SettingsNavigation';
import { desktopMonitor } from '../monitor/bridge';
import type { StartupMode, MonitorPreferences, MinimizeBehavior } from '../../shared/desktop-monitor';
import { WorkspaceSettings } from './WorkspaceSettings';
import { TeamLab } from './TeamLab';
import { bootPref, pushPrefs, modifierRequiredForSend, saveSendWithModifier, saveOnDemandAgents } from '../prefs';
import './settings-page.css';
import { useSearchParams } from 'react-router-dom';
import { PageScroll } from './PageShell';
import { emitEnvChanged } from '../lib/credentialEvents';
import { 
  Input, 
  Button, 
  MessagePlugin,
  Loading,
  Link,
  Tag,
  Switch
} from 'tdesign-react';
import { AppWindow, PanelsTopLeft, PanelTop, Globe, Monitor, Sun, Moon, Trash2, Check, CircleCheck, CircleX, RefreshCw, Minimize2 } from 'lucide-react';
import { EnumSelect } from './EnumSelect';
import { TypographySettings } from './TypographySettings';
import { SoundSettings } from './SoundSettings';
import { SettingDisclosure } from './SettingDisclosure';
import { ImageSettings } from './ImageSettings';
import { InfoHint } from './InfoHint';
import { AgentCredentialSettings } from './AgentCredentialSettings';
import { WorkbuddyProfileSettings } from './WorkbuddyProfileSettings';
import { type LinkOpenMode, readLinkOpenMode, saveLinkOpenMode } from '../answer/linkRouter';
import { type AnswerLanguage, readAnswerLanguage, saveAnswerLanguage } from '../answerLanguage';
import {
  useTranslation,
  readInterfaceLanguage,
  saveInterfaceLanguage,
  type InterfaceLanguage,
  type MessageKey,
} from '../i18n';
import { SharedProviderSettings } from './SharedProviderSettings';
import { ModelCatalogSettings } from './ModelCatalogSettings';
import { ModelRouteSettings } from './ModelRouteSettings';
import { MemoryPanel } from './MemoryPanel';
import { KbSettingsPanel } from './kb/KbSettingsPanel';
import { PermissionRulesPanel } from './PermissionRulesPanel';
import { ProfilePanel } from './ProfilePanel';
import { PureModeSetting } from './PureModeSetting';
import { PromptSuggestionSetting } from './PromptSuggestionSetting';
import { CollaborationPanel } from './CollaborationPanel';
import { RemoteAccessPanel } from './RemoteAccessPanel';
import { WechatBinding } from './WechatBinding';
import AboutPanel from './AboutPanel';
import { ThemePreference, RegisteredAgent, type Session } from '../types';
import {
  TRANSPARENCY_DEFAULT,
  TRANSPARENCY_MAX,
  TRANSPARENCY_MIN,
  readTransparency,
  saveTransparency,
  GLOW_SIZE_MIN,
  GLOW_SIZE_MAX,
  GLOW_BRIGHT_MIN,
  GLOW_BRIGHT_MAX,
  GLOW_BRIGHT_DEFAULT,
  readGlow,
  saveGlow,
  currentGlowSize,
  themeGlowSize,
  type GlowPrefs,
} from '../uiPrefs';
import { api } from '../api';
import { ACCENT_PRESET_OPTIONS, useAccentPreset } from '../accentPreset';

interface SettingsPageProps {
  sessions: Session[];
  scheduleSettings: ReactNode;
  archivedChats: ReactNode;
  registeredAgents: RegisteredAgent[];
  hiddenAgents: RegisteredAgent[];
  onViewAgent: (agentId: string, section?: 'login') => void;
  currentSessionId?: string;
  /** 当前主题偏好（跟随系统 / 浅色 / 深色） */
  themePreference: ThemePreference;
  onThemePreferenceChange: (next: ThemePreference) => void;
  /**
   * Agent 凭据保存/清除后触发。
   *
   * 后端在保存时会立刻重探该 Agent，但名册数据在前端是**另一份**状态，
   * 不重新拉一次的话，通讯录里那个 Agent 还挂着「未登录」——用户会以为
   * 保存没生效。由 App 传 `registry.load` 进来。
   */
  onCredentialsSaved?: () => void;
  onStartAgentChat?: (agent: RegisteredAgent) => void;
  /**
   * 模型清单刷新成功后触发。
   *
   * 与 `onCredentialsSaved` 是两回事：那边刷的是「名册/登录态」，这边刷的是
   * 「模型菜单」。模型列表在 App 里是独立的一份 state（按 currentAgentId 拉），
   * 不通知它重取的话，用户点完刷新、关掉设置，菜单还是旧的 —— 那这个按钮
   * 就只是个安慰剂。
   */
  onModelsRefreshed?: () => void;
  /** 单栏（窄屏）模式下返回列表；宽屏不传 */
  onBack?: () => void;
  /**
   * A37：关闭设置弹窗。
   *
   * 设置弹窗右上角的关闭操作。
   */
  onClose?: () => void;
}

/** 主题偏好的三选一。文案要说清「跟随系统」和「固定」的区别，否则用户
 *  分不清前两栏到底会不会随系统变。 */
const THEME_OPTIONS: Array<{
  value: ThemePreference;
  labelKey: MessageKey;
  hintKey: MessageKey;
  Icon: typeof Monitor;
}> = [
  {
    value: 'system',
    labelKey: 'settings.appearance.themeSystem',
    hintKey: 'settings.appearance.themeSystemHint',
    Icon: Monitor,
  },
  {
    value: 'light',
    labelKey: 'settings.appearance.themeLight',
    hintKey: 'settings.appearance.themeLightHint',
    Icon: Sun,
  },
  {
    value: 'dark',
    labelKey: 'settings.appearance.themeDark',
    hintKey: 'settings.appearance.themeDarkHint',
    Icon: Moon,
  },
];

type LoginMethod = 'env' | 'cli' | 'none';

interface LoginStatus {
  isLoggedIn: boolean;
  checking: boolean;
  method?: LoginMethod;
  envConfigured?: boolean;
  cliConfigured?: boolean;
  error?: string;
  apiKey?: string;
  envVars?: {
    apiKey?: string;
    authToken?: string;
    internetEnv?: string;
    baseUrl?: string;
  };
}

/**
 * T5-3：「打开登录终端」的目标条目。
 *
 * 登录代管终端按 agentId 找定义表里的 `login` 命令（server/agents/loginRunner.ts）。
 * `workbuddy` 目前没有已核实的 CLI 登录命令（定义表只有 opencode 收录了 login），
 * 点开后终端会如实显示服务端返回的错误，而不是装作登录可用。
 * 这里只提供名册同构的最小条目——对话框本身只消费 `agent.id`。
 */
const WORKBUDDY_TERMINAL_AGENT: RegisteredAgent = {
  id: 'workbuddy',
  name: 'WorkBuddy',
  kind: 'sdk',
  capabilities: [],
  status: { availability: 'unknown', installed: false, probedAt: '' },
};

/**
 * T3-1 / T4-1 / T5-1：组间通栏分割线。
 *
 * 拆组后「组与组的边界」不能再靠留白猜——效果图里是一条通栏细线 +
 * 下一组的组标题。颜色走导航同款 --tc-divider（比控件轮廓 --tc-edge-strong
 * 低一档：它分隔的是内容块，不是控件）。
 */
function GroupDivider() {
  return (
    <div
      role="separator"
      aria-hidden
      className="my-6"
      style={{ borderTop: '1px solid var(--tc-divider)' }}
    />
  );
}

export function SettingsPage({
  sessions, scheduleSettings, archivedChats,
  registeredAgents,
  hiddenAgents,
  onViewAgent,
  currentSessionId,
  themePreference,
  onThemePreferenceChange,
  onCredentialsSaved,
  onStartAgentChat,
  onModelsRefreshed,
  onBack,
  onClose
}: SettingsPageProps) {
  const { t } = useTranslation();
  const [accentPreset, setAccentPreset] = useAccentPreset();
  const [settingsParams, setSettingsParams] = useSearchParams();
  const credentialTarget = settingsParams.get('agent');
  const raw = settingsParams.get('section');
  const serviceLink = settingsParams.get('shared') === '1' || settingsParams.has('provider');
  const requested = serviceLink ? 'providers' : raw === 'language' ? 'appearance' : raw === 'image' || raw === 'models' ? 'login' : raw || (credentialTarget ? 'login' : 'profile');
  const [providerView, resetProviderView] = useState(0);
  const current = sections.find(item => item.key === requested) ?? sections[0];
  const section = current.key;
  const nativeModels = section === 'login' && raw === 'models';
  const [target, setTarget] = useState<{ section: SettingsSectionKey; selector: string }>();
  const [modifiedSend, setModifiedSend] = useState(modifierRequiredForSend);
  const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';
  const setSection = (key: SettingsSectionKey, selector?: string) => {
    if (key === 'providers' && section === key) resetProviderView(i => i + 1);
    setTarget(selector ? { section: key, selector } : undefined);
    if (key === 'login' && (selector === '[data-model-catalog]' || selector === '[data-model-route-settings]'))
      setSettingsParams({ section: 'models' });
    else if (key === 'providers' && selector === '[data-agent-sources]') setSettingsParams({ section: 'providers', sources: '1' });
    else if (key !== section || settingsParams.size > 1 || raw === 'image' || nativeModels) setSettingsParams(key === 'profile' ? {} : { section: key });
    else if (!selector) panelScrollRef.current?.scrollTo(0, 0);
  };
  // 登录状态
  const [loginStatus, setLoginStatus] = useState<LoginStatus>({
    isLoggedIn: false,
    checking: true,
  });

  const panelScrollRef = useRef<HTMLDivElement | null>(null);
  
  // 环境变量配置
  const [showEnvConfig, setShowEnvConfig] = useState(false);
  const [envConfig, setEnvConfig] = useState({
    apiKey: '',
    authToken: '',
    internetEnv: '' as '' | 'internal' | 'iOA',
    baseUrl: '',
  });
  const [savingEnv, setSavingEnv] = useState(false);

  // 检查登录状态
  const checkLoginStatus = useCallback(async () => {
    setLoginStatus(prev => ({ ...prev, checking: true, error: undefined }));
    
    try {
      const response = await api.get('/api/check-login');
      const data = await response.json();
      
      setLoginStatus({
        isLoggedIn: data.isLoggedIn,
        checking: false,
        method: data.method,
        envConfigured: data.envConfigured,
        cliConfigured: data.cliConfigured,
        error: data.error,
        apiKey: data.apiKey,
        envVars: data.envVars,
      });
    } catch (error: any) {
      setLoginStatus({
        isLoggedIn: false,
        checking: false,
        error: error?.message || t('settings.login.checkFailed'),
      });
    }
  }, [t]);
  
  // 保存环境变量配置
  const saveEnvConfig = async () => {
    // 至少需要配置一个有效的值
    const hasAnyConfig = envConfig.apiKey.trim() || envConfig.authToken.trim();
    if (!hasAnyConfig) {
      MessagePlugin.warning(t('settings.login.needKey'));
      return;
    }
    
    setSavingEnv(true);
    try {
      const response = await api.post('/api/save-env-config', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiKey: envConfig.apiKey.trim() || undefined,
          authToken: envConfig.authToken.trim() || undefined,
          internetEnv: envConfig.internetEnv || undefined,
          baseUrl: envConfig.baseUrl.trim() || undefined,
        }),
      });
      
      const data = await response.json();
      
      if (data.success) {
        MessagePlugin.success(data.message);
        setShowEnvConfig(false);
        setEnvConfig({ apiKey: '', authToken: '', internetEnv: '', baseUrl: '' });
        // 重新检查登录状态
        checkLoginStatus();
        // #16：服务端已 invalidateAllModelCaches，前端清单/账号卡也要跟着重拉，
        // 否则界面还挂着旧环境变量推出来的模型清单。
        emitEnvChanged();
      } else {
        MessagePlugin.error(data.error || t('settings.login.saveFailed'));
      }
    } catch (error: any) {
      MessagePlugin.error(error?.message || t('settings.login.saveFailed'));
    } finally {
      setSavingEnv(false);
    }
  };

  /**
   * 从「获取」卡片跳过来时定位到那条凭据行（A71）。
   *
   * 入口是 `/settings?agent=doubao`。凭据列表是异步拉的，所以这里轮询找元素
   * （最多 2 秒），找到就滚到中间并展开那一行 —— 只把用户送到设置页、
   * 让他自己在几行里找，等于把「快捷」丢掉一半。
   *
   * 找不到就什么都不做：**不弹「找不到」的提示**。用户看到的仍是一个正常的
   * 设置页，而不是一条莫名其妙报错。
   */
  useEffect(() => {
    if (!credentialTarget) return;
    const target = CSS.escape(credentialTarget);
    let tries = 0;
    let timer: number | undefined;
    const tryFind = () => {
      const row = document.querySelector<HTMLElement>(`[data-credential-row="${target}"]`);
      if (row) {
        row.scrollIntoView({ block: 'center', behavior: 'smooth' });
        const toggle = row.querySelector<HTMLElement>(`[data-credential-toggle="${target}"]`);
        if (toggle && toggle.getAttribute('aria-expanded') === 'false') toggle.click();
        return;
      }
      if (tries++ < 20) timer = window.setTimeout(tryFind, 100);
    };
    timer = window.setTimeout(tryFind, 120);
    return () => {
      if (timer) window.clearTimeout(timer);
    };
  }, [credentialTarget]);

  useLayoutEffect(() => {
    if (panelScrollRef.current) panelScrollRef.current.scrollTop = 0;
  }, [section, nativeModels]);

  // A search hit can be inside a disclosure, or arrive after an async settings request.
  useEffect(() => {
    const panelScrollEl = panelScrollRef.current;
    if (!panelScrollEl || !target) return;
    if (section !== target.section) { setTarget(undefined); return; }
    const reveal = () => {
      const row = panelScrollEl.querySelector<HTMLElement>(target.selector);
      if (!row) return false;
      const hiddenPage = row.closest<HTMLElement>('[data-kb-view][hidden]');
      if (hiddenPage) {
        panelScrollEl.querySelector<HTMLButtonElement>(`[data-kb-page="${hiddenPage.dataset.kbView}"]`)?.click();
        return false;
      }
      if (row.closest('.kb-source-home[hidden]')) {
        panelScrollEl.querySelector<HTMLButtonElement>('.kb-source-back')?.click();
        return false;
      }
      const details = row.closest('details');
      if (details) details.open = true;
      row.querySelector<HTMLButtonElement>('[data-credential-toggle][aria-expanded="false"]')?.click();
      const focus = details?.querySelector('summary') ?? row;
      if (!focus.hasAttribute('tabindex') && !focus.matches('button, input, summary')) focus.tabIndex = -1;
      focus.focus({ preventScroll: true });
      focus.scrollIntoView({ block: details || row.offsetHeight > panelScrollEl.clientHeight ? 'start' : 'nearest', inline: 'nearest' });
      focus.classList.remove('settings-match');
      void focus.offsetWidth;
      focus.classList.add('settings-match');
      setTarget(undefined);
      return true;
    };
    if (reveal()) return;
    const observer = new MutationObserver(() => { if (reveal()) observer.disconnect(); });
    observer.observe(panelScrollEl, { childList: true, subtree: true, attributeFilter: ['hidden'] });
    return () => observer.disconnect();
  }, [section, target]);


  const workbuddyContent = section === 'login' && (
    <div className="space-y-4" data-workbuddy-credentials>
      <div className="mb-2 flex items-center gap-3">
        {loginStatus.checking ? (
          <>
            <Loading size="small" />
            <span style={{ color: 'var(--td-text-color-secondary)' }}>
              {t('settings.login.checking')}
            </span>
          </>
        ) : loginStatus.isLoggedIn ? (
          <>
            <CircleCheck
              size={20}
              style={{ color: 'var(--td-success-color)' }}
            />
            <span style={{ color: 'var(--td-text-color-primary)' }}>
              {t('settings.login.statusLine', { status: t('settings.login.detected') })}
            </span>
            <Tag size="small" variant="outline">
              {loginStatus.method === 'env' ? t('settings.login.methodEnv') : t('settings.login.methodCli')}
            </Tag>
            {loginStatus.method === 'env' && loginStatus.apiKey && (
              <span
                className="text-sm font-mono"
                style={{ color: 'var(--td-text-color-secondary)' }}
              >
                {loginStatus.apiKey}
              </span>
            )}
          </>
        ) : (
          <>
            <CircleX
              size={20}
              style={{ color: 'var(--td-text-color-placeholder)' }}
            />
            <span style={{ color: 'var(--td-text-color-secondary)' }}>
              {t('settings.login.statusLine', { status: t('settings.login.notLoggedIn') })}
            </span>
          </>
        )}
      </div>
      {/* 环境变量配置 */}
      <div className="mb-6">
        {/* A115（需求「设置页的菜单文字高亮、提高对比度」）：
            子标题原来是 secondary(#737373)，压在 #f5f5f5 上约 3.6:1，
            比正文虚一档。提到 primary，与分区标题同一刻度。 */}
        <h3
          className="text-sm font-medium mb-3"
          style={{ color: 'var(--td-text-color-primary)' }}
        >
          {t('settings.login.method1')}
        </h3>

        {showEnvConfig ? (
          <div className="space-y-3">
            {/* A137：这 4 个字段是**表单**（带 label、两列网格、要往里填东西），
                走 32 档；原来 24，与同屏「模型清单」的 32 输入框并排时像没做完。
                下面「保存/取消」是它们的伴生按钮，跟着输入框走同一档 ——
                同一行里 32 输入 + 24 按钮是最容易被看成 bug 的组合。
                列表行内的圆形「编辑/删除」不动（那是行内动作，24 是对的）。 */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label
                  className="text-xs block mb-1"
                  style={{ color: 'var(--td-text-color-placeholder)' }}
                >
                  CODEBUDDY_API_KEY
                </label>
                <Input
                  type="password"
                  value={envConfig.apiKey}
                  onChange={(v) => setEnvConfig(prev => ({ ...prev, apiKey: v as string }))}
                  placeholder={t('settings.login.apiKeyPlaceholder')}
                />
              </div>
              <div>
                <label
                  className="text-xs block mb-1"
                  style={{ color: 'var(--td-text-color-placeholder)' }}
                >
                  CODEBUDDY_AUTH_TOKEN
                </label>
                <Input
                  type="password"
                  value={envConfig.authToken}
                  onChange={(v) => setEnvConfig(prev => ({ ...prev, authToken: v as string }))}
                  placeholder={t('settings.login.authTokenPlaceholder')}
                />
              </div>
              <div>
                <label
                  className="text-xs block mb-1"
                  style={{ color: 'var(--td-text-color-placeholder)' }}
                >
                  CODEBUDDY_INTERNET_ENVIRONMENT
                </label>
                <EnumSelect<'' | 'internal' | 'iOA'> label="CODEBUDDY_INTERNET_ENVIRONMENT" size="field"
                  value={envConfig.internetEnv}
                  onChange={internetEnv => setEnvConfig(prev => ({ ...prev, internetEnv }))}
                  options={[
                    { label: t('settings.login.internetEnvPlaceholder'), value: '' },
                    { label: 'internal', value: 'internal' },
                    { label: 'iOA', value: 'iOA' },
                  ]}
                />
              </div>
              <div>
                <label
                  className="text-xs block mb-1"
                  style={{ color: 'var(--td-text-color-placeholder)' }}
                >
                  CODEBUDDY_BASE_URL
                </label>
                <Input
                  value={envConfig.baseUrl}
                  onChange={(v) => setEnvConfig(prev => ({ ...prev, baseUrl: v as string }))}
                  placeholder={t('settings.login.baseUrlPlaceholder')}
                />
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Button
                theme="primary"
                onClick={saveEnvConfig}
                loading={savingEnv}
              >
                {t('settings.login.save')}
              </Button>
              <Button
                variant="text"
                onClick={() => {
                  setShowEnvConfig(false);
                  setEnvConfig({ apiKey: '', authToken: '', internetEnv: '', baseUrl: '' });
                }}
              >
                {t('settings.common.cancel')}
              </Button>
              <span
                className="text-xs"
                style={{ color: 'var(--td-text-color-placeholder)' }}
              >
                {t('settings.login.processOnly')}
              </span>
            </div>
          </div>
        ) : (
          <Button
            variant="outline"
            onClick={() => setShowEnvConfig(true)}
          >
            {t('settings.login.configureEnv')}
          </Button>
        )}
      </div>

      {/* CLI 登录（T5-3：加「打开登录终端」主按钮；文档链接降为次级文字链） */}
      <div>
        {/* A115：同「环境变量」，子标题提到 primary 提高对比度 */}
        <h3
          className="text-sm font-medium mb-3"
          style={{ color: 'var(--td-text-color-primary)' }}
        >
          {t('settings.login.method2')}
        </h3>
        <div className="flex items-center gap-3">
          <code
            className="px-3 py-1.5 rounded text-sm"
            style={{
              backgroundColor: 'var(--td-bg-color-component)',
              color: 'var(--td-text-color-primary)'
            }}
          >
            codebuddy
          </code>
          <Link
            href="https://www.codebuddy.ai/docs/zh/cli/settings"
            target="_blank"
            theme="default"
            size="small"
          >
            {t('settings.login.viewDocs')}
          </Link>
        </div>
        <div className="mt-3">
          {/* T5-3 修正（2026-11-19 用户实测）：WorkBuddy 无已核实的 CLI 登录命令
             （login 表仅收录 opencode）——对它开登录终端会回退 spawn opencode ENOENT，
             且浏览器 OAuth 完成后 CLI keyblob 并不刷新（实测 keyblob 停留在 11-09）。
             WorkBuddy 的登录路径 = 桌面客户端登录态共享，改为指引文案。 */}
          <div
            className="text-xs leading-relaxed"
            style={{ color: 'var(--td-text-color-secondary)' }}
            data-wb-login-guide
          >
            {t('settings.login.workbuddyGuide')}
          </div>
        </div>
      </div>

      {loginStatus.error && !loginStatus.isLoggedIn && (
        <div
          className="text-xs mt-4"
          style={{ color: 'var(--td-text-color-placeholder)' }}
        >
          {loginStatus.error}
        </div>
      )}

      {/* ── WorkBuddy 产品版本（A211）────────────────────────────
          官方把国内版 / 国际版安装程序合并后，活跃数据根会在
          .workbuddy 与 .workbuddy-ai 之间换；应用仍读旧目录就是 401，
          而「在桌面端重新登录」只刷新新目录，构成无效循环。
          它是排查登录问题的第一站，也是恢复话术指向的落点。
          T5-1：归入组一「WorkBuddy 登录」。 */}
      <div className="mt-8" data-workbuddy-profile-section>
        <h3
          className="tc-section-title mb-3 flex items-center gap-1.5"
          style={{ color: 'var(--td-text-color-primary)' }}
        >
          {t('settings.wbProfile.title')}
          <InfoHint
            label={t('settings.wbProfile.hintLabel')}
            text={t('settings.wbProfile.hint')}
          />
        </h3>
        <WorkbuddyProfileSettings onChanged={() => {
          onCredentialsSaved?.();
          void checkLoginStatus();
        }} />
      </div>
    </div>
  );

  return (
    <div className="settings-shell">
      <SettingsNavigation current={section} onSelect={setSection} onClose={onClose} onBack={onBack} />
      <div className="settings-content">
        {section === 'schedules' ? scheduleSettings : <>
        <header className="settings-heading">
          <h2 id="settings-heading">{t(current.label)}</h2>
        </header>
        <PageScroll scrollRef={panelScrollRef} className="settings-scroll" role="region" aria-labelledby="settings-heading">
          <div className="settings-body" data-settings-panel={section}>
        {section === 'login' && (
          <div className="settings-purpose">
            <div className="ms-tabs" role="group" aria-label={t(current.label)}>
              <button type="button" aria-pressed={!nativeModels} onClick={() => setSection('login')}>{t('settings.accountTab')}</button>
              <button type="button" data-native-models-tab aria-pressed={nativeModels}
                onClick={() => setSettingsParams({ section: 'models' })}>{t('settings.section.models')}</button>
            </div>
            <p>{t(nativeModels ? 'settings.section.modelsHint' : 'settings.accountHint')}</p>
          </div>
        )}

        {section === 'profile' && <>
          <ProfilePanel />
          <section>
            <h2 className="tc-section-title">{t('settings.appearance.groupWindow')}</h2>
            <div className="clab-setting-surface settings-enums">
              <CloseBehaviorSetting />
              {desktopMonitor?.preferences && <FoldSettings />}
              {desktopMonitor?.startupMode && <StartupSetting />}
              {desktopMonitor && <MonitorSetting />}
              {desktopMonitor?.createShortcut && <LightweightShortcut create={desktopMonitor.createShortcut} />}
              <LinkOpenModeSetting />
              <AgentConnectionSetting />
              <TaskPreference name="keepAwakeWhileWorking" />
              <TaskPreference name="resumeInterruptedRuns" />
            </div>
          </section>
          <SoundSettings />
          <section data-shortcuts>
            <h2 className="tc-section-title">{t('settings.shortcuts')}</h2>
            <div className="clab-setting-surface">
              {[[t('settings.globalSearch'), 'K'], [t('settings.openSettings'), ','], [t('settings.search'), 'F']].map(([label, key]) =>
                <div className="clab-setting-row" key={key}>
                  <span>{label}</span><span className="settings-keys"><kbd>{mod}</kbd><kbd>{key}</kbd></span>
                </div>)}
            </div>
          </section>
        </>}
        {section === 'chat' && <>
          <section data-send-key>
            <h2 className="tc-section-title">{t('settings.input')}</h2>
            <div className="clab-setting-surface">
              <div className="clab-setting-row">
                <div className="clab-setting-row__text">
                  <h3 className="clab-setting-row__heading">{t('settings.sendKey')}</h3>
                  <p className="clab-setting-row__hint">{t(modifiedSend ? 'settings.enterNewline' : 'settings.shiftNewline')}</p>
                </div>
                <EnumSelect label={t('settings.sendKey')} value={modifiedSend ? 'modifier' : 'enter'}
                  options={[{ value: 'enter', label: 'Enter' }, { value: 'modifier', label: mod + ' + Enter' }]}
                  onChange={value => { saveSendWithModifier(value === 'modifier'); setModifiedSend(value === 'modifier'); }} />
              </div>
            </div>
          </section>
          <PromptSuggestionSetting />
          <PureModeSetting />
        </>}
        {section === 'workspace' && <WorkspaceSettings />}
        {section === 'archived' && archivedChats}
        {section === 'memory' && <MemoryPanel />}
        {section === 'knowledge' && <KbSettingsPanel />}

        {/* ── 权限门禁（A40）────────────────────────────────────
            紧挨着「记忆」：两者都是「跨会话的行为配置」，区别是
            记忆喂给模型，门禁管着模型**能不能动手**。
            2026-11-12 变体 A 追加「权限管理」：持久授权可查可撤销 ——
            「永久允许」一旦落库，必须有开关，否则就是一个没有开关的放大器。
            T3-1（P0）：拆为三个职责区（自定义规则 / 持久授权 / 通知渠道配置），
            组间通栏分割线 + 组标题；规则文件路径挪到分区页脚（T3-2）。 */}
        {section === 'permission' && (
          <>
            <PermissionRulesPanel />
            <GroupDivider />
            <PermissionGrantsSection />
            <GroupDivider />
            {/* A228：远程审批。管的是同一件事的「人不在场」那一半 ——
                门禁决策仍走本机，这里只是把请求递到手机上 */}
            <RemoteApprovalSection />
          </>
        )}

        {section === 'appearance' && <>
          <section>
            <h2 className="tc-section-title">{t('settings.theme')}</h2>
            <div className="settings-themes" data-themes>
              {THEME_OPTIONS.map(({ value, labelKey, hintKey, Icon }) => (
                <button key={value} type="button" onClick={() => onThemePreferenceChange(value)}
                  aria-pressed={themePreference === value} data-theme-option={value} title={t(hintKey)}>
                  <span className="settings-preview" aria-hidden><span /><span /></span>
                  <span className="settings-choice"><Icon size={14} />{t(labelKey)}
                    {themePreference === value && <Check size={14} data-theme-check aria-hidden />}
                  </span>
                </button>
              ))}
            </div>
            <div className="settings-accent-title">
              <h3 className="tc-section-title">{t('settings.appearance.accentPreset')}</h3>
              <InfoHint label={t('settings.appearance.accentPreset')} text={t('settings.appearance.accentPresetHint')} />
            </div>
            <div data-accent-cards>
              {ACCENT_PRESET_OPTIONS.map(({ value, labelKey, swatch }) => (
                <button key={value} type="button" onClick={() => setAccentPreset(value)} aria-pressed={accentPreset === value}
                  title={t(labelKey)} data-accent-option={value}>
                  <span className="settings-swatch" style={{ backgroundColor: swatch }} aria-hidden>
                    {accentPreset === value && <Check size={14} data-accent-check />}
                  </span>
                  {t(labelKey)}
                </button>
              ))}
            </div>
          </section>
          <TypographySettings />
          <section>
            <h2 className="tc-section-title">{t('settings.section.language')}</h2>
            <div className="clab-setting-surface settings-enums">
              <InterfaceLanguageSetting />
              <AnswerLanguageSetting />
            </div>
          </section>
          {document.documentElement.dataset.clabGlass === '1' && <section>
            <h2 className="tc-section-title">{t('settings.effects')}</h2>
            <div className="clab-setting-surface settings-effects"><AppearanceSliders /></div>
          </section>}
        </>}

        {section === 'providers' && (
          <SharedProviderSettings key={providerView} onSaved={onCredentialsSaved} onLogin={id => onViewAgent(id, 'login')}
            initialSources={settingsParams.get('sources') === '1'} targetId={settingsParams.get('provider')} />
        )}

        {section === 'login' && !nativeModels && (
          <div data-agent-credentials-section>
            {raw === 'image' && <ImageSettings initiallyOpen />}
            <AgentCredentialSettings
              key={credentialTarget}
              agents={registeredAgents}
              hiddenAgents={hiddenAgents}
              onViewAgent={onViewAgent}
              onSaved={onCredentialsSaved}
              onStartChat={onStartAgentChat}
              onOpenWorkbuddy={checkLoginStatus}
              workbuddyStatus={loginStatus.checking ? t('settings.login.checking')
                : t(loginStatus.isLoggedIn ? 'settings.login.detected' : 'settings.login.notLoggedIn')}
              workbuddyContent={workbuddyContent}
            >
              {raw !== 'image' && <ImageSettings initiallyOpen={false} />}
            </AgentCredentialSettings>
          </div>
        )}

        {/* ── 模型清单 ────────────────────────────────────────────
            模型菜单是运行时枚举出来的（CLI / SDK），缓存 24 小时。这一节把
            「枚举到几条、上次什么时候、从哪来」摆出来，并给一个手动刷新 ——
            否则用户碰到「官方上新了但菜单里没有」时完全没有抓手。
            T1-1：内容区大标题取消；原挂在标题旁的 ⓘ 说明降为表格下方一行小字。 */}
        {nativeModels && (
        <div className="space-y-8">
          <ModelCatalogSettings agents={registeredAgents} onRefreshed={onModelsRefreshed} />
          {/* 用户登记的自定义 provider/model 路由。保存/删除走事件总线
              让聊天模型菜单立即重取。 */}
          <ModelRouteSettings />
        </div>
        )}

        {section === 'collab' && <RemoteAccessPanel sessionId={currentSessionId} />}
        {section === 'labs' && <TeamLab sessions={sessions} currentSessionId={currentSessionId} agents={registeredAgents} />}
        {section === 'channels' && <>
          <div className="clab-setting-surface settings-wechat"><WechatBinding /></div>
          <SettingDisclosure data-interop className="clab-setting-surface" label={t('settings.collab.interop')}>
            <CollaborationPanel />
          </SettingDisclosure>
        </>}

        {section === 'about' && <AboutPanel />}
          </div>
        </PageScroll>
        </>}
      </div>
    </div>
  );
}

function FoldSettings() {
  const { t } = useTranslation();
  const [prefs, setPrefs] = useState<MonitorPreferences>();
  const [busy, setBusy] = useState(false);
  async function configure(patch?: Partial<MonitorPreferences>) {
    setBusy(true);
    try {
      const next = await desktopMonitor?.preferences(patch);
      if (!next) throw new Error();
      setPrefs(next);
    } catch { MessagePlugin.error(t('settings.fold.error')); }
    finally { setBusy(false); }
  }
  useEffect(() => { void configure(); }, []);
  const options = [
    { value: 'taskbar', label: t('settings.fold.taskbar'), Icon: AppWindow },
    { value: 'tray', label: t('settings.closeBehavior.tray'), Icon: Minimize2 },
    { value: 'auto', label: t('settings.fold.auto'), Icon: PanelTop },
  ] as const;
  return <>
    <div className="clab-enum-setting" data-minimize-setting>
      <div className="clab-enum-setting__row">
        <div className="clab-enum-setting__text">
          <div className="clab-enum-setting__label" id="minimize-label">{t('settings.fold.label')}</div>
          <div className="mt-1 text-xs text-[var(--td-text-color-secondary)]">{t('settings.fold.hint')}</div>
        </div>
        <EnumSelect id="minimize-mode" labelledBy="minimize-label" options={options} disabled={!prefs || busy}
          value={prefs?.minimize ?? 'auto'} optionAttrs={value => ({ 'data-minimize-mode': value })}
          onChange={(minimize: MinimizeBehavior) => configure({ minimize })} />
      </div>
    </div>
    <div className="clab-enum-setting" data-edge-setting>
      <div className="clab-enum-setting__row">
        <div className="clab-enum-setting__text">
          <div className="clab-enum-setting__label">{t('settings.fold.edge')}</div>
          <div className="mt-1 text-xs text-[var(--td-text-color-secondary)]">{t('settings.fold.edgeHint')}</div>
        </div>
        <Switch className="tc-switch-hit" aria-label={t('settings.fold.edge')} disabled={!prefs || busy}
          value={!!prefs?.edgeHide} onChange={value => configure({ edgeHide: !!value })} />
      </div>
    </div>
  </>;
}

function StartupSetting() {
  const { t } = useTranslation();
  const [mode, setMode] = useState<StartupMode>();
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    void desktopMonitor?.startupMode().then(value => {
      if (value) setMode(value);
      else MessagePlugin.error(t('settings.launch.error'));
    }).catch(() => MessagePlugin.error(t('settings.launch.error')));
  }, [t]);
  const options = [
    { value: 'full', label: t('settings.launch.full'), hint: t('settings.launch.fullHint'), Icon: AppWindow },
    { value: 'combined', label: t('settings.launch.combined'), hint: t('settings.launch.combinedHint'), Icon: PanelsTopLeft },
    { value: 'lightweight', label: t('settings.launch.lightweight'), hint: t('settings.launch.lightweightHint'), Icon: Minimize2 },
  ] as const;
  async function change(next: StartupMode) {
    if (saving || next === mode) return;
    setSaving(true);
    try {
      const saved = await desktopMonitor?.setStartupMode(next);
      if (!saved) throw new Error();
      setMode(saved);
    } catch { MessagePlugin.error(t('settings.launch.error')); }
    finally { setSaving(false); }
  }
  return <div className="clab-enum-setting" data-startup-setting>
    <div className="clab-enum-setting__row">
      <div className="clab-enum-setting__text">
        <div className="clab-enum-setting__label" id="startup-mode-label">{t('settings.launch.label')}</div>
        <div className="mt-1 text-xs text-[var(--td-text-color-secondary)]">{t('settings.launch.hint')}</div>
      </div>
      <EnumSelect id="startup-mode" labelledBy="startup-mode-label" disabled={!mode || saving}
        value={mode ?? 'full'} options={options} onChange={change} showHints
        optionAttrs={value => ({ 'data-startup-mode': value })} />
    </div>
  </div>;
}

function LightweightShortcut({ create }: { create: () => Promise<boolean> }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  async function makeShortcut() {
    setBusy(true);
    try {
      if (!await create()) throw new Error();
      MessagePlugin.success(t('settings.launch.created'));
    } catch { MessagePlugin.error(t('settings.launch.createError')); }
    finally { setBusy(false); }
  }
  return <div className="clab-enum-setting" data-lightweight-shortcut>
    <div className="clab-enum-setting__row">
      <div className="clab-enum-setting__text">
        <div className="clab-enum-setting__label">{t('settings.launch.shortcut')}</div>
        <div className="mt-1 text-xs text-[var(--td-text-color-secondary)]">{t('settings.launch.shortcutHint')}</div>
      </div>
      <button type="button" className="tc-btn-secondary" disabled={busy} onClick={makeShortcut}>
        {t('settings.launch.create')}
      </button>
    </div>
  </div>;
}

function MonitorSetting() {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState<boolean>();
  useEffect(() => {
    void desktopMonitor?.get().then(setEnabled);
    return desktopMonitor?.subscribe(setEnabled);
  }, []);
  return <div className="clab-enum-setting" data-monitor-setting>
    <div className="clab-enum-setting__row">
      <div className="clab-enum-setting__text">
        <div className="clab-enum-setting__label">{t('settings.monitor')}</div>
        <div className="mt-1 text-xs text-[var(--td-text-color-secondary)]" id="monitor-hint">{t('settings.monitorHint')}</div>
      </div>
      <Switch className="tc-switch-hit" aria-label={t('settings.monitor')} aria-describedby="monitor-hint"
        disabled={enabled === undefined} aria-checked={!!enabled} value={!!enabled}
        onChange={value => { void desktopMonitor?.set(!!value).then(setEnabled); }} />
    </div>
  </div>;
}

function AgentConnectionSetting() {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState(() => bootPref('onDemandAgents') === true);
  const [saving, setSaving] = useState(false);
  return <div className="clab-enum-setting" data-agent-connection-setting>
    <div className="clab-enum-setting__row">
      <div className="clab-enum-setting__text">
        <div className="clab-enum-setting__label">{t('settings.agents.onDemand')}</div>
        <div className="mt-1 text-xs text-[var(--td-text-color-secondary)]" id="agent-connection-hint">{t('settings.agents.onDemandHint')}</div>
      </div>
      <Switch className="tc-switch-hit" aria-label={t('settings.agents.onDemand')} aria-describedby="agent-connection-hint"
        value={enabled} aria-checked={enabled} disabled={saving} onChange={async value => {
          setSaving(true);
          try { await saveOnDemandAgents(!!value); setEnabled(!!value); }
          catch { MessagePlugin.error(t('settings.agents.saveFailed')); }
          finally { setSaving(false); }
        }} />
    </div>
  </div>;
}

function TaskPreference({ name }: { name: 'keepAwakeWhileWorking' | 'resumeInterruptedRuns' }) {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState(() => bootPref(name) !== false);
  const label = t(name === 'keepAwakeWhileWorking' ? 'settings.tasks.awake' : 'settings.tasks.resume');
  return <div className="clab-enum-setting" data-task-setting={name}>
    <div className="clab-enum-setting__row">
      <div className="clab-enum-setting__text">
        <div className="clab-enum-setting__label">{label}</div>
        <div className="mt-1 text-xs text-[var(--td-text-color-secondary)]" id={name}>
          {t(name === 'keepAwakeWhileWorking' ? 'settings.tasks.awakeHint' : 'settings.tasks.resumeHint')}
        </div>
      </div>
      <Switch className="tc-switch-hit" aria-label={label} aria-describedby={name} aria-checked={enabled} value={enabled}
        onChange={value => { setEnabled(!!value); pushPrefs({ [name]: !!value }); }} />
    </div>
  </div>;
}

function CloseBehaviorSetting() {
  const { t } = useTranslation();
  return <div className="clab-enum-setting" data-close-behavior-setting style={{ borderTop: 'none' }}>
    <div className="clab-enum-setting__row">
      <div className="clab-enum-setting__text">
        <div className="clab-enum-setting__label">{t('settings.closeBehavior.label')}</div>
        <div className="mt-1 text-xs text-[var(--td-text-color-secondary)]">{t('settings.closeBehavior.askHint')}</div>
      </div>
      <span className="shrink-0 text-secondary">{t('settings.closeBehavior.ask')}</span>
    </div>
  </div>;
}

/**
 * 正文外链的默认打开方式（A174）。
 *
 * 两档，默认**系统浏览器** —— 这是加这个设置之前唯一的行为，不能借
 * 「加个选项」把老用户的习惯改掉。
 *
 * 选中态**不用品牌色**：这一项表达的是「同一件事的两种打开位置」，
 * 没有一个比另一个更「主推」；用描边 + 微底色表达足以说明，也避免和
 * 上面的关闭行为三档在视觉上抢注意力。
 */
const LINK_OPEN_OPTIONS: Array<{
  value: LinkOpenMode;
  labelKey: MessageKey;
  hintKey: MessageKey;
  Icon: typeof Globe;
}> = [
  {
    value: 'system',
    labelKey: 'settings.linkOpen.system',
    hintKey: 'settings.linkOpen.systemHint',
    Icon: Globe,
  },
  {
    value: 'in-app',
    labelKey: 'settings.linkOpen.inApp',
    hintKey: 'settings.linkOpen.inAppHint',
    Icon: AppWindow,
  },
];

function LinkOpenModeSetting() {
  const { t } = useTranslation();
  const [mode, setMode] = useState<LinkOpenMode>(readLinkOpenMode);
  const options = LINK_OPEN_OPTIONS.map(o => ({
    ...o,
    label: t(o.labelKey),
    hint: t(o.hintKey),
  }));
  const current = options.find(option => option.value === mode) ?? options[0];

  return (
    <div className="clab-enum-setting" data-link-open-setting>
      <div className="clab-enum-setting__row">
        <div className="clab-enum-setting__text">
          <div className="clab-enum-setting__title">
            <label className="clab-enum-setting__label" id="clab-link-open-mode-label">
              {t('settings.linkOpen.label')}
            </label>
          </div>
        </div>
        <EnumSelect
          id="clab-link-open-mode"
          labelledBy="clab-link-open-mode-label"
          triggerAttrs={{ 'data-link-open-select': '' }}
          optionAttrs={value => ({ 'data-link-open-option': value })}
          value={mode}
          options={options}
          onChange={next => setMode(saveLinkOpenMode(next))}
        />
      </div>
    </div>
  );
}

/**
 * 「界面语言」设置（i18n pilot）。
 *
 * 三档：
 *   system  跟随系统 locale；系统不是中文或英文时回落中文（默认）
 *   zh      固定简体中文
 *   en      固定英文
 *
 * 切换即时生效、不需要重启：`saveInterfaceLanguage()` 改的是 i18n 模块单例，
 * 四个 pilot 区域的组件通过 `useTranslation()` 订阅重渲染。
 *
 * 持久化沿用偏好链路（localStorage 镜像 + PATCH `/api/preferences`），
 * 不新建存储。`data-interface-language-*` 是给闸门用的稳定锚点，不随文案变。
 */
const INTERFACE_LANGUAGE_OPTIONS: Array<{
  value: InterfaceLanguage;
  labelKey: MessageKey;
  hintKey: MessageKey;
}> = [
  {
    value: 'system',
    labelKey: 'settings.interfaceLanguage.optionSystem',
    hintKey: 'settings.interfaceLanguage.hintSystem',
  },
  {
    value: 'zh',
    labelKey: 'settings.interfaceLanguage.optionZh',
    hintKey: 'settings.interfaceLanguage.hintZh',
  },
  {
    value: 'en',
    labelKey: 'settings.interfaceLanguage.optionEn',
    hintKey: 'settings.interfaceLanguage.hintEn',
  },
];

function InterfaceLanguageSetting() {
  const { t } = useTranslation();
  const [language, setLanguage] = useState<InterfaceLanguage>(readInterfaceLanguage);
  const options = INTERFACE_LANGUAGE_OPTIONS.map(o => ({
    value: o.value,
    label: t(o.labelKey),
    hint: t(o.hintKey),
  }));
  return (
    <div
      className="clab-enum-setting"
      data-interface-language-setting
      style={{ borderTop: 'none' }}
    >
      <div className="clab-enum-setting__row">
        <div className="clab-enum-setting__text">
          <div className="clab-enum-setting__title">
            <label className="clab-enum-setting__label" id="clab-interface-language-label">
              {t('settings.interfaceLanguage.label')}
            </label>
          </div>
        </div>
        <EnumSelect
          id="clab-interface-language"
          labelledBy="clab-interface-language-label"
          triggerAttrs={{ 'data-interface-language-select': '' }}
          optionAttrs={value => ({ 'data-interface-language-option': value })}
          value={language}
          options={options}
          onChange={next => setLanguage(saveInterfaceLanguage(next))}
        />
      </div>
    </div>
  );
}

/**
 * 「回答语言」设置（A209）。
 *
 * 与「链接打开方式」同一套 enum-setting 版式（容器查询负责窄窗折行），
 * 所以不放任何固定宽度。三档语义：
 *   auto  不注入任何指令，模型跟随用户来信的语言（默认，等同旧行为）
 *   zh    始终用简体中文回答
 *   en    始终用英文回答
 *
 * 这一项**不影响界面文案**；界面语言是上面另一项。
 */
const ANSWER_LANGUAGE_OPTIONS: Array<{
  value: AnswerLanguage;
  labelKey: MessageKey;
  hintKey: MessageKey;
}> = [
  {
    value: 'auto',
    labelKey: 'settings.answerLanguage.optionAuto',
    hintKey: 'settings.answerLanguage.hintAuto',
  },
  {
    value: 'zh',
    labelKey: 'settings.answerLanguage.optionZh',
    hintKey: 'settings.answerLanguage.hintZh',
  },
  {
    value: 'en',
    labelKey: 'settings.answerLanguage.optionEn',
    hintKey: 'settings.answerLanguage.hintEn',
  },
];

function AnswerLanguageSetting() {
  const { t } = useTranslation();
  const [language, setLanguage] = useState<AnswerLanguage>(readAnswerLanguage);
  const options = ANSWER_LANGUAGE_OPTIONS.map(o => ({
    value: o.value,
    label: t(o.labelKey),
    hint: t(o.hintKey),
  }));
  return (
    <div className="clab-enum-setting" data-answer-language-setting>
      <div className="clab-enum-setting__row">
        <div className="clab-enum-setting__text">
          <div className="clab-enum-setting__title">
            <label className="clab-enum-setting__label" id="clab-answer-language-label">
              {t('settings.answerLanguage.label')}
            </label>
          </div>
        </div>
        <EnumSelect
          id="clab-answer-language"
          labelledBy="clab-answer-language-label"
          triggerAttrs={{ 'data-answer-language-select': '' }}
          optionAttrs={value => ({ 'data-answer-language-option': value })}
          value={language}
          options={options}
          onChange={next => setLanguage(saveAnswerLanguage(next))}
        />
      </div>
    </div>
  );
}

/**
 * 界面透明度滑动条。
 *
 * ## 一个数字，管整块界面
 *
 * 用户的原话是「要将标题栏和主内容纳入统一管理，不能只单独控制标题栏的
 * 透明度」。所以这里只暴露**一个**值：拖动它，标题条（含三个窗口按钮）、
 * 导航条、列表栏、内容区、各种浮层一起变（三个 CSS 变量由
 * `applyTransparency` 一次写入，见 `src/uiPrefs.ts`）。
 *
 * A23 时标题条还被排除在外（必须实色，否则和系统画的三个按钮差一块补丁）；
 * A24 把按钮改成自绘之后，这条例外没有了，滑动条的范围也从 0–45 放到
 * 0–100 —— 拉到底是一块纯毛玻璃（系统 acrylic），不是「窗口消失」。
 *
 * ## 为什么不用 TDesign 的 Slider
 *
 * 需要两个原生 range 给不了、TDesign 也不好摆的东西：
 *   1. **默认刻度**。轨道上要有一个钉在默认值处的短竖线，让用户知道
 *      「原来是多少」——这是用户明确提的要求（「滑动条上有默认节点」）。
 *   2. **自绘轨道**。原生 range 的 track 没法按当前值分段填色，只能
 *      在底下垫一层自己画的轨道，把 input 做成「只有滑块可见」。
 * 自己画 12 行 CSS 比给组件库打补丁更可控。
 *
 * ## A44（反馈）：不画圆形滑块
 *
 * 轨道上那颗圆点去掉了（`.tc-range--flat`，见 index.css）—— 现在靠
 * 「已选段到哪儿结束」读数。input 本身和 14px 的滑块都还在，只是透明，
 * 拖动命中区与两端 7px 的几何一律不变。
 *
 * 默认刻度下方原本写的是「默认 28%」，现在只写「默认」：刻度已经钉在
 * 那个位置上了，数字既多余又容易和右上角的实时值混淆。
 */
function TransparencySlider({ resetToken = 0 }: { resetToken?: number }) {
  const { t } = useTranslation();
  const [value, setValue] = useState(readTransparency);
  /**
   * 拖动中：在滑块正上方浮出**精确数值**气泡（A35 反馈）。
   *
   * 标题行右侧本来就有 `{value}%`，但那是视线之外的一行小字 —— 手指按在
   * 滑块上拖动时，眼睛盯着的是滑块，不会抬头去读右上角。气泡跟着滑块走，
   * 拖到哪读到哪。
   */
  const [dragging, setDragging] = useState(false);

  /** A35：统一「恢复默认」—— 由 AppearanceSliders 发令牌，三个滑杆各自归位 */
  useEffect(() => {
    if (!resetToken) return;
    setValue(saveTransparency(TRANSPARENCY_DEFAULT));
  }, [resetToken]);

  // 滑块中心在轨道上的位置：两端各留半个滑块（14px / 2 = 7px）
  const posOf = (v: number) =>
    `calc(7px + (100% - 14px) * ${(v - TRANSPARENCY_MIN) / (TRANSPARENCY_MAX - TRANSPARENCY_MIN)})`;

  return (
    <div data-transparency>
      <div className="mb-3 flex items-baseline justify-between">
        <span className="flex items-center gap-1.5">
          <span className="text-body font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
            {t('settings.transparency.label')}
          </span>
          {/* A37：原来这里是三行说明文字，现在收进一个 i 图标。
              玻璃不可用时图标转警示色 —— 那时滑杆是禁用的，
              用户需要一个「为什么不能拖」的入口。 */}
        </span>
        <span className="text-sm tabular-nums" style={{ color: 'var(--td-text-color-secondary)' }}>
          {value}%
        </span>
      </div>

      {/* 几何：容器 22px 高；轨道压在 7~11px；滑块 14px 居中于 18px 的
          input（2~16px）；默认刻度在 18~22px —— 正好落在滑块下沿之外，
          所以默认值处也看得见。改任何一处尺寸都要重算这条链。 */}
      <div className="relative h-[22px]">
        {/* 轨道：底色 + 已选段 */}
        <div
          className="absolute inset-x-0 top-[7px] h-1 rounded-full"
          style={{ backgroundColor: 'var(--tc-hover-chrome)' }}
        />
        <div
          className="absolute left-0 top-[7px] h-1 rounded-full"
          style={{ width: posOf(value), backgroundColor: 'var(--td-brand-color)' }}
        />
        {/* 默认节点：钉在 28% 处的一小段竖线。
            放在**轨道下方**而不是轨道上 —— 默认值正好是滑块所在的位置，
            刻度画在轨道上会被滑块整个盖住，等于没有（第一版就是这么错的）。
            放在下面，任何取值下都看得见「原来在哪儿」。 */}
        <div
          className="pointer-events-none absolute bottom-0 w-0.5 -translate-x-1/2 rounded-full"
          style={{
            left: posOf(TRANSPARENCY_DEFAULT),
            height: 4,
            backgroundColor: 'var(--td-text-color-placeholder)',
          }}
          data-transparency-default
          aria-hidden
        />
        <input
          type="range"
          className="tc-range tc-range--flat absolute inset-x-0 top-0"
          min={TRANSPARENCY_MIN}
          max={TRANSPARENCY_MAX}
          step={1}
          value={value}
          aria-label={t('settings.transparency.label')}
          aria-valuetext={`${value}%`}
          onChange={e => {
            const next = saveTransparency(Number(e.target.value));
            setValue(next);
          }}
          // A35：拖动 / 键盘调值时浮出数值气泡
          onPointerDown={() => setDragging(true)}
          onPointerUp={() => setDragging(false)}
          onPointerCancel={() => setDragging(false)}
          onFocus={() => setDragging(true)}
          onBlur={() => setDragging(false)}
          // 双击复位到默认节点：拖到一个别扭的值之后有个「回去」的快捷方式
          onDoubleClick={() => setValue(saveTransparency(TRANSPARENCY_DEFAULT))}
        />
        {dragging && (
          <div className="tc-range-bubble" style={{ left: posOf(value) }} data-range-bubble="transparency">
            {value}%
          </div>
        )}
      </div>
      {/* 三个标签：两端钉在轨道两端，「默认」钉在**刻度**上。
          不能用 justify-between 摆三个 —— 它会把中间项放到整行正中（50%），
          而默认刻度在 28%，两者必然对不上（用户报的「28% 的文案位置在中间，
          不匹配」）。所以第三个标签用绝对定位 + 负半宽居中，left 复用
          轨道那套 posOf()，刻度挪了文案就跟着挪，不会各写一份公式。
          T4-3：刻度文案带出百分比（「默认 · 28%」）—— 只写「默认」时
          用户得拖过去对齐才知道默认是多大。 */}
      <div className="relative mt-1 flex justify-between text-caption" style={{ color: 'var(--td-text-color-placeholder)' }}>
        <span>{t('settings.transparency.opaque')}</span>
        <span>{t('settings.transparency.frosted')}</span>
        <span
          className="absolute top-0 -translate-x-1/2 whitespace-nowrap"
          style={{ left: posOf(TRANSPARENCY_DEFAULT) }}
          data-transparency-default-label
        >
          {t('settings.transparency.defaultPercent', { n: TRANSPARENCY_DEFAULT })}
        </span>
      </div>
    </div>
  );
}

/* ── 鼠标光斑（A28）────────────────────────────────────────────────
 *
 * 光斑本身是 A25 做的（`.tc-cursor-glow`，跟着鼠标走的一块玻璃反光）。
 * 这里补的是**用户控制**：开关 + 大小 + 亮度。三者都直接落到 CSS 变量
 * （见 uiPrefs.applyGlow），不经过 React 重渲染 —— 拖动时跟手，而且
 * 光斑这层不该被组件的渲染周期牵着走。
 *
 * ## 为什么关掉开关后连滑动条一起藏
 *
 * 亮度 0 与「关闭」在视觉上不是一回事：brightness 的倍率
 * 乘的是 backdrop-filter，倍率给到 0 时那层 backdrop 仍在，
 * 只是不再提亮 —— 元素还挂着、还在吃一次合成。关闭是 `display:none`，
 * 整层不参与渲染。所以开关优先，关了就不要再让用户调一个无效的参数。
 */
function GlowSettings({ resetToken = 0 }: { resetToken?: number }) {
  const { t } = useTranslation();
  const [prefs, setPrefs] = useState<GlowPrefs>(readGlow);
  // size 为 null 表示「没动过，跟随主题」—— 这时显示的是主题自己的设计值
  // （浅色 440 / 深色 380），从计算样式读，避免在 JS 里再抄一份主题常量。
  const [sizeValue, setSizeValue] = useState(() => prefs.size ?? currentGlowSize());
  const [brightValue, setBrightValue] = useState(() => prefs.brightness ?? GLOW_BRIGHT_DEFAULT);

  const patch = (next: Partial<GlowPrefs>) => setPrefs(saveGlow({ ...prefs, ...next }));

  /**
   * A35：统一「恢复默认」。
   *
   * 令牌来自 AppearanceSliders（那个按钮现在同时管界面透明度与两个光斑参数）。
   * 这里只做自己那一份：把两个值清成 null，让 CSS 的主题设计值重新生效。
   * **开关不动** —— 用户关掉光斑是「我不想看见它」，不是一个需要被复位的参数。
   *
   * 用 `readGlow()` 而不是闭包里的 `prefs`：effect 只依赖 resetToken，
   * 闭包里的 prefs 可能是上一轮的（开关刚被切过就会读到旧值）。
   */
  useEffect(() => {
    if (!resetToken) return;
    setPrefs(saveGlow({ ...readGlow(), size: null, brightness: null }));
    setSizeValue(currentGlowSize());
    setBrightValue(GLOW_BRIGHT_DEFAULT);
  }, [resetToken]);

  /** 滑杆上的「默认刻度」位置：主题设计值，不随当前值移动 */
  const sizeDefault = themeGlowSize();

  return (
    <div data-pointer-glow className="mt-5 space-y-4">
      {/* 开关 */}
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="text-sm font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
            {t('settings.glow.label')}
          </span>
        </div>
        <Switch
          className="tc-switch-hit"
          value={prefs.enabled}
          onChange={v => patch({ enabled: !!v })}
          aria-label={t('settings.glow.switch')}
        />
      </div>

      {prefs.enabled && (
        <>
          <GlowRange
            label={t('settings.glow.size')}
            dataId="glow-size"
            value={sizeValue}
            min={GLOW_SIZE_MIN}
            max={GLOW_SIZE_MAX}
            unit="px"
            defaultValue={sizeDefault}
            hint={t('settings.glow.sizeHint', { px: sizeDefault })}
            onChange={n => {
              setSizeValue(n);
              patch({ size: n });
            }}
          />
          <GlowRange
            label={t('settings.glow.brightness')}
            dataId="glow-brightness"
            value={brightValue}
            min={GLOW_BRIGHT_MIN}
            max={GLOW_BRIGHT_MAX}
            unit="%"
            defaultValue={GLOW_BRIGHT_DEFAULT}
            hint={t('settings.glow.brightnessHint')}
            onChange={n => {
              setBrightValue(n);
              patch({ brightness: n });
            }}
          />
        </>
      )}
    </div>
  );
}

/**
 * 外观区的三个滑杆 + 一个**统一**的「恢复默认」（A35）。
 *
 * 原话：「恢复默认按钮的控制要将界面透明度也纳入统一恢复默认管理」。
 *
 * 改前：透明度只能靠双击滑杆复位，而光斑那颗「恢复默认」只清光斑两个参数，
 * 还藏在 `prefs.enabled` 里面 —— 关掉光斑之后连按钮都看不见，用户没有任何
 * 入口把透明度调回去。
 *
 * 改后：按钮提到这一层，恒定可见；点击时把 `resetToken` 加一，两个子组件
 * 各自监听这个令牌并复位自己那份状态。为什么用令牌而不是把三个值提到父级：
 * 每个滑杆的状态都是「输入 + 立即落盘 + 写 CSS 变量」的闭环，提到父级会把
 * 三套互不相干的逻辑搅在一起，而令牌只是「现在该复位了」这一个信号。
 */
function AppearanceSliders() {
  const { t } = useTranslation();
  const [resetToken, setResetToken] = useState(0);

  return (
    <>
      <TransparencySlider resetToken={resetToken} />
      <GlowSettings resetToken={resetToken} />

      <div className="mt-6 flex items-center justify-end gap-4">
        {/* A37：原来按钮左边还有一行「恢复默认会同时还原…」的说明。
            它是这一区最后一句常驻小字，去掉后整列只剩「标签 + 控件」；
            说明挂到按钮的 title 上，需要时悬停即见。 */}
        <button
          type="button"
          onClick={() => setResetToken(t => t + 1)}
          // data-glow-reset 保留：verify-a28 用它定位这颗按钮，断言的仍是
          // 「两个光斑内联值被清掉」。语义从「只重置光斑」扩成「统一重置」，
          // 那条断言依旧成立。
          data-glow-reset
          data-ui-prefs-reset
          title={t('settings.glow.resetTitle')}
          className="inline-flex min-h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg px-3 text-secondary transition-colors hover:bg-[var(--tc-hover-chrome)]"
          style={{
            color: 'var(--td-text-color-secondary)',
            // A115 续：控件轮廓 --tc-edge-strong（7% 墨）—— 这是一颗
            // 按钮，轮廓要比内容卡片明确一档；原来的 10% 在三个滑杆
            // 旁边太抢。
            border: '1px solid var(--tc-edge-strong)',
          }}
        >
          <RefreshCw size={14} />
          {t('settings.glow.reset')}
        </button>
      </div>
    </>
  );
}

/** 光斑的两档滑杆。与透明度滑杆同一条几何链（见 TransparencySlider 的注释）。 */
function GlowRange({
  label,
  dataId,
  value,
  min,
  max,
  unit,
  hint,
  defaultValue,
  onChange,
}: {
  label: string;
  /** 稳定锚点（`glow-size` / `glow-brightness`），给闸门用，不随文案翻译变 */
  dataId: string;
  value: number;
  min: number;
  max: number;
  unit: string;
  hint?: string;
  /** 默认刻度落在哪个值上（A35）。不传就不画刻度 */
  defaultValue?: number;
  onChange: (n: number) => void;
}) {
  const { t } = useTranslation();
  /** 与透明度滑杆同一套「滑块中心」几何：两端各留半个滑块（7px） */
  const posOf = (v: number) => `calc(7px + (100% - 14px) * ${(v - min) / (max - min)})`;
  /** 刻度容器本身已经 inset 7px，所以刻度用裸百分比就落在滑块中心 */
  const pctOf = (v: number) => `${((v - min) / (max - min)) * 100}%`;
  /** 拖动中浮出的精确数值气泡（A35） */
  const [dragging, setDragging] = useState(false);

  return (
    <div>
      <div className="mb-2 flex items-baseline justify-between">
        <span className="flex items-center gap-1.5">
          <span className="text-sm" style={{ color: 'var(--td-text-color-primary)' }}>
            {label}
          </span>
          {/* A37：`hint` 不再渲染成标签下方的小字，收进 i 图标 */}
          {hint && (
            <InfoHint
              label={t('settings.common.about', { label })}
              text={hint}
            />
          )}
        </span>
        <span className="text-caption tabular-nums" style={{ color: 'var(--td-text-color-secondary)' }}>
          {value}
          {unit}
        </span>
      </div>
      <div className="relative h-[16px]">
        <div
          className="absolute inset-x-0 top-[6px] h-1 rounded-full"
          style={{ backgroundColor: 'var(--tc-hover-chrome)' }}
        />
        <div
          className="absolute left-0 top-[6px] h-1 rounded-full"
          style={{ width: posOf(value), backgroundColor: 'var(--td-brand-color)' }}
        />
        {/* 默认刻度：钉在主题设计值处的一小段竖线，落在轨道下方。
            画在轨道上会被已选段吃掉 —— 取值正好等于默认值时，品牌色一直
            盖到刻度位置，那根线就看不见了（透明度滑杆第一版就是这么错的）。 */}
        {defaultValue !== undefined && (
          <div className="tc-range-ticks" style={{ height: 3 }}>
            <span
              className="tc-range-tick"
              style={{ left: pctOf(defaultValue), height: 3 }}
              title={`${t('settings.common.default')} ${defaultValue}${unit}`}
              data-range-tick={dataId}
            />
          </div>
        )}
        <input
          type="range"
          className="tc-range tc-range--flat absolute inset-x-0 top-0"
          min={min}
          max={max}
          step={1}
          value={value}
          aria-label={label}
          aria-valuetext={`${value}${unit}`}
          onChange={e => onChange(Number(e.target.value))}
          onPointerDown={() => setDragging(true)}
          onPointerUp={() => setDragging(false)}
          onPointerCancel={() => setDragging(false)}
          onFocus={() => setDragging(true)}
          onBlur={() => setDragging(false)}
        />
        {dragging && (
          <div
            className="tc-range-bubble"
            style={{ left: posOf(value) }}
            data-range-bubble={dataId}
          >
            {value}
            {unit}
          </div>
        )}
      </div>
      {/* A44（反馈）：默认刻度下方补一个「默认」字样。
          原先只有一根 3px 的短竖线，不解释就只是轨道上的一个杂点 ——
          用户看不出那是「默认值在这儿」。位置复用 posOf()，与刻度同源，
          刻度挪了文案跟着挪，不会各写一份公式。

          第一行那个 `invisible` 的占位是为了撑出行高：定位元素不占流，
          只留绝对定位的话这一行高度为 0，下一个滑杆会直接压上来。 */}
      {defaultValue !== undefined && (
        <div
          className="relative mt-1 text-caption"
          style={{ color: 'var(--td-text-color-placeholder)' }}
        >
          <span className="invisible" aria-hidden>
            {t('settings.common.default')}
          </span>
          <span
            className="absolute top-0 -translate-x-1/2 whitespace-nowrap"
            style={{ left: posOf(defaultValue) }}
            data-range-default-label={dataId}
          >
            {t('settings.common.default')}
          </span>
        </div>
      )}
    </div>
  );
}

// ============= 权限管理（2026-11-12 变体 A）=============
//
// 「该 Agent 永久」授权的清单与撤销。数据只有两个来源口：
// GET /api/permission-grants 列表、DELETE 撤销（服务端同时清缓存）。
//
// 如实呈现的边界：会话级授权（现有 allow_always 的语义）存在适配器内存里，
// 应用重启后失效 —— 这里**列不了也不装能列**，分区底部一句话说明。
// 「永久允许」一旦落库就必须有开关，否则就是一个没有开关的放大器。

interface PermissionGrant {
  id: number;
  agent_id: string;
  tool_name: string;
  created_at: string;
}

/** 授权时间：服务端 ISO 串取到分钟，不做时区戏法 */
function grantTimeOf(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function PermissionGrantsSection() {
  const { t } = useTranslation();
  const [grants, setGrants] = useState<PermissionGrant[]>([]);
  /** agentId → 显示名（通讯录名册）；查不到就退回 id 本身，不编名字 */
  const [agentNames, setAgentNames] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [revoking, setRevoking] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [gr, ar] = await Promise.all([
        api.get('/api/permission-grants').then(r => r.json()).catch(() => null),
        api.get('/api/agents').then(r => r.json()).catch(() => null),
      ]);
      setGrants(Array.isArray(gr?.grants) ? gr.grants : []);
      const list = Array.isArray(ar?.agents) ? ar.agents : [];
      const names: Record<string, string> = {};
      for (const a of list) {
        if (a && typeof a.id === 'string') names[a.id] = (a.name as string) || a.id;
      }
      setAgentNames(names);
    } catch {
      MessagePlugin.error(t('settings.permissionMgr.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const revoke = async (grant: PermissionGrant) => {
    const key = `${grant.agent_id}\u0000${grant.tool_name}`;
    setRevoking(key);
    try {
      const r = await api.delete('/api/permission-grants', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentId: grant.agent_id, toolName: grant.tool_name }),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(j?.error || t('settings.permissionMgr.revokeFailed'));
      MessagePlugin.success(t('settings.permissionMgr.revoked'));
      await refresh();
    } catch (e) {
      MessagePlugin.error((e as Error).message || t('settings.permissionMgr.revokeFailed'));
    } finally {
      setRevoking(null);
    }
  };

  return (
    <section data-permission-mgr>
      {/* A222：分区说明不再常驻。表格的「范围 / 授权时间 / 操作」三列已经
          说明了授权跨会话与可撤销，需要时才从 info 图标读原文。 */}
      <div className="flex items-center gap-1.5">
        <h3 className="tc-section-title">{t('settings.permissionMgr.title')}</h3>
        <InfoHint
          label={t('settings.common.about', { label: t('settings.permissionMgr.title') })}
          text={t('settings.permissionMgr.desc')}
        />
      </div>

      {loading ? (
        <div className="flex justify-center py-6"><Loading size="small" /></div>
      ) : grants.length === 0 ? (
        <div
          data-permission-mgr-empty
          className="rounded-lg px-3 py-4 text-secondary"
          style={{
            backgroundColor: 'var(--td-bg-color-component)',
            color: 'var(--td-text-color-secondary)',
            marginTop: 8,
          }}
        >
          {t('settings.permissionMgr.empty')}
        </div>
      ) : (
        <table
          data-permission-mgr-table
          className="w-full text-secondary"
          style={{ borderCollapse: 'collapse', marginTop: 8 }}
        >
          <thead>
            <tr>
              {(['colAgent', 'colTool', 'colScope', 'colTime'] as const).map(col => (
                <th
                  key={col}
                  style={{
                    textAlign: 'left',
                    fontWeight: 600,
                    color: 'var(--td-text-color-secondary)',
                    padding: '6px 8px',
                    borderBottom: '1px solid var(--td-component-stroke)',
                  }}
                >
                  {t(`settings.permissionMgr.${col}` as MessageKey)}
                </th>
              ))}
              <th style={{ width: 72 }} />
            </tr>
          </thead>
          <tbody>
            {grants.map(grant => {
              const key = `${grant.agent_id}\u0000${grant.tool_name}`;
              return (
                <tr key={grant.id} data-permission-grant-row={grant.id}>
                  <td style={{ padding: 8, borderBottom: '1px solid var(--tc-edge)' }}>
                    {agentNames[grant.agent_id] ?? grant.agent_id}
                  </td>
                  <td style={{ padding: 8, borderBottom: '1px solid var(--tc-edge)' }}>
                    {grant.tool_name}
                  </td>
                  <td style={{ padding: 8, borderBottom: '1px solid var(--tc-edge)' }}>
                    {/* 范围 pill：目前唯一落库的档是「该 Agent 永久」。
                        会话级授权不落库，也不画一颗「会话内」的假 pill ——
                        看不到就是看不到，说明文字在分区底部。 */}
                    <span
                      className="inline-flex items-center"
                      style={{
                        minHeight: 18,
                        padding: '0 8px',
                        borderRadius: 9,
                        fontSize: 'var(--text-caption)',
                        fontWeight: 600,
                        backgroundColor: 'rgba(43, 164, 113, 0.12)',
                        color: 'var(--td-success-color)',
                      }}
                    >
                      {t('settings.permissionMgr.scopeAgent')}
                    </span>
                  </td>
                  <td
                    className="tabular-nums"
                    style={{
                      padding: 8,
                      borderBottom: '1px solid var(--tc-edge)',
                      color: 'var(--td-text-color-secondary)',
                    }}
                  >
                    {grantTimeOf(grant.created_at)}
                  </td>
                  <td style={{ padding: 8, borderBottom: '1px solid var(--tc-edge)', textAlign: 'right' }}>
                    {/* 撤销 = 行内图标动作，与本分区权限规则行的删除按钮同一形态
                        （circle + danger + text，lucide 14px）—— 不走 size="small"
                        裸按钮，uiux-tokens 的 [F] 组棘轮管着这件事。 */}
                    <Button
                      shape="circle"
                      theme="danger"
                      variant="text"
                      disabled={revoking === key}
                      onClick={() => void revoke(grant)}
                      aria-label={t('settings.permissionMgr.revoke')}
                      title={t('settings.permissionMgr.revoke')}
                      data-permission-revoke={grant.id}
                      data-permission-revoke-agent={grant.agent_id}
                      data-permission-revoke-tool={grant.tool_name}
                    >
                      <Trash2 size={14} />
                    </Button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}

// ============= 远程审批（A228）=============
//
// 人不在电脑前时，越权请求外发成 IM 卡片，手机上点链接放行/拒绝。
// 通道由用户自配 webhook（应用不做云端中继——local-first 的边界），
// 审批链接的基址默认本机局域网 IP，配了反代就填自己的地址。

const NOTIFY_KINDS: Array<{ key: 'lark' | 'wecom' | 'dingtalk' | 'generic'; labelKey: MessageKey }> = [
  { key: 'lark', labelKey: 'settings.remote.kindLark' },
  { key: 'wecom', labelKey: 'settings.remote.kindWecom' },
  { key: 'dingtalk', labelKey: 'settings.remote.kindDingtalk' },
  { key: 'generic', labelKey: 'settings.remote.kindGeneric' },
];

function RemoteApprovalSection() {
  const { t } = useTranslation();
  const [kind, setKind] = useState<'lark' | 'wecom' | 'dingtalk' | 'generic'>('lark');
  const [url, setUrl] = useState('');
  const [hasUrl, setHasUrl] = useState(false);
  // T3-5：已配置态掩码展示（urlTail 为服务端脱敏尾段）+ 更换态开关
  const [urlTail, setUrlTail] = useState<string | null>(null);
  const [editingUrl, setEditingUrl] = useState(false);
  const [externalBaseUrl, setExternalBaseUrl] = useState('');
  const [workflowNotifications, setWorkflowNotifications] = useState(false);
  const [workflowBaseUrl, setWorkflowBaseUrl] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [approvalBase, setApprovalBase] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.get('/api/notify/config')
      .then(r => r.json())
      .then(d => {
        if (cancelled) return;
        setKind(d.kind ?? 'lark');
        setHasUrl(d.hasUrl === true);
        setUrlTail(typeof d.urlTail === 'string' && d.urlTail ? d.urlTail : null);
        setExternalBaseUrl(d.externalBaseUrl ?? '');
        setWorkflowNotifications(d.workflowNotifications === true);
        setWorkflowBaseUrl(d.workflowBaseUrl ?? '');
        setEnabled(d.enabled === true);
        setApprovalBase(d.approvalBase ?? null);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const save = async (nextEnabled?: boolean) => {
    setSaving(true);
    try {
      const r = await api.put('/api/notify/config', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind,
          // 留空 = 不改已保存的地址（改渠道/开关时不必重贴密钥 URL）
          ...(url.trim() ? { url: url.trim() } : {}),
          externalBaseUrl: externalBaseUrl.trim(),
          workflowNotifications,
          workflowBaseUrl: workflowBaseUrl.trim(),
          enabled: nextEnabled ?? enabled,
        }),
      });
      const d = await r.json();
      if (!r.ok) {
        MessagePlugin.error(String(d.error ?? t('settings.remote.saveFailed')));
        return false;
      }
      setHasUrl(hasUrl || !!url.trim());
      setUrl('');
      const cfg = await api.get('/api/notify/config').then(x => x.json());
      setApprovalBase(cfg.approvalBase ?? null);
      setUrlTail(typeof cfg.urlTail === 'string' && cfg.urlTail ? cfg.urlTail : null);
      setEditingUrl(false);
      return true;
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    setTesting(true);
    try {
      const r = await api.post('/api/notify/test', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...(url.trim() ? { url: url.trim() } : {}), kind }),
      });
      const d = await r.json();
      if (!r.ok) MessagePlugin.error(String(d.error ?? t('settings.remote.testFailed')));
      else MessagePlugin.success(String(d.message ?? t('settings.remote.testSent')));
    } catch {
      MessagePlugin.error(t('settings.remote.testFailed'));
    } finally {
      setTesting(false);
    }
  };

  return (
    <section data-remote-approval>
      {/* T3-1：组三标题与「自定义规则 / 持久授权」同一刻度（tc-section-title） */}
      <h2 className="tc-section-title">{t('settings.remote.title')}</h2>

      {/* 渠道：四个等权选项，选中走品牌色描边（与外观区主题卡同一形态） */}
      <div className="mb-3 flex flex-wrap gap-2" data-remote-kind>
        {NOTIFY_KINDS.map(k => {
          const selected = kind === k.key;
          return (
            <button
              key={k.key}
              type="button"
              onClick={() => setKind(k.key)}
              aria-pressed={selected}
              className="inline-flex h-8 items-center rounded-lg px-3 text-body transition-colors hover:bg-[var(--tc-fill-hover)]"
              style={{
                border: `1px solid ${selected ? 'var(--td-brand-color)' : 'var(--tc-edge-strong)'}`,
                color: selected ? 'var(--td-brand-color)' : 'var(--td-text-color-secondary)',
                backgroundColor: selected ? 'var(--td-brand-color-light)' : undefined,
              }}
            >
              {t(k.labelKey)}
            </button>
          );
        })}
      </div>

      <div className="mb-3">
        <label htmlFor="remote-webhook-url" className="mb-1 block text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
          {t('settings.remote.webhookUrl')}
        </label>
        {/* T3-5（2026-11-19）：已配置态显示掩码值（urlTail，服务端只回尾段）+「更换」按钮，
            与未配置态（placeholder https://…）可区分；点「更换」才进入可编辑。
            不改数据：urlTail 是 API 已有的脱敏字段，不含完整密钥 URL。 */}
        {hasUrl && !editingUrl ? (
          <div className="flex items-center gap-2" data-remote-url-masked>
            <code
              className="h-9 flex-1 rounded-lg px-3 font-mono text-body leading-9 truncate"
              style={{ backgroundColor: 'var(--td-bg-color-component)', color: 'var(--td-text-color-secondary)' }}
            >
              {urlTail || t('settings.remote.urlSaved')}
            </code>
            <Button
              theme="default"
              variant="outline"
              onClick={() => setEditingUrl(true)}
              data-remote-url-change
            >
              {t('settings.remote.changeUrl')}
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <input
              id="remote-webhook-url"
              value={url}
              onChange={e => setUrl(e.target.value)}
              placeholder={hasUrl ? t('settings.remote.urlSaved') : 'https://…'}
              spellCheck={false}
              data-remote-url
              className="tc-input h-9 min-w-0 flex-1 px-3 font-mono text-body"
            />
            {hasUrl && (
              <Button
                theme="default"
                variant="outline"
                onClick={() => { setEditingUrl(false); setUrl(''); }}
                data-remote-url-cancel
              >
                {t('settings.remote.cancelChange')}
              </Button>
            )}
          </div>
        )}
      </div>

      <div className="mb-3">
        <label htmlFor="remote-external-base" className="mb-1 block text-secondary" style={{ color: 'var(--td-text-color-secondary)' }}>
          {t('settings.remote.externalBase')}
        </label>
        <input
          id="remote-external-base"
          value={externalBaseUrl}
          onChange={e => setExternalBaseUrl(e.target.value)}
          placeholder={t('settings.remote.externalBasePlaceholder')}
          spellCheck={false}
          data-remote-external
          className="tc-input h-9 w-full px-3 font-mono text-body"
        />
        <p
          className="tc-hint"
          style={{ marginTop: 4 }}
          data-remote-base-status
        >
          {/* T3-6：hint 拆两行。第一行是状态（基址找到了没有），第二行是
              「手机怎么才能打开链接」的行动指引 —— 一句话塞两件事时，
              用户找不到自己要的那半句。 */}
          {t('settings.remote.baseStatus', { base: approvalBase ?? t('settings.remote.externalBaseNone') })}
        </p>
        <p className="tc-hint" style={{ marginTop: 2 }} data-remote-base-guide>
          {t('settings.remote.baseGuide')}
        </p>
      </div>

      <div className="mb-3 space-y-2">
        <label className="flex min-h-8 cursor-pointer items-center gap-2 text-body">
          <input type="checkbox" checked={workflowNotifications}
            onChange={event => setWorkflowNotifications(event.currentTarget.checked)} />
          {t('settings.remote.workflowUpdates')}
        </label>
        {workflowNotifications && <label className="block text-secondary">
          {t('settings.remote.workflowUrl')}
          <input className="tc-input mt-1 block w-full px-3 py-2" value={workflowBaseUrl}
            placeholder="https://clab.example.com" onChange={event => setWorkflowBaseUrl(event.currentTarget.value)} />
        </label>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          className="tc-btn-secondary"
          onClick={() => void save(!enabled).then(ok => ok && setEnabled(!enabled))}
          disabled={saving}
          data-remote-toggle
        >
          {enabled ? t('settings.remote.disable') : t('settings.remote.enable')}
        </Button>
        <Button variant="outline" className="tc-btn-secondary" disabled={saving}
          onClick={() => void save().then(ok => { if (ok) MessagePlugin.success(t('settings.remote.notificationSaved')); })}>
          {t('settings.remote.saveNotifications')}
        </Button>
        <Button variant="outline" className="tc-btn-secondary" onClick={test} disabled={testing} data-remote-test>
          {t('settings.remote.test')}
        </Button>
        {enabled && (
          <span className="text-caption" style={{ color: 'var(--tc-status-success)' }} data-remote-state>
            {t('settings.remote.on')}
          </span>
        )}
      </div>
    </section>
  );
}
