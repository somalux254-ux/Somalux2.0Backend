import express from 'express';
import multer from 'multer';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

const router = express.Router();
const GITHUB_API = 'https://api.github.com';
const GITHUB_REQUEST_TIMEOUT_MS = 30_000;
const GITHUB_FILE_TIMEOUT_MS = 90_000;
const sessions = new Map();
const MAX_FILE_BYTES = 95 * 1024 * 1024;
const MAX_FOLDER_BYTES = 10 * 1024 * 1024 * 1024;
const MAX_FOLDER_FILES = 10000;
const MAX_SYNC_BOOK_BYTES = 95 * 1024 * 1024;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const GITHUB_BOOK_SYNC_TTL_MS = 60 * 1000;
const DEFAULT_GITHUB_OWNER = 'somalux254-ux';
const DEFAULT_PAST_PAPERS_OWNER = 'PaltechSomalux';
const ADMIN_EMAILS = new Set([
  'campuslives254@gmail.com',
  'paltechsomalux@gmail.com',
  'somalux254@gmail.com',
  'eliblearning@gmail.com',
  ...String(process.env.ADMIN_EMAILS || '').split(',').map(email => email.trim().toLowerCase()).filter(Boolean),
]);
let githubBookSyncInFlight = null;
let lastGitHubBookSyncAt = 0;
let lastGitHubBookSyncResult = null;
let githubBookSyncStatus = {
  status: 'idle',
  phase: 'Idle',
  scannedRepositories: 0,
  candidateBooks: 0,
  processedBooks: 0,
  importedBooks: 0,
  currentItem: '',
  error: '',
};

const receiveFile = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES, files: 1 },
}).single('file');

function sendFile(req, res, next) {
  receiveFile(req, res, error => {
    if (!error) return next();
    const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    return res.status(status).json({ error: status === 413 ? 'Files must be 95 MB or smaller.' : error.message });
  });
}

function getAllowedOwners() {
  const configured = process.env.GITHUB_FOLDER_IMPORT_ACCOUNTS;
  const pastPapersOwner = process.env.GITHUB_PAST_PAPERS_OWNER?.trim() || DEFAULT_PAST_PAPERS_OWNER;
  const fallbackOwners = [
    process.env.GITHUB_FOLDER_IMPORT_DEFAULT_OWNER?.trim(),
    process.env.GITHUB_BOOKS_OWNER?.trim(),
    DEFAULT_GITHUB_OWNER,
  ].filter(Boolean);
  const owners = [...(configured ? configured.split(',') : fallbackOwners), pastPapersOwner]
    .map(owner => owner.trim())
    .filter(owner => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/.test(owner));
  return [...new Set(owners)];
}

function getDefaultOwner() {
  const owners = getAllowedOwners();
  const requested = process.env.GITHUB_FOLDER_IMPORT_DEFAULT_OWNER?.trim();
  const booksOwner = process.env.GITHUB_BOOKS_OWNER?.trim();
  if (owners.includes(requested)) return requested;
  if (owners.includes(booksOwner)) return booksOwner;
  if (owners.includes(DEFAULT_GITHUB_OWNER)) return DEFAULT_GITHUB_OWNER;
  return owners[0];
}

