#!/usr/bin/env node

import express from 'express';
import http from 'node:http';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { register as registerAgentApi } from './agent-api.mjs';

const app = express();
const PORT = Number(process.env.IMAGE_SERVICE_PORT || 7680);
const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || '/data/uploads');
const MAX_UPLOAD_MB = 50;
const VERSION = process.env.ADDON_VERSION || 'dev';
const ALLOW_DIRECT_ACCESS = process.env.ALLOW_DIRECT_ACCESS === '1';
const INGRESS_ADDRESSES = new Set(['172.30.32.2', '127.0.0.1', '::1']);

fs.mkdirSync(UPLOAD_DIR, { recursive: true, mode: 0o755 });
app.disable('x-powered-by');

const storage = multer.diskStorage({
    destination: (_req, _file, callback) => callback(null, UPLOAD_DIR),
    filename: (_req, file, callback) => {
        const supplied = String(file.originalname || 'upload').split(/[\\/]/).pop();
        const rawExtension = path.extname(supplied);
        const extension = rawExtension.toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 12);
        const stem = supplied.slice(0, supplied.length - rawExtension.length)
            .replace(/[^A-Za-z0-9._-]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 60) || 'upload';
        callback(null, Date.now() + '-' + randomUUID() + '-' + stem + extension);
    }
});
const upload = multer({ storage, limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 } });

app.get('/health', (_req, res) => res.json({ status: 'ok', version: VERSION }));
app.get('/config', (_req, res) => res.json({
    version: VERSION,
    openrouterEnabled: Boolean(process.env.OPENROUTER_API_KEY)
}));

app.use('/api/agent', express.json({ limit: '2mb' }));
registerAgentApi(app);

app.post('/upload', upload.single('file'), (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, error: 'No file provided' });
    res.json({
        success: true,
        path: path.join(UPLOAD_DIR, req.file.filename),
        filename: req.file.filename,
        size: req.file.size
    });
});

app.use(express.static(path.join(import.meta.dirname, 'public'), {
    setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache')
}));

app.use((error, _req, res, next) => {
    if (!error) return next();
    if (error instanceof multer.MulterError) {
        const message = error.code === 'LIMIT_FILE_SIZE'
            ? 'File too large (the limit is ' + MAX_UPLOAD_MB + ' MB)'
            : 'Upload error: ' + error.message;
        return res.status(400).json({ success: false, error: message });
    }
    console.error('Request failed:', error.message);
    return res.status(500).json({ success: false, error: 'Request failed' });
});

const server = http.createServer(app);
if (!ALLOW_DIRECT_ACCESS) {
    server.on('connection', (socket) => {
        const address = (socket.remoteAddress || '').replace(/^::ffff:/, '');
        if (!INGRESS_ADDRESSES.has(address)) {
            console.warn('Refused connection from ' + address + ' (ingress only)');
            socket.destroy();
        }
    });
}
server.listen(PORT, '0.0.0.0', () => {
    console.log('Home Assistant AI Agent listening on port ' + PORT);
});