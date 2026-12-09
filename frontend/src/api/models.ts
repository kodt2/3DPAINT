import { useQuery } from '@tanstack/react-query';
import { api } from './client';
import type { components } from './schema';
import { ApiError, problemFrom } from './auth';

export type Model = components['schemas']['ModelDto'];
export type ModelDetail = components['schemas']['ModelDetailDto'];
export type ModelsPage = components['schemas']['ModelsPageDto'];
export type CreateModelRequest = components['schemas']['CreateModelRequest'];
export type CreateModelResponse = components['schemas']['CreateModelResponse'];
export type CompleteModelResponse = components['schemas']['CompleteModelResponse'];

/**
 * Default page size for the library; must match
 * ModelsApiController.DefaultPageSize (the server rejects pageSize > 100).
 */
export const DEFAULT_PAGE_SIZE = 20;

/** Shared prefix of all model-list query keys (used for invalidation). */
export const modelsListKey = ['models'] as const;

/** GET /api/models — the current user's models, one page at a time. */
export function useModels(page: number, pageSize = DEFAULT_PAGE_SIZE) {
  return useQuery({
    queryKey: [...modelsListKey, { page, pageSize }],
    queryFn: async (): Promise<ModelsPage> => {
      const { data, error, response } = await api.GET('/api/models', {
        params: { query: { page, pageSize } },
      });
      if (!response.ok || data === undefined) {
        throw new ApiError(response.status, problemFrom(error));
      }
      return data;
    },
  });
}

/**
 * GET /api/models/{id} — a single model (owner-scoped, ADR 0013):
 * a model that does not exist or belongs to another user is a 404.
 */
export async function getModel(id: string): Promise<ModelDetail> {
  const { data, error, response } = await api.GET('/api/models/{id}', {
    params: { path: { id } },
  });
  if (!response.ok || data === undefined) {
    throw new ApiError(response.status, problemFrom(error));
  }
  return data;
}

/**
 * POST /api/models — start a presigned upload (step 5.2, ADR 0021): the
 * server creates the Pending model row and returns the presigned S3 PUT URL.
 * Errors: 400 (validation), 401, 429 (pending quota exceeded).
 */
export async function createModel(request: CreateModelRequest): Promise<CreateModelResponse> {
  const { data, error, response } = await api.POST('/api/models', { body: request });
  if (!response.ok || data === undefined) {
    throw new ApiError(response.status, problemFrom(error));
  }
  return data;
}

/**
 * POST /api/models/{id}/complete — finish a presigned upload (step 5.2,
 * ADR 0021): the server validates the S3 object (size, GLB header) and
 * finalizes the model (TEMP: directly to Ready until step 6).
 * Errors: 404 (unknown/foreign model), 409 (object missing — retryable),
 * 422 (object rejected: format/size — not retryable).
 */
export async function completeModel(id: string): Promise<CompleteModelResponse> {
  const { data, error, response } = await api.POST('/api/models/{id}/complete', {
    params: { path: { id } },
  });
  if (!response.ok || data === undefined) {
    throw new ApiError(response.status, problemFrom(error));
  }
  return data;
}

/**
 * POST /api/models/{id}/retry — re-queues a Failed model (or a Processing one
 * that is stuck longer than the service timeout, step 6.1, ADR 0023).
 * Errors: 404 (unknown/foreign), 409 when the state does not allow a retry —
 * the ProblemDetails carries `failureCode` for a failure a retry cannot fix
 * (not a GLB, size mismatch, over the limits).
 */
export async function retryModel(id: string): Promise<CompleteModelResponse> {
  const { data, error, response } = await api.POST('/api/models/{id}/retry', {
    params: { path: { id } },
  });
  if (!response.ok || data === undefined) {
    throw new ApiError(response.status, problemFrom(error));
  }
  return data;
}

/**
 * DELETE /api/models/{id} — 204 on success. 404 means the model is gone
 * (or, by the owner-scoped contract, never belonged to this user).
 */
export async function deleteModel(id: string): Promise<void> {
  const { error, response } = await api.DELETE('/api/models/{id}', {
    params: { path: { id } },
  });
  if (!response.ok) {
    throw new ApiError(response.status, problemFrom(error));
  }
}
