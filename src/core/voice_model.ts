// Both workers use the same model file, but report different names at startup.
function pdd(steps: 2 | 4, decoder: 'w384-48k' | 'w768-48k') {
  return {
    id: `pdd${steps}` as const,
    label: `PDD${steps}`,
    file: `Irodori-TTS-1.3B-PDD-${steps}step-v5-Q8_0.gguf`,
    cpuName: `irodori-tts-v5-pdd${steps}`,
    gpuName: `Irodori-TTS-v5-Small-PDD-${steps}step`,
    decoder,
  } as const;
}

export const defaultVoiceModel = pdd(2, 'w384-48k');
export const localVoiceModels = [defaultVoiceModel, pdd(4, 'w768-48k')];
export type LocalVoiceModel = typeof localVoiceModels[number];

export function localVoiceModel(env: NodeJS.ProcessEnv): LocalVoiceModel {
  const id = env.VOICE_LOCAL_MODEL ?? defaultVoiceModel.id;
  const model = localVoiceModels.find(m => m.id === id);
  if (!model) throw new Error('Invalid VOICE_LOCAL_MODEL (expected pdd2 or pdd4)');
  return model;
}

export function voiceSetupCommand(env: NodeJS.ProcessEnv) {
  if (env.VOICE_API_BASE_URL) return 'npm run voice:setup -- --asr-only';
  const model = localVoiceModel(env);
  return model === defaultVoiceModel ? 'npm run voice:setup' : `npm run voice:setup -- --model ${model.id}`;
}
