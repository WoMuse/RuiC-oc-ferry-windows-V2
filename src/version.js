// OpenCode 版本适配：V1（≤1.x）与 V2（≥2.0）的运行时包名、API 路由、配置 schema 都不同。
// 集中在这里判断，避免各处散落正则。
export const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

// V1 二进制 --version 输出裸版本（1.19.6），V2 输出带前缀（opencode v2.4.3）。
// 统一剥掉前缀，让版本比较、目录命名、健康检查比对都能用同一个值。
export function normalizeVersion(output) {
  const text = String(output ?? '').trim();
  const match = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/.exec(text)
    || /^opencode\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/i.exec(text);
  return match ? match[1] : text;
}

export function parseMajor(version) {
  const match = /^(\d+)\./.exec(normalizeVersion(version));
  return match ? Number(match[1]) : null;
}

export const isV2 = version => parseMajor(version) === 2;

// V2 的 npm 包是 scoped 的：@opencode/cli-<platform>-<arch>，二进制仍是 opencode(.exe)。
// V1 是 opencode-<platform>-<arch>。
export function runtimePackageFor(major, platform = process.platform, arch = process.arch) {
  if (!['darwin', 'win32', 'linux'].includes(platform) || !['x64', 'arm64'].includes(arch))
    throw new Error(`不支持的系统或架构：${platform}/${arch}`);
  const binary = platform === 'win32' ? 'opencode.exe' : 'opencode';
  if (major === 2) {
    const os = platform === 'win32' ? 'windows' : platform;
    return { name: `@opencode/cli-${os}-${arch}`, binary, major: 2, member: `package/bin/${binary}` };
  }
  const os = platform === 'win32' ? 'windows' : platform;
  return { name: `opencode-${os}-${arch}`, binary, major: 1, member: `package/bin/${binary}` };
}

// scoped 包的 tarball 路径形如 /@opencode/cli-windows-x64/-/cli-windows-x64-2.4.3.tgz
export function tarballPathFor(pkg, version) {
  const short = pkg.name.split('/').pop();
  return `/${pkg.name}/-/${short}-${version}.tgz`;
}
