import { type NextRequest, NextResponse } from 'next/server';

// Issues a fresh, single-use Campaign Monitor "externalsession" URL for this
// Studio's CM sub-account — but only after confirming the caller is a real,
// logged-in Sanity user with an allowed role on this project. Without this
// check, the session URL alone (no other secret in it) would be enough for
// anyone to open a live, already-logged-in Campaign Monitor session.
//
// Called same-origin by the "Email Marketing" tool in the embedded Studio at
// /studio, so no CORS headers are set (and none should be added).

const SANITY_API_VERSION = 'v2021-06-07';
const SANITY_TIMEOUT_MS = 8000;
const CM_TIMEOUT_MS = 8000;

// Fixed by design — not configurable.
const ALLOWED_ROLES = ['administrator', 'editor'];

// This app only ever serves one Studio, so its config is hardcoded. The
// request's projectId is still checked against it so a mismatch fails closed.
const CLIENT = {
  projectId: 'g6stlhrr', // Fire Ridge Golf Course
  clientId: 'd1a2fcde2a0ce241e38a072db78d58c1',
  email: 'fireridge@teequest.net',
  apiKeyEnv: 'CM_API_KEY_WYANDOTTE',
} as const;

export const dynamic = 'force-dynamic';

function json(body: unknown, status: number) {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

async function fetchWithTimeout(url: string, init: RequestInit, ms: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: controller.signal, cache: 'no-store' });
  } finally {
    clearTimeout(timer);
  }
}

type SanityMember = { isCurrentUser?: boolean; roles?: { name?: string }[] };

export async function GET(request: NextRequest) {
  const projectId = request.nextUrl.searchParams.get('projectId');

  const authHeader = request.headers.get('authorization');
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    return json({ error: 'Missing or malformed Authorization header' }, 401);
  }

  if (projectId !== CLIENT.projectId) {
    return json({ error: 'Unknown project' }, 404);
  }

  let projectRes: Response;
  try {
    projectRes = await fetchWithTimeout(
      `https://api.sanity.io/${SANITY_API_VERSION}/projects/${encodeURIComponent(projectId)}?includeMembers=true`,
      { headers: { Authorization: `Bearer ${token}` } },
      SANITY_TIMEOUT_MS,
    );
  } catch {
    return json({ error: 'Could not reach Sanity' }, 503);
  }

  if (projectRes.status === 401) {
    return json({ error: 'Invalid or expired token' }, 401);
  }
  if (projectRes.status === 403) {
    return json({ error: 'Not authorized for this project' }, 403);
  }
  if (!projectRes.ok) {
    return json({ error: 'Sanity error' }, 502);
  }

  const project = (await projectRes.json().catch(() => null)) as { members?: unknown } | null;
  const members = Array.isArray(project?.members) ? (project.members as SanityMember[]) : [];
  const me = members.find((m) => m?.isCurrentUser === true);
  const myRoles = Array.isArray(me?.roles) ? me.roles.map((r) => r?.name) : [];
  const hasAllowedRole = myRoles.some((name) => !!name && ALLOWED_ROLES.includes(name));

  if (!me || !hasAllowedRole) {
    return json({ error: 'Not authorized for this project' }, 403);
  }

  const apiKey = process.env[CLIENT.apiKeyEnv];
  const integratorId = process.env.CM_INTEGRATOR_ID;
  if (!apiKey || !integratorId) {
    console.error('cm-session: CM API key or CM_INTEGRATOR_ID is not set.');
    return json({ error: 'Server misconfigured' }, 500);
  }

  let cmRes: Response;
  try {
    cmRes = await fetchWithTimeout(
      'https://api.createsend.com/api/v3.3/externalsession.json',
      {
        method: 'PUT',
        headers: {
          Authorization: `Basic ${Buffer.from(`${apiKey}:x`).toString('base64')}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          Email: CLIENT.email,
          Chrome: 'All',
          Url: '/',
          IntegratorID: integratorId,
          ClientID: CLIENT.clientId,
        }),
      },
      CM_TIMEOUT_MS,
    );
  } catch {
    return json({ error: 'Failed to reach Campaign Monitor' }, 502);
  }

  const cmBody = (await cmRes.json().catch(() => null)) as {
    SessionUrl?: string;
    Code?: number;
    Message?: string;
  } | null;

  if (!cmRes.ok || !cmBody?.SessionUrl) {
    // Log server-side only; never return CM's error detail to the caller.
    console.error('cm-session: CM error', cmRes.status, cmBody?.Code, cmBody?.Message);
    return json({ error: 'Campaign Monitor error' }, 502);
  }

  return json({ sessionUrl: cmBody.SessionUrl }, 200);
}

// Explicit 405s so wrong-method responses also carry Cache-Control: no-store
// (Next's automatic 405 for unexported methods doesn't).
function methodNotAllowed() {
  const res = json({ error: 'Method not allowed' }, 405);
  res.headers.set('Allow', 'GET');
  return res;
}

export const POST = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
export const OPTIONS = methodNotAllowed;
