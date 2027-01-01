import type { ApiResponse } from '@librediary/shared';

export const API_BASE = import.meta.env.VITE_API_URL || '/api/v1';
const CSRF_COOKIE_NAME = 'csrf_token';
const CSRF_HEADER_NAME = 'x-csrf-token';

// In-memory fallback for cross-origin deployments where
// document.cookie cannot read third-party cookies from the API domain
let csrfTokenFromHeader: string | undefined;

function getCsrfToken(): string | undefined {
  const match = document.cookie.match(new RegExp(`(?:^|; )${CSRF_COOKIE_NAME}=([^;]*)`));
  return match?.[1] ?? csrfTokenFromHeader;
}

function captureCsrfToken(response: Response): void {
  const token = response.headers.get(CSRF_HEADER_NAME);
  if (token) {
    csrfTokenFromHeader = token;
  }
}

/** What the HTTP answer of a refused request says beside its body. */
interface AnswerInfo {
  status: number;
  /** The wait that the Retry-After header asks for. */
  retryAfterMs?: number;
}

export class ApiError extends Error {
  /** The HTTP status; undefined when there was no answer. */
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(
    public code: string,
    message: string,
    public details?: Record<string, unknown>,
    answer?: AnswerInfo
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = answer?.status;
    this.retryAfterMs = answer?.retryAfterMs;
  }
}

/** Whether the server refused a request with one of these codes. */
export function isApiError(error: unknown, ...codes: string[]): error is ApiError {
  return error instanceof ApiError && codes.includes(error.code);
}

function answerInfo({ status, headers }: Response): AnswerInfo {
  // Only the form in seconds: this server sends no date
  const seconds = headers.get('Retry-After');
  return {
    status,
    ...(seconds !== null && /^\d+$/.test(seconds) && { retryAfterMs: Number(seconds) * 1000 }),
  };
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
  /** Give up after this long, as if the server could not be reached. */
  timeoutMs?: number;
}

/** An abort signal that fires after `ms`, and the way to stop its timer. */
function timeLimit(ms: number | undefined) {
  if (ms === undefined) return { signal: undefined, clear: () => undefined };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

function timedOut(): ApiError {
  return new ApiError('NETWORK_ERROR', 'The server did not answer in time');
}

async function request<T>(endpoint: string, options: RequestOptions = {}): Promise<T> {
  const limit = timeLimit(options.timeoutMs);
  try {
    return await send<T>(endpoint, options, limit.signal);
  } finally {
    limit.clear();
  }
}

function requestConfig(options: RequestOptions, signal: AbortSignal | undefined): RequestInit {
  const { method = 'GET', body, headers = {} } = options;

  const allHeaders: Record<string, string> = { ...headers };

  // Attach CSRF token for state-changing requests
  if (method !== 'GET') {
    const csrfToken = getCsrfToken();
    if (csrfToken) {
      allHeaders['X-CSRF-Token'] = csrfToken;
    }
  }

  const config: RequestInit = {
    method,
    headers: allHeaders,
    credentials: 'include',
    ...(signal && { signal }),
  };

  // Only set Content-Type and body when there's actually a body to send
  if (body !== undefined) {
    allHeaders['Content-Type'] = 'application/json';
    config.body = JSON.stringify(body);
  }

  return config;
}

/** The error of a refused request, from the body of the answer. */
function serverError(error: ApiResponse<unknown>['error'], response: Response): ApiError {
  return new ApiError(
    error?.code ?? 'UNKNOWN_ERROR',
    error?.message ?? 'An unexpected error occurred',
    error?.details,
    answerInfo(response)
  );
}

async function readData<T>(response: Response, signal: AbortSignal | undefined): Promise<T> {
  let data: ApiResponse<T>;
  try {
    data = await response.json();
  } catch {
    if (signal?.aborted) throw timedOut();
    throw new ApiError(
      'PARSE_ERROR',
      `Server returned an unexpected response (HTTP ${response.status})`,
      undefined,
      answerInfo(response)
    );
  }

  if (!data.success) throw serverError(data.error, response);

  return data.data as T;
}

async function send<T>(
  endpoint: string,
  options: RequestOptions,
  signal: AbortSignal | undefined
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${endpoint}`, requestConfig(options, signal));
  } catch (error) {
    if (signal?.aborted) throw timedOut();
    // fetch rejects with a TypeError when the network is down or the request
    // is blocked (offline, DNS, CORS). Anything else (an abort) passes through.
    if (error instanceof TypeError) {
      throw new ApiError('NETWORK_ERROR', 'Unable to reach the server', {
        cause: error.message,
      });
    }
    throw error;
  }

  // Capture CSRF token from response header for cross-origin deployments
  captureCsrfToken(response);

  return readData<T>(response, signal);
}

export type UploadProgressCallback = (loaded: number, total: number) => void;

export const api = {
  get<T>(endpoint: string): Promise<T> {
    return request<T>(endpoint, { method: 'GET' });
  },

  post<T>(
    endpoint: string,
    body?: unknown,
    headers?: Record<string, string>,
    options?: { timeoutMs?: number }
  ): Promise<T> {
    return request<T>(endpoint, { method: 'POST', body, headers, ...options });
  },

  put<T>(endpoint: string, body?: unknown): Promise<T> {
    return request<T>(endpoint, { method: 'PUT', body });
  },

  patch<T>(endpoint: string, body?: unknown, options?: { timeoutMs?: number }): Promise<T> {
    return request<T>(endpoint, { method: 'PATCH', body, ...options });
  },

  delete<T>(endpoint: string): Promise<T> {
    return request<T>(endpoint, { method: 'DELETE' });
  },

  upload<T>(
    endpoint: string,
    formData: FormData,
    onProgress?: UploadProgressCallback,
    headers: Record<string, string> = {}
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${API_BASE}${endpoint}`);
      xhr.withCredentials = true;
      for (const [name, value] of Object.entries(headers)) {
        xhr.setRequestHeader(name, value);
      }

      const csrfToken = getCsrfToken();
      if (csrfToken) {
        xhr.setRequestHeader('X-CSRF-Token', csrfToken);
      }

      if (onProgress) {
        xhr.upload.addEventListener('progress', (event) => {
          if (event.lengthComputable) {
            onProgress(event.loaded, event.total);
          }
        });
      }

      xhr.addEventListener('load', () => {
        try {
          const data = JSON.parse(xhr.responseText) as ApiResponse<T>;
          if (!data.success) {
            reject(
              new ApiError(
                data.error?.code ?? 'UNKNOWN_ERROR',
                data.error?.message ?? 'An unexpected error occurred',
                data.error?.details
              )
            );
            return;
          }
          resolve(data.data as T);
        } catch {
          reject(new ApiError('PARSE_ERROR', 'Failed to parse server response'));
        }
      });

      xhr.addEventListener('error', () => {
        reject(new ApiError('NETWORK_ERROR', 'Network error during upload'));
      });

      xhr.addEventListener('abort', () => {
        reject(new ApiError('UPLOAD_ABORTED', 'Upload was aborted'));
      });

      xhr.send(formData);
    });
  },
};
