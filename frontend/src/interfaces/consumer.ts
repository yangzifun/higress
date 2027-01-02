export interface Consumer {
  name: string;
  credentials: Credential[];
}

export interface Credential {
  type: string;
  [propName: string]: any;
}

export const CredentialType = {
  // displayColor 用 antd 语义预设色（半透明语义底、随主题切换），弃硬编码 hex（峰巢对齐 §3.10）
  KEY_AUTH: { key: 'key-auth', displayName: 'Key Auth', enabled: true, displayColor: 'blue' },
  OAUTH2: { key: 'oauth2', displayName: 'OAuth2', enabled: false, displayColor: 'blue' },
  JWT_AUTH: { key: 'jwt-auth', displayName: 'JWT', enabled: false, displayColor: 'blue' },
};

export interface KeyAuthCredential extends Credential {
  source: string;
  key?: string;
  values?: string[];
  credentialCount?: number;
  append?: boolean;
}

export enum KeyAuthCredentialSource {
  BEARER = 'BEARER',
  HEADER = 'HEADER',
  QUERY = 'QUERY',
}
