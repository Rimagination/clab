import { CompactButton } from './CompactButton';
import { AssistantHandoffButton, connectionFailure } from './AssistantHandoff';
import { ModelAvatar } from './ModelAvatar';
import { useMemo, useState } from 'react';
import { Button, Checkbox, Input, MessagePlugin, Tag } from 'tdesign-react';
import { EnumSelect } from './EnumSelect';
import { Check, RefreshCw, X, Zap } from 'lucide-react';
import {
  chatUrlOf,
  modelsUrlOf,
  type ProviderDialect,
} from '../../shared/providerUrl';
import { useTranslation, type MessageKey } from '../i18n';
import { api } from '../api';

/**
 * 「自定义模型厂商」（A129）。
 *
 * ## 为什么放在登录配置里
 *
 * 原先的入口是通讯录右上角「+ → 自定义 Agent」，与设置页的「Agent API Key」
 * 是同一件事的两半：前者存地址+模型，后者存 Key。用户实际遇到的问题是
 * 「我有 Key 和地址，但不知道模型叫什么」，而那个弹窗不告诉他。合并之后，
 * 地址、Key、模型清单、连通性都在一处，且**保存前**就能验证。
 *
 * ## 一个厂商 = 一组模型
 *
 * A114 的「一条配置一个模型」会让同一个网关在通讯录里出现多条联系人。
 * 现在模型是厂商下的子资源：拉一次清单，勾选多个，输入框的模型下拉里
 * 全部可选。
 *
 * ## 为什么显示「最终请求地址」
 *
 * 用户填 `https://token.sensenova.cn/v1` 还是 `.../v1/chat/completions`，
 * 拼出来的请求地址完全不同。大半 404 都出在这半段或那半段。把真正会
 * 请求的 URL 回显出来，用户当场就能发现自己少写了 `/v1`。
 */

export interface ProviderSpec {
  id: string;
  name: string;
  baseUrl: string;
  dialect: ProviderDialect;
  models: string[];
  createdAt: number;
}

interface TestStep {
  step: 'models' | 'chat';
  ok: boolean;
  detail: string;
  latencyMs: number;
  models?: string[];
}

interface TestResult {
  ok: boolean;
  baseUrl: string;
  chatUrl: string;
  models: string[];
  steps: TestStep[];
}

interface Draft {
  id: string | null;
  name: string;
  baseUrl: string;
  dialect: ProviderDialect;
  apiKey: string;
  models: string[];
  manualModel: string;
}

const EMPTY_DRAFT = (): Draft => ({
  id: null,
  name: '',
  baseUrl: '',
  dialect: 'openai',
  apiKey: '',
  models: [],
  manualModel: '',
});

interface Preset {
  key: string;
  label?: string;
  labelKey?: MessageKey;
  baseUrl: string;
  dialect: ProviderDialect;
}

/**
 * 预设只填地址与格式，**不填模型**：模型必须从清单里拉或用户自己写。
 * 写死模型名正是 A114 那个 404 的来源（预设里的模型可能已下线）。
 */
