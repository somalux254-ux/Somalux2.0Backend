import express from 'express';
import multer from 'multer';
import path from 'path';
import { randomUUID } from 'crypto';
import { createClient } from '@supabase/supabase-js';
import { deleteGitHubBookCoverFile, deleteGitHubBookFile, getGitHubBookUrl, getGitHubFilePath, isGitHubBookCoverUrl, listGitHubBookCoverFiles, uploadGitHubBookCoverBatch, uploadGitHubBookCoverFile, uploadGitHubBookFile } from '../services/githubBookStorage.js';
import { deleteGitHubPastPaperFile, getGitHubPastPaperUrl, uploadGitHubPastPaperFile } from '../services/githubPastPaperStorage.js';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createCanvas } from '@napi-rs/canvas';

const router = express.Router();
const MAX_BOOK_SIZE = 50 * 1024 * 1024;
const MAX_PAST_PAPER_SIZE = 50 * 1024 * 1024;
const MAX_COVER_SIZE = 10 * 1024 * 1024;
const BOOK_COVER_GENERATION_CONCURRENCY = 4;
const BOOK_COVER_UPLOAD_BATCH_SIZE = 4;
const signedUrlCaches = {
  books: new Map(),
  pastPapers: new Map(),
};
const coverCache = new Map();
const coverGenerationCollator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const coverGenerationJob = {
  jobId: null,
  status: 'idle',
  total: 0,
  processed: 0,
  generated: 0,
  failed: 0,
  skipped: 0,
  currentSector: '',
  currentBook: '',
  currentBookId: null,
  currentBookStage: '',
  currentBookProgress: 0,
  candidateScan: null,
  failures: [],
  startedAt: null,
  finishedAt: null,
  cancelRequested: false,
};
const skipRequestedBookIds = new Set();
const activeGenerationBooks = new Map();
const receivePastPaperFile = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PAST_PAPER_SIZE, files: 1 },
}).single('file');

function getBearerToken(req) {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7) : null;
}

async function requireUser(req, res, next) {
  const token = getBearerToken(req);
  if (!token) return res.status(401).json({ ok: false, error: 'Authentication required' });

  if (!global.supabaseAuth) {
    return res.status(503).json({ ok: false, error: 'Supabase auth is not configured' });
  }

  const { data, error } = await global.supabaseAuth.auth.getUser(token);
  if (error || !data?.user) {
    console.warn('[requireUser] Supabase auth validation failed:', error?.message || 'Unknown auth error');
    return res.status(401).json({ ok: false, error: 'Invalid or expired session' });
  }

  req.user = data.user;
  req.supabaseUser = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  next();
}

async function requireContentAdmin(req, res, next) {
  const configuredAdminEmails = [
    ...(process.env.ADMIN_EMAILS || '').split(','),
    'campuslives254@gmail.com',
    'paltechsomalux@gmail.com',
    'somalux254@gmail.com',
    'eliblearning@gmail.com',
  ]
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  const userEmail = String(req.user?.email || '').trim().toLowerCase();
  if (configuredAdminEmails.includes(userEmail)) return next();

  if (!req.supabaseUser) return res.status(503).json({ ok: false, error: 'Supabase database access is not configured' });
  const { data: profile, error } = await req.supabaseUser
    .from('profiles')
    .select('role, is_active')
    .eq('id', req.user.id)
    .maybeSingle();

  if (error) return res.status(503).json({ ok: false, error: 'Could not verify content administrator access' });
  if (!profile?.is_active || !['admin', 'moderator', 'editor', 'super_admin'].includes(profile.role)) {
    return res.status(403).json({ ok: false, error: 'Content administrator access required' });
  }
  next();
}

function decodeBase64(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const payload = value.includes(',') ? value.slice(value.indexOf(',') + 1) : value;
  try {
    return Buffer.from(payload, 'base64');
  } catch (error) {
    return null;
  }
}

function safeFileName(value, fallback) {
  const original = path.basename(String(value || fallback));
  const cleaned = original.replace(/[^a-zA-Z0-9._-]/g, '-');
  return cleaned || fallback;
}

function safeCoverBaseName(value, fallback = 'Untitled-Book') {
  const cleaned = String(value || '')
    .normalize('NFKC')
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 180);
  return cleaned || fallback;
}

