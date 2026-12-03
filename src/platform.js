import os from 'node:os';
import path from 'node:path';

// 数据目录按系统惯例落位：macOS 走 Application Support，Windows 走 APPDATA，
// 其余走 XDG。目录名与本产品的应用标识一致，避免和别的工具挤在同一个文件夹里。
export function dataDirectory(platform = process.platform, env = process.env, home = os.homedir()) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'darwin') return p.join(home, 'Library', 'Application Support', 'OC Ferry');
  if (platform === 'win32') return p.join(env.APPDATA || p.join(home, 'AppData', 'Roaming'), 'OC Ferry');
  return p.join(env.XDG_CONFIG_HOME || p.join(home, '.config'), 'OC Ferry');
}

import { runtimePackageFor } from './version.js';

// OpenCode 的官方 npm 包按平台/架构分开发布，二进制名在 Windows 上带 .exe。
// 默认取 V2（当前最新 2.4.3）；V1 可通过 FERRY_OPENCODE_MAJOR=1 或显式参数指定。
export function runtimePackage(platform = process.platform, arch = process.arch, major = defaultMajor()) {
  return runtimePackageFor(major, platform, arch);
}

export function defaultMajor(env = process.env) {
  return Number(env.FERRY_OPENCODE_MAJOR) === 1 ? 1 : 2;
}
