import express from 'express';
import multer from 'multer';
import path from 'path';
import { randomUUID } from 'crypto';
import { deleteGitHubBookFile, getGitHubBookUrl, uploadGitHubBookFile } from '../services/githubBookStorage.js';
import { deleteGitHubPastPaperFile, getGitHubPastPaperUrl, uploadGitHubPastPaperFile } from '../services/githubPastPaperStorage.js';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createCanvas } from '@napi-rs/canvas';

const router = express.Router();
const MAX_BOOK_SIZE = 50 * 1024 * 1024;
const MAX_PAST_PAPER_SIZE = 50 * 1024 * 1024;
const MAX_COVER_SIZE = 10 * 1024 * 1024;
const signedUrlCaches = {
  books: new Map(),
  pastPapers: new Map(),
};
const coverCache = new Map();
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

  if (!global.supabaseAdmin) {
    return res.status(503).json({ ok: false, error: 'Supabase service is not configured' });
  }

  const { data, error } = await global.supabaseAdmin.auth.getUser(token);
  if (error || !data?.user) {
    return res.status(401).json({ ok: false, error: 'Invalid or expired session' });
  }

  req.user = data.user;
  next();
}

async function requireContentAdmin(req, res, next) {
  const { data: profile, error } = await global.supabaseAdmin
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

  const fileName = safeFileName(req.body?.fileName, 'cover.jpg');
  const extensionTypes = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
  };
  const contentType = extensionTypes[path.extname(fileName).toLowerCase()];
  if (!contentType) return res.status(400).json({ ok: false, error: 'Cover files must be JPG, PNG, WebP, or GIF images' });

  try {
    const storagePath = `covers/${req.user.id}/${randomUUID()}-${fileName}`;
    const uploaded = await uploadGitHubBookFile({
      filePath: storagePath,
      buffer,
      contentType,
      message: `Add book cover ${fileName}`,
    });
    return res.json({ ok: true, ...uploaded });
  } catch (error) {
    return res.status(502).json({ ok: false, error: error.message });
  }
});

router.delete('/api/elib/books/file', requireUser, requireContentAdmin, async (req, res) => {
  const filePath = req.body?.filePath;
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return res.status(400).json({ ok: false, error: 'A GitHub book file path is required' });
  }

  try {
    const deleted = await deleteGitHubBookFile(filePath);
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
      .select('title,author,file_url,cover_image_url')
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

    const pdfUrl = getGitHubBookUrl(book.file_url) || book.file_url;
    if (!/^https?:\/\//i.test(pdfUrl)) {
      const fallbackBuffer = createTitledBookCover(fallbackTitle, fallbackAuthor);
      return sendCoverBuffer(res, fallbackBuffer);
    }

    const pdfResponse = await fetch(pdfUrl);
    if (!pdfResponse.ok) {
      const fallbackBuffer = createTitledBookCover(fallbackTitle, fallbackAuthor);
      return sendCoverBuffer(res, fallbackBuffer);
    }
    const pdfBuffer = Buffer.from(await pdfResponse.arrayBuffer());
    if (!pdfBuffer.length || pdfBuffer.length > 50 * 1024 * 1024) {
      return res.status(413).json({ ok: false, error: 'Book PDF is too large to generate a cover' });
    }

    const document = await getDocument({ data: new Uint8Array(pdfBuffer), useSystemFonts: true }).promise;
    try {
      const page = await document.getPage(1);
      const viewport = page.getViewport({ scale: 1 });
      const scale = Math.min(1.5, 900 / viewport.width);
      const scaled = page.getViewport({ scale });
      const canvas = createCanvas(Math.ceil(scaled.width), Math.ceil(scaled.height));
      await page.render({ canvasContext: canvas.getContext('2d'), viewport: scaled }).promise;
      const coverBuffer = canvas.toBuffer('image/png');
      coverCache.set(bookId, { buffer: coverBuffer, expiresAt: Date.now() + 24 * 60 * 60 * 1000 });
      res.set('Content-Type', 'image/png');
      res.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
      return res.send(coverBuffer);
    } finally {
      await document.destroy();
    }
  } catch (error) {
    console.warn('[book-cover] Failed', { bookId, error: error.message });
    try {
      const fallbackBuffer = createTitledBookCover(fallbackTitle, fallbackAuthor);
      return sendCoverBuffer(res, fallbackBuffer);
    } catch (fallbackError) {
      return res.status(502).json({ ok: false, error: 'Could not generate the book cover' });
    }
  }
});

function createTitledBookCover(title, author) {
  const canvas = createCanvas(600, 840);
  const context = canvas.getContext('2d');
  const gradient = context.createLinearGradient(0, 0, 600, 840);
  gradient.addColorStop(0, '#12372a');
  gradient.addColorStop(0.55, '#1d5a45');
  gradient.addColorStop(1, '#091710');
  context.fillStyle = gradient;
  context.fillRect(0, 0, 600, 840);

  context.strokeStyle = 'rgba(255,255,255,0.22)';
  context.lineWidth = 3;
  context.strokeRect(28, 28, 544, 784);
  context.fillStyle = '#e9fff7';

  const wrapText = (text, maxWidth, lineHeight, y) => {
    const words = String(text || 'Book').split(/\s+/);
    const lines = [];
    let line = '';
    for (const word of words) {
      const test = line ? `${line} ${word}` : word;
      if (context.measureText(test).width <= maxWidth) line = test;
      else {
        if (line) lines.push(line);
        line = word;
      }
    }
    if (line) lines.push(line);
    for (let i = 0; i < 5 && i < lines.length; i += 1) {
      context.fillText(lines[i], 300, y + i * lineHeight, maxWidth);
    }
  };

  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.font = 'bold 46px sans-serif';
  wrapText(title, 500, 58, 330);
  context.font = '24px sans-serif';
  context.fillStyle = '#b9dacf';
  wrapText(author ? `by ${author}` : 'SomaLux Library', 470, 34, 650);
  return canvas.toBuffer('image/png');
}

function sendCoverBuffer(res, buffer) {
  res.set('Content-Type', 'image/png');
  res.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
  return res.send(buffer);
}

export default router;