function safeSectorName(value, fallback = 'Uncategorized') {
  const cleaned = String(value || '')
    .normalize('NFKC')
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

function publicUrl(bucket, storagePath) {
  return global.supabaseAdmin.storage.from(bucket).getPublicUrl(storagePath).data.publicUrl;
}

function receivePastPaperUpload(req, res, next) {
  receivePastPaperFile(req, res, error => {
    if (!error) return next();
    const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    return res.status(status).json({ ok: false, error: status === 413 ? 'Past-paper files must be 50 MB or smaller' : error.message });
  });
}

function getStoragePath(fileUrl, bucket) {
  if (!fileUrl) return null;
  if (!/^https?:\/\//i.test(fileUrl)) {
    return fileUrl.replace(/^\/+/, '').replace(new RegExp(`^${bucket}/`), '');
  }

  const marker = `/storage/v1/object/public/${bucket}/`;
  const markerIndex = fileUrl.indexOf(marker);
  return markerIndex === -1 ? null : decodeURIComponent(fileUrl.slice(markerIndex + marker.length));
}

async function renderBookCoverBuffer(book) {
  const pdfUrl = getGitHubBookUrl(book.file_url) || book.file_url;
  if (!/^https?:\/\//i.test(pdfUrl)) throw new Error('Book PDF is not available from a public URL');

  if (Number(book.file_size) > MAX_BOOK_SIZE) {
    const error = new Error('Book PDF is too large to generate a cover');
    error.statusCode = 413;
    throw error;
  }

  let document;
  try {
    document = await getDocument({
      url: pdfUrl,
      rangeChunkSize: 64 * 1024,
      disableStream: true,
      disableAutoFetch: true,
      useSystemFonts: true,
    }).promise;
  } catch (rangeError) {
    const pdfResponse = await fetch(pdfUrl);
    if (!pdfResponse.ok) throw new Error(`Book PDF download failed (${pdfResponse.status})`);
    const pdfBuffer = Buffer.from(await pdfResponse.arrayBuffer());
    if (!pdfBuffer.length) throw new Error('Book PDF is empty');
    if (pdfBuffer.length > MAX_BOOK_SIZE) {
      const error = new Error('Book PDF is too large to generate a cover');
      error.statusCode = 413;
      throw error;
    }
    try {
      document = await getDocument({ data: new Uint8Array(pdfBuffer), useSystemFonts: true }).promise;
    } catch (fullFetchError) {
      throw new Error(fullFetchError.message || rangeError.message || 'Could not open the book PDF');
    }
  }

  try {
    const page = await document.getPage(1);
    const viewport = page.getViewport({ scale: 1.25 });
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    return canvas.toBuffer('image/png');
  } finally {
    await document.destroy();
  }
}

async function storeGeneratedBookCover(book, sectorName, coverBuffer) {
  const coverBaseName = safeCoverBaseName(book.title);
  let coverFileName = `${coverBaseName}.png`;
  let collisionIndex = 2;
  let uploadedCover;
  while (!uploadedCover) {
    const filePath = `covers/${sectorName}/${coverFileName}`;
    try {
      uploadedCover = await uploadGitHubBookCoverFile({
        filePath,
        buffer: coverBuffer,
        contentType: 'image/png',
        message: `Generate ${sectorName} book cover for ${coverBaseName}`,
      });
    } catch (uploadError) {
      const listing = await listGitHubBookCoverFiles(sectorName);
      const pathAlreadyExists = (listing.files || []).some(file => file.path === filePath);
      if (!pathAlreadyExists) throw uploadError;
      if (collisionIndex > 1000) throw new Error(`Could not find an available filename for ${coverBaseName}`);
      coverFileName = `${coverBaseName}-${collisionIndex}.png`;
      collisionIndex += 1;
    }
  }
  const { error: updateError } = await global.supabaseAdmin
    .from('books')
    .update({ cover_image_url: uploadedCover.publicUrl })
    .eq('id', book.id);
  if (updateError) {
    await deleteGitHubBookCoverFile(uploadedCover.path).catch(() => {});
    throw updateError;
  }
  coverCache.set(book.id, { buffer: coverBuffer, contentType: 'image/png', expiresAt: Date.now() + 24 * 60 * 60 * 1000 });
  return uploadedCover;
}

async function storeGeneratedBookCoverBatch(items, sectorName, usedPaths) {
  const files = items.map(({ book, coverBuffer }) => {
    const coverBaseName = safeCoverBaseName(book.title);
    let coverFileName = `${coverBaseName}.png`;
    let collisionIndex = 2;
    let filePath = `covers/${sectorName}/${coverFileName}`;
    while (usedPaths.has(filePath)) {
      coverFileName = `${coverBaseName}-${collisionIndex}.png`;
      filePath = `covers/${sectorName}/${coverFileName}`;
      collisionIndex += 1;
    }
    usedPaths.add(filePath);
    return { book, coverBuffer, filePath };
  });

  const uploaded = await uploadGitHubBookCoverBatch({
    files: files.map(({ coverBuffer, filePath }) => ({
      filePath,
      buffer: coverBuffer,
      contentType: 'image/png',
    })),
    message: `Generate ${sectorName} book covers (${files.length} books)`,
  });

  return Promise.all(files.map(async (file, index) => {
    const cover = uploaded[index];
    const { error } = await global.supabaseAdmin
      .from('books')
      .update({ cover_image_url: cover.publicUrl })
      .eq('id', file.book.id);
    return error ? { error } : { cover };
  }));
}

async function loadMissingBookCoverSectors(selectedSector) {
  const { data: categories, error: categoryError } = await global.supabaseAdmin
    .from('categories')
    .select('id, name');
  if (categoryError) throw categoryError;
  const targetSector = safeSectorName(selectedSector);
  const matchingCategories = (categories || []).filter(category => safeSectorName(category.name) === targetSector);
  const knownSectors = new Set((categories || []).map(category => safeSectorName(category.name)));
  knownSectors.add('Uncategorized');
  if (!knownSectors.has(targetSector)) throw new Error('Choose a valid sector');

  const books = [];
  const pageSize = 500;
  const categoryIds = matchingCategories.map(category => category.id);
  const categoryFilters = targetSector === 'Uncategorized'
    ? [{ uncategorized: true }, ...(categoryIds.length ? [{ categoryIds }] : [])]
    : [{ categoryIds }];
  for (const filter of categoryFilters) {
    for (let offset = 0; ; offset += pageSize) {
      let query = global.supabaseAdmin
        .from('books')
        .select('id, title, author, file_url, file_size, cover_image_url, category_id, cover_generation_skipped')
        .order('id');
      query = filter.uncategorized
        ? query.is('category_id', null)
        : query.in('category_id', filter.categoryIds);
      const { data, error } = await query.range(offset, offset + pageSize - 1);
      if (error) throw error;
      books.push(...(data || []));
      if (!data || data.length < pageSize) break;
    }
  }

  const existingListing = await listGitHubBookCoverFiles(targetSector);
  const existingFiles = existingListing.files || [];
  const normalizeTitle = value => String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const safeBookId = value => String(value).replace(/[^a-zA-Z0-9_-]/g, '-');
  const availableFiles = [...existingFiles];
  let skippedBooks = 0;
  let booksWithoutPdfs = 0;
  let booksMatchedToGitHub = 0;
  const missingBooks = books
    .sort((first, second) => (
      coverGenerationCollator.compare(first.title || '', second.title || '')
      || String(first.id).localeCompare(String(second.id))
    ))
    .filter(book => {
      if (book.cover_generation_skipped) {
        skippedBooks += 1;
        return false;
      }
      if (!book.file_url) {
        booksWithoutPdfs += 1;
        return false;
      }

      const id = safeBookId(book.id);
      const titleKey = normalizeTitle(book.title);
      const matchesTitle = (file, allowCollisionSuffix) => {
        const name = path.basename(file.path, path.extname(file.path));
        return normalizeTitle(allowCollisionSuffix ? name.replace(/-\d+$/, '') : name) === titleKey;
      };
      const linkedFileIndex = availableFiles.findIndex(file => {
        const name = path.basename(file.path, path.extname(file.path));
        return name === id || name.startsWith(`${id}-`);
      });
      const exactTitleIndex = linkedFileIndex < 0
        ? availableFiles.findIndex(file => matchesTitle(file, false))
        : -1;
      const collisionTitleIndex = linkedFileIndex < 0 && exactTitleIndex < 0
        ? availableFiles.findIndex(file => matchesTitle(file, true))
        : -1;
      const matchedIndex = linkedFileIndex >= 0 ? linkedFileIndex : exactTitleIndex >= 0 ? exactTitleIndex : collisionTitleIndex;

      if (matchedIndex >= 0) {
        const [linkedFile] = availableFiles.splice(matchedIndex, 1);
        booksMatchedToGitHub += 1;
      global.supabaseAdmin
        .from('books')
        .update({ cover_image_url: linkedFile.url })
        .eq('id', book.id)
        .then(({ error }) => {
          if (error) console.warn('[book-cover-generation] Could not link existing cover:', book.id, error.message);
        });
        return false;
      }

      return true;
    });

  console.info('[book-cover-generation] Candidate scan', {
    sector: targetSector,
    books: books.length,
    alreadyInGitHub: booksMatchedToGitHub,
    skipped: skippedBooks,
    withoutPdf: booksWithoutPdfs,
    missing: missingBooks.length,
  });

  return {
    sectors: missingBooks.length
      ? [{ name: targetSector, books: missingBooks, usedPaths: new Set(existingFiles.map(file => file.path)) }]
      : [],
    diagnostics: {
      books: books.length,
      alreadyInGitHub: booksMatchedToGitHub,
      skipped: skippedBooks,
      withoutPdf: booksWithoutPdfs,
      missing: missingBooks.length,
    },
  };
}

function getCoverGenerationJobSnapshot() {
  const { cancelRequested, ...job } = coverGenerationJob;
  return { ...job, cancelRequested };
}

function refreshCurrentGenerationBook() {
  const activeBooks = [...activeGenerationBooks.values()];
  const currentBook = activeBooks.find(book => book.stage === 'Extracting') || activeBooks[0];
  coverGenerationJob.currentBook = currentBook?.title || '';
  coverGenerationJob.currentBookId = currentBook?.id ?? null;
  coverGenerationJob.currentSector = currentBook?.sector || coverGenerationJob.currentSector;
  coverGenerationJob.currentBookStage = currentBook?.stage || '';
  coverGenerationJob.currentBookProgress = currentBook?.progress || 0;
}

async function processBookCoverGeneration(jobId, sectors) {
  try {
    const queuedBooks = sectors.flatMap(sector => sector.books.map(book => ({
      book,
      sector: sector.name,
      usedPaths: sector.usedPaths,
    })));
    let nextBookIndex = 0;
    const pendingUploads = [];
    let uploadFlushTimer = null;
    let flushingUploads = false;

    const flushUploads = async () => {
      if (flushingUploads) return;
      flushingUploads = true;
      if (uploadFlushTimer) clearTimeout(uploadFlushTimer);
      uploadFlushTimer = null;
      try {
        while (pendingUploads.length) {
          const batch = pendingUploads.splice(0, BOOK_COVER_UPLOAD_BATCH_SIZE);
          try {
            const results = await storeGeneratedBookCoverBatch(
              batch.map(entry => entry.item),
              batch[0].item.sector,
              batch[0].item.usedPaths,
            );
            batch.forEach((entry, index) => {
              const result = results[index];
              if (result.error) entry.reject(result.error);
              else entry.resolve(result.cover);
            });
          } catch (error) {
            batch.forEach(entry => entry.reject(error));
          }
        }
      } finally {
        flushingUploads = false;
        if (pendingUploads.length) void flushUploads();
      }
    };

    const enqueueCoverUpload = item => new Promise((resolve, reject) => {
      pendingUploads.push({ item, resolve, reject });
      if (pendingUploads.length >= BOOK_COVER_UPLOAD_BATCH_SIZE) {
        void flushUploads();
      } else if (!uploadFlushTimer) {
        uploadFlushTimer = setTimeout(() => {
          uploadFlushTimer = null;
          void flushUploads();
        }, 150);
      }
    });

    const processNextBook = async () => {
      while (!coverGenerationJob.cancelRequested) {
        const queueIndex = nextBookIndex;
        nextBookIndex += 1;
        if (queueIndex >= queuedBooks.length) return;

        const { book, sector, usedPaths } = queuedBooks[queueIndex];
        const bookKey = String(book.id);
        const activeBook = {
          id: book.id,
          title: book.title || String(book.id),
          sector,
          stage: 'Extracting',
          progress: 33,
        };
        activeGenerationBooks.set(bookKey, activeBook);
        refreshCurrentGenerationBook();
        try {
          const coverBuffer = await renderBookCoverBuffer(book);
          if (skipRequestedBookIds.has(bookKey)) {
            coverGenerationJob.skipped += 1;
          } else {
            activeBook.stage = 'Uploading';
            activeBook.progress = 66;
            refreshCurrentGenerationBook();
            const uploadedCover = await enqueueCoverUpload({ book, sector, usedPaths, coverBuffer });
            activeBook.stage = 'Saving';
            activeBook.progress = 100;
            refreshCurrentGenerationBook();
            coverGenerationJob.generated += 1;
            coverCache.set(book.id, { buffer: coverBuffer, contentType: 'image/png', expiresAt: Date.now() + 24 * 60 * 60 * 1000 });
            if (!uploadedCover?.publicUrl) throw new Error('GitHub did not return the generated cover URL');
          }
        } catch (error) {
          if (skipRequestedBookIds.has(bookKey)) {
            coverGenerationJob.skipped += 1;
          } else {
            coverGenerationJob.failed += 1;
            if (coverGenerationJob.failures.length < 100) {
              coverGenerationJob.failures.push({ sector, title: book.title || String(book.id), error: error.message });
            }
          }
          console.warn('[book-cover-generation] Failed', { sector, bookId: book.id, error: error.message });
        }
        coverGenerationJob.processed += 1;
        skipRequestedBookIds.delete(bookKey);
        activeGenerationBooks.delete(bookKey);
        refreshCurrentGenerationBook();
      }
    };

    const workerCount = Math.min(BOOK_COVER_GENERATION_CONCURRENCY, queuedBooks.length);
    await Promise.all(Array.from({ length: workerCount }, () => processNextBook()));
    if (pendingUploads.length) await flushUploads();
    coverGenerationJob.status = coverGenerationJob.cancelRequested ? 'cancelled' : 'completed';
  } catch (error) {
    coverGenerationJob.status = 'failed';
    coverGenerationJob.failures.push({ title: 'Generation job', error: error.message });
  } finally {
    activeGenerationBooks.clear();
    skipRequestedBookIds.clear();
    coverGenerationJob.currentSector = '';
    coverGenerationJob.currentBook = '';
    coverGenerationJob.currentBookId = null;
    coverGenerationJob.currentBookStage = '';
    coverGenerationJob.currentBookProgress = 0;
    coverGenerationJob.finishedAt = new Date().toISOString();
    console.log('[book-cover-generation] Finished', {
      jobId,
      status: coverGenerationJob.status,
      total: coverGenerationJob.total,
      generated: coverGenerationJob.generated,
      skipped: coverGenerationJob.skipped,
      failed: coverGenerationJob.failed,
    });
  }
}

router.get('/api/elib/books/:bookId/signed-url', requireUser, async (req, res) => {
  const { bookId } = req.params;
  const startedAt = Date.now();
  console.log('[signed-url] Request started', { bookId, userId: req.user?.id });

  const cached = signedUrlCaches.books.get(bookId);
  if (cached?.expiresAt > Date.now()) {
    console.log('[signed-url] Book cache hit', { bookId, durationMs: Date.now() - startedAt });
    return res.json({ ok: true, signedUrl: cached.signedUrl, expiresIn: Math.ceil((cached.expiresAt - Date.now()) / 1000) });
  }

  const { data: book, error: bookError } = await global.supabaseAdmin
    .from('books')
    .select('file_url')
    .eq('id', bookId)
    .maybeSingle();

  if (bookError) {
    console.error('[signed-url] Book lookup failed', { bookId, error: bookError.message });
    return res.status(502).json({ ok: false, error: bookError.message });
  }
  if (!book) {
    console.warn('[signed-url] Book not found', { bookId });
    return res.status(404).json({ ok: false, error: 'Book not found' });
  }

  const githubUrl = getGitHubBookUrl(book.file_url);
  if (githubUrl) {
    return res.json({ ok: true, signedUrl: githubUrl, expiresIn: 3600 });
  }

  const storagePath = getStoragePath(book.file_url, 'elib-books');
  if (!storagePath) {
    console.warn('[signed-url] Book has no usable storage path', { bookId });
    return res.status(404).json({ ok: false, error: 'Book file is not available' });
  }

  const { data, error } = await global.supabaseAdmin.storage
    .from('elib-books')
    .createSignedUrl(storagePath, 600);

  if (error || !data?.signedUrl) {
    console.error('[signed-url] Storage URL creation failed', { bookId, error: error?.message });
    return res.status(502).json({ ok: false, error: error?.message || 'Could not create signed URL' });
  }

  signedUrlCaches.books.set(bookId, { signedUrl: data.signedUrl, expiresAt: Date.now() + 570000 });
  console.log('[signed-url] Request completed', { bookId, durationMs: Date.now() - startedAt, expiresIn: 600 });
  return res.json({ ok: true, signedUrl: data.signedUrl, expiresIn: 600 });
});

router.get('/api/elib/pastpapers/:paperId/signed-url', requireUser, async (req, res) => {
  const { paperId } = req.params;
  const startedAt = Date.now();
  console.log('[signed-url] Past paper request started', { paperId, userId: req.user?.id });

  const cached = signedUrlCaches.pastPapers.get(paperId);
  if (cached?.expiresAt > Date.now()) {
    console.log('[signed-url] Past paper cache hit', { paperId, durationMs: Date.now() - startedAt });
    return res.json({ ok: true, signedUrl: cached.signedUrl, expiresIn: Math.ceil((cached.expiresAt - Date.now()) / 1000) });
  }

  const { data: paper, error: paperError } = await global.supabaseAdmin
    .from('past_papers')
    .select('file_path, file_url')
    .eq('id', paperId)
    .maybeSingle();

  if (paperError) {
    console.error('[signed-url] Past paper lookup failed', { paperId, error: paperError.message });
    return res.status(502).json({ ok: false, error: paperError.message });
  }
  if (!paper) return res.status(404).json({ ok: false, error: 'Past paper not found' });

  const githubUrl = getGitHubPastPaperUrl(paper.file_path || paper.file_url);
  if (githubUrl) {
    return res.json({ ok: true, signedUrl: githubUrl, expiresIn: 3600 });
  }

  const storagePath = getStoragePath(paper.file_path || paper.file_url, 'past-papers');
  if (!storagePath) return res.status(404).json({ ok: false, error: 'Past paper file is not available' });

  const { data, error } = await global.supabaseAdmin.storage
    .from('past-papers')
    .createSignedUrl(storagePath, 600);

  if (error || !data?.signedUrl) {
    console.error('[signed-url] Past paper URL creation failed', { paperId, error: error?.message });
    return res.status(502).json({ ok: false, error: error?.message || 'Could not create signed URL' });
  }

  signedUrlCaches.pastPapers.set(paperId, { signedUrl: data.signedUrl, expiresAt: Date.now() + 570000 });
  console.log('[signed-url] Past paper request completed', { paperId, durationMs: Date.now() - startedAt, expiresIn: 600 });
  return res.json({ ok: true, signedUrl: data.signedUrl, expiresIn: 600 });
});

router.post('/api/elib/pastpapers/upload-file', requireUser, receivePastPaperUpload, async (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: 'A PDF file is required' });
  const fileName = safeFileName(req.file.originalname, 'past-paper.pdf');
  if (path.extname(fileName).toLowerCase() !== '.pdf') {
    return res.status(400).json({ ok: false, error: 'Past-paper files must be PDF documents' });
  }

  try {
    const uploaded = await uploadGitHubPastPaperFile({
      fileName: `${randomUUID()}-${fileName}`,
      buffer: req.file.buffer,
    });
    return res.json({ ok: true, ...uploaded });
  } catch (error) {
    return res.status(502).json({ ok: false, error: error.message });
  }
});

