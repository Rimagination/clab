// npm and installed v2/v3 readers accept SemVer. The signed wire version
// keeps that format, while Windows, app.getVersion() and release tags use
// the numeric revision. Same-core upgrades are ordered by clabBuild.
export function windowsVersion(version) {
  return version.replace(/^(\d+\.\d+\.\d+)\+win\.(\d+)$/, '$1.$2');
}

export function updateVersion(version) {
  return version.replace(/^(\d+\.\d+\.\d+)\.(\d+)$/, '$1+win.$2');
}
