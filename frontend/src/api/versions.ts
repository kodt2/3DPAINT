import type { components } from './schema';
import { sessionFetch } from './session';

/**
 * Model versions and downloads (step 6.5c-1, TD-59, ADR 0010 §10/§11).
 *
 * The versions API is the viewer's source of truth for "what can I look at":
 * the untouched upload ("original") and every paint version, each with its own
 * rebuilt GLB and preview. The download endpoint is the single server-side
 * place where `canDownloadProcessed` is enforced; the SPA only mirrors the flag
 * from `/api/config`.
 */
export type VersionsPayload = components['schemas']['VersionsResponse'];
export type TextureVersion = components['schemas']['TextureVersionDto'];
export type DownloadTarget = 'glb' | 'original' | 'png';

/** `?v=` value: the page's selection. */
export type VersionSelection = 'latest' | 'original' | number;

/**
 * Parses the `?v=` query parameter. Anything that is not `original` or a
 * positive integer means "latest", so a hand-edited or stale URL never breaks
 * the page (and never loads a foreign version: the server authorises anyway).
 */
export function resolveVersionParam(raw: string | null | undefined): VersionSelection {
  if (!raw) {
    return 'latest';
  }

  if (raw === 'original') {
    return 'original';
  }

  if (/^\d+$/.test(raw)) {
    const number = Number(raw);
    return number > 0 ? number : 'latest';
  }

  return 'latest';
}

/** The query string value for a selection ('latest' keeps the URL clean). */
export function versionParamOf(selection: VersionSelection): string | null {
  if (selection === 'original') {
    return 'original';
  }
  return typeof selection === 'number' ? String(selection) : null;
}

/** GET /api/models/{id}/versions. */
export async function listVersions(modelId: string): Promise<VersionsPayload> {
  const response = await sessionFetch(`/api/models/${modelId}/versions`, {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    throw new Error(`versions request failed: ${response.status}`);
  }

  return (await response.json()) as VersionsPayload;
}

/**
 * POST .../textures/{version}/restore — "сделать текущей". The server creates
 * a NEW version that reuses the saved texture (ADR 0010 §10: history is
 * append-only), so the model goes to Processing again.
 */
export async function restoreVersion(modelId: string, version: number): Promise<number> {
  const response = await sessionFetch(`/api/models/${modelId}/textures/${version}/restore`, {
    method: 'POST',
  });
  if (!response.ok) {
    throw new Error(`restore failed: ${response.status}`);
  }

  const body = (await response.json()) as { version?: number };
  return body.version ?? version;
}

/**
 * GET /api/models/{id}/download — the API streams the file (the SPA
 * authenticates with its session cookie, and Minio's SDK cannot put a filename
 * into a presigned URL), so the blob is saved under the name the server chose.
 */
export async function downloadFile(
  modelId: string,
  options: { version: VersionSelection; target: DownloadTarget },
): Promise<string> {
  const query = new URLSearchParams({
    version: options.version === 'latest' ? 'latest' : String(options.version),
    target: options.target,
  });
  const response = await sessionFetch(`/api/models/${modelId}/download?${query.toString()}`);
  if (!response.ok) {
    throw new Error(`download failed: ${response.status}`);
  }

  const disposition = response.headers.get('content-disposition') ?? '';
  const match = /filename="?([^";]+)"?/i.exec(disposition);
  const fileName = match?.[1] ?? 'model.glb';

  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // The browser needs the URL alive until the download starts.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return fileName;
}