router.delete('/api/elib/pastpapers/file', requireUser, requireContentAdmin, async (req, res) => {
  const filePath = req.body?.filePath;
  if (typeof filePath !== 'string' || !filePath.startsWith('github:past-papers/')) {
    return res.status(400).json({ ok: false, error: 'A GitHub past-paper file path is required' });
  }

  try {
    const deleted = await deleteGitHubPastPaperFile(filePath);
    return res.json({ ok: true, deleted });
  } catch (error) {
    return res.status(502).json({ ok: false, error: error.message });
  }
});

router.post('/api/elib/books/upload-file', requireUser, async (req, res) => {
  const buffer = decodeBase64(req.body?.fileBase64);
  if (!buffer) return res.status(400).json({ ok: false, error: 'A valid base64 file is required' });
  if (buffer.length > MAX_BOOK_SIZE) return res.status(413).json({ ok: false, error: 'Book file exceeds the 50MB limit' });

  const fileName = safeFileName(req.body?.fileName, 'book.pdf');
  if (path.extname(fileName).toLowerCase() !== '.pdf') {
    return res.status(400).json({ ok: false, error: 'Book files must be PDF documents' });
  }

  try {
    const storagePath = `books/${req.user.id}/${randomUUID()}-${fileName}`;
    const uploaded = await uploadGitHubBookFile({
      filePath: storagePath,
      buffer,
      contentType: 'application/pdf',
      message: `Add book ${fileName}`,
    });
    return res.json({ ok: true, ...uploaded });
  } catch (error) {
    return res.status(502).json({ ok: false, error: error.message });
  }
});

