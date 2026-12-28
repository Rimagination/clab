import DOMPurify from 'dompurify';
import { marked, Renderer } from 'marked';
import { AGENT_LOGOS } from '../src/basicAgentLogos.js';
import { PROFILE_AVATARS, avatarPresetOf } from '../src/userAvatarPresets.js';
import type { ConnectAttachment } from '../shared/connect-attachments.js';

const iconPaths: Record<string, string> = {
  document: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8ZM14 2v6h6M8 13h8m-8 4h6',
  shield: 'M12 2 4 5v6c0 5 3 9 8 11 5-2 8-6 8-11V5ZM8.5 12l2.5 2.5 4.5-5',
  tasks: 'M9 5h11M9 12h11M9 19h11M3 5l1 1 2-2M3 12l1 1 2-2M3 19l1 1 2-2',
  user: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0Z',
  refresh: 'M3 12a9 9 0 0 1 15.4-6.4L21 8M21 3v5h-5M21 12a9 9 0 0 1-15.4 6.4L3 16M3 21v-5h5',
  attach: 'm21 11-9 9a6 6 0 0 1-8.5-8.5l9-9A4 4 0 0 1 18 8L9 17a2 2 0 0 1-3-3l8-8',
  plus: 'M12 5v14M5 12h14',
  search: 'M16 16l4 4M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0',
  back: 'm14 6-6 6 6 6M8 12h12',
  'chevron-right': 'm9 18 6-6-6-6',
  'chevron-left': 'm14 6-6 6 6 6',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  pin: 'm15 3 6 6-3 1-2 5v2l-2 2-9-9 2-2h2l5-2 1-3ZM9 15l-5 5',
  edit: 'm15 5 4 4M4 20l4.5-.9L20 7.6a2.8 2.8 0 0 0-4-4L4.9 15.5 4 20Z',
  archive: 'M4 8h16v11a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V8ZM3 4h18v4H3zM10 12h4',
  inbox: 'M3 13l2-8h14l2 8v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5Zm0 0h6l1.4 2h3.2l1.4-2h6',
  feedback: 'M4 5h16v14H4zM4 7l8 6 8-6',
  trash: 'M3 6h18M9 6V3h6v3M5 6l1 14h12l1-14M10 10v6m4-6v6',
  down: 'M12 4v15m-5-5 5 5 5-5',
  close: 'm6 6 12 12M18 6 6 18',
  filter: 'M4 7h16M7 12h10m-7 5h4',
  folder: 'M3 19V6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z',
  calendar: 'M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Zm2-2v4m10-4v4M3 10h18',
  activity: 'M3 12h4l3-7 4 14 3-7h4',
  chat: 'M20 11a8 8 0 0 1-8 8H4l1.3-4A8 8 0 1 1 20 11Z',
  group: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-3.9A4 4 0 0 0 17 7M13 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  send: 'M12 19V5m-6 6 6-6 6 6',
  copy: 'M8 6V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-2M5 9h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1Z',
  check: 'm5 12 4 4L19 6',
  chevron: 'm6 9 6 6 6-6',
  monitor: 'M4 4h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm4 16h8m-4-3v3',
};

export function icon(name: string) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', iconPaths[name] ?? '');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', name === 'more' ? '2.8' : '1.65');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

function image(src: string) {
  const img = new Image();
  img.alt = '';
  img.src = src;
  return img;
}

const agentNames: Record<string, string> = {
  codex: 'Codex', qoder: 'Qoder', gemini: 'Gemini', workbuddy: 'WorkBuddy',
  zcode: 'ZCode', claude: 'Claude Code', 'claude-code': 'Claude Code',
  'deepseek-harness': 'DeepSeek', opencode: 'OpenCode', antigravity: 'Antigravity',
  hermes: 'Hermes', trae: 'TRAE', pi: 'Pi', cursor: 'Cursor',
};

export function agentName(id?: string | null) {
  return id ? (Object.hasOwn(agentNames, id) ? agentNames[id] : id) : 'Agent';
}

