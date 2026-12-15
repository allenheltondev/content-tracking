/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE_URL: string;
  readonly VITE_AWS_REGION: string;
  readonly VITE_USER_POOL_ID: string;
  readonly VITE_USER_POOL_CLIENT_ID: string;
  readonly VITE_STREAM_BASE_URL?: string;
  // The Audio Enhancer app, when it is not at audio.<this app's domain>.
  readonly VITE_AUDIO_APP_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