router.post('/api/elib/books/upload-cover', requireUser, async (req, res) => {
  const buffer = decodeBase64(req.body?.fileBase64);
  if (!buffer) return res.status(400).json({ ok: false, error: 'A valid base64 image is required' });
  if (buffer.length > MAX_COVER_SIZE) return res.status(413).json({ ok: false, error: 'Cover image exceeds the 10MB limit' });

  const sourceFileName = safeFileName(req.body?.fileName, 'cover.jpg');
  const sourceExtension = path.extname(sourceFileName).toLowerCase();
  const extensionTypes = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
  };
  const contentType = extensionTypes[sourceExtension];
  if (!contentType) return res.status(400).json({ ok: false, error: 'Cover files must be JPG, PNG, WebP, or GIF images' });

  const coverTitle = safeCoverBaseName(req.body?.bookTitle);
  const sectorName = safeSectorName(req.body?.sectorName);
  try {
    const storagePath = `covers/${sectorName}/${coverTitle}${sourceExtension}`;
    const uploaded = await uploadGitHubBookCoverFile({
      filePath: storagePath,
      buffer,
      contentType,
      message: `Add cover for ${coverTitle}`,
    });
    return res.json({ ok: true, ...uploaded });
  } catch (error) {
    return res.status(502).json({ ok: false, error: error.message });
  }
});

