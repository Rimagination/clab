import type { AcpRegistryAgent, AcpRegistryPlatformTarget } from './acpRegistry.js';

// Vendor checksums pinned with each release. MiMo has no checksum sidecar,
// so only the locally verified Windows archive is enabled.
const cursorHashes: Record<string, string> = {
  'windows-x86_64': '1e30ad3277ace7bd53a0ea49ef1d6ed73e205612172381a14acfc8d784fc28a2',
  'windows-aarch64': 'f4d335aa1919a9da33090b48b824d7c7f1e2be710de1581fc534e35a61f32147',
  'darwin-x86_64': '0299749f699ec2ad2f72f269c205e071cbad51696e09e8e2012fdb716ca5a59a',
  'darwin-aarch64': '9bc6d9a99fe771015175a198dc2fd727d5d782ebc12cb1b4642ad3a2ec74189a',
  'linux-x86_64': 'a3e30342107d18925ec8f0caaddfdaea187ea05b7d8498259c34e3bbb5635094',
  'linux-aarch64': '9e4036633c7f34754a335156876a5bd257c97387e8f2de39277205ecbaaa004d',
};

const devinHashes: Record<string, string> = {
  'windows-x86_64': 'e3c1bdad47da782179031652d105ab9daf5c9784eac19b3eb50274a848395bf2',
  'windows-aarch64': '5eec618c29b410fd40c81ea22b79877c5e66ea1dc31f6e3380a51a4122a614ed',
  'darwin-x86_64': '3641e2a8815b182fecbfb0ad172456d35bcaf33e87122e754c7aef116d32d30b',
  'darwin-aarch64': 'c917e3f7e070fa4166ef56caef1797e8298e40003c747079a639c97dbb26440a',
  'linux-x86_64': '1edcb419fd3b1327624c2458d7d08db653a7619a6b57831076a7fe6c89f3589d',
  'linux-aarch64': 'b21fd1d1fb0f00bdc05adb81cd9e0ef535e96ae35ca8a3f7ade008b7391b400f',
};

const uvHashes: Record<string, string> = {
  'windows-x86_64': '4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f',
  'windows-aarch64': '8499027486706f43a068b484e8ff22cc2eafe84d9207da46de848832544ff404',
  'darwin-x86_64': '07fdb9ee2c47f75a690aa112499a47795d16f4d4c6003e1fb039d129a7f75f45',
  'darwin-aarch64': '9f29a3f22aff771cb5695eb5e3f77e359177e6d09ea0278b0aa3928ec6b63fb1',
  'linux-x86_64': '5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9',
  'linux-aarch64': '8c02faed8eca1fba99194a9ee56c4795ff78d894bb28559cc2898257d7a88fef',
};

const nodeHashes: Record<string, string> = {
  'windows-x86_64': '6e50ce5498c0cebc20fd39ab3ff5df836ed2f8a31aa093cecad8497cff126d70',
  'windows-aarch64': 'a7b7c68490e4a8cde1921fe5a0cfb3001d53f9c839e416903e4f28e727b62f60',
  'darwin-x86_64': '2526230ad7d922be82d4fdb1e7ee1e84303e133e3b4b0ec4c2897ab31de0253d',
  'darwin-aarch64': '25495ff85bd89e2d8a24d88566d7e2f827c6b0d3d872b2cebf75371f93fcb1fe',
  'linux-x86_64': 'ace9fa104992ed0829642629c46ca7bd7fd6e76278cb96c958c4b387d29658ea',
  'linux-aarch64': '734ff04fa7f8ed2e8a78d40cacf5ac3fc4515dac2858757cbab313eb483ba8a2',
};

export const nodeVersion = '24.14.1';

export function privateRelease(id: string, platform?: AcpRegistryPlatformTarget): AcpRegistryAgent | undefined {
  if (!platform) return;
  const [os, arch] = platform.split('-');
  const win = os === 'windows';
  const cpu = arch === 'aarch64' ? 'arm64' : 'x64';
  const triple = arch + (win ? '-pc-windows' : os === 'darwin' ? '-apple-darwin' : '-unknown-linux');
  const ext = win ? '.zip' : '.tar.gz';
  function binary(version: string, archive: string, cmd: string, sha256: string): AcpRegistryAgent | undefined {
    if (!sha256) return;
    return { id, name: id, version, description: '', distribution: {
      binary: { [platform!]: { archive, cmd: './' + cmd, sha256 } },
    } };
  }
  switch (id) {
    case 'cursor':
      return binary('2026.12.23', 'https://downloads.cursor.com/lab/2026.12.23-045d656/' + os + '/' + cpu + '/agent-cli-package' + ext,
        'dist-package/cursor-agent' + (win ? '.cmd' : ''), cursorHashes[platform]);
    case 'devin-cli':
      return binary('3000.18.13', 'https://static.devin.ai/cli/3000.18.13/devin-3000.18.13-' + triple + ext,
        win ? 'bin/devin.exe' : 'bin/devin', devinHashes[platform]);
    case 'mimo-code':
      if (platform !== 'windows-x86_64') return;
      return binary('0.1.18', 'https://mimocode.cnbj1.mi-fds.com/mimocode/mimocode/releases/v0.1.18/mimocode-windows-x64.zip',
        'mimo.exe', 'db9929005ddb919dc74af52878b8387e15f94d703500931d2f93a385a3c1a7df');
    case 'clab-uv': {
      const name = 'uv-' + triple + (win ? '-msvc' : os === 'linux' ? '-gnu' : '');
      return binary('0.14.0', 'https://github.com/astral-sh/uv/releases/download/0.14.0/' + name + ext,
        win ? 'uv.exe' : name + '/uv', uvHashes[platform]);
    }
    case 'clab-node': {
      const folder = 'node-v' + nodeVersion + '-' + (win ? 'win' : os) + '-' + cpu;
      return binary(nodeVersion, 'https://nodejs.org/dist/v' + nodeVersion + '/' + folder + ext,
        folder + (win ? '/node.exe' : '/bin/node'), nodeHashes[platform]);
    }
  }
}
