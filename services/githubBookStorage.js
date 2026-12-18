const GITHUB_API = 'https://api.github.com';
const GITHUB_STORAGE_PREFIX = 'github:';
const GITHUB_UPLOAD_TIMEOUT_MS = 90_000;
const coverPathCollator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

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

function getCoverRepositoryConfig() {
  const owner = process.env.GITHUB_BOOK_COVERS_OWNER || process.env.GITHUB_BOOKS_OWNER || 'somalux254-ux';
  const repo = process.env.GITHUB_BOOK_COVERS_REPO || 'SomaluxBookCovers';
  const branch = process.env.GITHUB_BOOK_COVERS_BRANCH || 'main';
  const token = process.env.GITHUB_BOOK_COVERS_TOKEN || process.env.GITHUB_BOOKS_TOKEN;
  if (!token) throw new Error('GitHub book cover storage requires GITHUB_BOOK_COVERS_TOKEN on the backend.');
  return { owner, repo, branch, token };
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

export async function uploadGitHubBookCoverFile({ filePath, buffer, contentType, message, replaceExisting = false }) {
  if (typeof filePath !== 'string' || !filePath.startsWith('covers/') || filePath.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('Book cover files must be stored under covers/.');
  }

  const config = getCoverRepositoryConfig();
  let sha;
  if (replaceExisting) {
    const existingResponse = await fetch(`${getContentsUrl(config, filePath)}?ref=${encodeURIComponent(config.branch)}`, {
      headers: requestHeaders(config.token),
    });
    const existing = await readResponse(existingResponse);
    if (!existing.sha) throw new Error('GitHub did not return a file revision for cover replacement.');
    sha = existing.sha;
  }

  const response = await fetch(getContentsUrl(config, filePath), {
    method: 'PUT',
    headers: { ...requestHeaders(config.token), 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(GITHUB_UPLOAD_TIMEOUT_MS),
    body: JSON.stringify({
      message,
      content: buffer.toString('base64'),
      branch: config.branch,
      ...(sha ? { sha } : {}),
    }),
  });
  await readResponse(response);
  return {
    path: filePath,
    publicUrl: `https://raw.githubusercontent.com/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/${encodeURIComponent(config.branch)}/${encodePath(filePath)}`,
    contentType,
  };
}

export async function uploadGitHubBookCoverBatch({ files, message }) {
  if (!Array.isArray(files) || !files.length) return [];
  if (files.some(file => typeof file.filePath !== 'string'
    || !file.filePath.startsWith('covers/')
    || file.filePath.split('/').some(part => !part || part === '.' || part === '..')
    || !Buffer.isBuffer(file.buffer))) {
    throw new Error('Book cover batches must contain valid cover paths and image buffers.');
  }

  const config = getCoverRepositoryConfig();
  const repositoryUrl = `${GITHUB_API}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;
  const blobs = await Promise.all(files.map(async file => {
    const response = await fetch(`${repositoryUrl}/git/blobs`, {
      method: 'POST',
      headers: { ...requestHeaders(config.token), 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(GITHUB_UPLOAD_TIMEOUT_MS),
      body: JSON.stringify({ content: file.buffer.toString('base64'), encoding: 'base64' }),
    });
    const result = await readResponse(response);
    if (!result.sha) throw new Error('GitHub did not return a blob revision for a cover.');
    return result.sha;
  }));

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const refResponse = await fetch(`${repositoryUrl}/git/ref/heads/${encodeURIComponent(config.branch)}`, {
      headers: requestHeaders(config.token),
    });
    const ref = await readResponse(refResponse);
    const parentSha = ref.object?.sha;
    if (!parentSha) throw new Error('GitHub did not return the cover repository branch revision.');

    const parentResponse = await fetch(`${repositoryUrl}/git/commits/${encodeURIComponent(parentSha)}`, {
      headers: requestHeaders(config.token),
    });
    const parent = await readResponse(parentResponse);
    if (!parent.tree?.sha) throw new Error('GitHub did not return the cover repository tree revision.');

    const treeResponse = await fetch(`${repositoryUrl}/git/trees`, {
      method: 'POST',
      headers: { ...requestHeaders(config.token), 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(GITHUB_UPLOAD_TIMEOUT_MS),
      body: JSON.stringify({
        base_tree: parent.tree.sha,
        tree: files.map((file, index) => ({
          path: file.filePath,
          mode: '100644',
          type: 'blob',
          sha: blobs[index],
        })),
      }),
    });
    const tree = await readResponse(treeResponse);
    if (!tree.sha) throw new Error('GitHub did not return the new cover tree revision.');

    const commitResponse = await fetch(`${repositoryUrl}/git/commits`, {
      method: 'POST',
      headers: { ...requestHeaders(config.token), 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(GITHUB_UPLOAD_TIMEOUT_MS),
      body: JSON.stringify({ message, tree: tree.sha, parents: [parentSha] }),
    });
    const commit = await readResponse(commitResponse);
    if (!commit.sha) throw new Error('GitHub did not return the cover batch commit revision.');

    const updateResponse = await fetch(`${repositoryUrl}/git/refs/heads/${encodeURIComponent(config.branch)}`, {
      method: 'PATCH',
      headers: { ...requestHeaders(config.token), 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(GITHUB_UPLOAD_TIMEOUT_MS),
      body: JSON.stringify({ sha: commit.sha, force: false }),
    });
    if ([409, 422].includes(updateResponse.status) && attempt < 2) continue;
    await readResponse(updateResponse);

    return files.map(file => ({
      path: file.filePath,
      publicUrl: `https://raw.githubusercontent.com/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/${encodeURIComponent(config.branch)}/${encodePath(file.filePath)}`,
      contentType: file.contentType || 'image/png',
    }));
  }

  throw new Error('The cover repository changed repeatedly; retry this cover batch.');
}

