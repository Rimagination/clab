const installer = document.querySelector('#installer');
const result = document.querySelector('#result');
const choose = document.querySelector('#choose');
const expected = document.querySelector('#expected').textContent.trim();

function showResult(state, text) {
  result.dataset.state = state;
  result.textContent = text;
}

if (window.crypto?.subtle && window.File?.prototype.arrayBuffer) {
  choose.hidden = false;
  installer.addEventListener('change', async () => {
    const file = installer.files[0];
    if (!file) return;
    installer.disabled = true;
    showResult('checking', '正在本机核对文件…');
    try {
      if (file.size !== 198197697) {
        showResult('error', '文件大小不符。请确认已完整下载 0.2.4 的 DMG，暂时不要安装。');
        return;
      }
      const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      const actual = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
      if (actual === expected) {
        showResult('match', '校验一致。所选文件与本次发布的 Clab 0.2.4 安装包相同。');
      } else {
        showResult('error', '校验不一致，请勿安装。请从官网或官方 GitHub 重新下载。');
      }
    } catch {
      showResult('error', '浏览器未能完成校验。请按下方说明使用终端核对文件。');
    } finally {
      installer.value = '';
      installer.disabled = false;
    }
  });
}
