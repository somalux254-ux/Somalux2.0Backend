const GITHUB_API = 'https://api.github.com';
const GITHUB_STORAGE_PREFIX = 'github:';
const GITHUB_UPLOAD_TIMEOUT_MS = 90_000;

function getRepositoryConfig() {
  const owner = process.env.GITHUB_BOOKS_OWNER || 'somalux254-ux';
  const repo = process.env.GITHUB_BOOKS_REPO || 'SomaluxBooks';
  if (!owner || !repo) {
    throw new Error('GitHub book storage is not configured. Set GITHUB_BOOKS_OWNER and GITHUB_BOOKS_REPO.');
  }
  return { owner, repo, branch: process.env.GITHUB_BOOKS_BRANCH || 'main' };
}

function getConfig() {
  const config = getRepositoryConfig();
  const tokenName = `GITHUB_FOLDER_IMPORT_TOKEN_${config.owner.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  const token = process.env.GITHUB_BOOKS_TOKEN || process.env[tokenName] || process.env.GITHUB_FOLDER_IMPORT_TOKEN;
  if (!token) throw new Error('GitHub book uploads require GITHUB_BOOKS_TOKEN to be configured on the backend.');
  return { ...config, token };
}

function encodePath(filePath) {
  return filePath.split('/').map(encodeURIComponent).join('/');
}

function normalizeManagedPath(filePath) {
  if (typeof filePath !== 'string') return null;
  const segments = filePath.split('/');
  if (segments.length < 2 || !['books', 'covers'].includes(segments[0])) return null;
  if (segments.some(segment => !segment || segment === '.' || segment === '..')) return null;
  return segments.join('/');
}

function getContentsUrl(config, filePath) {
  return `${GITHUB_API}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/contents/${encodePath(filePath)}`;
}

function requestHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'SomaLux',
  };
}

async function readResponse(response) {
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(result.message || `GitHub request failed (${response.status})`);
  }
  return result;
}

export function getGitHubFilePath(value) {
  if (typeof value !== 'string') return null;
  if (value.startsWith(GITHUB_STORAGE_PREFIX)) {
    return normalizeManagedPath(value.slice(GITHUB_STORAGE_PREFIX.length).replace(/^\/+/, ''));
  }

  try {
    const url = new URL(value);
    if (url.hostname !== 'raw.githubusercontent.com') return null;
    const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const { owner, repo } = getRepositoryConfig();
    if (segments.length < 4 || segments[0] !== owner || segments[1] !== repo) return null;
    return normalizeManagedPath(segments.slice(3).join('/'));
  } catch {
    return null;
  }
}

export function getGitHubBookUrl(value) {
  if (typeof value !== 'string') return null;
  if (/^https:\/\/raw\.githubusercontent\.com\//i.test(value)) return value;

  const filePath = getGitHubFilePath(value);
  if (!filePath) return null;

  const { owner, repo, branch } = getRepositoryConfig();
  return `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(branch)}/${encodePath(filePath)}`;
}

export async function uploadGitHubBookFile({ filePath, buffer, contentType, message }) {
  const config = getConfig();
  const response = await fetch(getContentsUrl(config, filePath), {
    method: 'PUT',
    headers: { ...requestHeaders(config.token), 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(GITHUB_UPLOAD_TIMEOUT_MS),
    body: JSON.stringify({
      message,
      content: buffer.toString('base64'),
      branch: config.branch,
    }),
  });
  await readResponse(response);
  return {
    path: `${GITHUB_STORAGE_PREFIX}${filePath}`,
    publicUrl: `https://raw.githubusercontent.com/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/${encodeURIComponent(config.branch)}/${encodePath(filePath)}`,
    contentType,
  };
}

export async function deleteGitHubBookFile(value) {
  const filePath = getGitHubFilePath(value);
  if (!filePath) return false;

  const config = getConfig();
  const url = `${getContentsUrl(config, filePath)}?ref=${encodeURIComponent(config.branch)}`;
  const existingResponse = await fetch(url, { headers: requestHeaders(config.token) });
  if (existingResponse.status === 404) return false;
  const existing = await readResponse(existingResponse);
  if (!existing.sha) throw new Error('GitHub did not return a file revision for deletion.');

  const deleteResponse = await fetch(getContentsUrl(config, filePath), {
    method: 'DELETE',
    headers: { ...requestHeaders(config.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: `Remove ${filePath}`,
      sha: existing.sha,
      branch: config.branch,
    }),
  });
  await readResponse(deleteResponse);
  return true;
}