router.get('/api/elib/admin/book-covers', requireUser, requireContentAdmin, async (req, res) => {
  try {
    const result = await listGitHubBookCoverFiles();
    const files = result.files || [];
    const { data: categories, error: categoryError } = await global.supabaseAdmin
      .from('categories')
      .select('id, name');
    if (categoryError) throw categoryError;
    const categoryNames = new Map((categories || []).map(category => [String(category.id), safeSectorName(category.name)]));
    const bookCounts = {};
    const bookPageSize = 1000;
    for (let offset = 0; ; offset += bookPageSize) {
      const { data: books, error: bookCountError } = await global.supabaseAdmin
        .from('books')
        .select('category_id')
        .order('id')
        .range(offset, offset + bookPageSize - 1);
      if (bookCountError) throw bookCountError;
      (books || []).forEach(book => {
        const sector = categoryNames.get(String(book.category_id)) || 'Uncategorized';
        bookCounts[sector] = (bookCounts[sector] || 0) + 1;
      });
      if (!books || books.length < bookPageSize) break;
    }
    const generatedNamePattern = /^(.+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/i;
    const generatedBookIds = [...new Set(files
      .map(file => path.basename(file.path).match(generatedNamePattern)?.[1])
      .filter(Boolean))];
    const generatedBookTitles = new Map();
    let lookupError = null;
    for (const client of [global.supabaseAdmin, req.supabaseUser].filter(Boolean)) {
      generatedBookTitles.clear();
      lookupError = null;
      for (let offset = 0; offset < generatedBookIds.length; offset += 200) {
        const { data: books, error: booksError } = await client
          .from('books')
          .select('id, title')
          .in('id', generatedBookIds.slice(offset, offset + 200));
        if (booksError) {
          lookupError = booksError;
          break;
        }
        (books || []).forEach(book => generatedBookTitles.set(String(book.id), book.title));
      }
      if (!lookupError) break;
    }
    if (lookupError) console.warn('[book-covers] Could not resolve generated cover filenames:', lookupError.message);
    const displayFiles = files.map(file => {
      const fileName = path.basename(file.path);
      const generatedBookId = fileName.match(generatedNamePattern)?.[1];
      return {
        ...file,
        displayName: (generatedBookId && generatedBookTitles.get(generatedBookId))
          || fileName.replace(/\.[^.]+$/, ''),
      };
    });
    const sectorCounts = files.reduce((counts, file) => {
      const pathParts = file.path.split('/');
      const sector = pathParts.length > 2 ? pathParts[1] : 'Uncategorized';
      counts[sector] = (counts[sector] || 0) + 1;
      return counts;
    }, {});
    const requestedSector = typeof req.query.sectorName === 'string' ? req.query.sectorName.trim() : '';
    const sectorName = requestedSector && requestedSector !== 'All sectors'
      ? safeSectorName(requestedSector, '')
      : '';
    if (requestedSector && requestedSector !== 'All sectors' && !sectorName) {
      return res.status(400).json({ ok: false, error: 'A valid sector name is required' });
    }
    const filteredFiles = sectorName
      ? displayFiles.filter(file => file.path.startsWith(`covers/${sectorName}/`))
      : displayFiles;
    return res.json({
      ok: true,
      ...result,
      files: filteredFiles,
      sectorCounts,
      bookCounts,
      totalFiles: files.length,
    });
  } catch (error) {
    return res.status(502).json({ ok: false, error: error.message || 'Could not list book covers' });
  }
});

router.patch('/api/elib/admin/book-covers', requireUser, requireContentAdmin, async (req, res) => {
  const sourcePath = req.body?.sourcePath;
  const coverTitle = safeCoverBaseName(req.body?.coverTitle);
  const sectorName = safeSectorName(req.body?.sectorName);
  const hasReplacement = req.body?.fileBase64 !== undefined || req.body?.fileName !== undefined;
  const contentTypes = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
  };
  const extensionsByType = Object.fromEntries(Object.entries(contentTypes).map(([extension, type]) => [type, extension === '.jpeg' ? '.jpg' : extension]));

  if (typeof sourcePath !== 'string' || !sourcePath.startsWith('covers/') || sourcePath.split('/').some(part => !part || part === '.' || part === '..')) {
    return res.status(400).json({ ok: false, error: 'Choose a cover from the repository to edit' });
  }

  try {
    const listing = await listGitHubBookCoverFiles();
    const existingFile = listing.files.find(file => file.path === sourcePath);
    if (!existingFile) return res.status(404).json({ ok: false, error: 'That cover could not be found in the repository' });

    let buffer;
    let contentType;
    let extension;
    if (hasReplacement) {
      buffer = decodeBase64(req.body?.fileBase64);
      const replacementName = safeFileName(req.body?.fileName, 'cover.jpg');
      extension = path.extname(replacementName).toLowerCase();
      contentType = contentTypes[extension];
      if (!buffer || !contentType) {
        return res.status(400).json({ ok: false, error: 'Replacement covers must be JPG, PNG, WebP, or GIF images' });
      }
      if (buffer.length > MAX_COVER_SIZE) {
        return res.status(413).json({ ok: false, error: 'Cover image exceeds the 10MB limit' });
      }
    } else {
      const sourceResponse = await fetch(existingFile.url);
      if (!sourceResponse.ok) throw new Error(`Cover download failed (${sourceResponse.status})`);
      buffer = Buffer.from(await sourceResponse.arrayBuffer());
      contentType = (sourceResponse.headers.get('content-type') || '').split(';')[0].toLowerCase();
      extension = extensionsByType[contentType] || path.extname(sourcePath).toLowerCase();
      if (!contentTypes[extension]) throw new Error('The existing cover is not a supported image format');
    }

    let targetPath = `covers/${sectorName}/${coverTitle}${extension}`;
    if (targetPath === sourcePath && !hasReplacement) {
      return res.json({ ok: true, path: sourcePath, publicUrl: existingFile.url, booksUpdated: 0, unchanged: true });
    }

    const usedPaths = new Set(listing.files.map(file => file.path));
    let collisionIndex = 2;
    while (targetPath !== sourcePath && usedPaths.has(targetPath)) {
      targetPath = `covers/${sectorName}/${coverTitle}-${collisionIndex}${extension}`;
      collisionIndex += 1;
    }

    const uploaded = await uploadGitHubBookCoverFile({
      filePath: targetPath,
      buffer,
      contentType,
      message: hasReplacement ? `Replace cover ${sourcePath}` : `Organize cover ${sourcePath}`,
      replaceExisting: targetPath === sourcePath,
    });

    const { data: linkedBooks, error: lookupError } = await req.supabaseUser
      .from('books')
      .select('id')
      .eq('cover_image_url', existingFile.url);
    if (lookupError) {
      if (targetPath !== sourcePath) await deleteGitHubBookCoverFile(targetPath).catch(() => {});
      throw lookupError;
    }

    const linkedBookIds = (linkedBooks || []).map(book => book.id);
    if (targetPath !== sourcePath && linkedBookIds.length) {
      const { error: updateError } = await req.supabaseUser
        .from('books')
        .update({ cover_image_url: uploaded.publicUrl })
        .in('id', linkedBookIds);
      if (updateError) {
        await deleteGitHubBookCoverFile(targetPath).catch(() => {});
        throw updateError;
      }
    }

    let oldFileRetained = false;
    if (targetPath !== sourcePath) {
      try {
        await deleteGitHubBookCoverFile(sourcePath);
      } catch (_) {
        oldFileRetained = true;
      }
    }

    return res.json({
      ok: true,
      path: uploaded.path,
      publicUrl: uploaded.publicUrl,
      booksUpdated: linkedBookIds.length,
      oldFileRetained,
    });
  } catch (error) {
    return res.status(502).json({ ok: false, error: error.message || 'Could not update book cover' });
  }
});