export async function listGitHubBookCoverFiles(sectorName) {
  const config = getCoverRepositoryConfig();
  const isSectorListing = typeof sectorName === 'string' && sectorName.trim();
  const url = isSectorListing
    ? `${getContentsUrl(config, `covers/${sectorName.trim()}`)}?ref=${encodeURIComponent(config.branch)}`
    : `${GITHUB_API}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/git/trees/${encodeURIComponent(config.branch)}?recursive=1`;
  const response = await fetch(url, { headers: requestHeaders(config.token) });
  if (isSectorListing && response.status === 404) {
    return {
      repositoryUrl: `https://github.com/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`,
      files: [],
    };
  }
  const result = await readResponse(response);
  const entries = isSectorListing
    ? (Array.isArray(result) ? result.filter(file => file.type === 'file') : [])
    : (result.tree || []).filter(file => file.type === 'blob');
  const files = entries
    .filter(file => /^covers\/.*\.(?:png|jpe?g|webp|gif)$/i.test(file.path))
    .map(file => ({
      path: file.path,
      size: file.size,
      url: `https://raw.githubusercontent.com/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/${encodeURIComponent(config.branch)}/${encodePath(file.path)}`,
    }))
    .sort((first, second) => coverPathCollator.compare(first.path, second.path));
  return {
    repositoryUrl: `https://github.com/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`,
    files,
  };
}

export function isGitHubBookCoverUrl(value) {
  if (typeof value !== 'string') return false;
  const { owner, repo } = getCoverRepositoryConfig();
  try {
    const url = new URL(value);
    const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    return url.hostname === 'raw.githubusercontent.com'
      && segments[0] === owner
      && segments[1] === repo
      && segments.slice(3).join('/').startsWith('covers/');
  } catch {
    return false;
  }
}

export async function deleteGitHubBookCoverFile(value) {
  if (typeof value !== 'string') return false;
  const config = getCoverRepositoryConfig();
  let filePath = null;

  if (value.startsWith('covers/')) {
    filePath = value;
  } else {
    try {
      const url = new URL(value);
      const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      if (url.hostname === 'raw.githubusercontent.com'
        && segments[0] === config.owner
        && segments[1] === config.repo
        && segments.slice(3).join('/').startsWith('covers/')) {
        filePath = segments.slice(3).join('/');
      }
    } catch {
      return false;
    }
  }

  if (!filePath || filePath.split('/').some(part => !part || part === '.' || part === '..')) return false;
  const url = `${getContentsUrl(config, filePath)}?ref=${encodeURIComponent(config.branch)}`;
  const existingResponse = await fetch(url, { headers: requestHeaders(config.token) });
  if (existingResponse.status === 404) return false;
  const existing = await readResponse(existingResponse);
  if (!existing.sha) throw new Error('GitHub did not return a file revision for cover deletion.');

  const deleteResponse = await fetch(getContentsUrl(config, filePath), {
    method: 'DELETE',
    headers: { ...requestHeaders(config.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: `Remove book cover ${filePath}`,
      sha: existing.sha,
      branch: config.branch,
    }),
  });
  await readResponse(deleteResponse);
  return true;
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