function agentMark(id: string) {
  const logo = Object.hasOwn(AGENT_LOGOS, id) ? AGENT_LOGOS[id] : undefined;
  if (!logo) {
    const initial = document.createElement('span');
    initial.textContent = agentName(id).slice(0, 1).toUpperCase();
    return initial;
  }
  const img = image(logo.src);
  img.className = logo.fit === 'cover' ? 'cover' : logo.inset && logo.inset > 0.15 ? 'inset' : '';
  return img;
}

export function avatar(id?: string | null, members: string[] = [], group = false) {
  const node = document.createElement('span');
  node.className = 'avatar';
  node.setAttribute('aria-hidden', 'true');
  if (members.length > 1) {
    node.classList.add('mosaic');
    if (members.length > 4) node.classList.add('dense');
    node.append(...members.slice(0, 9).map(agentMark));
  } else if (id || members[0]) {
    node.append(agentMark(id || members[0]));
  } else {
    node.append(group ? icon('group') : image('/clab-logo.svg'));
  }
  return node;
}

export function userAvatar(presetId?: string, uploaded?: string) {
  const node = document.createElement('span');
  node.className = 'avatar message-user-avatar';
  node.setAttribute('aria-hidden', 'true');
  const preset = PROFILE_AVATARS.find(option => option.id === presetId);
  const fallback = preset ? image(preset.src) : avatarPresetOf(presetId)?.glyph ?? image(PROFILE_AVATARS[0].src);
  if (fallback instanceof HTMLImageElement) fallback.className = 'cover';
  if (uploaded) {
    const img = image(uploaded);
    img.className = 'cover';
    img.dataset.userAvatarImage = '';
    img.addEventListener('error', () => node.replaceChildren(fallback), { once: true });
    node.append(img);
  } else {
    node.append(fallback);
  }
  return node;
}

export function markdown(source: string, attachments: ConnectAttachment[] = [], openAttachment?: (file: ConnectAttachment) => void) {
  const localLinks = new Map(attachments.map(file => [file.source, file.id]));
  const renderer = new Renderer();
  const plainLink = renderer.link;
  const plainImage = renderer.image;
  renderer.link = function (token) {
    const id = localLinks.get(token.href);
    return id && /^[a-f0-9]{32}$/.test(id)
      ? '<button type="button" data-attachment="' + id + '">' + this.parser.parseInline(token.tokens) + '</button>'
      : plainLink.call(this, token);
  };
  renderer.image = function (token) {
    return localLinks.has(token.href) ? '' : plainImage.call(this, token);
  };
  const fragment = DOMPurify.sanitize(marked.parse(source, { async: false, gfm: true, renderer }), {
    ALLOWED_TAGS: ['p', 'strong', 'em', 'b', 'i', 's', 'del', 'a', 'code', 'pre', 'br', 'hr', 'ul', 'ol', 'li',
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'button'],
    ALLOWED_ATTR: ['href', 'title', 'start', 'type', 'data-attachment'],
    ADD_URI_SAFE_ATTR: ['data-attachment'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    ALLOWED_URI_REGEXP: /^https?:\/\//i,
    RETURN_DOM_FRAGMENT: true,
  });
  for (const link of fragment.querySelectorAll('a[href]')) {
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');
  }
  for (const button of fragment.querySelectorAll('button')) {
    const file = attachments.find(item => item.id === button.dataset.attachment);
    if (!file || !openAttachment) {
      button.replaceWith(...button.childNodes);
      continue;
    }
    button.type = 'button';
    button.className = 'inline-attachment-link';
    button.addEventListener('click', () => openAttachment(file));
  }
  for (const table of fragment.querySelectorAll('table')) {
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll';
    wrapper.tabIndex = 0;
    wrapper.setAttribute('role', 'region');
    wrapper.setAttribute('aria-label', '可横向滚动的表格');
    table.replaceWith(wrapper);
    wrapper.append(table);
  }
  return fragment;
}
