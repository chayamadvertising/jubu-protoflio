import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { ADMIN_CREDENTIALS } from '@/config/portfolio.config';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';
const REPO_OWNER = process.env.GITHUB_REPO_OWNER || 'chayamadvertising';
const REPO_NAME = process.env.GITHUB_REPO_NAME || 'jubu-protoflio';
const CONFIG_REPO_PATH = 'public/data/showcase-config.json';

function getLocalConfigPath() {
  return path.join(process.cwd(), 'public', 'data', 'showcase-config.json');
}

function readLocalConfig(): any | null {
  try {
    const filePath = getLocalConfigPath();
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf-8');
      return JSON.parse(raw);
    }
  } catch (err) {
    console.warn('Could not read local showcase config:', err);
  }
  return null;
}

async function readGitHubConfig(): Promise<any | null> {
  try {
    if (GITHUB_TOKEN) {
      const apiRes = await fetch(
        `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/contents/${CONFIG_REPO_PATH}?ref=main&t=${Date.now()}`,
        {
          headers: {
            Authorization: `Bearer ${GITHUB_TOKEN}`,
            Accept: 'application/vnd.github.raw+json',
            'User-Agent': 'jubu-portfolio-app',
            'Cache-Control': 'no-cache',
          },
          cache: 'no-store',
        }
      );
      if (apiRes.ok) {
        return await apiRes.json();
      }
    }

    const rawRes = await fetch(
      `https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/main/${CONFIG_REPO_PATH}?t=${Date.now()}`,
      { cache: 'no-store' }
    );
    if (rawRes.ok) {
      return await rawRes.json();
    }
  } catch (err) {
    console.warn('Could not fetch GitHub showcase config:', err);
  }
  return null;
}

async function commitConfigToGitHub(configJson: string): Promise<{ ok: boolean; error?: string }> {
  if (!GITHUB_TOKEN) {
    return { ok: false, error: 'GITHUB_TOKEN is not configured' };
  }

  const url = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/contents/${CONFIG_REPO_PATH}`;
  const headers = {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'jubu-portfolio-app',
    'Content-Type': 'application/json',
  };

  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      // 1. Fetch existing file SHA so GitHub allows overwriting it
      let sha: string | undefined;
      const getRes = await fetch(`${url}?ref=main&t=${Date.now()}`, { headers, cache: 'no-store' });
      if (getRes.ok) {
        const existing = await getRes.json();
        sha = existing?.sha;
      }

      // 2. Commit updated JSON
      const putBody: Record<string, any> = {
        message: `chore(showcase): sync live portfolio links & media [admin]`,
        content: Buffer.from(configJson, 'utf-8').toString('base64'),
        branch: 'main',
      };
      if (sha) {
        putBody.sha = sha;
      }

      const putRes = await fetch(url, {
        method: 'PUT',
        headers,
        body: JSON.stringify(putBody),
      });

      if (putRes.ok) {
        return { ok: true };
      }

      // Retry once on 409 SHA conflict
      if (putRes.status === 409 && attempt === 0) {
        continue;
      }

      const errText = await putRes.text();
      return { ok: false, error: `GitHub API (${putRes.status}): ${errText}` };
    }

    return { ok: false, error: 'GitHub commit conflict' };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'GitHub sync failed' };
  }
}

export async function GET() {
  const isVercel = process.env.VERCEL === '1';
  const localConfig = readLocalConfig();
  let config = localConfig;

  // On Vercel, prefer live GitHub config if it is newer or available
  if (isVercel) {
    const ghConfig = await readGitHubConfig();
    if (ghConfig) {
      const ghTime = Number(ghConfig.updatedAt || 0);
      const localTime = Number(localConfig?.updatedAt || 0);
      if (ghTime >= localTime || !localConfig) {
        config = ghConfig;
      }
    }
  }

  return NextResponse.json(
    {
      success: Boolean(config),
      config,
      githubSyncConfigured: Boolean(GITHUB_TOKEN),
      isVercel,
    },
    {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      },
    }
  );
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { config, auth } = body || {};

    if (
      !auth ||
      auth.username !== ADMIN_CREDENTIALS.username ||
      auth.password !== ADMIN_CREDENTIALS.password
    ) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }

    if (!config || typeof config !== 'object') {
      return NextResponse.json({ success: false, error: 'Invalid config payload' }, { status: 400 });
    }

    const formatted = JSON.stringify(config, null, 2);
    const isVercel = process.env.VERCEL === '1';
    let savedToDisk = false;

    // 1. Write to local disk when running in writable environment (localhost)
    try {
      const filePath = getLocalConfigPath();
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(filePath, formatted, 'utf-8');
      savedToDisk = true;
    } catch (err: any) {
      console.warn('Local config write skipped/failed (expected on Vercel):', err?.message);
    }

    // 2. Sync directly to GitHub if GITHUB_TOKEN is available
    let syncedToGitHub = false;
    let githubError = '';
    if (GITHUB_TOKEN) {
      const ghResult = await commitConfigToGitHub(formatted);
      syncedToGitHub = ghResult.ok;
      if (!ghResult.ok && ghResult.error) {
        githubError = ghResult.error;
      }
    }

    return NextResponse.json({
      success: savedToDisk || syncedToGitHub,
      savedToDisk,
      syncedToGitHub,
      githubSyncConfigured: Boolean(GITHUB_TOKEN),
      isVercel,
      error: githubError || undefined,
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || 'Failed to save showcase config' },
      { status: 500 }
    );
  }
}
