import {
  EncryptionStatusSchema,
  EncryptedTabSnapshotSchema,
  TabHistorySchema,
  TabReceiptSchema,
  TabSnapshotResponseSchema,
  TabSourcesSchema,
  type EncryptedTabUpload,
  type EncryptionConfig,
  type EncryptionStatus,
  authHeaders,
  InvitationSchema,
  PairCodeSchema,
  PairResponseSchema,
  PullResponseSchema,
  PushResponseSchema,
  type PullResponse,
  type PushResponse,
  type WireSyncOperation,
} from "@syncer/shared";

export interface ApiAuth {
  apiUrl: string;
  userId?: string;
  deviceId?: string;
  deviceToken?: string;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request(
  url: string,
  init: RequestInit & { auth?: ApiAuth },
): Promise<unknown> {
  const { auth, ...rest } = init;
  const headers = new Headers(rest.headers);
  headers.set("content-type", "application/json");
  if (auth) {
    for (const [key, value] of Object.entries(authHeaders(auth.userId, auth.deviceId, auth.deviceToken))) {
      if (value) headers.set(key, value);
    }
  }

  let response: Response;
  try {
    response = await fetch(url, { ...rest, headers, redirect: "error", credentials: "omit" });
  } catch (error) {
    throw new ApiError(0, `network error: ${String(error)}`);
  }
  if (!response.ok) {
    throw new ApiError(response.status, `HTTP ${response.status}`);
  }
  return response.json();
}

function requireDeviceAuth(auth: ApiAuth): asserts auth is ApiAuth & { userId: string; deviceId: string; deviceToken: string } {
  if (!auth.userId || !auth.deviceId || !auth.deviceToken) throw new ApiError(0, "device not registered");
}

export async function pairDevice(apiUrl: string, code: string, name: string, platform: string) {
  if (!PairCodeSchema.safeParse(code).success) throw new Error("Invalid pairing code");
  return PairResponseSchema.parse(await request(`${apiUrl}/auth/pair`, {
    method: "POST", body: JSON.stringify({ code, name, platform }),
  }));
}

export async function getEncryption(auth: ApiAuth): Promise<EncryptionStatus> {
  requireDeviceAuth(auth);
  return EncryptionStatusSchema.parse(await request(`${auth.apiUrl}/auth/encryption`, {
    method: "GET", auth,
  }));
}

export async function setupEncryptionConfig(auth: ApiAuth, config: EncryptionConfig): Promise<EncryptionStatus> {
  requireDeviceAuth(auth);
  return EncryptionStatusSchema.parse(await request(`${auth.apiUrl}/auth/encryption`, {
    method: "POST", auth, body: JSON.stringify(config),
  }));
}

export async function inviteDevice(auth: ApiAuth) {
  requireDeviceAuth(auth);
  return InvitationSchema.parse(await request(`${auth.apiUrl}/auth/invite`, {
    method: "POST", auth,
  }));
}

export async function pushOperations(auth: ApiAuth, operations: WireSyncOperation[]): Promise<PushResponse> {
  requireDeviceAuth(auth);
  return PushResponseSchema.parse(await request(`${auth.apiUrl}/sync/push`, {
    method: "POST",
    auth,
    body: JSON.stringify({ operations }),
  }));
}

export async function pullOperations(auth: ApiAuth, cursor: number, limit: number): Promise<PullResponse> {
  requireDeviceAuth(auth);
  const page = PullResponseSchema.parse(await request(`${auth.apiUrl}/sync/pull?cursor=${cursor}&limit=${limit}`, {
    method: "GET",
    auth,
  }));
  if (page.operations.some(op => op.userId !== auth.userId) ||
      (page.operations.length || page.hasMore ? page.cursor <= cursor : page.cursor !== cursor)) {
    throw new Error("Invalid sync page");
  }
  return page;
}

function tabRequest(auth: ApiAuth, method: string, path = "", upload?: EncryptedTabUpload) {
  requireDeviceAuth(auth);
  return request(auth.apiUrl + "/tabs" + path, {
    method, auth, body: upload && JSON.stringify(upload), signal: AbortSignal.timeout(15000),
  });
}

export async function uploadTabs(auth: ApiAuth, upload: EncryptedTabUpload) {
  const receipt = TabReceiptSchema.parse(await tabRequest(auth, "POST", "", upload));
  if (receipt.deviceId !== auth.deviceId) throw new Error("Wrong device");
  return receipt.savedAt;
}

export async function listSources(auth: ApiAuth) {
  return TabSourcesSchema.parse(await tabRequest(auth, "GET"));
}

export async function readSnapshot(auth: ApiAuth, source: string) {
  const data = TabSnapshotResponseSchema.parse(await tabRequest(auth, "GET", "/" + source));
  if (data.deviceId !== source) throw new Error("Wrong source");
  return data;
}

export async function listHistory(auth: ApiAuth) {
  return TabHistorySchema.parse(await tabRequest(auth, "GET", "/history"));
}

export async function readHistory(auth: ApiAuth, id: string, source: string) {
  const data = EncryptedTabSnapshotSchema.parse(await tabRequest(auth, "GET", "/history/" + id));
  if (data.deviceId !== source) throw new Error("Wrong source");
  return data;
}

export async function deleteSnapshot(auth: ApiAuth) {
  await tabRequest(auth, "DELETE");
}
