/**
 * 远程神经检索客户端：
 *   · Embeddings：OpenAI 兼容 `POST {baseUrl}/embeddings`
 *   · Rerank：Cohere / Jina / SiliconFlow 兼容 `POST {baseUrl}/rerank`
 *
 * 不引入任何模型文件；模型服务由用户配置。所有错误信息在抛出前都会
 * 剔除 API Key，避免密钥通过错误文本进入日志/界面。
 */

import type { RagConfig, RagEmbeddingConfig, RagRerankConfig } from './store.js';

export class RagProviderError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = 'RagProviderError';
    this.status = status;
  }
}

function scrub(text: string, keys: string[]): string {
  let out = text;
  for (const key of keys) {
    if (key && key.length >= 6) out = out.split(key).join('***');
  }
  return out.length > 500 ? `${out.slice(0, 500)}…` : out;
}

async function postJson(
  url: string,
  body: unknown,
  apiKey: string,
  timeoutMs = 45_000,
  localSignal?: AbortSignal
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: localSignal ? AbortSignal.any([controller.signal, localSignal]) : controller.signal,
      ...(localSignal ? { redirect: 'error' as const } : {}),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new RagProviderError(
        scrub(`模型服务返回 HTTP ${res.status}: ${text || res.statusText}`, [apiKey]),
        res.status
      );
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new RagProviderError(
        scrub(`模型服务返回的不是 JSON: ${text.slice(0, 200)}`, [apiKey])
      );
    }
  } catch (err) {
    if (err instanceof RagProviderError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    if (/abort/i.test(message)) {
      throw new RagProviderError(`模型服务超时（${Math.round(timeoutMs / 1000)}s）`);
    }
    throw new RagProviderError(scrub(`模型服务请求失败: ${message}`, [apiKey]));
  } finally {
    clearTimeout(timer);
  }
}

export interface EmbeddingResult {
  vectors: Float32Array[];
  dimensions: number;
  latencyMs: number;
}

/** OpenAI 兼容 embeddings；一次请求处理一批文本。 */
export async function embedRemote(
  texts: string[],
  cfg: RagEmbeddingConfig,
  localSignal?: AbortSignal
): Promise<EmbeddingResult> {
  if (texts.length === 0) return { vectors: [], dimensions: 0, latencyMs: 0 };
  if (!cfg.baseUrl) throw new RagProviderError('未配置 embedding baseUrl');
  if (!cfg.model) throw new RagProviderError('未配置 embedding model');
  const started = Date.now();
  const payload = {
    model: cfg.model,
    input: texts,
    encoding_format: 'float',
  };
  const data = (await postJson(`${cfg.baseUrl}/embeddings`, payload, cfg.apiKey, undefined, localSignal)) as {
    data?: Array<{ embedding?: unknown; index?: number }>;
  };
  if (!Array.isArray(data?.data) || data.data.length !== texts.length) {
    throw new RagProviderError(
      `embedding 返回条数不匹配（期望 ${texts.length}，实际 ${data?.data?.length ?? 0}）`
    );
  }
  const ordered = [...data.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  if (ordered.some((row, i) => row.index !== undefined && row.index !== i)) {
    throw new RagProviderError('embedding 索引不连续');
  }
  const vectors: Float32Array[] = [];
  let dimensions = 0;
  for (const row of ordered) {
    const raw = row.embedding;
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new RagProviderError('embedding 返回空向量');
    }
    if (dimensions && raw.length !== dimensions) throw new RagProviderError('embedding 维度不一致');
    const vec = new Float32Array(raw.length);
    let norm = 0;
    for (let i = 0; i < raw.length; i += 1) {
      const v = Number(raw[i]);
      if (!Number.isFinite(v)) throw new RagProviderError('embedding 含非数字分量');
      vec[i] = v;
      norm += v * v;
    }
    norm = Math.sqrt(norm);
    if (norm > 0) for (let i = 0; i < vec.length; i += 1) vec[i] = vec[i]! / norm;
    dimensions = vec.length;
    vectors.push(vec);
  }
  return { vectors, dimensions, latencyMs: Date.now() - started };
}

export interface RerankResult {
  scores: Array<{ index: number; score: number }>;
  latencyMs: number;
}

/**
 * Cohere / Jina / SiliconFlow 兼容 rerank。
 * 返回按 index 对齐的 relevance score；调用方决定先验排序与截断。
 */
export async function rerankRemote(
  query: string,
  documents: string[],
  cfg: RagRerankConfig,
  localSignal?: AbortSignal
): Promise<RerankResult> {
  if (documents.length === 0) return { scores: [], latencyMs: 0 };
  if (!cfg.baseUrl) throw new RagProviderError('未配置 rerank baseUrl');
  if (!cfg.model) throw new RagProviderError('未配置 rerank model');
  const started = Date.now();
  const payload = {
    model: cfg.model,
    query,
    documents,
    top_n: documents.length,
    return_documents: false,
  };
  const data = (await postJson(`${cfg.baseUrl}/rerank`, payload, cfg.apiKey, undefined, localSignal)) as {
    results?: Array<{ index?: number; relevance_score?: number; score?: number }>;
    data?: Array<{ index?: number; relevance_score?: number; score?: number }>;
  };
  const rows = data?.results ?? data?.data;
  if (!Array.isArray(rows)) {
    throw new RagProviderError('rerank 返回缺少 results/data 数组');
  }
  const scores: Array<{ index: number; score: number }> = [];
  for (const row of rows) {
    const index = Number(row.index);
    const score = Number(row.relevance_score ?? row.score);
    if (!Number.isInteger(index) || index < 0 || index >= documents.length) continue;
    if (!Number.isFinite(score)) continue;
    scores.push({ index, score });
  }
  if (scores.length === 0) throw new RagProviderError('rerank 返回为空');
  return { scores, latencyMs: Date.now() - started };
}

export interface RagTestResult {
  embedding: {
    ok: boolean;
    dimensions: number;
    latencyMs: number;
    error?: string;
  };
  rerank: {
    ok: boolean;
    latencyMs: number;
    scores?: Array<{ index: number; score: number }>;
    error?: string;
  };
}

/** 设置页「测试连接」：真发一次 embedding + rerank，失败不抛给 UI。 */
export async function testRagProvider(config: RagConfig): Promise<RagTestResult> {
  const query = 'How can I compare research methods?';
  const out: RagTestResult = {
    embedding: { ok: false, dimensions: 0, latencyMs: 0 },
    rerank: { ok: false, latencyMs: 0 },
  };
  try {
    const result = await embedRemote(
      [query, '如何整理参考文献？'],
      config.embedding
    );
    out.embedding = {
      ok: true,
      dimensions: result.dimensions,
      latencyMs: result.latencyMs,
    };
  } catch (err) {
    out.embedding.error = (err as Error).message;
  }
  try {
    const result = await rerankRemote(
      query,
      [
        'Compare the assumptions, strengths, and limitations of each research method.',
        'The meeting starts at noon.',
        'Explain why the chosen method suits the research question.',
      ],
      config.rerank
    );
    out.rerank = { ok: true, latencyMs: result.latencyMs, scores: result.scores };
  } catch (err) {
    out.rerank.error = (err as Error).message;
  }
  return out;
}