export const PRESETS: Preset[] = [
  { key: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', dialect: 'openai' },
  { key: 'anthropic', label: 'Anthropic', baseUrl: 'https://api.anthropic.com/v1', dialect: 'anthropic' },
  { key: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', dialect: 'openai' },
  { key: 'qwen', labelKey: 'service.aliyun', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', dialect: 'openai' },
  { key: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', dialect: 'openai' },
  { key: 'zhipu', labelKey: 'settings.provider.preset.zhipu', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', dialect: 'openai' },
  { key: 'siliconflow', label: 'SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1', dialect: 'openai' },
  { key: 'sensenova', labelKey: 'settings.provider.preset.sensenova', baseUrl: 'https://token.sensenova.cn/v1', dialect: 'openai' },
  { key: 'gemini', label: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', dialect: 'gemini' },
  { key: 'ollama', labelKey: 'settings.provider.preset.ollama', baseUrl: 'http://localhost:11434/v1', dialect: 'openai' },
];

const DIALECT_OPTIONS: Array<{ value: ProviderDialect; label: string }> = [
  { value: 'openai', label: 'OpenAI Chat Completions' },
  { value: 'anthropic', label: 'Anthropic Messages' },
  { value: 'gemini', label: 'Gemini' },
];

interface ProviderSettingsProps {
  item?: ProviderSpec;
  onChanged: () => void;
  onCancel: () => void;
}

export function ProviderSettings({ item, onChanged, onCancel }: ProviderSettingsProps) {
  const { t } = useTranslation();
  const presetLabel = (p: Preset) => (p.labelKey ? t(p.labelKey) : (p.label ?? p.key));
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(() => ({ ...EMPTY_DRAFT(), ...item }));
  const [busy, setBusy] = useState<string | null>(null);
  const [fetched, setFetched] = useState<string[]>([]);
  const [fetchNote, setFetchNote] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [testFailure, setTestFailure] = useState<string>();

  const patch = (next: Partial<Draft>) => {
    if (next.baseUrl !== undefined && next.baseUrl !== draft.baseUrl) next.apiKey = '';
    setDraft(prev => ({ ...prev, ...next }));
    // 改了地址/格式，之前拉到的清单和测试结论就不再对应当前配置
    if (next.baseUrl !== undefined || next.dialect !== undefined || next.apiKey !== undefined) {
      setFetched([]);
      setFetchNote(null);
      setTestResult(null);
      setTestFailure(undefined);
    }
  };

  const availableModels = useMemo(() => {
    if (!draft) return [];
    return Array.from(new Set([...fetched, ...draft.models]));
  }, [draft, fetched]);

  const toggleModel = (model: string, checked: boolean) => {
    if (!draft) return;
    setDraft({
      ...draft,
      models: checked ? [...draft.models, model] : draft.models.filter(m => m !== model),
    });
  };

  const addManualModel = () => {
    if (!draft) return;
    const v = draft.manualModel.trim();
    if (!v) return;
    if (!draft.models.includes(v)) setDraft({ ...draft, models: [...draft.models, v], manualModel: '' });
    else setDraft({ ...draft, manualModel: '' });
  };

  const removeModel = (model: string) => {
    if (!draft) return;
    setDraft({ ...draft, models: draft.models.filter(m => m !== model) });
  };

  const authBody = () =>
    draft
      ? {
          baseUrl: draft.baseUrl.trim(),
          dialect: draft.dialect,
          ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
          ...(draft.id ? { agentId: draft.id } : {}),
        }
      : {};

  const fetchModels = async () => {
    if (!draft) return;
    setBusy('fetch');
    setError(null);
    setFetchNote(null);
    try {
      const res = await api.post('/api/agents/custom/models', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(authBody()),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      const models: string[] = Array.isArray(data.models) ? data.models : [];
      setFetched(models);
      if (models.length === 0) {
        setFetchNote(t('settings.provider.fetchEmptyNote'));
      } else if (draft.models.length === 0) {
        // 清单拉到了但还没选：默认全选，省掉逐个勾。用户可取消不要的。
        setDraft({ ...draft, models });
      }
    } catch (err) {
      setError((err as Error).message || t('settings.provider.fetchFailed'));
    } finally {
      setBusy(null);
    }
  };

  const runTest = async () => {
    if (!draft) return;
    if (draft.models.length === 0) {
      setError(t('settings.provider.needModel'));
      return;
    }
    setBusy('test');
    setError(null);
    setTestResult(null);
    setTestFailure(undefined);
    const diagnostic = [draft.name, draft.dialect, draft.models[0]].join('  ');
    try {
      const res = await api.post('/api/agents/custom/test', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...authBody(), model: draft.models[0] }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      setTestResult(data as TestResult);
      if (!data.ok) setTestFailure(diagnostic + '  ' + connectionFailure(data.steps?.find((step: TestStep) => !step.ok)?.detail));
    } catch (err) {
      setError((err as Error).message || t('settings.provider.testFailed'));
      setTestFailure(diagnostic + '  ' + connectionFailure((err as Error).message));
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    if (!draft) return;
    setBusy('save');
    setError(null);
    try {
      const init = {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: draft.name.trim(),
          baseUrl: draft.baseUrl.trim(),
          dialect: draft.dialect,
          models: draft.models,
          ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
        }),
      };
      const res = await (draft.id
        ? api.patch(`/api/agents/custom/${encodeURIComponent(draft.id)}`, init)
        : api.post('/api/agents/custom', init));
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      MessagePlugin.success(draft.id ? t('settings.provider.updated') : t('settings.provider.added'));
      onChanged();
    } catch (err) {
      setError((err as Error).message || t('settings.provider.saveFailed'));
    } finally {
      setBusy(null);
    }
  };

  const finalUrl = draft
    ? chatUrlOf(draft.baseUrl, draft.dialect, draft.models[0] ?? '{model}', false)
    : '';

  return (
    <div className="space-y-3" data-provider-settings>
      {draft && (
        <div
          className="space-y-3 rounded-lg p-3"
          style={{
            backgroundColor: 'var(--tc-surface-raised)',
            border: '1px solid var(--tc-edge)',
          }}
          data-provider-editor
        >
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium" style={{ color: 'var(--td-text-color-primary)' }}>
              {draft.id ? t('settings.provider.editTitle') : t('settings.provider.addTitle')}
            </span>
            <CompactButton variant="text" onClick={onCancel} disabled={!!busy}>
              {t('settings.common.cancel')}
            </CompactButton>
          </div>

          {!draft.id && (
            <div className="flex flex-wrap gap-1.5">
              {PRESETS.map(p => (
                <CompactButton
                  key={p.key}
                  variant="outline"
                  onClick={() => {
                    // 换预设时名称跟着换，但**只在它还是空或上一个预设名时** ——
                    // 用户自己敲的名字不能被覆盖。原先写成 `draft.name || p.label`，
                    // 连点两个预设就会出现「名字 DeepSeek、地址 Google」的组合。
                    const wasPresetName =
                      !draft.name.trim() || PRESETS.some(x => presetLabel(x) === draft.name);
                    const nextLabel = presetLabel(p);
                    patch({
                      apiKey: p.baseUrl === draft.baseUrl ? draft.apiKey : '',
                      name: wasPresetName ? nextLabel : draft.name,
                      baseUrl: p.baseUrl,
                      dialect: p.dialect,
                    });
                  }}
                  data-provider-preset={p.key}
                >
                  <ModelAvatar id={p.key} name={presetLabel(p)} size={15} />
                  {presetLabel(p)}
                </CompactButton>
              ))}
            </div>
          )}

          {/* A137：名称 / 上游格式 / 地址 / Key 四颗都是**表单字段**，按 DESIGN-SYSTEM
              §4「输入框尺寸」走 32 档 —— 与编辑器底部的保存/测试连接同高。
              同一行里 24 的输入框配 32 的按钮是最刺眼的错配。 */}
          <div className="ms-fields">
            <div>
              <label
                className="mb-1 block text-xs"
                style={{ color: 'var(--td-text-color-placeholder)' }}
              >
                {t('settings.provider.nameLabel')}
              </label>
              <Input
                value={draft.name}
                maxlength={20}
                onChange={v => patch({ name: v as string })}
                placeholder={t('settings.provider.namePlaceholder')}
                data-provider-field="name"
              />
            </div>
            <div>
              <label
                className="mb-1 block text-xs"
                style={{ color: 'var(--td-text-color-placeholder)' }}
              >
                {t('settings.provider.dialectLabel')}
              </label>
              <div data-provider-field="dialect">
                <EnumSelect label={t('settings.provider.dialectLabel')} size="field" value={draft.dialect}
                  onChange={dialect => patch({ dialect })} options={DIALECT_OPTIONS} />
              </div>
            </div>
          </div>

          <div>
            <label
              className="mb-1 block text-xs"
              style={{ color: 'var(--td-text-color-placeholder)' }}
            >
              {t('settings.provider.baseUrlLabel')}
            </label>
            <Input
              value={draft.baseUrl}
              onChange={v => patch({ baseUrl: v as string })}
              placeholder={t('settings.provider.baseUrlPlaceholder')}
              data-provider-field="baseUrl"
            />
            {draft.baseUrl.trim() && (
              <div
                className="mt-1 truncate text-xs"
                style={{ color: 'var(--td-text-color-placeholder)' }}
                data-provider-final-url
                title={finalUrl}
              >
                {t('settings.provider.modelsUrl', { url: modelsUrlOf(draft.baseUrl) })}
                <br />
                {t('settings.provider.chatUrl', { url: finalUrl })}
              </div>
            )}
          </div>

          <div>
            <label
              className="mb-1 block text-xs"
              style={{ color: 'var(--td-text-color-placeholder)' }}
            >
              {t('service.apiKeyMethod')}{item?.baseUrl === draft.baseUrl.trim() ? t('settings.provider.keyConfiguredHint') : ''}
            </label>
            <Input
              type="password"
              value={draft.apiKey}
              onChange={v => patch({ apiKey: v as string })}
              placeholder={
                item?.baseUrl === draft.baseUrl.trim() ? t('settings.provider.keyKeepPlaceholder') : t('settings.provider.keyPlaceholder')
              }
              data-provider-field="apiKey"
            />
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between">
              <label className="text-xs" style={{ color: 'var(--td-text-color-placeholder)' }}>
                {t('settings.provider.modelsLabel')}
                {draft.models.length > 0 ? t('settings.provider.modelsSelected', { n: draft.models.length }) : ''}
              </label>
              <div className="flex items-center gap-1">
                <CompactButton
                  variant="text"
                  loading={busy === 'fetch'}
                  disabled={!draft.baseUrl.trim() || busy === 'test' || busy === 'save'}
                  onClick={() => void fetchModels()}
                  data-provider-fetch-models
                >
                  <RefreshCw size={14} className="mr-1" />
                  {t('settings.provider.fetchModels')}
                </CompactButton>
                {availableModels.length > 0 && (
                  <>
                    <CompactButton
                      variant="text"
                      onClick={() => setDraft({ ...draft, models: availableModels })}
                    >
                      {t('settings.provider.selectAll')}
                    </CompactButton>
                    <CompactButton
                      variant="text"
                      onClick={() => setDraft({ ...draft, models: [] })}
                    >
                      {t('settings.provider.clearModels')}
                    </CompactButton>
                  </>
                )}
              </div>
            </div>

            {availableModels.length > 0 && (
              <div
                className="max-h-40 flex flex-col gap-1 overflow-y-auto rounded p-2"
                style={{ backgroundColor: 'var(--td-bg-color-container)' }}
              >
                {availableModels.map(m => (
                  <Checkbox
                    key={m}
                    checked={draft.models.includes(m)}
                    onChange={(checked: boolean) => toggleModel(m, checked)}
                    data-provider-model={m}
                  >
                    <span className="inline-flex items-center gap-1.5 text-xs" style={{ color: 'var(--td-text-color-primary)' }}>
                      <ModelAvatar id={m} provider={draft.name} size={16} />
                      <span className="ms-clip" title={m}>{m}</span>
                    </span>
                  </Checkbox>
                ))}
              </div>
            )}

            {fetchNote && (
              <div className="mt-1 text-xs" style={{ color: 'var(--td-text-color-placeholder)' }}>
                {fetchNote}
              </div>
            )}

            {draft.models.filter(m => !fetched.includes(m)).length > 0 && (
              <div className="mt-1.5 flex flex-wrap gap-1">
                {draft.models
                  .filter(m => !fetched.includes(m))
                  .map(m => (
                    <Tag
                      key={m}
                      size="small"
                      closable
                      onClose={() => removeModel(m)}
                      data-provider-manual-model={m}
                    >
                      <span className="ms-clip" title={m}>{m}</span>
                    </Tag>
                  ))}
              </div>
            )}

            <div className="mt-1.5 flex items-center gap-1.5">
              <Input
                value={draft.manualModel}
                onChange={v => patch({ manualModel: v as string })}
                onEnter={addManualModel}
                placeholder={t('settings.provider.manualModelPlaceholder')}
                data-provider-field="model"
              />
              <Button variant="outline" onClick={addManualModel}>
                {t('settings.provider.addModel')}
              </Button>
            </div>
          </div>

          {testFailure && <AssistantHandoffButton kind="model" items={[testFailure]} disabled={!!busy} warnOnLeave />}
          {testResult && (
            <div className="space-y-1" data-provider-result={testResult.ok ? 'ok' : 'fail'}>
              {testResult.steps.map((s, i) => (
                <div
                  key={`${s.step}-${i}`}
                  className="flex items-start gap-1.5 text-xs"
                  data-provider-step={s.step}
                >
                  {s.ok ? (
                    <Check size={14} style={{ color: 'var(--td-success-color)', marginTop: 2 }} />
                  ) : (
                    <X size={14} style={{ color: 'var(--td-error-color)', marginTop: 2 }} />
                  )}
                  <span style={{ color: 'var(--td-text-color-primary)' }}>{s.detail}</span>
                  <span style={{ color: 'var(--td-text-color-placeholder)' }}>{s.latencyMs}ms</span>
                </div>
              ))}
            </div>
          )}

          {error && (
            <div className="text-xs" style={{ color: 'var(--td-error-color)' }} data-provider-error>
              {error}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {/* A137：这两颗原来是 size="small"（实测 24px / 内边距 7 / 字号 12），
                而全站动作按钮是 32/15/14 单档（A124 定，`--tc-btn-height`）。
                自建厂商表单是 A129 才搬进设置页的，整块漏了这道规范。
                这里只修**表单提交类**的两颗；同文件里其余 small 是字段级控件
                （输入框、模型 chip、移除键），它们和 24px 的 Input 同高，不该升。 */}
            <Button
              theme="primary"
              loading={busy === 'save'}
              disabled={busy === 'test' || busy === 'fetch'}
              onClick={() => void save()}
              data-provider-save
            >
              {t('settings.provider.save')}
            </Button>
            <Button
              variant="outline"
              loading={busy === 'test'}
              disabled={busy === 'save' || busy === 'fetch'}
              onClick={() => void runTest()}
              data-provider-test
              /* A137：图标原来手写在 children 里（`<Zap size={12} className="mr-1" />`），
                 不受 TDesign 的按钮内部布局管，实测中心比按钮中心高 5px。
                 改走 `icon` prop —— 它会被放进 `.t-button__icon`，垂直居中由组件保证
                 （「刷新」「添加规则」那几颗一直这么写，所以它们从来没过这条断言）。 */
              icon={<Zap size={14} />}
            >
              {t('settings.provider.testConnection')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