function getFolderImportToken(owner) {
  const tokenName = `GITHUB_FOLDER_IMPORT_TOKEN_${owner.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  const specificToken = process.env[tokenName];
  if (specificToken) return { token: specificToken, tokenName };
  if (owner === getDefaultOwner() && process.env.GITHUB_FOLDER_IMPORT_TOKEN) {
    return { token: process.env.GITHUB_FOLDER_IMPORT_TOKEN, tokenName: 'GITHUB_FOLDER_IMPORT_TOKEN' };
  }
  if (owner === getDefaultOwner() && process.env.GITHUB_BOOKS_OWNER?.trim() === owner && process.env.GITHUB_BOOKS_TOKEN) {
    return { token: process.env.GITHUB_BOOKS_TOKEN, tokenName: 'GITHUB_BOOKS_TOKEN' };
  }
  if (owner === DEFAULT_GITHUB_OWNER && process.env.GITHUB_BOOKS_TOKEN) {
    return { token: process.env.GITHUB_BOOKS_TOKEN, tokenName: 'GITHUB_BOOKS_TOKEN' };
  }
  return { token: null, tokenName };
}

function getConfig(ownerValue) {
  const owner = String(ownerValue || getDefaultOwner() || '').trim();
  if (!getAllowedOwners().includes(owner)) {
    const error = new Error('That GitHub account is not enabled for folder imports.');
    error.statusCode = 400;
    throw error;
  }
  const { token, tokenName } = getFolderImportToken(owner);
  if (!token) {
    const error = new Error(`GitHub folder import is not configured for ${owner}. Set ${tokenName} on the backend.`);
    error.statusCode = 503;
    throw error;
  }
  return { owner, token };
}

function getBearerToken(req) {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7) : null;
}

async function requireRepoAdmin(req, res, next) {
  if (!global.supabaseAdmin) {
    return res.status(503).json({ error: 'Supabase service is not configured on the backend.' });
  }

  const token = getBearerToken(req);
  if (!token) return res.status(401).json({ error: 'Authentication required.' });

  let authData;
  let authError;
  const sdkResult = await global.supabaseAdmin.auth.getUser(token);
  authData = sdkResult.data;
  authError = sdkResult.error;

  if (authError || !authData?.user) {
    const supabaseUrl = process.env.SUPABASE_URL;
    const anonKey = process.env.SUPABASE_ANON_KEY;
    if (supabaseUrl && anonKey) {
      try {
        const response = await fetch(`${supabaseUrl.replace(/\/$/, '')}/auth/v1/user`, {
          headers: {
            apikey: anonKey,
            Authorization: `Bearer ${token}`,
          },
        });
        if (response.ok) {
          const user = await response.json();
          authData = { user };
          authError = null;
        } else {
          authError = new Error('Invalid or expired session.');
        }
      } catch (error) {
        authError = error;
      }
    }
  }

  if (authError || !authData?.user) return res.status(401).json({ error: 'Invalid or expired session.' });

  let profile = null;
  let profileError = null;
  const supabaseUrl = process.env.SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY;
  if (supabaseUrl && anonKey) {
    try {
      const profileResponse = await fetch(
        `${supabaseUrl.replace(/\/$/, '')}/rest/v1/profiles?select=role,is_active&id=eq.${encodeURIComponent(authData.user.id)}&limit=1`,
        { headers: { apikey: anonKey, Authorization: `Bearer ${token}` } },
      );
      if (profileResponse.ok) {
        const profiles = await profileResponse.json();
        profile = profiles?.[0] || null;
      } else {
        profileError = new Error(`Could not verify admin access (${profileResponse.status}).`);
      }
    } catch (error) {
      profileError = error;
    }
  } else {
    profileError = new Error('Supabase credentials are incomplete.');
  }

  if (profileError) return res.status(503).json({ error: 'Could not verify admin access.' });

  const active = profile?.is_active !== false;
  const allowedRole = ['admin', 'super_admin'].includes(profile?.role);
  const allowedEmail = ADMIN_EMAILS.has(String(authData.user.email || '').toLowerCase());
  if (!active || (!allowedRole && !allowedEmail)) {
    return res.status(403).json({ error: 'Administrator access required.' });
  }

  req.repoAdmin = authData.user;
  return next();
}

function normalizeRepoName(value) {
  const name = String(value || '').trim();
  if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9._-]{0,98}[a-zA-Z0-9])?$/.test(name) || name.toLowerCase().endsWith('.git')) return null;
  return name;
}

function normalizeRelativePath(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1000) return null;
  const normalized = value.replace(/\\/g, '/');
  const segments = normalized.split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..' || segment.toLowerCase() === '.git')) return null;
  if (segments.some(segment => /[\u0000-\u001f]/.test(segment))) return null;
  return segments.join('/');
}

function githubHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'SomaLux',
  };
}

async function githubRequest(url, options = {}) {
  let response;
  try {
    response = await fetch(url, {
      ...options,
      signal: options.signal || AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      const timeoutError = new Error(`GitHub request timed out after ${GITHUB_REQUEST_TIMEOUT_MS / 1000} seconds.`);
      timeoutError.statusCode = 504;
      throw timeoutError;
    }
    throw error;
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const details = Array.isArray(body.errors)
      ? body.errors.map(item => typeof item === 'string'
        ? item
        : [item.resource, item.field, item.code, item.message].filter(Boolean).join(' ')).filter(Boolean).join('; ')
      : '';
    const message = response.status === 401
      ? 'GitHub rejected the configured upload token. It may be invalid or expired.'
      : response.status === 403 && /resource not accessible by personal access token/i.test(body.message || '')
        ? 'This token cannot create repositories. Use a classic GitHub personal access token with the public_repo scope for this public-repository importer; fine-grained tokens cannot authorize this operation.'
      : [body.message, details].filter(Boolean).join(': ') || `GitHub request failed (${response.status}).`;
    const error = new Error(message);
    error.statusCode = response.status === 403 && /too many repositories|rate limit/i.test(body.message || '') ? 429 : response.status;
    throw error;
  }
  return body;
}

async function retryGitHubRead(operation, attempts = 3) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const retryable = !error.statusCode || error.statusCode === 429 || error.statusCode >= 500;
      if (!retryable || attempt >= attempts - 1) throw error;
      await new Promise(resolve => setTimeout(resolve, 750 * (2 ** attempt)));
    }
  }
}

async function listGitHubPdfFiles(owner, repo, branch, token) {
  const treeUrl = `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees`;
  const headers = { headers: githubHeaders(token) };
  const recursiveTree = await retryGitHubRead(() => githubRequest(`${treeUrl}/${encodeURIComponent(branch)}?recursive=1`, headers));
  if (!recursiveTree.truncated) {
    return (recursiveTree.tree || [])
      .filter(entry => entry.type === 'blob' && /\.pdf$/i.test(entry.path))
      .map(entry => ({ path: entry.path, sha: entry.sha, size: entry.size || 0 }));
  }

  if (!recursiveTree.sha) throw new Error('GitHub returned a truncated repository tree without a root tree SHA.');

  const directories = [{ sha: recursiveTree.sha, path: '' }];
  const pdfFiles = [];
  while (directories.length) {
    const directory = directories.pop();
    const tree = await retryGitHubRead(() => githubRequest(`${treeUrl}/${encodeURIComponent(directory.sha)}`, headers));
    if (tree.truncated) throw new Error(`GitHub returned a truncated directory tree at ${directory.path || '/'}.`);

    for (const entry of tree.tree || []) {
      const filePath = directory.path ? `${directory.path}/${entry.path}` : entry.path;
      if (entry.type === 'tree') {
        directories.push({ sha: entry.sha, path: filePath });
      } else if (entry.type === 'blob' && /\.pdf$/i.test(filePath)) {
        pdfFiles.push({ path: filePath, sha: entry.sha, size: entry.size || 0 });
      }
    }
  }
  return pdfFiles;
}

function titleFromGitHubPath(filePath) {
  return path.posix.basename(filePath, path.posix.extname(filePath))
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function categoryNameFromGitHubBook(book) {
  const folderPath = path.posix.dirname(book.path);
  return folderPath === '.' ? book.repo : folderPath;
}

function normalizeCategoryName(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

async function fetchAllSupabaseRows(table, columns, configureQuery = null) {
  const pageSize = 500;
  const rows = [];
  let totalCount = null;
  let from = 0;
  while (totalCount === null || from < totalCount) {
    let query = global.supabaseAdmin
      .from(table)
      .select(columns, { count: 'exact' })
      .order('id', { ascending: true })
      .range(from, from + pageSize - 1);
    if (configureQuery) query = configureQuery(query);
    const { data, error, count } = await query;
    if (error) throw error;
    const page = data || [];
    if (totalCount === null) totalCount = count ?? null;
    if (!page.length) break;
    rows.push(...page);
    from += page.length;
    if (totalCount === null && page.length < pageSize) break;
  }
  return rows;
}

async function forEachWithConcurrency(items, concurrency, callback) {
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      await callback(items[index], index);
    }
  }));
}

async function listGitHubRepositories(owner, token, page) {
  const query = `&per_page=100&page=${page}`;
  try {
    return await githubRequest(
      `${GITHUB_API}/users/${encodeURIComponent(owner)}/repos?type=all${query}`,
      { headers: githubHeaders(token) },
    );
  } catch (error) {
    if (error.statusCode !== 404) throw error;
    return githubRequest(
      `${GITHUB_API}/orgs/${encodeURIComponent(owner)}/repos?type=all${query}`,
      { headers: githubHeaders(token) },
    );
  }
}

function runGit(session, args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: session.directory,
      env: { ...process.env, ...extraEnv, GIT_TERMINAL_PROMPT: '0' },
      windowsHide: true,
    });
    session.child = child;
    let stderr = '';
    child.stderr.on('data', chunk => {
      stderr = `${stderr}${chunk}`.slice(-8000);
    });
    child.on('error', reject);
    child.on('close', code => {
      session.child = null;
      if (code === 0) return resolve();
      reject(new Error(stderr.trim() || `git ${args[0]} failed with exit code ${code}.`));
    });
  });
}

async function createPublicRepository(session, config) {
  const account = await githubRequest('https://api.github.com/user', {
    headers: githubHeaders(config.token),
  });
  if (String(account.login).toLowerCase() !== config.owner.toLowerCase()) {
    throw new Error(`The configured GitHub token belongs to ${account.login}, not ${config.owner}.`);
  }

  const repository = await githubRequest('https://api.github.com/user/repos', {
    method: 'POST',
    headers: { ...githubHeaders(config.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: session.repoName,
      private: false,
      description: session.universityName
        ? `SomaLux past-paper archive for ${session.universityName}: ${session.folderName}`
        : `SomaLux book archive: ${session.folderName}`,
      auto_init: false,
    }),
  });
  session.repoCreated = true;
  session.repoUrl = repository.html_url;
  session.remoteUrl = repository.clone_url;
}

async function registerPastPaperFiles(session, config) {
  if (!session.universityId) return;
  if (!global.supabaseAdmin) throw new Error('Supabase service is required to add papers to the selected university.');

  const pdfPaths = [...session.files.keys()].filter(filePath => /\.pdf$/i.test(filePath));
  const chunkSize = 100;
  let insertedCount = 0;
  for (let offset = 0; offset < pdfPaths.length; offset += chunkSize) {
    const chunk = pdfPaths.slice(offset, offset + chunkSize);
    const records = chunk.map(filePath => {
      const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
      const fileUrl = `https://raw.githubusercontent.com/${encodeURIComponent(config.owner)}/${encodeURIComponent(session.repoName)}/${encodeURIComponent(session.branch || 'main')}/${encodedPath}`;
      const filename = path.posix.basename(filePath).replace(/\.pdf$/i, '');
      const title = filename.replace(/[_-]+/g, ' ').trim() || 'Past Paper';
      const timestamp = new Date().toISOString();
      return {
        title,
        unit_code: '',
        unit_name: title,
        faculty: '',
        file_url: fileUrl,
        file_path: fileUrl,
        year: null,
        semester: '',
        exam_type: 'Main',
        university_id: session.universityId,
        uploaded_by: session.ownerId,
        created_at: timestamp,
        updated_at: timestamp,
      };
    });
    const fileUrls = records.map(record => record.file_url);
    const { data: existing, error: existingError } = await global.supabaseAdmin
      .from('past_papers')
      .select('file_url, university_id')
      .in('file_url', fileUrls);
    if (existingError) throw new Error(`Could not check existing past papers: ${existingError.message}`);

    const existingKeys = new Set((existing || []).map(record => `${record.university_id}:${record.file_url}`));
    const missingRecords = records.filter(record => !existingKeys.has(`${record.university_id}:${record.file_url}`));
    if (!missingRecords.length) continue;

    const { error: insertError } = await global.supabaseAdmin.from('past_papers').insert(missingRecords);
    if (insertError) throw new Error(`Could not add papers to ${session.universityName}: ${insertError.message}`);
    insertedCount += missingRecords.length;
  }

  let movedFromBooksCount = 0;
  for (let offset = 0; offset < pdfPaths.length; offset += chunkSize) {
    const chunk = pdfPaths.slice(offset, offset + chunkSize);
    const fileUrls = chunk.map(filePath => {
      const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
      return `https://raw.githubusercontent.com/${encodeURIComponent(config.owner)}/${encodeURIComponent(session.repoName)}/${encodeURIComponent(session.branch || 'main')}/${encodedPath}`;
    });
    const { data: matchingBooks, error: booksError } = await global.supabaseAdmin
      .from('books')
      .delete()
      .in('file_url', fileUrls)
      .select('id');
    if (booksError) throw new Error(`Could not remove registered papers from Books: ${booksError.message}`);
    movedFromBooksCount += matchingBooks?.length || 0;
  }

  return { insertedCount, movedFromBooksCount };
}

