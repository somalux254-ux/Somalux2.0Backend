import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { createClient } from '@supabase/supabase-js';
import { WebSocketServer } from 'ws';

import featureFlagsRouter from './routes/featureFlags.js';
import emailNotificationsRouter from './routes/emailNotifications.js';
import pastPapersDownloaderRoutes from './routes/pastPapersDownloaderRoutes.js';
import pastPaperExtractRoute from './routes/pastPaperExtractRoute.js';
import firstPageExtractRoute from './routes/firstPageExtractRoute.js';
import shareRoutes from './routes/shareRoutes.js';
import bookUploadRoutes from './routes/bookUploadRoutes.js';
import githubFolderImportRouter from './routes/githubFolderImport.js';
import submissionRoutes from './routes/submissionRoutes.js';
import userRoleRoutes from './routes/userRoleRoutes.js';
import androidApkRoutes from './routes/androidApkRoutes.js';
import officialUniversityRouter from './routes/officialUniversity.js';
import universityRouter from './routes/University.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, '.env') });
dotenv.config({ path: path.resolve(__dirname, '..', '.env'), override: false });

const app = express();
const server = http.createServer(app);
const PORT = Number(process.env.PORT || 5000);

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '70mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseAnonKey = process.env.SUPABASE_ANON_KEY;
const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

function isUsableServiceRoleKey(value) {
  if (!value) return false;
  if (value.startsWith('sb_secret_')) return true;
  if (!value.includes('.')) return false;
  try {
    const payloadPart = value.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(Buffer.from(payloadPart, 'base64').toString());
    return payload.role === 'service_role';
  } catch {
    return false;
  }
}

if (supabaseUrl && isUsableServiceRoleKey(supabaseServiceRoleKey)) {
  global.supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey, {
    auth: { persistSession: false }
  });
  console.log('✅ Supabase admin client initialized');
} else if (supabaseUrl && supabaseAnonKey) {
  global.supabaseAdmin = createClient(supabaseUrl, supabaseAnonKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  console.warn('⚠️ Invalid or missing SUPABASE_SERVICE_ROLE_KEY; using anon-key fallback for database routes');
} else {
  console.warn('⚠️ Supabase admin credentials missing; DB-backed routes will degrade gracefully');
}

if (supabaseUrl && supabaseAnonKey) {
  global.supabase = createClient(supabaseUrl, supabaseAnonKey, {
    auth: { persistSession: true }
  });
  global.supabaseAuth = createClient(supabaseUrl, supabaseAnonKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
}

app.use(featureFlagsRouter);
app.use('/api/admin', emailNotificationsRouter);
app.use('/api/elib/pastpapers', pastPapersDownloaderRoutes);
app.use('/api/past-papers', pastPaperExtractRoute);
app.use('/api/past-papers', firstPageExtractRoute);
app.use('/api', shareRoutes);
app.use(bookUploadRoutes);
app.use(githubFolderImportRouter);
app.use(submissionRoutes);
app.use(userRoleRoutes);
app.use(androidApkRoutes);
app.use(officialUniversityRouter);
app.use('/api/university', universityRouter);

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    status: 'healthy',
    service: 'backend',
    timestamp: new Date().toISOString(),
    node: process.version,
    supabaseConfigured: Boolean(supabaseUrl && supabaseServiceRoleKey),
  });
});

app.get('/', (req, res) => {
  res.json({
    ok: true,
    service: 'SomaLux backend',
    message: 'Backend is running',
    timestamp: new Date().toISOString(),
  });
});

app.use((req, res) => {
  res.status(404).json({ ok: false, error: 'Route not found', path: req.originalUrl });
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  console.log('WebSocket connected');

  ws.on('error', (err) => {
    console.warn('WebSocket client error:', err.message);
  });

  ws.on('message', (message) => {
    try {
      const payload = JSON.parse(message.toString());
      if (payload?.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', timestamp: new Date().toISOString() }));
      }
    } catch (err) {
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid websocket message' }));
    }
  });

  ws.on('close', () => console.log('WebSocket disconnected'));
});

wss.on('error', (err) => {
  console.warn('WebSocket server error:', err.message);
});

server.listen(PORT, () => {
  console.log(`backend listening on http://localhost:${PORT}`);
});

export default app;
