// Only expose sign-in links from known hosts for this agent. Never open a URL
// automatically or infer a successful login from provider output.
const hosts: Record<string, string[]> = {
  codex: ['auth.openai.com'], claude: ['claude.ai', 'console.anthropic.com', 'platform.claude.com'],
  cursor: ['cursor.com', 'www.cursor.com'], antigravity: ['accounts.google.com'],
  'github-copilot': ['github.com'], kimicli: ['auth.kimi.com', 'www.kimi.com', 'kimi.com'],
  'qoder-cn': ['qoder.cn'], zcode: ['open.bigmodel.cn', 'z.ai', 'www.z.ai'],
  'grok-build': ['accounts.x.ai', 'auth.x.ai'], 'devin-cli': ['app.devin.ai'],
  'minimax-code': ['platform.minimax.io', 'platform.minimaxi.com'],
  'qwen-code': ['chat.qwen.ai', 'qwen.ai'],
};

const menus = new Set(['opencode', 'hermes', 'zcode', 'pi', 'deveco', 'codebuddy-code', 'mimo-code', 'glm-acp-agent', 'qwen-code']);
const selected = /^(?:[>❯›❱➜▶●◆]|->)\s*/u;
const menuPrompt = /choose|select|pick (?:a|an)|arrow keys|navigate|选择|切换|↑.*↓/i;
const codePrompt = /(?:paste|enter|input|type).{0,28}(?:auth(?:orization)? code|verification code|token|code from|code here)|(?:输入|粘贴).{0,12}(?:授权码|验证码|令牌)/i;
const confirmPrompt = /(?:\[y\/n\]|\(y\/n\)|press (?:enter|return)|按(?:下)?(?:回车|enter))/i;
const secretPrompt = /(?:enter|paste|input|provide|输入|粘贴).{0,24}(?:api[ _-]?key|password|密钥|密码)|^(?:API[ _-]?Key|Password|密钥|密码)\s*[:：]/i;

export function signInStep(id: string, output: string, providerStarted: boolean) {
  const lines = output.slice(-5000).split(/[\r\n]+/).map(s => s.trim().replace(/^[│┃]\s*/u, '')).filter(Boolean);
  const last = lines.at(-1) ?? '';
  const recent = lines.slice(-12);
  const link = recent.join('\n').match(/https:\/\/[^\s<>"`']+/gi)?.at(-1);
  let url: string | undefined;
  if (link) {
    try {
      const u = new URL(link);
      if (hosts[id]?.includes(u.hostname) && !u.port && !u.username && !u.password) url = u.href;
    } catch { /* incomplete provider message */ }
  }
  const deviceCode = recent.join('\n').match(/(?:device code|user code|one-time code|verification code|设备码|验证码)\s*[:：]?\s*([A-Z0-9]{4}-[A-Z0-9]{4})\b/i)?.[1];
  const prompt = [...recent].reverse().find(line => menuPrompt.test(line));
  const current = [...recent].reverse().find(line => selected.test(line) && !/https?:/.test(line));
  const choice = current?.replace(selected, '').slice(0, 180) || (prompt && recent.slice(recent.lastIndexOf(prompt) + 1)
    .filter(line => line.length <= 80 && !/https?:|[\\/]|(?:enter|esc)\b/i.test(line)).slice(0, 6).join('\n'));
  const question = last.length <= 240 && !/https?:|\x1b/.test(last) ? last : '';
  if (secretPrompt.test(last)) return { kind: 'secret' } as const;
  if (codePrompt.test(last) || (id === 'antigravity' && url)) return { kind: 'code', url } as const;
  if (confirmPrompt.test(last) && question) return { kind: 'confirm', question, yesNo: /y\/n/i.test(last), url, deviceCode } as const;
  if (url || deviceCode) return { kind: 'browser', url, deviceCode } as const;
  if (link) return { kind: 'fallback' } as const;
  if (choice) return { kind: 'menu', choice } as const;
  if ((id === 'pi' || id === 'codebuddy-code') && !providerStarted) return { kind: 'provider' } as const;
  if (menus.has(id) || !last) return { kind: 'wait' } as const;
  if (id === 'antigravity') return { kind: 'code' } as const;
  return { kind: 'browser' } as const;
}
