import type {
  AuthMeResponse,
  DecisionItem,
  RecordingSession,
  SavedResult,
  TakeawayItem,
  User,
} from './types';

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly data?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('X-Requested-With', 'MeetingRecap');
  if (init.body && typeof init.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, {
    ...init,
    headers,
    credentials: 'include',
  });

  let data: Record<string, unknown> = {};
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    data = {};
  }

  if (!res.ok) {
    const msg =
      typeof data.error === 'string'
        ? data.error
        : `Request failed with status ${res.status}.`;
    throw new ApiError(msg, res.status, data);
  }

  return data as T;
}

export const api = {
  getAuthMe(): Promise<AuthMeResponse> {
    return requestJson<AuthMeResponse>('/api/auth/me');
  },

  signUp(email: string, password: string): Promise<{ user: User }> {
    return requestJson<{ user: User }>('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
  },

  signIn(email: string, password: string): Promise<{ user: User }> {
    return requestJson<{ user: User }>('/api/auth/signin', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
  },

  signOut(): Promise<{ ok: boolean }> {
    return requestJson<{ ok: boolean }>('/api/auth/signout', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  startRecording(): Promise<{ recording: RecordingSession }> {
    return requestJson<{ recording: RecordingSession }>('/api/recordings', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  listRecordings(): Promise<{ recordings: RecordingSession[] }> {
    return requestJson<{ recordings: RecordingSession[] }>('/api/recordings');
  },

  getRecording(id: string): Promise<{ recording: RecordingSession; resultId: string | null }> {
    return requestJson<{ recording: RecordingSession; resultId: string | null }>(
      `/api/recordings/${encodeURIComponent(id)}`
    );
  },

  async uploadChunk(
    recordingId: string,
    seq: number,
    blob: Blob,
    durationSeconds: number
  ): Promise<{ duplicate: boolean; seq: number; totalBytes: number; chunkCount: number }> {
    const url = `/api/recordings/${encodeURIComponent(recordingId)}/chunks?seq=${seq}&durationSeconds=${durationSeconds}`;
    const res = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'X-Requested-With': 'MeetingRecap',
        'Content-Type': blob.type || 'audio/webm',
      },
      body: blob,
    });

    let data: Record<string, unknown> = {};
    try {
      data = (await res.json()) as Record<string, unknown>;
    } catch {
      data = {};
    }

    if (!res.ok) {
      const msg =
        typeof data.error === 'string'
          ? data.error
          : `Chunk upload failed (${res.status}).`;
      throw new ApiError(msg, res.status, data);
    }

    return data as { duplicate: boolean; seq: number; totalBytes: number; chunkCount: number };
  },

  completeRecording(id: string): Promise<{ recordingId: string; status: string }> {
    return requestJson<{ recordingId: string; status: string }>(
      `/api/recordings/${encodeURIComponent(id)}/complete`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      }
    );
  },

  retryRecording(id: string): Promise<{ recordingId: string; status: string }> {
    return requestJson<{ recordingId: string; status: string }>(
      `/api/recordings/${encodeURIComponent(id)}/retry`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      }
    );
  },

  deleteRecording(id: string): Promise<{ ok: boolean }> {
    return requestJson<{ ok: boolean }>(`/api/recordings/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: JSON.stringify({}),
    });
  },

  summariseLink(url: string): Promise<{ result: SavedResult }> {
    return requestJson<{ result: SavedResult }>('/api/links/summarise', {
      method: 'POST',
      body: JSON.stringify({ url }),
    });
  },

  listResults(): Promise<{ results: SavedResult[] }> {
    return requestJson<{ results: SavedResult[] }>('/api/results');
  },

  getResult(id: string): Promise<{ result: SavedResult }> {
    return requestJson<{ result: SavedResult }>(`/api/results/${encodeURIComponent(id)}`);
  },

  updateResultItems(
    id: string,
    payload: { decisions?: DecisionItem[]; key_takeaways?: TakeawayItem[] }
  ): Promise<{ result: SavedResult }> {
    return requestJson<{ result: SavedResult }>(`/api/results/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  deleteResult(id: string): Promise<{ ok: boolean }> {
    return requestJson<{ ok: boolean }>(`/api/results/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: JSON.stringify({}),
    });
  },
};
