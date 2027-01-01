import { apiVoice, voiceApiBaseUrl } from '../../core/config.js';
import type { Questions } from './fields.js';

export async function configureVoice({ ask, policy, secrets, secret, clearCredentials, print }: Questions) {
  const mode = await ask('ボイスチャット', {
    choices: [['off', '無効'], ['local', 'ローカル合成（Irodori-TTS v5、GPU・CPU 自動選択）'], ['api', '外部 API で合成（返答本文を送信）']],
    initial: policy.VOICE_ENABLED === '1' ? policy.VOICE_API_BASE_URL ? 'api' : 'local' : 'off',
  });
  policy.VOICE_ENABLED = mode === 'off' ? '0' : '1';
  if (mode === 'off') return;
  if (mode === 'local') {
    if (policy.VOICE_API_BASE_URL) print('保存時に外部音声合成の URL・キー・声の設定を解除します。');
    delete policy.VOICE_API_BASE_URL;
    delete policy.VOICE_API_VOICE;
    delete secrets.VOICE_API_KEY;
    return;
  }
  const url = await ask('音声合成 API のベース URL（末尾 /v1）', {
    initial: policy.VOICE_API_BASE_URL,
    check: value => {
      try { return !!voiceApiBaseUrl(value); }
      catch { return false; }
    },
  });
  const baseUrl = voiceApiBaseUrl(url);
  if (baseUrl !== policy.VOICE_API_BASE_URL) {
    clearCredentials('VOICE_API_KEY');
    delete policy.VOICE_API_VOICE;
  }
  policy.VOICE_API_BASE_URL = baseUrl;
  if (baseUrl.startsWith('http:')) print('HTTP では返答本文と API キーが暗号化されずに送信されます。');
  await secret('VOICE_API_KEY', '音声合成 API キー（任意）', true);
  policy.VOICE_API_VOICE = await ask('音声合成 API の声（custom は声の説明文、voice1〜voice3 は登録音声）', {
    choices: apiVoice.options, initial: policy.VOICE_API_VOICE ?? 'custom',
  });
}