router.post('/api/elib/admin/book-covers/migrate', requireUser, requireContentAdmin, async (req, res) => {
  try {
    const { data: categoryRows, error: categoryError } = await req.supabaseUser
      .from('categories')
      .select('id, name');
    if (categoryError) throw categoryError;
    const categoryNames = new Map((categoryRows || []).map(category => [String(category.id), category.name]));

    const books = [];
    const pageSize = 500;
    for (let offset = 0; ; offset += pageSize) {
      const { data, error } = await req.supabaseUser
        .from('books')
        .select('id, title, category_id, cover_image_url')
        .order('id')
        .range(offset, offset + pageSize - 1);
      if (error) throw error;
      books.push(...(data || []));
      if (!data || data.length < pageSize) break;
    }

    const sourceReferences = new Map();
    books.forEach(book => {
      if (book.cover_image_url) {
        sourceReferences.set(book.cover_image_url, (sourceReferences.get(book.cover_image_url) || 0) + 1);
      }
    });
    const booksBySafeId = new Map(books.map(book => [
      String(book.id).replace(/[^a-zA-Z0-9_-]/g, '-'),
      book,
    ]));

    let migrated = 0;
    let skipped = 0;
    let removed = 0;
    const failures = [];
    const processedSourcePaths = new Set();
    const existingCoverListing = await listGitHubBookCoverFiles();
    const usedCoverNames = new Set((existingCoverListing.files || []).map((file) => file.path));

    // Normalize covers already in this repository into their book sectors.
    for (const book of books) {
      if (!isGitHubBookCoverUrl(book.cover_image_url)) continue;
      let sourcePath = null;
      try {
        const url = new URL(book.cover_image_url);
        const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
        sourcePath = segments.slice(3).join('/');
      } catch (_) {}
      if (!sourcePath || !sourcePath.startsWith('covers/')) continue;

      const fileName = sourcePath.split('/').pop() || '';
      const sectorName = safeSectorName(categoryNames.get(String(book.category_id)));
      const coverBaseName = safeCoverBaseName(book.title);
      const sourceExtension = path.extname(fileName).toLowerCase();
      const expectedPath = `covers/${sectorName}/${coverBaseName}${sourceExtension}`;
      if (sourcePath === expectedPath) {
        skipped += 1;
        processedSourcePaths.add(sourcePath);
        continue;
      }

      try {
        const sourceResponse = await fetch(book.cover_image_url);
        if (!sourceResponse.ok) throw new Error(`Cover download failed (${sourceResponse.status})`);
        const contentType = (sourceResponse.headers.get('content-type') || '').split(';')[0].toLowerCase();
        const extensionByType = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
        const extension = extensionByType[contentType] || path.extname(fileName).toLowerCase() || '.png';
        const buffer = Buffer.from(await sourceResponse.arrayBuffer());

        let coverFileName = `${coverBaseName}${extension}`;
        let collisionIndex = 2;
        let targetPath = `covers/${sectorName}/${coverFileName}`;
        while (usedCoverNames.has(targetPath) && targetPath !== sourcePath) {
          coverFileName = `${coverBaseName}-${collisionIndex}${extension}`;
          targetPath = `covers/${sectorName}/${coverFileName}`;
          collisionIndex += 1;
        }

        const uploaded = targetPath === sourcePath
          ? { publicUrl: book.cover_image_url }
          : await uploadGitHubBookCoverFile({
              filePath: targetPath,
              buffer,
              contentType,
              message: `Rename cover to ${coverBaseName}`,
            });

        if (targetPath !== sourcePath) {
          const { error: updateError } = await req.supabaseUser
            .from('books')
            .update({ cover_image_url: uploaded.publicUrl })
            .eq('id', book.id);
          if (updateError) throw updateError;
          usedCoverNames.delete(sourcePath);
          usedCoverNames.add(targetPath);
          migrated += 1;
          const remainingReferences = (sourceReferences.get(book.cover_image_url) || 1) - 1;
          sourceReferences.set(book.cover_image_url, remainingReferences);
          if (remainingReferences === 0) {
            await deleteGitHubBookCoverFile(sourcePath).catch(() => {});
          }
          processedSourcePaths.add(sourcePath);
          book.cover_image_url = uploaded.publicUrl;
        }
      } catch (error) {
        failures.push({ title: book.title || 'Untitled book', error: error.message });
      }
    }

    // Move covers that are still referenced from the source SomaluxBooks repository.
    for (const book of books) {
      const sourcePath = getGitHubFilePath(book.cover_image_url);
      if (!sourcePath?.startsWith('covers/') || isGitHubBookCoverUrl(book.cover_image_url)) continue;

      try {
        const sourceUrl = getGitHubBookUrl(book.cover_image_url);
        if (!sourceUrl) throw new Error('Cover URL is not in the existing books repository');
        const sourceResponse = await fetch(sourceUrl);
        if (!sourceResponse.ok) throw new Error(`Cover download failed (${sourceResponse.status})`);
        const contentType = (sourceResponse.headers.get('content-type') || '').split(';')[0].toLowerCase();
        const extensionByType = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
        const extension = extensionByType[contentType];
        if (!extension) throw new Error('Cover is not a supported image format');
        const buffer = Buffer.from(await sourceResponse.arrayBuffer());

        const sectorName = safeSectorName(categoryNames.get(String(book.category_id)));
        const coverBaseName = safeCoverBaseName(book.title);
        let coverFileName = `${coverBaseName}${extension}`;
        let collisionIndex = 2;
        while (usedCoverNames.has(`covers/${sectorName}/${coverFileName}`)) {
          coverFileName = `${coverBaseName}-${collisionIndex}${extension}`;
          collisionIndex += 1;
        }
        const targetPath = `covers/${sectorName}/${coverFileName}`;
        usedCoverNames.add(targetPath);

        const uploaded = await uploadGitHubBookCoverFile({
          filePath: targetPath,
          buffer,
          contentType,
          message: `Move cover for ${coverBaseName}`,
        });
        const { error: updateError } = await req.supabaseUser
          .from('books')
          .update({ cover_image_url: uploaded.publicUrl })
          .eq('id', book.id);
        if (updateError) throw updateError;

        if (sourceReferences.get(book.cover_image_url) === 1) {
          await deleteGitHubBookFile(book.cover_image_url).catch(() => {});
        }
        book.cover_image_url = uploaded.publicUrl;
        migrated += 1;
      } catch (error) {
        failures.push({ title: book.title || 'Untitled book', error: error.message });
      }
    }

    const generatedNamePattern = /^(.+)-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.png$/i;
    for (const file of existingCoverListing.files || []) {
      if (!file.path.startsWith('covers/generated/') || processedSourcePaths.has(file.path)) continue;

      const fileName = path.basename(file.path);
      const generatedMatch = fileName.match(generatedNamePattern);
      const book = generatedMatch ? booksBySafeId.get(generatedMatch[1]) : null;
      const linkedReferences = sourceReferences.get(file.url) || 0;

      if (book && (!book.cover_image_url || book.cover_image_url === file.url)) {
        try {
          const sourceResponse = await fetch(file.url);
          if (!sourceResponse.ok) throw new Error(`Cover download failed (${sourceResponse.status})`);
          const contentType = (sourceResponse.headers.get('content-type') || '').split(';')[0].toLowerCase();
          const buffer = Buffer.from(await sourceResponse.arrayBuffer());
          const sectorName = safeSectorName(categoryNames.get(String(book.category_id)));
          const coverBaseName = safeCoverBaseName(book.title);
          let coverFileName = `${coverBaseName}.png`;
          let collisionIndex = 2;
          let targetPath = `covers/${sectorName}/${coverFileName}`;
          while (usedCoverNames.has(targetPath) && targetPath !== file.path) {
            coverFileName = `${coverBaseName}-${collisionIndex}.png`;
            targetPath = `covers/${sectorName}/${coverFileName}`;
            collisionIndex += 1;
          }

          const uploaded = await uploadGitHubBookCoverFile({
            filePath: targetPath,
            buffer,
            contentType: contentType || 'image/png',
            message: `Organize generated cover for ${coverBaseName}`,
          });
          const { error: updateError } = await req.supabaseUser
            .from('books')
            .update({ cover_image_url: uploaded.publicUrl })
            .eq('id', book.id);
          if (updateError) {
            await deleteGitHubBookCoverFile(targetPath).catch(() => {});
            throw updateError;
          }

          book.cover_image_url = uploaded.publicUrl;
          usedCoverNames.add(targetPath);
          await deleteGitHubBookCoverFile(file.path).catch(() => {});
          migrated += 1;
        } catch (error) {
          failures.push({ title: book.title || file.path, error: error.message });
        }
        continue;
      }

      if (linkedReferences === 0) {
        const deleted = await deleteGitHubBookCoverFile(file.path).catch(() => false);
        if (deleted) removed += 1;
      } else {
        failures.push({ title: file.path, error: 'Generated cover is referenced by a book that could not be matched by ID' });
      }
    }

    return res.json({ ok: true, migrated, skipped, removed, failures });
  } catch (error) {
    return res.status(502).json({ ok: false, error: error.message || 'Could not migrate existing book covers' });
  }
});

