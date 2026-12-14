import { api } from '../../api/client';
import { ApiError, problemFrom } from '../../api/auth';
import type { components } from '../../api/schema';
import { mark, type PaintTimingSink } from './timing';

/**
 * Paint slice 1 API client (step 6.5a, ADR 0010 §10/§13).
 *
 * The types come straight from the generated OpenAPI schema, so a server change
 * breaks the build instead of the browser. Upload flow (presigned, ADR 0021):
 *
 *   create  -> { version, uploads[] }   (one presigned PUT per material)
 *   complete-> version becomes Applied, the model goes Processing
 *   poll    -> GET /api/models/{id} until Ready (the viewer already polls)
 */
export type TextureVersion = components['schemas']['TextureDto'];
export type CreateTextureRequest = components['schemas']['CreateTextureRequest'];
export type CreateTextureResponse = components['schemas']['CreateTextureResponse'];
export type CompleteTextureResponse = components['schemas']['CompleteTextureResponse'];

/** ProblemDetails + the stable failure code the server adds (ADR 0024 style). */
export interface TextureProblem {
  status: number;
  detail?: string;
  failureCode?: string;
  currentVersion?: number;
}

function problemFromResponse(status: number, body: unknown): TextureProblem {
  const raw = (body ?? {}) as Record<string, unknown>;
  return {
    status,
    detail: typeof raw.detail === 'string' ? raw.detail : undefined,
    failureCode: typeof raw.failureCode === 'string' ? raw.failureCode : undefined,
    currentVersion: typeof raw.currentVersion === 'number' ? raw.currentVersion : undefined,
  };
}

/** GET /api/models/{id}/textures — versions, newest first. */
export async function listTextureVersions(modelId: string): Promise<TextureVersion[]> {
  const { data, error, response } = await api.GET('/api/models/{modelId}/textures', {
    params: { path: { modelId } },
  });
  if (!response.ok || data === undefined) {
    throw new ApiError(response.status, problemFrom(error));
  }

  return data;
}

/** POST /api/models/{id}/textures — reserves a version and returns the PUT URL. */
export async function createTextureVersion(
  modelId: string,
  request: CreateTextureRequest,
): Promise<CreateTextureResponse> {
  const { data, error, response } = await api.POST('/api/models/{modelId}/textures', {
    params: { path: { modelId } },
    body: request,
  });
  if (!response.ok || data === undefined) {
    // The conflict carries currentVersion (which version to open instead).
    throw new TextureApiError(problemFromResponse(response.status, error));
  }

  return data;
}

/** PUTs the PNG exactly where the presigned URL points (no service involved). */
export async function uploadTexturePng(
  uploadUrl: string,
  blob: Blob,
  headers?: Record<string, string> | null,
): Promise<void> {
  const response = await fetch(uploadUrl, {
    method: 'PUT',
    body: blob,
    headers: headers ?? {},
  });
  if (!response.ok) {
    // 403/400 here usually means the presigned URL expired (15 min) or the
    // storage rejected the object: the UI offers "save again" (new version).
    throw new TextureApiError({ status: response.status, failureCode: 'upload_failed' });
  }
}

/** POST .../{version}/complete — applies the version and queues the rebuild. */
export async function completeTextureVersion(
  modelId: string,
  version: number,
): Promise<CompleteTextureResponse> {
  const { data, error, response } = await api.POST(
    '/api/models/{modelId}/textures/{version}/complete',
    { params: { path: { modelId, version } } },
  );
  if (!response.ok || data === undefined) {
    throw new TextureApiError(problemFromResponse(response.status, error));
  }

  return data;
}

/** GET .../{version}/download-url — presigned GET for one saved version. */
export async function textureDownloadUrl(modelId: string, version: number): Promise<string> {
  const { data, error, response } = await api.GET(
    '/api/models/{modelId}/textures/{version}/download-url',
    { params: { path: { modelId, version } } },
  );
  if (!response.ok || data === undefined) {
    throw new ApiError(response.status, problemFrom(error));
  }

  return (data as { url?: string }).url ?? '';
}

/** A paint API failure the UI can act on (conflict, limits, expiry). */
export class TextureApiError extends Error {
  readonly status: number;
  readonly failureCode?: string;
  readonly currentVersion?: number;

  constructor(problem: TextureProblem) {
    super(problem.detail ?? 'Не удалось сохранить покраску.');
    this.name = 'TextureApiError';
    this.status = problem.status;
    this.failureCode = problem.failureCode;
    this.currentVersion = problem.currentVersion;
  }
}

/**
 * The whole save flow in one call (ADR 0010 §10):
 * create a Pending version -> PUT the PNG to storage -> complete it.
 * Returns the version that became current; the caller then reloads the model
 * once Processing reports Ready (the viewer already polls that).
 */
export interface SaveTextureItem {
  materialIndex: number;
  width: number;
  height: number;
  blob: Blob;
}

/**
 * The whole save flow in one call (ADR 0010 §10, multi-material since 6.5c-3):
 * ONE version with one target per changed material -> PUT every PNG -> complete
 * the version once (the server applies all targets atomically).
 */
export async function saveTextures({
  modelId,
  items,
  baseVersion = 0,
  timings,
}: {
  modelId: string;
  items: SaveTextureItem[];
  /** Version the session started from; the server refuses a stale one (409). */
  baseVersion?: number;
  /** TD-54 diagnostic hook (see ./timing): stage name -> elapsed ms. */
  timings?: PaintTimingSink;
}): Promise<number> {
  const tick = timings ?? (() => undefined);
  if (items.length === 0) {
    throw new TextureApiError({ status: 400, failureCode: 'texture_invalid' });
  }

  let started = mark();
  const created = await createTextureVersion(modelId, {
    baseVersion,
    targets: items.map((item) => ({
      materialIndex: item.materialIndex,
      width: item.width,
      height: item.height,
    })),
  });
  tick('create', mark() - started, { version: created.version, materials: items.length });
  if (!created.uploads || created.uploads.length !== items.length || created.version === undefined) {
    throw new TextureApiError({ status: 502, failureCode: 'internal' });
  }

  // The server answers one upload per target, in the order it stored the
  // targets; match by materialIndex (never by array position).
  started = mark();
  for (const item of items) {
    const upload = created.uploads.find((candidate) => candidate.materialIndex === item.materialIndex);
    if (!upload?.uploadUrl) {
      throw new TextureApiError({ status: 502, failureCode: 'internal' });
    }
    await uploadTexturePng(upload.uploadUrl, item.blob, upload.headers as Record<string, string> | null);
  }
  tick('upload', mark() - started, {
    bytes: items.reduce((sum, item) => sum + item.blob.size, 0),
  });

  started = mark();
  const completed = await completeTextureVersion(modelId, created.version);
  tick('complete', mark() - started, { version: completed.version ?? created.version });
  return completed.version ?? created.version;
}
