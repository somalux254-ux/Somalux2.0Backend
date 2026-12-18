import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { createClient } from '@supabase/supabase-js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '.env') });
dotenv.config({ path: path.resolve(__dirname, '..', '.env'), override: false });

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const owner = process.env.GITHUB_BOOK_COVERS_OWNER || process.env.GITHUB_BOOKS_OWNER || 'somalux254-ux';
const repo = process.env.GITHUB_BOOK_COVERS_REPO || 'SomaluxBookCovers';
const branch = process.env.GITHUB_BOOK_COVERS_BRANCH || 'main';
const token = process.env.GITHUB_BOOK_COVERS_TOKEN || process.env.GITHUB_BOOKS_TOKEN;
if (!token) throw new Error('GITHUB_BOOK_COVERS_TOKEN is not configured');

const headers = {
  Accept: 'application/vnd.github+json',
  Authorization: `Bearer ${token}`,
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'SomaLux-Cover-Organizer',
};

const safeName = value => String(value || 'Uncategorized')
  .normalize('NFKC')
  .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '')
  .replace(/\s+/g, ' ')
  .replace(/[. ]+$/g, '')
  .trim()
  .slice(0, 120) || 'Uncategorized';

const normalizeTitle = value => String(value || '')
  .normalize('NFKC')
  .toLowerCase()
  .replace(/\.(png|jpe?g|webp|gif)$/i, '')
  .replace(/-\d+$/g, '')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

const encodePath = filePath => filePath.split('/').map(encodeURIComponent).join('/');
const getContentsUrl = filePath => `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodePath(filePath)}`;
const rawUrl = filePath => `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(branch)}/${encodePath(filePath)}`;

async function githubJson(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { ...headers, ...(options.headers || {}) }, signal: AbortSignal.timeout(90000) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.message || `GitHub request failed (${response.status})`);
  return result;
}

async function fetchAllBooks() {
  const books = [];
  const size = 500;
  for (let offset = 0; ; offset += size) {
    const { data, error } = await supabase
      .from('books')
      .select('id,title,category_id,cover_image_url')
      .order('id')
      .range(offset, offset + size - 1);
    if (error) throw error;
    books.push(...(data || []));
    if (!data || data.length < size) break;
  }
  return books;
}

async function fetchCategories() {
  const { data, error } = await supabase.from('categories').select('id,name');
  if (error) throw error;
  return new Map((data || []).map(row => [String(row.id), row.name]));
}

async function listCovers() {
  const treeUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(branch)}?recursive=1`;
  const tree = await githubJson(treeUrl);
  return (tree.tree || [])
    .filter(item => item.type === 'blob' && /^covers\/.*\.(?:png|jpe?g|webp|gif)$/i.test(item.path))
    .map(item => ({ path: item.path, sha: item.sha, url: rawUrl(item.path) }));
}

async function uploadCover(filePath, buffer, contentType, message) {
  await githubJson(getContentsUrl(filePath), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, content: buffer.toString('base64'), branch }),
  });
  return rawUrl(filePath);
}

async function deleteCover(filePath) {
  const existing = await githubJson(`${getContentsUrl(filePath)}?ref=${encodeURIComponent(branch)}`);
  if (!existing.sha) return false;
  await githubJson(getContentsUrl(filePath), {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: `Remove organized legacy cover ${filePath}`, sha: existing.sha, branch }),
  });
  return true;
}

async function main() {
  const [books, categoryNames, files] = await Promise.all([fetchAllBooks(), fetchCategories(), listCovers()]);
  const usedPaths = new Set(files.map(file => file.path));
  const bookById = new Map(books.map(book => [String(book.id), book]));
  const bookByTitle = new Map();
  for (const book of books) {
    const key = normalizeTitle(book.title);
    if (key && !bookByTitle.has(key)) bookByTitle.set(key, book);
  }

  let moved = 0;
  let skipped = 0;
  let alreadyLinked = 0;
  const failures = [];

  for (const book of books) {
    const sectorName = safeName(categoryNames.get(String(book.category_id)));
    const baseName = String(book.title || 'Untitled-Book')
      .normalize('NFKC')
      .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '')
      .replace(/\s+/g, ' ')
      .replace(/[. ]+$/g, '')
      .trim()
      .slice(0, 180) || 'Untitled-Book';

    let source = null;
    if (book.cover_image_url) {
      try {
        const url = new URL(book.cover_image_url);
        const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
        if (url.hostname === 'raw.githubusercontent.com' && segments.length >= 4) {
          const candidate = segments.slice(3).join('/');
          if (candidate.startsWith('covers/') && usedPaths.has(candidate)) source = files.find(file => file.path === candidate) || null;
        }
      } catch {}
    }

    if (!source) {
      const titleKey = normalizeTitle(book.title);
      if (titleKey) {
        source = files.find(file => {
          if (!file.path.startsWith('covers/') || file.path.startsWith(`covers/${sectorName}/`)) return false;
          const name = path.basename(file.path);
          return normalizeTitle(name) === titleKey;
        }) || null;
      }
    }

    if (!source) {
      const safeBookId = String(book.id).replace(/[^a-zA-Z0-9_-]/g, '-');
      source = files.find(file => {
        const name = path.basename(file.path, path.extname(file.path));
        return name === safeBookId || name.startsWith(`${safeBookId}-`) || name.includes(safeBookId);
      }) || null;
    }

    if (!source) continue;

    const sourceExtension = path.extname(source.path).toLowerCase();
    if (!['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(sourceExtension)) continue;

    let targetName = `${baseName}${sourceExtension}`;
    let targetPath = `covers/${sectorName}/${targetName}`;
    let collision = 2;
    while (usedPaths.has(targetPath) && targetPath !== source.path) {
      targetName = `${baseName}-${collision}${sourceExtension}`;
      targetPath = `covers/${sectorName}/${targetName}`;
      collision += 1;
    }

    if (targetPath === source.path) {
      skipped += 1;
      const linkedUrl = rawUrl(source.path);
      if (book.cover_image_url !== linkedUrl) {
        const { error } = await supabase.from('books').update({ cover_image_url: linkedUrl }).eq('id', book.id);
        if (error) failures.push({ title: book.title, error: error.message });
        else alreadyLinked += 1;
      }
      continue;
    }

    try {
      const sourceResponse = await fetch(source.url);
      if (!sourceResponse.ok) throw new Error(`Download failed (${sourceResponse.status})`);
      const contentType = (sourceResponse.headers.get('content-type') || '').split(';')[0].toLowerCase() || (
        sourceExtension === '.png' ? 'image/png' : sourceExtension === '.jpg' || sourceExtension === '.jpeg' ? 'image/jpeg' : 'image/png'
      );
      const buffer = Buffer.from(await sourceResponse.arrayBuffer());
      const publicUrl = await uploadCover(targetPath, buffer, contentType, `Organize cover for ${baseName}`);
      const { error: updateError } = await supabase.from('books').update({ cover_image_url: publicUrl }).eq('id', book.id);
      if (updateError) {
        await deleteCover(targetPath).catch(() => {});
        throw updateError;
      }
      await deleteCover(source.path).catch(() => {});
      usedPaths.delete(source.path);
      usedPaths.add(targetPath);
      moved += 1;
    } catch (error) {
      failures.push({ title: book.title, source: source.path, error: error.message });
    }
  }

  console.log(JSON.stringify({ moved, skipped, alreadyLinked, failures: failures.length, failureSample: failures.slice(0, 20) }, null, 2));
}

main().catch(error => { console.error(error); process.exit(1); });