router.post('/api/elib/admin/book-covers/generate', requireUser, requireContentAdmin, async (req, res) => {
  if (['preparing', 'running'].includes(coverGenerationJob.status)) {
    return res.status(409).json({ ok: false, error: 'A cover generation job is already running', job: getCoverGenerationJobSnapshot() });
  }
  const selectedSector = typeof req.body?.sectorName === 'string' ? req.body.sectorName.trim() : '';
  if (!selectedSector) return res.status(400).json({ ok: false, error: 'Choose a sector before generating covers' });

  const jobId = randomUUID();
  Object.assign(coverGenerationJob, {
    jobId,
    status: 'preparing',
    total: 0,
    processed: 0,
    generated: 0,
    failed: 0,
    skipped: 0,
    currentSector: safeSectorName(selectedSector),
    currentBook: '',
    currentBookId: null,
    currentBookStage: '',
    currentBookProgress: 0,
    candidateScan: null,
    failures: [],
    startedAt: new Date().toISOString(),
    finishedAt: null,
    cancelRequested: false,
  });

  try {
    const scan = await loadMissingBookCoverSectors(selectedSector);
    const sectors = scan.sectors;
    coverGenerationJob.candidateScan = scan.diagnostics;
    coverGenerationJob.total = sectors.reduce((total, sector) => total + sector.books.length, 0);
    if (!coverGenerationJob.total) {
      coverGenerationJob.status = 'completed';
      coverGenerationJob.finishedAt = new Date().toISOString();
      return res.status(202).json({ ok: true, job: getCoverGenerationJobSnapshot() });
    }
    coverGenerationJob.status = 'running';
    setImmediate(() => { void processBookCoverGeneration(jobId, sectors); });
    return res.status(202).json({ ok: true, job: getCoverGenerationJobSnapshot() });
  } catch (error) {
    coverGenerationJob.status = 'failed';
    coverGenerationJob.finishedAt = new Date().toISOString();
    coverGenerationJob.failures.push({ title: 'Generation job', error: error.message });
    return res.status(502).json({ ok: false, error: error.message || 'Could not start cover generation', job: getCoverGenerationJobSnapshot() });
  }
});

router.get('/api/elib/admin/book-covers/generate', requireUser, requireContentAdmin, (req, res) => {
  return res.json({ ok: true, job: getCoverGenerationJobSnapshot() });
});

router.post('/api/elib/admin/book-covers/generate/cancel', requireUser, requireContentAdmin, (req, res) => {
  if (!['preparing', 'running'].includes(coverGenerationJob.status)) {
    return res.status(409).json({ ok: false, error: 'There is no active cover generation job', job: getCoverGenerationJobSnapshot() });
  }
  coverGenerationJob.cancelRequested = true;
  return res.json({ ok: true, job: getCoverGenerationJobSnapshot() });
});

