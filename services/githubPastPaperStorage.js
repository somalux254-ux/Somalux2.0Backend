const GITHUB_API = 'https://api.github.com';
const STORAGE_PREFIX = 'github:';

function getConfig() {
  const owner = process.env.GITHUB_PAST_PAPERS_OWNER || 'PaltechSomalux';
  const repo = process.env.GITHUB_PAST_PAPERS_REPO || 'SomaluxPastPapers';
  const branch = process.env.GITHUB_PAST_PAPERS_BRANCH || 'main';
  const token = process.env.GITHUB_PAST_PAPERS_TOKEN;
  if (!token) throw new Error('GitHub past-paper storage requires GITHUB_PAST_PAPERS_TOKEN on the backend.');
  return { owner, repo, branch, token };
}

function normalizeManagedPath(value) {
  if (typeof value !== 'string') return null;
  const segments = value.replace(/^\/+/, '').split('/');
  if (segments.length < 2 || segments[0] !== 'past-papers') return null;
  if (segments.some(segment => !segment || segment === '.' || segment === '..')) return null;
  return segments.join('/');
}

function encodePath(filePath) {
  return filePath.split('/').map(encodeURIComponent).join('/');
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
  if (!response.ok) throw new Error(result.message || `GitHub request failed (${response.status})`);
  return result;
}

export function getGitHubPastPaperPath(value) {
  if (typeof value !== 'string') return null;
  if (value.startsWith(STORAGE_PREFIX)) {
    return normalizeManagedPath(value.slice(STORAGE_PREFIX.length));
  }

  try {
    const url = new URL(value);
    if (url.hostname !== 'raw.githubusercontent.com') return null;
    const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const config = getConfig();
    if (segments.length < 4 || segments[0] !== config.owner || segments[1] !== config.repo) return null;
    return normalizeManagedPath(segments.slice(3).join('/'));
  } catch {
    return null;
  }
}

export function getGitHubPastPaperUrl(value) {
  if (typeof value === 'string' && /^https:\/\/raw\.githubusercontent\.com\//i.test(value)) return value;
  const filePath = getGitHubPastPaperPath(value);
  if (!filePath) return null;
  const { owner, repo, branch } = getConfig();
  return `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(branch)}/${encodePath(filePath)}`;
}

export async function uploadGitHubPastPaperFile({ fileName, buffer }) {
  const config = getConfig();
  const filePath = `past-papers/${fileName}`;
  const response = await fetch(getContentsUrl(config, filePath), {
    method: 'PUT',
    headers: { ...requestHeaders(config.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: `Add past paper ${fileName}`,
      content: buffer.toString('base64'),
      branch: config.branch,
    }),
  });
  await readResponse(response);
  return {
    path: `${STORAGE_PREFIX}${filePath}`,
    publicUrl: `https://raw.githubusercontent.com/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/${encodeURIComponent(config.branch)}/${encodePath(filePath)}`,
  };
}

export async function deleteGitHubPastPaperFile(value) {
  const filePath = getGitHubPastPaperPath(value);
  if (!filePath) return false;

  const config = getConfig();
  const response = await fetch(`${getContentsUrl(config, filePath)}?ref=${encodeURIComponent(config.branch)}`, {
    headers: requestHeaders(config.token),
  });
  if (response.status === 404) return false;
  const existing = await readResponse(response);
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