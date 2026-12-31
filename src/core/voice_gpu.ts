import fs from 'node:fs';
import path from 'node:path';

export function hasVulkanWorker(root: string) {
  if (process.platform !== 'linux' || process.arch !== 'x64') return false;
  if (!fs.existsSync('/dev/dri') && !fs.existsSync('/dev/nvidiactl')) return false;
  const executable = path.resolve(root, '.voice/irodori/vulkan/speech');
  try {
    fs.accessSync(executable, fs.constants.X_OK);
    return fs.realpathSync(executable) === executable && fs.statSync(executable).isFile();
  } catch {
    return false;
  }
}