router.post('/api/elib/admin/book-covers/generate/skip-current', requireUser, requireContentAdmin, async (req, res) => {
  const bookId = coverGenerationJob.currentBookId;
  const activeBook = bookId == null ? null : activeGenerationBooks.get(String(bookId));
  if (!['preparing', 'running'].includes(coverGenerationJob.status) || !activeBook) {
    return res.status(409).json({ ok: false, error: 'There is no current book to skip', job: getCoverGenerationJobSnapshot() });
  }
  if (activeBook.stage !== 'Extracting') {
    return res.status(409).json({ ok: false, error: 'This cover has already moved past the point where it can be skipped', job: getCoverGenerationJobSnapshot() });
  }

  const key = String(bookId);
  skipRequestedBookIds.add(key);
  const { data, error } = await global.supabaseAdmin
    .from('books')
    .update({ cover_generation_skipped: true })
    .eq('id', bookId)
    .select('id')
    .maybeSingle();
  if (error || !data) {
    skipRequestedBookIds.delete(key);
    return res.status(502).json({ ok: false, error: error?.message || 'Could not save this skip choice' });
  }

  if (activeGenerationBooks.has(key)) {
    activeBook.stage = 'Skipping';
    refreshCurrentGenerationBook();
  }
  return res.json({ ok: true, job: getCoverGenerationJobSnapshot() });
});

router.delete('/api/elib/books/file', requireUser, requireContentAdmin, async (req, res) => {
  const filePath = req.body?.filePath;
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return res.status(400).json({ ok: false, error: 'A GitHub book file path is required' });
  }

  try {
    const deleted = isGitHubBookCoverUrl(filePath)
      ? await deleteGitHubBookCoverFile(filePath)
      : await deleteGitHubBookFile(filePath);
    return res.json({ ok: true, deleted });
  } catch (error) {
    return res.status(502).json({ ok: false, error: error.message });
  }
});

router.get('/api/elib/books/:bookId/cover', async (req, res) => {
  const { bookId } = req.params;
  let fallbackTitle = 'SomaLux Book';
  let fallbackAuthor = '';
  try {
    const cached = coverCache.get(bookId);
    if (cached?.expiresAt > Date.now()) {
      res.set('Content-Type', cached.contentType || 'image/png');
      res.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
      return res.send(cached.buffer);
    }

    const { data: book, error } = await global.supabaseAdmin
      .from('books')
      .select('title,author,file_url,cover_image_url,category_id')
      .eq('id', bookId)
      .maybeSingle();
    if (error) {
      return sendCoverBuffer(res, createTitledBookCover(fallbackTitle, fallbackAuthor));
    }
    fallbackTitle = book?.title || fallbackTitle;
    fallbackAuthor = book?.author || '';

    if (book?.cover_image_url) {
      const coverUrl = getGitHubBookUrl(book.cover_image_url) || book.cover_image_url;
      if (/^https?:\/\//i.test(coverUrl)) {
        const coverResponse = await fetch(coverUrl);
        if (coverResponse.ok) {
          const coverBuffer = Buffer.from(await coverResponse.arrayBuffer());
          if (coverBuffer.length) {
            const contentType = coverResponse.headers.get('content-type');
            const responseContentType = contentType && /^image\//i.test(contentType) ? contentType : 'image/jpeg';
            coverCache.set(bookId, { buffer: coverBuffer, contentType: responseContentType, expiresAt: Date.now() + 24 * 60 * 60 * 1000 });
            res.set('Content-Type', responseContentType);
            res.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
            return res.send(coverBuffer);
          }
        }
      }
    }

    if (!book?.file_url) {
      const fallbackBuffer = createTitledBookCover(fallbackTitle, fallbackAuthor);
      coverCache.set(bookId, { buffer: fallbackBuffer, expiresAt: Date.now() + 24 * 60 * 60 * 1000 });
      return sendCoverBuffer(res, fallbackBuffer);
    }

    const coverBuffer = await renderBookCoverBuffer(book);
    try {
      const { data: category, error: categoryError } = await global.supabaseAdmin
        .from('categories')
        .select('name')
        .eq('id', book.category_id)
        .maybeSingle();
      if (categoryError) throw categoryError;
      await storeGeneratedBookCover(book, safeSectorName(category?.name), coverBuffer);
    } catch (persistError) {
      console.warn('[book-cover] Could not persist generated cover', { bookId, error: persistError.message });
    }

    coverCache.set(bookId, { buffer: coverBuffer, contentType: 'image/png', expiresAt: Date.now() + 24 * 60 * 60 * 1000 });
    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
    return res.send(coverBuffer);
  } catch (error) {
    console.warn('[book-cover] Failed', { bookId, error: error.message });
    if (error.statusCode === 413) {
      return res.status(413).json({ ok: false, error: error.message });
    }
    try {
      const fallbackBuffer = createTitledBookCover(fallbackTitle, fallbackAuthor);
      return sendCoverBuffer(res, fallbackBuffer);
    } catch (fallbackError) {
      return res.status(502).json({ ok: false, error: 'Could not generate the book cover' });
    }
  }
});

function createTitledBookCover(_title, _author) {
  const canvas = createCanvas(600, 840);
  const context = canvas.getContext('2d');


  context.fillStyle = '#151d26';
  context.fillRect(0, 0, 600, 840);

  context.fillStyle = '#202a35';
  context.beginPath();
  context.roundRect(82, 255, 436, 24, 12);
  context.fill();


  return canvas.toBuffer('image/png');
}

function sendCoverBuffer(res, buffer) {
  res.set('Content-Type', 'image/png');
  res.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
  return res.send(buffer);
}

router.post('/api/elib/admin/book-covers/delete', requireUser, requireContentAdmin, async (req, res) => {
  const filePath = req.body?.filePath;
  if (typeof filePath !== 'string' || !filePath.startsWith('covers/') || filePath.split('/').some(part => !part || part === '.' || part === '..')) {
    return res.status(400).json({ ok: false, error: 'Choose a valid cover file to delete' });
  }

  try {
    const listing = await listGitHubBookCoverFiles();
    const existingFile = (listing.files || []).find(file => file.path === filePath);
    if (!existingFile) return res.status(404).json({ ok: false, error: 'Cover file not found' });

    const { data: linkedBooks, error: lookupError } = await global.supabaseAdmin
      .from('books')
      .select('id')
      .eq('cover_image_url', existingFile.url);
    if (lookupError) throw lookupError;

    const linkedBookIds = (linkedBooks || []).map(book => book.id);
    const deleted = await deleteGitHubBookCoverFile(filePath);
    if (!deleted) {
      return res.status(502).json({ ok: false, error: 'GitHub did not confirm that the cover file was deleted' });
    }

    if (linkedBookIds.length) {
      const { error: updateError } = await global.supabaseAdmin
        .from('books')
        .update({ cover_image_url: null })
        .in('id', linkedBookIds);
      if (updateError) throw updateError;
    }

    linkedBookIds.forEach(bookId => coverCache.delete(String(bookId)));
    return res.json({ ok: true, deleted, booksCleared: linkedBookIds.length });
  } catch (error) {
    return res.status(502).json({ ok: false, error: error.message || 'Could not delete book cover' });
  }
});

export default router;
