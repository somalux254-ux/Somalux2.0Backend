import express from 'express';
import multer from 'multer';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createCanvas } from '@napi-rs/canvas';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { deleteGitHubBookFile, uploadGitHubBookFile } from '../services/githubBookStorage.js';

const router = express.Router();
const GITHUB_API = 'https://api.github.com';
const sessions = new Map();
const MAX_FILE_BYTES = 95 * 1024 * 1024;
const MAX_FOLDER_BYTES = 10 * 1024 * 1024 * 1024;
const MAX_FOLDER_FILES = 10000;
const MAX_SYNC_BOOK_BYTES = 95 * 1024 * 1024;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const GITHUB_BOOK_SYNC_TTL_MS = 60 * 1000;
const DEFAULT_GITHUB_OWNER = 'somalux254-ux';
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
  const fallbackOwners = [
    process.env.GITHUB_FOLDER_IMPORT_DEFAULT_OWNER?.trim(),
    process.env.GITHUB_BOOKS_OWNER?.trim(),
    DEFAULT_GITHUB_OWNER,
  ].filter(Boolean);
  const owners = (configured ? configured.split(',') : fallbackOwners)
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
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const details = Array.isArray(body.errors)
      ? body.errors.map(item => typeof item === 'string'
        ? item
        : [item.resource, item.field, item.code, item.message].filter(Boolean).join(' ')).filter(Boolean).join('; ')
      : '';
    const message = response.status === 401
      ? 'GitHub rejected the configured upload token. It may be invalid or expired.'
      : [body.message, details].filter(Boolean).join(': ') || `GitHub request failed (${response.status}).`;
    const error = new Error(message);
    error.statusCode = response.status === 403 && /too many repositories|rate limit/i.test(body.message || '') ? 429 : response.status;
    throw error;
  }
  return body;
}

async function listGitHubPdfFiles(owner, repo, branch, token) {
  const treeUrl = `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees`;
  const headers = { headers: githubHeaders(token) };
  const recursiveTree = await githubRequest(`${treeUrl}/${encodeURIComponent(branch)}?recursive=1`, headers);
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
    const tree = await githubRequest(`${treeUrl}/${encodeURIComponent(directory.sha)}`, headers);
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

function makeGitHubBookPaths(owner, repo, filePath) {
  const sourceHash = createHash('sha256').update(`${owner}/${repo}/${filePath}`).digest('hex');
  const fileName = path.posix.basename(filePath).replace(/[^a-zA-Z0-9._-]/g, '-').slice(-120);
  return {
    pdf: `books/github-sync/${owner}/${repo}/${sourceHash}-${fileName}`,
    cover: `covers/github-sync/${owner}/${repo}/${sourceHash}.png`,
  };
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

async function extractBookCover(pdfBuffer) {
  const document = await getDocument({ data: new Uint8Array(pdfBuffer), useSystemFonts: true }).promise;
  try {
    const page = await document.getPage(1);
    const initialViewport = page.getViewport({ scale: 1 });
    const scale = Math.min(1.6, 1200 / initialViewport.width, 1600 / initialViewport.height);
    const viewport = page.getViewport({ scale });
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    return { buffer: canvas.toBuffer('image/png'), pageCount: document.numPages };
  } finally {
    await document.destroy();
  }
}

async function fetchGitHubBlob(owner, repo, sha, token) {
  const response = await fetch(`${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(sha)}`, {
    headers: { ...githubHeaders(token), Accept: 'application/vnd.github.raw' },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.message || `Could not download GitHub file (${response.status}).`);
  }
  return Buffer.from(await response.arrayBuffer());
}

async function listGitHubRepositories(owner, token, page) {
  const query = `?per_page=100&page=${page}`;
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
      visibility: 'public',
      auto_init: false,
      description: `Personal book archive: ${session.folderName}`,
    }),
  });
  session.repoCreated = true;
  session.repoUrl = repository.html_url;
  session.remoteUrl = repository.clone_url;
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
      await runGit(session, ['push', '--set-upstream', 'origin', 'main'], {
        GIT_ASKPASS: askPassPath,
        GITHUB_FOLDER_IMPORT_TOKEN: config.token,
      });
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
    for (const owner of getAllowedOwners()) {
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
          repositories = await listGitHubRepositories(sourceOwner, token, page);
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
            const pdfFiles = await listGitHubPdfFiles(sourceOwner, repository.name, repository.default_branch, token);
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

    const existingRows = await fetchAllSupabaseRows(
      'books',
      'id, file_url, category_id',
      query => query.or('file_url.like.https://raw.githubusercontent.com/%'),
    );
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

      let uploadedCover;
      try {
        const pdfBuffer = await fetchGitHubBlob(book.owner, book.repo, book.sha, book.token);
        if (pdfBuffer.length > MAX_SYNC_BOOK_BYTES || pdfBuffer.subarray(0, 5).toString() !== '%PDF-') {
          skipped += 1;
          return;
        }
        const cover = await extractBookCover(pdfBuffer);
        const managedPaths = makeGitHubBookPaths(book.owner, book.repo, book.path);
        uploadedCover = await uploadGitHubBookFile({
          filePath: managedPaths.cover,
          buffer: cover.buffer,
          contentType: 'image/png',
          message: `Add cover for ${title}`,
        });

        const { error: insertError } = await global.supabaseAdmin.from('books').insert({
          title,
          author: '',
          description: '',
          isbn: '',
          year: null,
          language: '',
          pages: cover.pageCount,
          publisher: '',
          file_url: rawPdfUrl,
          cover_image_url: uploadedCover.publicUrl,
          uploaded_by: userId,
          category_id: categoryId,
          file_size: pdfBuffer.length,
        });
        if (insertError) throw insertError;
        existingBooksByUrl.set(rawPdfUrl, { file_url: rawPdfUrl, category_id: categoryId });
        imported += 1;
        githubBookSyncStatus.importedBooks = imported;
      } catch (error) {
        if (uploadedCover?.path) await deleteGitHubBookFile(uploadedCover.path).catch(() => {});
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

router.get('/api/admin/github-folder-import/accounts', requireRepoAdmin, (req, res) => {
  const owners = getAllowedOwners();
  return res.json({
    defaultOwner: getDefaultOwner(),
    accounts: owners.map(owner => ({
      owner,
      configured: Boolean(getFolderImportToken(owner).token),
    })),
  });
});

router.post('/api/admin/github-folder-import/sessions', requireRepoAdmin, async (req, res) => {
  try {
    const owner = String(req.body?.owner || getDefaultOwner());
    getConfig(owner);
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