async function finalizeSession(session) {
  session.status = 'finalizing';
  session.error = null;
  try {
    const config = getConfig(session.owner);
    if (!session.repoCreated) await createPublicRepository(session, config);

    const readmeName = session.files.has('README.md') ? 'SOMALUX_INDEX.md' : 'README.md';
    const indexLines = [...session.files.keys()].sort((a, b) => a.localeCompare(b)).map(filePath => {
      const label = filePath.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
      const target = filePath.split('/').map(encodeURIComponent).join('/');
      return `- [${label}](${target})`;
    });
    await fs.writeFile(path.join(session.directory, readmeName), `# ${session.folderName}\n\nPersonal folder archive.\n\n${indexLines.join('\n')}\n`);

    if (!session.gitInitialized) {
      await runGit(session, ['init', '--initial-branch=main']);
      session.gitInitialized = true;
    }
    await runGit(session, ['config', 'user.name', 'Somalux']);
    await runGit(session, ['config', 'user.email', 'somalux254-ux@users.noreply.github.com']);
    const remote = await new Promise(resolve => {
      const child = spawn('git', ['remote', 'get-url', 'origin'], { cwd: session.directory, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      let output = '';
      child.stdout.on('data', chunk => { output += chunk; });
      child.on('close', code => resolve(code === 0 ? output.trim() : null));
    });
    if (!remote) await runGit(session, ['remote', 'add', 'origin', session.remoteUrl]);

    session.status = 'committing';
    await runGit(session, ['add', '--all']);
    const askPassPath = path.join(session.parentDirectory, `askpass-${session.id}`);
    await fs.writeFile(askPassPath, '#!/bin/sh\ncase "$1" in *Username*) printf "x-access-token\\n" ;; *) printf "%s\\n" "$GITHUB_FOLDER_IMPORT_TOKEN" ;; esac\n', { mode: 0o700 });
    try {
      const status = await new Promise((resolve, reject) => {
        const child = spawn('git', ['status', '--porcelain'], {
          cwd: session.directory,
          env: process.env,
          windowsHide: true,
        });
        let output = '';
        child.stdout.on('data', chunk => { output += chunk; });
        child.on('error', reject);
        child.on('close', code => code === 0 ? resolve(output.trim()) : reject(new Error('Could not inspect staged files.')));
      });
      const head = await new Promise(resolve => {
        const child = spawn('git', ['rev-parse', '--verify', 'HEAD'], {
          cwd: session.directory,
          env: process.env,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.on('close', code => resolve(code === 0));
      });
      if (status || !head) await runGit(session, ['commit', '-m', `Import ${session.folderName} folder`]);

      session.status = 'pushing';
      await runGit(session, ['-c', 'credential.helper=', 'push', '--set-upstream', 'origin', 'main'], {
        GIT_ASKPASS: askPassPath,
        GIT_ASKPASS_REQUIRE: 'force',
        GITHUB_FOLDER_IMPORT_TOKEN: config.token,
      });
      await registerPastPaperFiles(session, config);
    } finally {
      await fs.rm(askPassPath, { force: true });
    }

    session.status = 'complete';
    session.completedAt = Date.now();
    await fs.rm(session.directory, { recursive: true, force: true });
  } catch (error) {
    session.status = 'ready';
    session.error = error.message;
    session.errorStatus = error.statusCode || 502;
  }
}

function publicSession(session) {
  return {
    id: session.id,
    owner: session.owner,
    repoName: session.repoName,
    status: session.status,
    expectedFiles: session.expectedFiles,
    uploadedFiles: session.files.size,
    expectedBytes: session.expectedBytes,
    uploadedBytes: session.uploadedBytes,
    repoCreated: session.repoCreated,
    repoUrl: session.repoUrl || null,
    error: session.error || null,
  };
}

async function performGitHubBookSync(userId) {
  const candidates = [];
  const scanErrors = [];
  let skipped = 0;
  let alreadyPresent = 0;
  let skippedTooLarge = 0;
  let skippedInvalidPdf = 0;

  try {
    const sourceConfigs = [];
    const booksOwner = String(process.env.GITHUB_BOOKS_OWNER || DEFAULT_GITHUB_OWNER).trim();
    const pastPapersOwner = String(process.env.GITHUB_PAST_PAPERS_OWNER || DEFAULT_PAST_PAPERS_OWNER).trim();
    for (const owner of getAllowedOwners()) {
      if (owner.toLowerCase() === pastPapersOwner.toLowerCase()
        && owner.toLowerCase() !== booksOwner.toLowerCase()) continue;
      try {
        sourceConfigs.push(getConfig(owner));
      } catch (error) {
        scanErrors.push({ source: owner, error: error.message });
      }
    }

    const owner = String(process.env.GITHUB_BOOKS_OWNER || getDefaultOwner()).trim();
    const repo = String(process.env.GITHUB_BOOKS_REPO || 'SomaluxBooks').trim();
    const branch = String(process.env.GITHUB_BOOKS_BRANCH || 'main').trim();

    if (!sourceConfigs.length) {
      const error = new Error('No configured GitHub account tokens are available for book syncing.');
      error.statusCode = 503;
      error.syncDetails = { scanErrors };
      throw error;
    }

    githubBookSyncStatus.phase = 'Scanning GitHub repositories';
    scanOwners: for (const { owner: sourceOwner, token } of sourceConfigs) {
      for (let page = 1; ; page += 1) {
        let repositories;
        try {
          repositories = await retryGitHubRead(() => listGitHubRepositories(sourceOwner, token, page));
        } catch (error) {
          scanErrors.push({ source: sourceOwner, error: error.message });
          break;
        }
        if (!repositories.length) break;

        await forEachWithConcurrency(repositories, 5, async repository => {
          githubBookSyncStatus.currentItem = `${sourceOwner}/${repository.name}`;
          githubBookSyncStatus.scannedRepositories += 1;
          if (!repository.default_branch || /past[-_ ]?papers?|exam[-_ ]?papers?/i.test(repository.name)) return;

          try {
            const pdfFiles = await retryGitHubRead(() => listGitHubPdfFiles(sourceOwner, repository.name, repository.default_branch, token));
            for (const entry of pdfFiles) {
              candidates.push({
                owner: sourceOwner,
                token,
                repo: repository.name,
                branch: repository.default_branch,
                sha: entry.sha,
                path: entry.path,
                size: entry.size || 0,
              });
            }
          } catch (error) {
            scanErrors.push({ source: `${sourceOwner}/${repository.name}`, error: error.message });
          }
        });
        if (repositories.length < 100) break;
      }
    }

    githubBookSyncStatus.phase = 'Preparing book imports';
    githubBookSyncStatus.currentItem = '';

    const registeredPastPaperRows = await fetchAllSupabaseRows(
      'past_papers',
      'file_url',
      query => query.like('file_url', 'https://raw.githubusercontent.com/%'),
    );
    const registeredPastPaperUrls = new Set((registeredPastPaperRows || []).map(row => row.file_url));
    const existingBookRows = await fetchAllSupabaseRows(
      'books',
      'id, file_url, category_id',
      query => query.or('file_url.like.https://raw.githubusercontent.com/%'),
    );
    const duplicatePastPaperBooks = existingBookRows.filter(row => registeredPastPaperUrls.has(row.file_url));
    for (let offset = 0; offset < duplicatePastPaperBooks.length; offset += 100) {
      const ids = duplicatePastPaperBooks.slice(offset, offset + 100).map(row => row.id);
      const { error: deleteError } = await global.supabaseAdmin.from('books').delete().in('id', ids);
      if (deleteError) throw new Error(`Could not remove past papers from Books: ${deleteError.message}`);
    }
    const existingRows = existingBookRows.filter(row => !registeredPastPaperUrls.has(row.file_url));
    const existingBooksByUrl = new Map((existingRows || []).map(row => [row.file_url, row]));
    const categoryRows = await fetchAllSupabaseRows('categories', 'id, name');
    const categoryIdsByName = new Map((categoryRows || [])
      .map(category => [normalizeCategoryName(category.name), category.id])
      .filter(([name, id]) => name && id));

    const categoryNames = [...new Set(candidates.map(categoryNameFromGitHubBook).filter(Boolean))];
    for (const name of categoryNames) {
      const normalizedName = normalizeCategoryName(name);
      if (categoryIdsByName.has(normalizedName)) continue;

      const { data: createdCategory, error: createCategoryError } = await global.supabaseAdmin
        .from('categories')
        .insert({ name: name.trim(), description: '' })
        .select('id, name')
        .maybeSingle();
      if (createCategoryError) {
        let refreshedCategories;
        try {
          refreshedCategories = await fetchAllSupabaseRows('categories', 'id, name');
        } catch (_) {
          throw createCategoryError;
        }
        const existingCategory = refreshedCategories.find(category => normalizeCategoryName(category.name) === normalizedName);
        if (!existingCategory) throw createCategoryError;
        categoryIdsByName.set(normalizedName, existingCategory.id);
      } else if (createdCategory?.id) {
        categoryIdsByName.set(normalizedName, createdCategory.id);
      } else {
        throw new Error(`Could not create book category "${name}".`);
      }
    }

    for (const row of existingRows || []) {
      if (row.category_id) continue;
      try {
        const rawUrl = new URL(row.file_url);
        const segments = rawUrl.pathname.split('/').filter(Boolean);
        if (rawUrl.hostname !== 'raw.githubusercontent.com' || segments.length < 4) continue;
        const repositoryName = decodeURIComponent(segments[1]);
        const normalizedName = normalizeCategoryName(repositoryName);
        let categoryId = categoryIdsByName.get(normalizedName);

        if (!categoryId) {
          const { data: createdCategory, error: createCategoryError } = await global.supabaseAdmin
            .from('categories')
            .insert({ name: repositoryName, description: '' })
            .select('id, name')
            .maybeSingle();
          if (createCategoryError) {
            const refreshedCategories = await fetchAllSupabaseRows('categories', 'id, name').catch(() => []);
            const existingCategory = refreshedCategories
              .find(category => normalizeCategoryName(category.name) === normalizedName);
            if (!existingCategory) continue;
            categoryId = existingCategory.id;
          } else {
            categoryId = createdCategory?.id;
          }
          if (categoryId) categoryIdsByName.set(normalizedName, categoryId);
        }

        if (categoryId) {
          await global.supabaseAdmin.from('books').update({ category_id: categoryId }).eq('id', row.id);
        }
      } catch (_) {}
    }

    let imported = 0;
    const failures = [];
    githubBookSyncStatus.phase = 'Importing books';
    githubBookSyncStatus.candidateBooks = candidates.length;

    await forEachWithConcurrency(candidates, 2, async book => {
      githubBookSyncStatus.currentItem = `${book.repo}/${book.path}`;
      try {
      const title = titleFromGitHubPath(book.path);
      const rawPdfUrl = `https://raw.githubusercontent.com/${encodeURIComponent(book.owner)}/${encodeURIComponent(book.repo)}/${encodeURIComponent(book.branch)}/${book.path.split('/').map(encodeURIComponent).join('/')}`;
      const categoryName = categoryNameFromGitHubBook(book);
      const categoryId = categoryIdsByName.get(normalizeCategoryName(categoryName)) || null;
      if (registeredPastPaperUrls.has(rawPdfUrl)) {
        skipped += 1;
        alreadyPresent += 1;
        return;
      }
      const existingBook = existingBooksByUrl.get(rawPdfUrl);
      if (existingBook) {
        if (categoryId && String(existingBook.category_id || '') !== String(categoryId)) {
          const { error: updateCategoryError } = await global.supabaseAdmin
            .from('books')
            .update({ category_id: categoryId })
            .eq('id', existingBook.id);
          if (updateCategoryError) {
            failures.push({ source: `${book.owner}/${book.repo}/${book.path}`, error: updateCategoryError.message });
            return;
          }
        }
        skipped += 1;
        alreadyPresent += 1;
        return;
      }
      if (!title) {
        skipped += 1;
        skippedInvalidPdf += 1;
        return;
      }
      if (book.size > MAX_SYNC_BOOK_BYTES) {
        skipped += 1;
        skippedTooLarge += 1;
        return;
      }

      try {
        const { error: insertError } = await global.supabaseAdmin.from('books').insert({
          title,
          author: '',
          description: '',
          isbn: '',
          year: null,
          language: '',
          pages: 0,
          publisher: '',
          file_url: rawPdfUrl,
          cover_image_url: null,
          uploaded_by: userId,
          category_id: categoryId,
          file_size: book.size || 0,
        });
        if (insertError) throw insertError;
        existingBooksByUrl.set(rawPdfUrl, { file_url: rawPdfUrl, category_id: categoryId });
        imported += 1;
        githubBookSyncStatus.importedBooks = imported;
      } catch (error) {
        failures.push({ source: `${book.owner}/${book.repo}/${book.path}`, error: error.message });
      }
      } finally {
        githubBookSyncStatus.processedBooks += 1;
      }
    });

    return { ok: true, scanned: candidates.length, imported, skipped, scanErrors, failures: failures.slice(0, 30) };
  } catch (error) {
    error.syncDetails = error.syncDetails || { scanned: candidates.length, skipped, scanErrors };
    throw error;
  }
}

export function runGitHubBookSync(userId) {
  if (githubBookSyncInFlight) return githubBookSyncInFlight;

  githubBookSyncStatus = {
    status: 'running',
    phase: 'Starting GitHub sync',
    scannedRepositories: 0,
    candidateBooks: 0,
    processedBooks: 0,
    importedBooks: 0,
    currentItem: '',
    error: '',
  };
  const syncRequest = performGitHubBookSync(userId).then(result => {
    lastGitHubBookSyncAt = Date.now();
    lastGitHubBookSyncResult = result;
    githubBookSyncStatus = { ...githubBookSyncStatus, status: 'complete', phase: 'Complete', currentItem: '', result };
    return result;
  }, error => {
    githubBookSyncStatus = { ...githubBookSyncStatus, status: 'failed', phase: 'Failed', currentItem: '', error: error.message };
    throw error;
  });
  const sharedRequest = syncRequest.finally(() => {
    if (githubBookSyncInFlight === sharedRequest) githubBookSyncInFlight = null;
  });
  githubBookSyncInFlight = sharedRequest;
  return sharedRequest;
}

router.post('/api/admin/github-folder-import/sync-books', requireRepoAdmin, async (req, res) => {
  const forceRefresh = req.body?.forceRefresh === true;

  if (githubBookSyncInFlight) {
    return res.status(202).json(githubBookSyncStatus);
  }

  if (!forceRefresh && lastGitHubBookSyncResult && Date.now() - lastGitHubBookSyncAt < GITHUB_BOOK_SYNC_TTL_MS) {
    return res.json({
      status: 'complete',
      result: { ...lastGitHubBookSyncResult, scanned: 0, imported: 0, cached: true },
    });
  }

  const syncRequest = runGitHubBookSync(req.repoAdmin.id);
  syncRequest.catch(() => {});
  return res.status(202).json(githubBookSyncStatus);
});

router.get('/api/admin/github-folder-import/sync-books/status', requireRepoAdmin, (req, res) => {
  return res.json(githubBookSyncStatus);
});

router.get('/api/admin/github-folder-import/accounts', requireRepoAdmin, async (req, res) => {
  const owners = getAllowedOwners();
  const booksOwner = process.env.GITHUB_BOOKS_OWNER?.trim() || DEFAULT_GITHUB_OWNER;
  const pastPapersOwner = process.env.GITHUB_PAST_PAPERS_OWNER?.trim() || DEFAULT_PAST_PAPERS_OWNER;
  const accounts = await Promise.all(owners.map(async owner => {
    const token = getFolderImportToken(owner).token;
    const purpose = owner.toLowerCase() === pastPapersOwner.toLowerCase()
      ? 'Past Papers'
      : owner.toLowerCase() === booksOwner.toLowerCase() ? 'Books' : '';
    if (!token) return { owner, purpose, configured: false, connected: false, connectionError: 'Upload token is not configured on the backend.' };

    try {
      const identity = await githubRequest('https://api.github.com/user', { headers: githubHeaders(token) });
      const accountLogin = String(identity.login || '');
      const connected = accountLogin.toLowerCase() === owner.toLowerCase();
      return {
        owner,
        purpose,
        configured: true,
        connected,
        accountLogin,
        connectionError: connected ? '' : `Token belongs to ${accountLogin || 'another account'}, not ${owner}.`,
      };
    } catch (error) {
      const connectionError = error.statusCode === 401
        ? 'GitHub rejected this token. Check that it is active and try again.'
        : 'Could not verify this GitHub token with GitHub. Try checking the connection again.';
      return { owner, purpose, configured: true, connected: false, connectionError };
    }
  }));
  return res.json({
    defaultOwner: getDefaultOwner(),
    accounts,
  });
});

router.post('/api/admin/github-folder-import/register-existing-papers', requireRepoAdmin, async (req, res) => {
  try {
    const owner = String(req.body?.owner || '').trim();
    const repoName = normalizeRepoName(req.body?.repoName);
    const universityId = String(req.body?.universityId || '').trim();
    if (!getAllowedOwners().includes(owner)) return res.status(400).json({ error: 'Select a configured GitHub account.' });
    if (!repoName) return res.status(400).json({ error: 'Enter a valid repository name.' });
    if (!universityId) return res.status(400).json({ error: 'Select a university.' });

    const config = getConfig(owner);
    const identity = await githubRequest('https://api.github.com/user', { headers: githubHeaders(config.token) });
    if (String(identity.login || '').toLowerCase() !== owner.toLowerCase()) {
      return res.status(400).json({ error: `The configured token belongs to ${identity.login || 'another account'}, not ${owner}.` });
    }
    const { data: university, error: universityError } = await global.supabaseAdmin
      .from('universities')
      .select('id, name')
      .eq('id', universityId)
      .eq('status', 'approved')
      .maybeSingle();
    if (universityError) return res.status(503).json({ error: 'Could not verify the selected university.' });
    if (!university) return res.status(400).json({ error: 'The selected university is unavailable. Refresh and try again.' });

    const repository = await githubRequest(`${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`, {
      headers: githubHeaders(config.token),
    });
    if (String(repository.owner?.login || '').toLowerCase() !== owner.toLowerCase()) {
      return res.status(400).json({ error: 'The repository is not owned by the selected Past Papers account.' });
    }
    const branch = repository.default_branch || 'main';
    const pdfFiles = await listGitHubPdfFiles(owner, repoName, branch, config.token);
    if (!pdfFiles.length) return res.status(404).json({ error: 'No PDF files were found in that repository.' });

    const { insertedCount: registeredCount, movedFromBooksCount } = await registerPastPaperFiles({
      ownerId: req.repoAdmin.id,
      owner,
      repoName,
      branch,
      universityId: university.id,
      universityName: university.name,
      files: new Map(pdfFiles.map(file => [file.path, file.size])),
    }, config);
    return res.json({ ok: true, repository: repository.html_url, university: university.name, pdfCount: pdfFiles.length, registeredCount, movedFromBooksCount });
  } catch (error) {
    return res.status(error.statusCode || 502).json({ error: error.message || 'Could not register repository papers.' });
  }
});

router.post('/api/admin/github-folder-import/sessions', requireRepoAdmin, async (req, res) => {
  try {
    const owner = String(req.body?.owner || getDefaultOwner());
    getConfig(owner);
    const pastPapersOwner = process.env.GITHUB_PAST_PAPERS_OWNER?.trim() || DEFAULT_PAST_PAPERS_OWNER;
    const isPastPapersDestination = owner.toLowerCase() === pastPapersOwner.toLowerCase();
    let university = null;
    if (isPastPapersDestination) {
      const universityId = String(req.body?.universityId || '').trim();
      if (!universityId) return res.status(400).json({ error: 'Select a university for this past-paper folder.' });
      const { data, error } = await global.supabaseAdmin
        .from('universities')
        .select('id, name')
        .eq('id', universityId)
        .eq('status', 'approved')
        .maybeSingle();
      if (error) return res.status(503).json({ error: 'Could not verify the selected university.' });
      if (!data) return res.status(400).json({ error: 'The selected university is unavailable. Refresh the university list and try again.' });
      university = data;
    }
    const repoName = normalizeRepoName(req.body?.repoName);
    const folderName = String(req.body?.folderName || '').trim().slice(0, 200);
    const expectedFiles = Number(req.body?.fileCount);
    const expectedBytes = Number(req.body?.totalBytes);
    if (!repoName) return res.status(400).json({ error: 'Enter a valid GitHub repository name.' });
    if (!folderName) return res.status(400).json({ error: 'Choose a folder first.' });
    if (!Number.isInteger(expectedFiles) || expectedFiles < 1 || expectedFiles > MAX_FOLDER_FILES) {
      return res.status(400).json({ error: `Folder must contain 1 to ${MAX_FOLDER_FILES} files.` });
    }
    if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 1 || expectedBytes > MAX_FOLDER_BYTES) {
      return res.status(413).json({ error: 'A folder upload must be 10 GB or smaller.' });
    }
    if ([...sessions.values()].some(session => !['complete', 'cancelled'].includes(session.status))) {
      return res.status(409).json({ error: 'Another folder upload is already in progress.' });
    }

    const parentDirectory = path.resolve(process.env.GITHUB_FOLDER_UPLOAD_TMP_DIR || path.join(os.tmpdir(), 'somalux-folder-imports'));
    await fs.mkdir(parentDirectory, { recursive: true });
    const stats = await fs.statfs(parentDirectory);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    if (freeBytes < expectedBytes + 512 * 1024 * 1024) {
      return res.status(507).json({ error: `Not enough staging disk space. Need about ${(expectedBytes / 1024 ** 3).toFixed(2)} GB plus 512 MB free.` });
    }

    const id = randomUUID();
    const directory = await fs.mkdtemp(path.join(parentDirectory, 'somalux-import-'));
    const session = {
      id,
      ownerId: req.repoAdmin.id,
      owner,
      repoName,
      folderName,
      universityId: university?.id || null,
      universityName: university?.name || '',
      expectedFiles,
      expectedBytes,
      uploadedBytes: 0,
      files: new Map(),
      directory,
      parentDirectory,
      status: 'uploading',
      repoCreated: false,
      gitInitialized: false,
    };
    sessions.set(id, session);
    return res.status(201).json(publicSession(session));
  } catch (error) {
    console.error('[github-folder-import] Session creation failed:', error);
    return res.status(error.statusCode || 500).json({ error: error.message });
  }
});

router.post('/api/admin/github-folder-import/sessions/:id/files', requireRepoAdmin, sendFile, async (req, res) => {
  const session = sessions.get(req.params.id);
  if (!session || session.ownerId !== req.repoAdmin.id) return res.status(404).json({ error: 'Upload session not found.' });
  if (session.status !== 'uploading') return res.status(409).json({ error: 'This upload session is already closed.' });
  if (!req.file) return res.status(400).json({ error: 'Choose a file to upload.' });

  const relativePath = normalizeRelativePath(req.body?.relativePath || req.file.originalname);
  if (!relativePath) return res.status(400).json({ error: 'Invalid relative file path.' });
  if (!session.files.has(relativePath) && session.files.size >= session.expectedFiles) {
    return res.status(409).json({ error: 'The selected folder contains more files than expected.' });
  }

  const previousBytes = session.files.get(relativePath) || 0;
  const newTotal = session.uploadedBytes - previousBytes + req.file.size;
  if (newTotal > session.expectedBytes) return res.status(413).json({ error: 'Uploaded data exceeds the selected folder size.' });

  try {
    const destination = path.join(session.directory, ...relativePath.split('/'));
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, req.file.buffer);
    session.files.set(relativePath, req.file.size);
    session.uploadedBytes = newTotal;
    return res.json({ ok: true, ...publicSession(session), relativePath });
  } catch (error) {
    return res.status(500).json({ error: `Could not stage ${relativePath}: ${error.message}` });
  }
});

router.post('/api/admin/github-folder-import/sessions/:id/finalize', requireRepoAdmin, async (req, res) => {
  const session = sessions.get(req.params.id);
  if (!session || session.ownerId !== req.repoAdmin.id) return res.status(404).json({ error: 'Upload session not found.' });
  if (session.status === 'complete') return res.json(publicSession(session));
  if (session.status !== 'uploading' && session.status !== 'ready') {
    return res.status(409).json({ error: 'This upload session is already finalizing.' });
  }
  if (session.files.size !== session.expectedFiles || session.uploadedBytes !== session.expectedBytes) {
    return res.status(409).json({ error: 'The selected folder has not finished uploading.' });
  }

  void finalizeSession(session);
  return res.status(202).json(publicSession(session));
});

router.patch('/api/admin/github-folder-import/sessions/:id', requireRepoAdmin, (req, res) => {
  const session = sessions.get(req.params.id);
  if (!session || session.ownerId !== req.repoAdmin.id) return res.status(404).json({ error: 'Upload session not found.' });
  if (session.status !== 'ready' || session.repoCreated) {
    return res.status(409).json({ error: 'The repository name can only change after a creation failure and before the repository exists.' });
  }

  const repoName = normalizeRepoName(req.body?.repoName);
  if (!repoName) return res.status(400).json({ error: 'Enter a valid GitHub repository name.' });
  session.repoName = repoName;
  session.error = null;
  return res.json(publicSession(session));
});

router.get('/api/admin/github-folder-import/sessions/:id', requireRepoAdmin, (req, res) => {
  const session = sessions.get(req.params.id);
  if (!session || session.ownerId !== req.repoAdmin.id) return res.status(404).json({ error: 'Upload session not found.' });
  return res.json(publicSession(session));
});

router.delete('/api/admin/github-folder-import/sessions/:id', requireRepoAdmin, async (req, res) => {
  const session = sessions.get(req.params.id);
  if (!session || session.ownerId !== req.repoAdmin.id) return res.status(404).json({ error: 'Upload session not found.' });
  if (session.repoCreated && session.status !== 'complete') {
    return res.status(409).json({ error: 'The repository has already been created. Retry the push instead of cancelling this staged folder.' });
  }
  session.child?.kill('SIGTERM');
  await fs.rm(session.directory, { recursive: true, force: true });
  session.status = 'cancelled';
  return res.json({ ok: true });
});

export default router;