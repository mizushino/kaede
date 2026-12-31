import fs from 'node:fs';
import path from 'node:path';

export type VoiceGpu = 'vulkan' | 'cuda';

export function voiceGpuBackend(root: string): VoiceGpu | undefined {
  if (process.platform !== 'linux') return;
  let backend: VoiceGpu;
  if (process.arch === 'x64') {
    if (!fs.existsSync('/dev/dri') && !fs.existsSync('/dev/nvidiactl')) return;
    backend = 'vulkan';
  } else if (process.arch === 'arm64') {
    if (!fs.existsSync('/dev/nvhost-ctrl-gpu') && !fs.existsSync('/dev/nvgpu/igpu0/ctrl') &&
        !fs.existsSync('/dev/nvidiactl')) return;
    backend = 'cuda';
  } else return;
  const executable = path.resolve(root, '.voice/irodori', backend, 'speech');
  try {
    fs.accessSync(executable, fs.constants.X_OK);
    if (fs.realpathSync(executable) === executable && fs.statSync(executable).isFile()) return backend;
  } catch {
    return;
  }
}
