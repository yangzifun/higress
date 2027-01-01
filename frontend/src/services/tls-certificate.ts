import { TlsCertificate, TlsCertificateResponse } from '@/interfaces/tls-certificate';
import request from './request';

/**
 * Get TLS Certificate List
 * @param payload
 * @returns
 */
export const getTlsCertificates = (): Promise<TlsCertificateResponse> => {
  return request.get<any, TlsCertificateResponse>('/v1/tls-certificates');
};

/**
 * Add TLS Certificate
 * @param payload
 * @returns
 */
export const addTlsCertificate = (payload: TlsCertificate): Promise<any> => {
  return request.post<any, any>(`/v1/tls-certificates`, payload);
};

/**
 * Delete TLS Certificate
 * @param payload
 * @returns
 */
export const deleteTlsCertificate = (name: string): Promise<any> => {
  return request.delete<any, any>(`/v1/tls-certificates/${name}`);
};

/**
 * Update TLS Certificate
 * @param payload
 * @returns
 */
export const updateTlsCertificate = (payload: TlsCertificate): Promise<any> => {
  return request.put<any, any>(`/v1/tls-certificates/${payload.name}`, payload);
};

/**
 * Suggest an auto-generated certificate name from certificate PEM (CN/SAN domains).
 */
export const suggestCertName = (cert: string): Promise<{ name: string; domains?: string[] }> => {
  return request.post<any, { name: string; domains?: string[] }>('/v1/tls-certificates/suggest-name', { cert });
};

/**
 * Get certificate file content (PEM) by certificate name.
 * Backend returns { cert, key }; used by the detail modal "证书文件" section.
 */
export const getCertContent = (name: string): Promise<{ cert: string; key: string }> => {
  return request.get<any, { cert: string; key: string }>(`/v1/tls-certificates/${name}/content`);
};
