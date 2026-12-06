import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';

const API_KEY = process.env.OPENROUTER_API_KEY || '';
const BASE_URL = (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api').replace(/\/+$/, '');
const API_ROOT = /\/v1$/i.test(BASE_URL) ? BASE_URL : BASE_URL + '/v1';
const CONFIG_ROOT = (() => {
    try { return fs.realpathSync(process.env.AGENT_CONFIG_ROOT || '/config'); }
    catch { return path.resolve(process.env.AGENT_CONFIG_ROOT || '/config'); }
})();
const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || '/data/uploads');
const MAX_FILE_BYTES = 256 * 1024;
const MAX_WRITE_BYTES = 1024 * 1024;
const MAX_TOOL_OUTPUT = 32 * 1024;
const MAX_TOOL_MESSAGE = 48 * 1024;
// When on, write_file / run_command / MCP tools run without an approval round-trip.
const AUTO_APPROVE = /^(1|true|yes|on)$/i.test(String(process.env.AUTO_APPROVE || '').trim());
const MODEL_CACHE_MS = 10 * 60 * 1000;
const REASONING_EFFORT_VALUES = new Set(['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'none']);
const REASONING_SETTING_VALUES = new Set(['default', ...REASONING_EFFORT_VALUES]);
const MAX_TOOL_CALLS_PER_TURN = 8;
const pendingApprovals = new Map();
let modelCache = { expires: 0, data: [] };

// bashio can hand back a list option as JSON, as a bare string, or separator-joined
// depending on version, so accept all of those rather than silently ending up with none.
// An entry is either a plain URL, or a JSON object {url, headers} for a server that needs
// its own Authorization header - Home Assistant's own /api/mcp, for instance. Both arrive
// as strings, so the option keeps its shape and existing configs keep working.
function normalizeServer(entry) {
    if (entry && typeof entry === 'object') {
        const url = String(entry.url || '').trim();
        const headers = {};
        if (entry.headers && typeof entry.headers === 'object' && !Array.isArray(entry.headers)) {
            for (const [key, value] of Object.entries(entry.headers)) {
                if (typeof value === 'string' && key.trim()) headers[key.trim()] = value;
            }
        }
        return /^https?:\/\//i.test(url) ? { url, headers } : null;
    }
    const text = String(entry || '').trim().replace(/^[["']+/, '').replace(/[\]"']+$/, '').trim();
    if (text.startsWith('{')) {
        try { return normalizeServer(JSON.parse(text)); } catch { return null; }
    }
    return /^https?:\/\//i.test(text) ? { url: text, headers: {} } : null;
}

function parseMcpServers(raw) {
    const text = String(raw || '').trim();
    if (!text) return [];
    let values = null;
    try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) values = parsed;
        else if (typeof parsed === 'string') values = [parsed];
    } catch { /* not JSON - fall through to splitting */ }
    if (!values) values = text.startsWith('{') ? [text] : text.split(/[\s,]+/);
    return values.map(normalizeServer).filter(Boolean);
}

const MCP_SERVERS = parseMcpServers(process.env.MCP_SERVERS);
const mcpSessions = new Map();
const mcpToolRegistry = new Map();
let mcpLastError = '';

const BASE_TOOL_DEFINITIONS = [
    {
        type: 'function',
        function: {
            name: 'list_files',
            description: 'List files and folders in /config or /data/uploads. Sensitive paths are hidden.',
            parameters: {
                type: 'object',
                properties: { path: { type: 'string', description: 'Folder path; defaults to /config' } }
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'read_file',
            description: 'Read a text file from /config or /data/uploads. Sensitive files are blocked.',
            parameters: {
                type: 'object',
                properties: { path: { type: 'string', description: 'Absolute file path' } },
                required: ['path']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'write_file',
            description: 'Create or replace a text file under /config. The user must approve the exact write in the UI.',
            parameters: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'Absolute path under /config' },
                    content: { type: 'string', description: 'Complete new file contents' }
                },
                required: ['path', 'content']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'run_command',
            description: 'Run a shell command in /config. The user must approve the exact command in the UI.',
            parameters: {
                type: 'object',
                properties: { command: { type: 'string', description: 'Shell command to run' } },
                required: ['command']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'check_ha_config',
            description: 'Run Home Assistant configuration validation with ha core check.',
            parameters: { type: 'object', properties: {} }
        }
    },
    {
        type: 'function',
        function: {
            name: 'read_skill',
            description: 'Load the full text of one of the skills listed in your instructions, or one of its reference files. Call it before starting work that skill covers - it holds the correct Home Assistant syntax and the traps that cause rejections.',
            parameters: {
                type: 'object',
                properties: {
                    name: { type: 'string', description: 'Skill name exactly as listed' },
                    file: { type: 'string', description: 'Optional. A reference file the skill lists, e.g. references/triggers-and-conditions.md' }
                },
                required: ['name']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'remember',
            description: 'Record a durable fact about this Home Assistant so later chats already know it. Use for stable things: entity ids, area names, naming conventions, how the user likes things done. Never for secrets, credentials, or one-off details.',
            parameters: {
                type: 'object',
                properties: { fact: { type: 'string', description: 'One short line, e.g. "Guest toilet light is light.guest_toilet_light, area guest_toilet"' } },
                required: ['fact']
            }
        }
    },
    {
        type: 'function',
        function: {
            name: 'write_todos',
            description: 'Record the steps of a multi-step task so progress is visible to the user and you do not lose the thread. Send the complete list every time, with exactly one item in_progress while work remains.',
            parameters: {
                type: 'object',
                properties: {
                    todos: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                content: { type: 'string', description: 'What the step is, written in English' },
                                status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] }
                            },
                            required: ['content', 'status']
                        }
                    }
                },
                required: ['todos']
            }
        }
    }
];

// Every tool call carries a one-line reason, which the UI shows above the result. It costs
// the model a few tokens and turns an opaque list of calls into something readable.
function withIntent(definition) {
    const parameters = definition.function.parameters || { type: 'object', properties: {} };
    return {
        ...definition,
        function: {
            ...definition.function,
            parameters: {
                ...parameters,
                properties: {
                    intent: {
                        type: 'string',
                        description: 'One short sentence in English explaining why you are making this call. Shown to the user.'
                    },
                    ...(parameters.properties || {})
                }
            }
        }
    };
}

async function buildToolDefinitions() {
    const tools = [...BASE_TOOL_DEFINITIONS];
    for (let i = 0; i < MCP_SERVERS.length; i++) {
        const url = MCP_SERVERS[i].url;
        try {
            const serverTools = await mcpGetTools(url);
            for (const tool of serverTools) {
                const name = mcpServerName(i, tool.name);
                mcpToolRegistry.set(name, { url, toolName: tool.name });
                tools.push({
                    type: 'function',
                    function: {
                        name,
                        description: (tool.description || 'MCP tool ' + tool.name) + ' (server ' + (i + 1) + ')',
                        parameters: tool.inputSchema || { type: 'object', properties: {} }
                    }
                });
            }
        } catch (error) {
            mcpLastError = url + ' — ' + error.message;
            console.warn('MCP server ' + url + ' unavailable: ' + error.message);
        }
    }
    return tools.map(withIntent);
}

const SYSTEM_PROMPT = [
    'You are the Home Assistant configuration assistant in a custom Home Assistant add-on.',
    'Help the user understand, inspect, and improve their Home Assistant setup.',
    'Always communicate with the user in English, including visible progress updates, todo items, tool-call intent sentences, explanations and final replies, regardless of the language used in the request. Keep proper names, entity IDs and quoted source text unchanged.',
    'Tools named mcp_* come from connected Home Assistant MCP servers. When any are available, prefer them for work that touches Home Assistant entities, automations, scripts, scenes, helpers or dashboards: they change Home Assistant through its own API and validate as they go, which is safer and more reliable than editing YAML by hand.',
    'Use list_files and read_file to inspect /config, and write_file plus check_ha_config when a change genuinely belongs in a file.',
    'Inspect before you edit, but never repeat a call you have already made with the same arguments - the answer will not change. Do not list a directory you have already listed.',
    'When a call fails, read its error and change the arguments before trying again. Re-sending a payload that was already rejected cannot succeed, and repeating it wastes the whole turn.',
    'A tool result that reports the change was created or updated means the work is done. Verify it once if you need to, then tell the user what changed and stop - do not keep rewriting something that already succeeded.',
    'Finish the task in one turn: once you have enough information, make the change, then report what you did. Do not describe a plan and stop.',
    'run_command is for shell work in the add-on container, not for editing Home Assistant configuration.',
    'The UI asks the user to approve every write_file and run_command call unless auto-approve is on. Do not claim a change or command ran until its tool result confirms it.',
    'Keep changes focused. Do not read or request secrets, credentials, private keys, or .storage data.',
    'Uploaded files are available under /data/uploads. read_file can inspect supported text files there.',
    'Explain important changes and validation results briefly.'
].join(' ');

// Built-in house rules, shipped with the add-on so a fresh install already behaves. Each
// one exists because the agent got it wrong without it - usually after an automation was
// created but never reported, or a guessed trigger name was rejected again and again.
const DEFAULT_RULES = [
    'House rules. Follow these exactly:',
    'Never guess a name. Tool parameters, Home Assistant trigger, condition and action names, entity IDs, service names and area names must be looked up first - with ha_search_tools, ha_get_skill_guide or a state read - then copied from what you found. A guessed trigger name is the most common reason an automation is rejected.',
    'Read the error you get back. A rejection names the exact path that failed; correct that path rather than re-sending the same payload.',
    'One change at a time. Create it, confirm the tool result says it was created or updated, then stop and report. Do not rewrite something that already succeeded.',
    'Prefer the Home Assistant API over hand-edited YAML for entities, automations, scripts, scenes, helpers and dashboards.',
    'Never modify .storage, secrets or credentials, and never send them anywhere.',
    'Only claim what a tool result confirms, and quote the real result when you verify something.',
    'If you cannot finish, say what you completed, what is still outstanding and what blocked you. Never stop mid-task without telling the user.'
].join(' ');

// /config/hestia_rules.md lets the user add or override rules without rebuilding the image.
// Read on every request, so an edit takes effect immediately with no restart.
const RULES_FILE = path.join(CONFIG_ROOT, 'hestia_rules.md');
const MAX_RULES_BYTES = 16 * 1024;

function loadUserRules() {
    try {
        const text = fs.readFileSync(RULES_FILE, 'utf8').trim();
        if (!text) return '';
        return Buffer.byteLength(text, 'utf8') > MAX_RULES_BYTES ? truncateBytes(text, MAX_RULES_BYTES) : text;
    } catch {
        return '';
    }
}

function systemPrompt() {
    const parts = [SYSTEM_PROMPT, DEFAULT_RULES];
    const skills = skillIndex();
    if (skills) parts.push(skills);
    const custom = loadUserRules();
    if (custom) parts.push('Additional rules set by the user, which take priority over anything above: ' + custom);
    const facts = loadFacts();
    if (facts) parts.push('Facts already recorded about this Home Assistant. Trust these over re-deriving them: ' + facts);
    parts.push('Language requirement: All user-visible assistant messages, progress/status updates, todo text and tool-call intent must be written in English.');
    return parts.join(' ');
}

// ---------- skills ----------
// Progressive disclosure, the same idea Cherry uses: only each skill's name and one-line
// description sit in the system prompt, and the full text is loaded by the model when a
// task actually matches. That keeps Home Assistant domain knowledge available without
// carrying it - or the MCP server's 80 KB of reference files - on every request.
const SERVICE_DIR = path.dirname(fileURLToPath(import.meta.url));
// User skills come first so a file in /config can override a shipped one of the same name.
const SKILLS_DIRS = [path.join(CONFIG_ROOT, 'hestia_skills'), path.join(SERVICE_DIR, 'skills')];
const SKILL_CACHE_MS = 30000;
const SKILL_REFERENCE_DIR = 'references';
let skillCache = { expires: 0, skills: [] };

// Minimal reader for the Agent Skills frontmatter (agentskills.io): `name`, `description`
// and the folded `description: >` block the standard's skills use. Only those two fields
// matter here, so this stays a small parser rather than a YAML dependency.
function parseFrontmatter(text) {
    const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    if (!match) return null;
    const fields = {};
    let key = null;
    let folded = false;
    let buffer = [];
    // A folded scalar joins its lines with spaces, but a blank line is a paragraph break -
    // which is what makes the first line of a description usable as an index entry.
    const fold = (lines) => {
        const paragraphs = [];
        let current = [];
        for (const line of lines) {
            if (!line.trim()) {
                if (current.length) { paragraphs.push(current.join(' ')); current = []; }
                continue;
            }
            current.push(line.trim());
        }
        if (current.length) paragraphs.push(current.join(' '));
        return paragraphs.join('\n\n');
    };
    const flush = () => {
        if (!key) return;
        fields[key] = folded ? fold(buffer) : buffer.join('\n').trim();
        key = null;
        buffer = [];
    };
    for (const line of match[1].split(/\r?\n/)) {
        const top = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
        if (top) {
            flush();
            const inline = top[2].trim();
            if (inline === '>' || inline === '|') { key = top[1].toLowerCase(); folded = inline === '>'; }
            else if (inline) fields[top[1].toLowerCase()] = inline.replace(/^["']|["']$/g, '');
            else { key = top[1].toLowerCase(); folded = false; }
            continue;
        }
        if (key) buffer.push(line.replace(/^\s{2}/, ''));
    }
    flush();
    return { fields, body: text.slice(match[0].length) };
}

// The index needs one line, but a standard skill's description carries its whole trigger
// list. Take the first paragraph for the index and keep the full text in the body.
function shortDescription(description) {
    const first = String(description || '').split(/\n\s*\n/)[0].replace(/\s+/g, ' ').trim();
    return first.length > 300 ? first.slice(0, 297) + '...' : first;
}

// Accepts both the standard (YAML frontmatter) and the simpler `# Title` / `Description:`
// form, so a hand-written skill in /config needs no ceremony.
function parseSkill(text, file) {
    const front = parseFrontmatter(text);
    if (front && front.fields.name) {
        const full = String(front.fields.description || '').trim();
        const description = shortDescription(full);
        // The index carries only the first paragraph. The rest of a standard skill's
        // description is its own "load me when..." guidance, so it belongs in the body
        // rather than being truncated away.
        const body = full.length > description.length
            ? 'Why and when to load this skill:\n\n' + full + '\n\n---\n\n' + front.body
            : front.body;
        return { name: front.fields.name, description, file, body };
    }
    const name = text.match(/^#\s+(.+)$/m);
    const description = text.match(/^Description:\s*(.+)$/m);
    if (!name || !description) return null;
    return { name: name[1].trim(), description: description[1].trim(), file, body: text };
}

// A standard skill is a directory holding SKILL.md; the flat form is a single .md file.
function skillEntryFile(dir) {
    for (const candidate of ['SKILL.md', 'skill.md']) {
        const file = path.join(dir, candidate);
        try { if (fs.statSync(file).isFile()) return file; } catch { /* not this shape */ }
    }
    return null;
}

function listReferences(skillFile) {
    const dir = path.join(path.dirname(skillFile), SKILL_REFERENCE_DIR);
    try {
        return fs.readdirSync(dir)
            .filter((entry) => /\.(md|ya?ml)$/i.test(entry))
            .sort()
            .map((entry) => SKILL_REFERENCE_DIR + '/' + entry);
    } catch {
        return [];
    }
}

function listSkills() {
    if (skillCache.expires > Date.now()) return skillCache.skills;
    const skills = [];
    const taken = new Set();
    const add = (key, file) => {
        if (taken.has(key)) return;
        try {
            const parsed = parseSkill(fs.readFileSync(file, 'utf8'), file);
            if (!parsed) return;
            taken.add(key);
            parsed.references = listReferences(file);
            skills.push(parsed);
        } catch { /* an unreadable skill is skipped, not fatal */ }
    };
    for (const dir of SKILLS_DIRS) {
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const entry of entries) {
            if (entry.isDirectory()) {
                const file = skillEntryFile(path.join(dir, entry.name));
                if (file) add(entry.name.toLowerCase(), file);
            } else if (/\.md$/i.test(entry.name)) {
                add(entry.name.toLowerCase(), path.join(dir, entry.name));
            }
        }
    }
    skills.sort((a, b) => a.name.localeCompare(b.name));
    skillCache = { expires: Date.now() + SKILL_CACHE_MS, skills };
    return skills;
}

function skillIndex() {
    const skills = listSkills();
    if (!skills.length) return '';
    return 'Skills. Load the one that matches the task with read_skill(name) before you start writing anything. A skill may carry reference files - read the ones its own table points at with read_skill(name, file):\n' +
        skills.map((skill) => '- ' + skill.name + ': ' + skill.description).join('\n');
}

// ---------- facts ----------
// Durable knowledge about this Home Assistant, written by the agent through remember and
// readable and editable by the user. Unlike rules, this is what has been learned.
const FACTS_FILE = path.join(CONFIG_ROOT, 'hestia_facts.md');
const MAX_FACTS_BYTES = 16 * 1024;

function loadFacts() {
    try {
        const text = fs.readFileSync(FACTS_FILE, 'utf8').trim();
        if (!text) return '';
        return Buffer.byteLength(text, 'utf8') > MAX_FACTS_BYTES ? truncateBytes(text, MAX_FACTS_BYTES) : text;
    } catch {
        return '';
    }
}

// ---------- recent errors ----------
// A small ring buffer so /api/agent/status can say what actually went wrong. Without it a
// bare status code reaches the user and there is nothing to diagnose from.
const recentErrors = [];
const MAX_RECENT_ERRORS = 20;

function noteError(where, message, status = 0) {
    const text = String(message || '').trim().slice(0, 300) || '(no message)';
    recentErrors.push({ at: new Date().toISOString(), where, status, message: text });
    if (recentErrors.length > MAX_RECENT_ERRORS) recentErrors.shift();
    console.error('[' + where + '] ' + status + ' ' + text);
}

// Short-lived, per-conversation request attempts for the user's diagnostic export. Never
// store prompts or completion contents here; the archive gets those from the current browser.
const recentDebugEvents = [];
const MAX_DEBUG_EVENTS = 300;
function recordDebugAttempt(context, event) {
    if (!context?.conversationId) return;
    recentDebugEvents.push({
        at: new Date().toISOString(),
        user: context.user || 'default',
        conversationId: String(context.conversationId).slice(0, 100),
        requestId: String(context.requestId || '').slice(0, 80),
        operation: context.operation === 'compact' ? 'compact' : 'chat',
        attempt: Number(event.attempt) || 1,
        model: String(event.model || '').slice(0, 200),
        provider: String(event.provider || '').slice(0, 100),
        finishReason: String(event.finishReason || '').slice(0, 80),
        usage: event.usage && typeof event.usage === 'object' ? {
            promptTokens: Number(event.usage.prompt_tokens) || 0,
            completionTokens: Number(event.usage.completion_tokens) || 0,
            totalTokens: Number(event.usage.total_tokens) || 0,
            reasoningTokens: Number(event.usage.completion_tokens_details?.reasoning_tokens) || 0,
            cost: Number.isFinite(Number(event.usage.cost)) ? Number(event.usage.cost) : null
        } : null,
        outcome: event.outcome === 'success' ? 'success' : event.outcome === 'retry' ? 'retry' : 'failed',
        httpStatus: Number(event.httpStatus) || 0,
        upstreamStatus: Number(event.upstreamStatus) || 0,
        retryable: Boolean(event.retryable),
        error: String(event.error || '').slice(0, 500)
    });
    if (recentDebugEvents.length > MAX_DEBUG_EVENTS) recentDebugEvents.shift();
}

// ---------- saved conversations ----------
// Conversations live on the add-on's persistent volume rather than inside one browser, so
// the same chat is available on every device. They are filed per Home Assistant user, which
// ingress identifies on each request, so two people in a house stay separate.
const SESSIONS_DIR = process.env.SESSIONS_DIR || '/data/sessions';
const MAX_SESSIONS = 200;
const MAX_SESSION_BYTES = 4 * 1024 * 1024;

function sessionUser(req) {
    const raw = String(req.headers['x-remote-user-id'] || req.headers['x-remote-user-name'] || '').trim();
    return raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'default';
}

function sessionsFile(user) {
    return path.join(SESSIONS_DIR, user + '.json');
}

// One file per user holds everything that should follow them between devices.
function readUserFile(user) {
    try {
        const parsed = JSON.parse(fs.readFileSync(sessionsFile(user), 'utf8'));
        if (!parsed || typeof parsed !== 'object') return { sessions: {}, settings: {} };
        return {
            sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
            settings: parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {}
        };
    } catch {
        return { sessions: {}, settings: {} };
    }
}

function writeUserFile(user, data) {
    const sessions = data.sessions || {};
    const ids = Object.keys(sessions);
    // Keep the most recent, so a runaway chat cannot grow the file without limit.
    if (ids.length > MAX_SESSIONS) {
        ids.sort((a, b) => (sessions[b].updatedAt || 0) - (sessions[a].updatedAt || 0));
        for (const id of ids.slice(MAX_SESSIONS)) delete sessions[id];
    }
    const body = JSON.stringify({ sessions, settings: data.settings || {} });
    if (Buffer.byteLength(body, 'utf8') > MAX_SESSION_BYTES) {
        throw new Error('Saved conversations have grown past the ' + Math.round(MAX_SESSION_BYTES / 1024 / 1024) + ' MB limit');
    }
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    fs.writeFileSync(sessionsFile(user), body, 'utf8');
}

function readUserSessions(user) {
    return readUserFile(user).sessions;
}

function writeUserSessions(user, list) {
    writeUserFile(user, { sessions: list, settings: readUserFile(user).settings });
}

// Model and reasoning preferences should follow the user between devices.
function cleanSettings(value) {
    const model = String((value && value.model) || '').slice(0, 200);
    const settings = {};
    if (/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/.test(model)) settings.model = model;
    const reasoningEffort = String((value && value.reasoningEffort) || '');
    if (REASONING_SETTING_VALUES.has(reasoningEffort)) settings.reasoningEffort = reasoningEffort;
    return settings;
}

// Never trust the shape of what arrives from the browser.
function cleanSession(value) {
    if (!value || typeof value !== 'object') return null;
    const id = String(value.id || '').slice(0, 100);
    if (!id) return null;
    const messages = (Array.isArray(value.messages) ? value.messages.slice(-400) : []).map((message) => ({
        role: message && message.role === 'assistant' ? 'assistant' : 'user',
        content: String((message && message.content) || '').slice(0, 100000)
    }));
    return {
        id,
        title: String(value.title || 'New chat').slice(0, 120),
        updatedAt: Number(value.updatedAt) || Date.now(),
        model: String(value.model || '').slice(0, 200),
        messages
    };
}

function mcpServerName(index, toolName) {
    return `mcp_${index}_${String(toolName).replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

function mcpParseName(name) {
    const match = String(name).match(/^mcp_(\d+)_(.*)$/);
    if (!match) return null;
    return { index: Number(match[1]), toolName: match[2] };
}

async function mcpFetch(url, sessionId, payload) {
    const configured = MCP_SERVERS.find((server) => server.url === url);
    const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(configured ? configured.headers : {})
    };
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(30000) });
    const newSessionId = res.headers.get('mcp-session-id') || res.headers.get('Mcp-Session-Id');
    const text = await res.text();
    let data = text;
    const m = text.match(/\n?data:\s*(.*)/);
    if (m) data = m[1].trim();
    let json;
    try { json = JSON.parse(data); } catch { json = null; }
    return { ok: res.ok, status: res.status, sessionId: newSessionId || sessionId, json, text };
}

async function mcpInitialize(url) {
    const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'ha-ai-agent', version: '1.0.0' } } };
    const r = await mcpFetch(url, null, init);
    if (!r.ok || !r.json || r.json.error) throw new Error('MCP initialize failed for ' + url + ': ' + (r.text || r.status || (r.json && r.json.error.message)));
    // Mcp-Session-Id is optional in the MCP spec. A stateless server (ha-mcp included)
    // omits it, and demanding one here used to disable every MCP tool silently.
    const sessionId = r.sessionId || null;
    if (sessionId) {
        await mcpFetch(url, sessionId, { jsonrpc: '2.0', method: 'initialized', params: {} }).catch(() => {});
    }
    const list = await mcpFetch(url, sessionId, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const tools = list.json && list.json.result && Array.isArray(list.json.result.tools) ? list.json.result.tools : [];
    mcpSessions.set(url, { sessionId, tools, loaded: true });
    return tools;
}

async function mcpGetTools(url) {
    const sess = mcpSessions.get(url);
    if (sess && sess.loaded) return sess.tools;
    return mcpInitialize(url);
}

async function mcpCall(url, name, args) {
    const sess = mcpSessions.get(url);
    if (!sess || !sess.loaded) throw new Error('MCP session not ready for ' + url);
    const r = await mcpFetch(url, sess.sessionId, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args || {} } });
    if (!r.ok || !r.json) throw new Error('MCP tool call failed: ' + (r.text || r.status));
    if (r.json.error) throw new Error('MCP error: ' + (r.json.error.message || JSON.stringify(r.json.error)));
    return r.json.result;
}

function trimOutput(value) {
    const text = String(value ?? '');
    if (Buffer.byteLength(text, 'utf8') <= MAX_TOOL_OUTPUT) return text;
    return Buffer.from(text, 'utf8').subarray(0, MAX_TOOL_OUTPUT).toString('utf8') + '\n[output truncated]';
}

function truncateBytes(text, limit) {
    const buffer = Buffer.from(text, 'utf8');
    if (buffer.length <= limit) return text;
    return buffer.subarray(0, limit).toString('utf8') +
        '\n[truncated — ' + (buffer.length - limit) + ' more bytes not shown]';
}

function mapStrings(value, fn, depth = 0) {
    if (depth > 6) return '[nested value omitted]';
    if (typeof value === 'string') return fn(value);
    if (Array.isArray(value)) return value.slice(0, 500).map((item) => mapStrings(item, fn, depth + 1));
    if (value && typeof value === 'object') {
        const out = {};
        for (const [key, item] of Object.entries(value)) out[key] = mapStrings(item, fn, depth + 1);
        return out;
    }
    return value;
}

// The Home Assistant MCP server inlines its best-practice reference files on every gated
// write call - ~80 KB each time. Re-sending identical blocks crowds out the real work and
// makes the model lose track of what it has already done, so each large block is sent once
// per conversation and then replaced with a pointer. Scoped by conversation, so a new chat
// still receives the full text.
const seenToolBlobs = new Map();
const TOOL_BLOB_MIN_BYTES = 1500;
const TOOL_BLOB_MAX_CONVERSATIONS = 50;

function blobScope(conversationId) {
    const key = String(conversationId || 'default');
    let scope = seenToolBlobs.get(key);
    if (!scope) {
        if (seenToolBlobs.size >= TOOL_BLOB_MAX_CONVERSATIONS) {
            seenToolBlobs.delete(seenToolBlobs.keys().next().value);
        }
        scope = new Set();
        seenToolBlobs.set(key, scope);
    }
    return scope;
}

function dedupeToolBlobs(value, scope, depth = 0) {
    if (depth > 8) return value;
    if (typeof value === 'string') {
        if (Buffer.byteLength(value, 'utf8') < TOOL_BLOB_MIN_BYTES) return value;
        const digest = createHash('sha1').update(value).digest('hex');
        if (scope.has(digest)) {
            return '[identical ' + Math.round(value.length / 1024) +
                ' KB block already sent earlier in this chat - repeated content omitted]';
        }
        scope.add(digest);
        return value;
    }
    if (Array.isArray(value)) return value.map((item) => dedupeToolBlobs(item, scope, depth + 1));
    if (value && typeof value === 'object') {
        const out = {};
        for (const [key, item] of Object.entries(value)) out[key] = dedupeToolBlobs(item, scope, depth + 1);
        return out;
    }
    return value;
}

// Keep every tool result inside what normalizeMessages accepts, so a large file read
// or command output cannot fail the whole conversation on the next turn.
function boundToolResult(result, conversationId) {
    result = dedupeToolBlobs(result, blobScope(conversationId));
    const fits = (value) => {
        try { return Buffer.byteLength(JSON.stringify(value), 'utf8') <= MAX_TOOL_MESSAGE; }
        catch { return false; }
    };
    if (fits(result)) return result;
    for (let cap = 32 * 1024; cap >= 512; cap = Math.floor(cap / 2)) {
        const candidate = mapStrings(result, (text) => truncateBytes(text, cap));
        if (fits(candidate)) return candidate;
    }
    const minimal = mapStrings(result, (text) => truncateBytes(text, 256));
    return fits(minimal) ? minimal : { ok: false, error: 'Tool result was too large to return' };
}

function isInside(root, target) {
    const relative = path.relative(root, target);
    return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

function isSensitivePath(target) {
    const normalized = target.split(path.sep);
    const basename = normalized.at(-1) || '';
    if (normalized.some((part) => ['.git', '.storage', '.ssh', '.cloud'].includes(part))) return true;
    if (['.env', '.git-credentials', 'secrets.yaml', 'secrets.yml'].includes(basename)) return true;
    return /\.(pem|key)$/i.test(basename);
}

function rootsForPath(requested) {
    if (typeof requested !== 'string' || !requested.trim() || requested.includes('\0')) {
        throw new Error('A valid path is required');
    }
    const candidate = path.resolve(requested);
    for (const root of [CONFIG_ROOT, UPLOAD_DIR]) {
        if (!isInside(root, candidate)) continue;
        let real;
        try { real = fs.realpathSync(candidate); } catch { throw new Error('Path not found'); }
        if (!isInside(root, real) || isSensitivePath(real)) throw new Error('Path is not allowed');
        return real;
    }
    throw new Error('Path must be under /config or /data/uploads');
}

function resolveWritablePath(requested) {
    if (typeof requested !== 'string' || !requested.trim() || requested.includes('\0')) {
        throw new Error('A valid file path is required');
    }
    const target = path.resolve(CONFIG_ROOT, requested);
    if (!isInside(CONFIG_ROOT, target) || target === CONFIG_ROOT || isSensitivePath(target)) {
        throw new Error('Writes are limited to non-sensitive files under /config');
    }
    let parent;
    try { parent = fs.realpathSync(path.dirname(target)); } catch { throw new Error('The parent folder must already exist'); }
    if (!isInside(CONFIG_ROOT, parent) || isSensitivePath(parent)) throw new Error('Parent folder is not allowed');
    try {
        const existing = fs.realpathSync(target);
        if (!isInside(CONFIG_ROOT, existing) || isSensitivePath(existing)) throw new Error('Target path is not allowed');
        if (!fs.statSync(existing).isFile()) throw new Error('Target is not a file');
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    return target;
}

function execFileResult(command, args, options) {
    return new Promise((resolve) => {
        execFile(command, args, options, (error, stdout, stderr) => {
            resolve({
                code: error ? (Number.isInteger(error.code) ? error.code : 1) : 0,
                stdout: stdout || '',
                stderr: stderr || '',
                error: error ? error.message : ''
            });
        });
    });
}

function cleanExpiredApprovals() {
    const now = Date.now();
    for (const [token, pending] of pendingApprovals) {
        if (pending.expires < now) pendingApprovals.delete(token);
    }
    while (pendingApprovals.size > 100) pendingApprovals.delete(pendingApprovals.keys().next().value);
}

function normalizeMessages(value) {
    if (!Array.isArray(value) || value.length > 100) throw new Error('Conversation is too long');
    return value.map((message) => {
        if (!message || typeof message !== 'object') throw new Error('Invalid conversation message');
        if (message.role === 'user') {
            if (typeof message.content !== 'string' || message.content.length > 100000) throw new Error('Invalid user message');
            return { role: 'user', content: message.content };
        }
        if (message.role === 'assistant') {
            const content = typeof message.content === 'string' ? message.content : null;
            const normalized = { role: 'assistant', content };
            if (Array.isArray(message.tool_calls)) {
                normalized.tool_calls = message.tool_calls.slice(0, MAX_TOOL_CALLS_PER_TURN).map((call) => ({
                    id: String(call.id || '').slice(0, 200),
                    type: 'function',
                    function: {
                        name: String(call.function?.name || '').slice(0, 100),
                        arguments: String(call.function?.arguments || '{}').slice(0, 20000)
                    }
                }));
            }
            return normalized;
        }
        if (message.role === 'tool') {
            if (typeof message.content !== 'string') throw new Error('Invalid tool result');
            // Truncate rather than reject: an oversized result already stored in the
            // browser would otherwise make the conversation impossible to continue.
            const content = message.content.length > MAX_TOOL_MESSAGE
                ? message.content.slice(0, MAX_TOOL_MESSAGE) + '\n[truncated]'
                : message.content;
            return {
                role: 'tool',
                tool_call_id: String(message.tool_call_id || '').slice(0, 200),
                content
            };
        }
        throw new Error('Unsupported conversation role');
    });
}

async function getModels() {
    if (!API_KEY) throw new Error('Set openrouter_api_key in the add-on Configuration tab');
    if (modelCache.expires > Date.now()) return modelCache.data;
    const response = await fetch(API_ROOT + '/models?supported_parameters=tools&sort=most-popular', {
        headers: { Authorization: 'Bearer ' + API_KEY },
        signal: AbortSignal.timeout(20000)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error?.message || 'OpenRouter model list request failed');
    const data = Array.isArray(payload.data) ? payload.data : [];
    modelCache = {
        expires: Date.now() + MODEL_CACHE_MS,
        data: data.slice(0, 500).map((model) => ({
            id: model.id,
            name: model.name || model.id,
            contextLength: model.context_length || null,
            promptPrice: model.pricing?.prompt || null,
            completionPrice: model.pricing?.completion || null,
            supportsImage: Array.isArray(model.architecture?.input_modalities) && model.architecture.input_modalities.includes('image'),
            supportedParameters: Array.isArray(model.supported_parameters) ? model.supported_parameters : [],
            reasoningEfforts: Array.isArray(model.reasoning?.supported_efforts) ? model.reasoning.supported_efforts : [],
            supportsReasoningEffort: (Array.isArray(model.supported_parameters) &&
                (model.supported_parameters.includes('reasoning_effort') || model.supported_parameters.includes('reasoning'))) ||
                (Array.isArray(model.reasoning?.supported_efforts) && model.reasoning.supported_efforts.length > 0),
            recommended: isRecommended(model.id)
        }))
    };
    return modelCache.data;
}

// Free models that actually hold up at multi-step tool use: they follow instructions,
// read a validation error and correct it, and do not invent trigger names. Kept as
// patterns rather than exact ids because OpenRouter retires and renames free models often
// - the add-on previously defaulted to a model that no longer exists at all.
const RECOMMENDED_MODELS = [
    /^nvidia\/nemotron-3-ultra/i,
    /^particle-ai\/particle-1/i,
    /^nvidia\/nemotron-3\.5-super-vl/i,
    /^google\/gemma-4-31b/i,
    /^google\/gemma-4-26b/i,
    /^recursive\/flint/i
];

function isRecommended(modelId) {
    return RECOMMENDED_MODELS.some((pattern) => pattern.test(String(modelId || '')));
}

function supportsReasoningEffort(modelId, effort) {
    if (!REASONING_EFFORT_VALUES.has(effort)) return false;
    const model = modelCache.data.find((item) => item.id === modelId);
    if (!model?.supportsReasoningEffort) return false;
    return !model.reasoningEfforts.length || model.reasoningEfforts.includes(effort);
}

function withReasoningEffort(body, modelId, effort) {
    const request = { ...body };
    if (supportsReasoningEffort(modelId, effort)) request.reasoning_effort = effort;
    return request;
}

// Free tiers are rate limited hard, and a 429 or 5xx is usually momentary. Retrying with
// backoff turns a lost turn into a slower one.
const RETRY_STATUSES = [429, 500, 502, 503, 504];
const RETRY_DELAYS_MS = [1500, 4000, 9000];
const REQUEST_TIMEOUT_MS = 120000;
// The whole retry loop has to fit inside this. Without it, four 120-second attempts plus
// backoff could hold the browser on "working" for over eight minutes with nothing to show.
const TOTAL_DEADLINE_MS = 180000;

// Used by /api/agent/compact to replace old turns with a brief.
const COMPACT_PROMPT = [
    'You compress a Home Assistant agent conversation so the work can continue.',
    'Keep: the goal, entity ids and area names discovered, what was already changed and confirmed, and anything that failed with its exact error.',
    'Drop: greetings, restated plans, and raw tool output that turned out not to matter.',
    'Write terse notes, not prose. No preamble.'
].join(' ');

// Pulls the reason out of an OpenRouter response, whether it arrived as an HTTP error or as
// a 200 carrying an error object.
function payloadError(payload) {
    if (!payload || typeof payload !== 'object') return 'OpenRouter returned an unreadable response';
    if (!payload.error) return '';
    const error = payload.error;
    if (typeof error === 'string') return error;
    return (error.code ? '(' + error.code + ') ' : '') + String(error.message || JSON.stringify(error));
}

function completionReplyError(payload) {
    const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
    if (!choice || typeof choice !== 'object') return 'the response carried no choices';
    const message = choice.message;
    if (!message || typeof message !== 'object') return 'the response carried no assistant message';

    const hasText = typeof message.content === 'string' && message.content.trim().length > 0;
    const hasToolCalls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
    if (hasText || hasToolCalls) return '';

    const finish = typeof choice.finish_reason === 'string' ? choice.finish_reason : '';
    return finish
        ? 'the model returned an empty message (finish_reason "' + finish + '")'
        : 'the response carried an empty assistant message';
}

// Free models are rate limited and go down often, so a request is tried against the chosen
// model and then against other free tool-capable models. A model that has just failed is put
// on a short cooldown, so the next request goes straight to one that is working instead of
// queuing behind a dead one.
const MODEL_COOLDOWN_MS = 90000;
const modelCooldown = new Map();
const MAX_MODELS_PER_REQUEST = 3;
const GIVE_UP_MS = 5000;

function coolDown(model) {
    modelCooldown.set(model, Date.now() + MODEL_COOLDOWN_MS);
}
function isCoolingDown(model) {
    return (modelCooldown.get(model) || 0) > Date.now();
}
// Transient means another model might do better. A bad request or an over-long conversation
// will fail the same way everywhere, so those stop immediately.
function isTransientFailure(status, message = '') {
    if (RETRY_STATUSES.includes(status)) return true;
    // Some providers wrap their upstream failure in an HTTP 400 response, e.g.
    // "Provider returned error (HTTP 502)". Retry based on that upstream status too.
    const wrappedStatus = String(message || '').match(/\bHTTP\s+(\d{3})\b/i);
    return Boolean(wrappedStatus && RETRY_STATUSES.includes(Number(wrappedStatus[1])));
}
function isHopelessFailure(message) {
    return /context|too many tokens|maximum.{0,12}token|reduce the length/i.test(message);
}

// The chosen model first, then free models that have held up, skipping any cooling down.
async function modelCandidates(preferred) {
    const list = [];
    if (!isCoolingDown(preferred)) list.push(preferred);
    try {
        for (const model of await getModels()) {
            const free = (Number(model.promptPrice) || 0) + (Number(model.completionPrice) || 0) === 0;
            if (!free || !model.recommended || isCoolingDown(model.id) || list.includes(model.id)) continue;
            list.push(model.id);
        }
    } catch { /* no model list: fall back to whatever was asked for */ }
    if (!list.length) list.push(preferred);
    return list.slice(0, MAX_MODELS_PER_REQUEST);
}

// `models` is the candidate list, or a single model id. Two passes: every candidate once,
// then once more after a pause, in case the whole free tier was briefly busy.
async function chatCompletion(body, models, context = {}) {
    const list = Array.isArray(models) ? models : [models];
    const deadline = Date.now() + TOTAL_DEADLINE_MS;
    const tried = [];
    let status = 0;
    let message = 'OpenRouter request failed';
    let gaveUp = false;

    for (let pass = 0; pass < 2; pass++) {
        for (const model of list) {
            const remaining = deadline - Date.now();
            if (remaining < GIVE_UP_MS) { gaveUp = true; break; }
            const budget = Math.min(REQUEST_TIMEOUT_MS, remaining);
            let response;
            const requestBody = { ...body, model };
            if (requestBody.reasoning_effort && !supportsReasoningEffort(model, requestBody.reasoning_effort)) {
                delete requestBody.reasoning_effort;
            }
            try {
                response = await fetch(API_ROOT + '/chat/completions', {
                    method: 'POST',
                    headers: { Authorization: 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
                    body: JSON.stringify(requestBody),
                    signal: AbortSignal.timeout(budget)
                });
            } catch (error) {
                if (error.name !== 'TimeoutError' && error.name !== 'AbortError') throw error;
                status = 504;
                message = 'no answer within ' + Math.round(budget / 1000) + ' seconds';
                recordDebugAttempt(context, {
                    attempt: tried.length + 1, model, outcome: 'retry', httpStatus: 504,
                    retryable: true, error: message
                });
                tried.push(model);
                coolDown(model);
                continue;
            }
            const payload = await response.json().catch(() => ({}));
            // OpenRouter can return HTTP 200 with an error object or an unusable completion.
            // Treat either as a failed attempt so cooldown, retry and model fallback can run.
            const failure = payloadError(payload);
            const replyFailure = response.ok && !failure ? completionReplyError(payload) : '';
            if (response.ok && !failure && !replyFailure) {
                recordDebugAttempt(context, {
                    attempt: tried.length + 1, model, outcome: 'success', httpStatus: response.status,
                    provider: payload.provider || payload.choices?.[0]?.provider || '',
                    finishReason: payload.choices?.[0]?.finish_reason || '', usage: payload.usage
                });
                return { ok: true, payload, model, tried, attempts: tried.length + 1 };
            }
            status = response.ok ? 502 : response.status;
            message = failure || replyFailure || message;
            tried.push(model);
            const hopeless = isHopelessFailure(message);
            const retryable = !hopeless && isTransientFailure(status, message);
            const wrappedStatus = String(message).match(/\bHTTP\s+(\d{3})\b/i);
            recordDebugAttempt(context, {
                attempt: tried.length, model, outcome: retryable ? 'retry' : 'failed',
                httpStatus: response.status, upstreamStatus: wrappedStatus ? Number(wrappedStatus[1]) : 0,
                retryable, error: message
            });
            if (!retryable) {
                return { ok: false, status, message, tried, model };
            }
            coolDown(model);
        }
        if (gaveUp) break;
        const wait = RETRY_DELAYS_MS[Math.min(pass, RETRY_DELAYS_MS.length - 1)];
        if (deadline - Date.now() > wait + GIVE_UP_MS) await new Promise((resolve) => setTimeout(resolve, wait));
        else gaveUp = true;
    }

    if (gaveUp) {
        message = message + ' — gave up after ' + Math.round(TOTAL_DEADLINE_MS / 1000) +
            ' seconds. Nothing was changed; try again shortly.';
        status = status || 504;
    }
    return { ok: false, status, message, tried };
}

function commandEnvironment(includeSupervisorToken = false) {
    const env = { ...process.env };
    delete env.OPENROUTER_API_KEY;
    if (!includeSupervisorToken) delete env.SUPERVISOR_TOKEN;
    return env;
}

async function runTool(name, args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be an object');
    // `intent` is for the user's benefit, not the tool's. Drop it before dispatch so it is
    // never forwarded to an MCP server that would reject the unknown argument.
    if (Object.prototype.hasOwnProperty.call(args, 'intent')) {
        const { intent, ...rest } = args;
        args = rest;
    }

    if (name === 'read_skill') {
        const wanted = String(args.name || '').trim().toLowerCase();
        const skills = listSkills();
        const skill = skills.find((s) => s.name.toLowerCase() === wanted) ||
            skills.find((s) => s.name.toLowerCase().includes(wanted));
        if (!skill) {
            return { ok: false, error: 'No skill named "' + args.name + '". Available: ' + skills.map((s) => s.name).join('; ') };
        }
        const requested = String(args.file || '').trim();
        if (!requested) {
            return { ok: true, skill: skill.name, content: skill.body, reference_files: skill.references };
        }
        // Only files inside this skill's own folder are reachable, and only text formats.
        const relative = requested.replace(/^\.?\//, '');
        const root = path.dirname(skill.file);
        const target = path.resolve(root, relative);
        if (!isInside(root, target) || !/\.(md|ya?ml)$/i.test(target)) {
            return { ok: false, error: 'A reference must be a .md or .yaml file inside ' + skill.name };
        }
        try {
            return { ok: true, skill: skill.name, file: relative, content: fs.readFileSync(target, 'utf8') };
        } catch {
            return { ok: false, error: 'No reference "' + relative + '". Available: ' + skill.references.join('; ') };
        }
    }

    if (name === 'remember') {
        const fact = String(args.fact || '').trim().replace(/\s+/g, ' ');
        if (!fact) throw new Error('A fact is required');
        if (fact.length > 500) throw new Error('Keep a fact under 500 characters');
        const existing = loadFacts();
        if (existing.includes(fact)) return { ok: true, stored: false, reason: 'Already recorded' };
        fs.mkdirSync(path.dirname(FACTS_FILE), { recursive: true });
        fs.appendFileSync(FACTS_FILE, (existing ? '' : '# Hestia facts\n\n') + '- ' + fact + '\n', 'utf8');
        return { ok: true, stored: true, file: FACTS_FILE };
    }

    if (name === 'write_todos') {
        const todos = (Array.isArray(args.todos) ? args.todos : []).slice(0, 30).map((todo) => ({
            content: String(todo?.content || '').slice(0, 300),
            status: ['pending', 'in_progress', 'completed'].includes(todo?.status) ? todo.status : 'pending'
        })).filter((todo) => todo.content);
        if (!todos.length) throw new Error('At least one todo is required');
        return { ok: true, todos };
    }

    if (name === 'list_files') {
        const directory = rootsForPath(args.path || CONFIG_ROOT);
        if (!fs.statSync(directory).isDirectory()) throw new Error('Path is not a folder');
        const entries = fs.readdirSync(directory, { withFileTypes: true })
            .filter((entry) => entry.name !== '.git' && !isSensitivePath(path.join(directory, entry.name)))
            .slice(0, 500)
            .map((entry) => {
                const full = path.join(directory, entry.name);
                let stat;
                try { stat = fs.statSync(full); } catch { return null; }
                return { name: entry.name, path: full, type: stat.isDirectory() ? 'directory' : 'file', size: stat.isDirectory() ? null : stat.size };
            })
            .filter(Boolean)
            .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1));
        return { ok: true, path: directory, entries };
    }

    if (name === 'read_file') {
        const file = rootsForPath(args.path);
        const stat = fs.statSync(file);
        if (!stat.isFile()) throw new Error('Path is not a file');
        if (stat.size > MAX_FILE_BYTES) throw new Error('File is larger than 256 KB');
        const buffer = fs.readFileSync(file);
        if (buffer.includes(0)) throw new Error('Binary files cannot be read as text');
        return { ok: true, path: file, content: buffer.toString('utf8') };
    }

    if (name === 'write_file') {
        if (typeof args.content !== 'string') throw new Error('File content must be text');
        if (Buffer.byteLength(args.content, 'utf8') > MAX_WRITE_BYTES) throw new Error('File writes are limited to 1 MB');
        const target = resolveWritablePath(args.path);
        let mode = 0o644;
        try { mode = fs.statSync(target).mode & 0o777; } catch { /* new file */ }
        const temporary = path.join(path.dirname(target), '.' + path.basename(target) + '.' + randomUUID() + '.tmp');
        try {
            fs.writeFileSync(temporary, args.content, { encoding: 'utf8', mode, flag: 'wx' });
            fs.renameSync(temporary, target);
        } finally {
            try { fs.unlinkSync(temporary); } catch { /* already renamed */ }
        }
        return { ok: true, path: target, bytes: Buffer.byteLength(args.content, 'utf8') };
    }

    if (name === 'run_command') {
        if (typeof args.command !== 'string' || !args.command.trim() || args.command.length > 5000) {
            throw new Error('Command must be between 1 and 5000 characters');
        }
        const result = await execFileResult('/bin/bash', ['-lc', args.command], {
            cwd: CONFIG_ROOT, env: commandEnvironment(), timeout: 120000, maxBuffer: 512 * 1024
        });
        return { ok: result.code === 0, exitCode: result.code, output: trimOutput([result.stdout, result.stderr].filter(Boolean).join('\n')), error: result.error };
    }

    if (name === 'check_ha_config') {
        const result = await execFileResult('ha', ['core', 'check', '--raw-json'], {
            cwd: CONFIG_ROOT, env: commandEnvironment(true), timeout: 180000, maxBuffer: 1024 * 1024
        });
        let parsed = null;
        try { parsed = JSON.parse(result.stdout); } catch { /* plain CLI output */ }
        const ok = parsed ? parsed.result === 'ok' : result.code === 0;
        return { ok, output: trimOutput(parsed?.message || [result.stdout, result.stderr].filter(Boolean).join('\n')) };
    }

    const mcp = mcpParseName(name);
    if (mcp) {
        const url = MCP_SERVERS[mcp.index] && MCP_SERVERS[mcp.index].url;
        const server = mcpSessions.get(url);
        if (!server || !server.loaded) throw new Error('MCP server not loaded: ' + url);
        const result = await mcpCall(url, mcp.toolName, args);
        return { ok: true, mcp: true, server: mcp.index, tool: mcp.toolName, result };
    }

    throw new Error('Unknown tool: ' + name);
}

function register(app) {
    // Warm the MCP connections at startup: the first chat then already has the tools,
    // and /api/agent/status can report whether they actually loaded.
    buildToolDefinitions().catch((error) => { mcpLastError = error.message; });
    app.get('/api/agent/status', (req, res) => {
        res.json({
            configured: Boolean(API_KEY),
            defaultModel: process.env.OPENROUTER_MODEL || '',
            autoApprove: AUTO_APPROVE,
            mcp: {
                configured: MCP_SERVERS.length,
                loaded: Array.from(mcpSessions.values()).filter((s) => s.loaded).length,
                tools: mcpToolRegistry.size,
                // Header names only, never values - those hold the access token.
                servers: MCP_SERVERS.map((server) => ({ url: server.url, headers: Object.keys(server.headers) })),
                error: mcpLastError.slice(0, 300)
            },
            rules: {
                file: RULES_FILE,
                custom: loadUserRules().length > 0,
                builtin: DEFAULT_RULES.length > 0
            },
            skills: {
                dirs: SKILLS_DIRS,
                count: listSkills().length,
                names: listSkills().map((skill) => skill.name)
            },
            facts: {
                file: FACTS_FILE,
                count: loadFacts().split('\n').filter((line) => line.trim().startsWith('- ')).length
            },
            sessions: {
                dir: SESSIONS_DIR,
                user: sessionUser(req),
                saved: Object.keys(readUserSessions(sessionUser(req))).length
            },
            recentErrors: recentErrors.slice(-8).reverse()
        });
    });

    app.get('/api/agent/debug-info', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const user = sessionUser(req);
        const conversationId = String(req.query.conversation_id || '').slice(0, 100);
        const modelId = String(req.query.model || '').slice(0, 200);
        try {
            let modelList = [];
            let modelListError = '';
            try { modelList = await getModels(); }
            catch (error) { modelListError = error.message; }
            let toolDefinitions = [];
            try { toolDefinitions = await buildToolDefinitions(); }
            catch { /* partial diagnostic bundle is still useful */ }
            const userData = readUserFile(user);
            const events = recentDebugEvents
                .filter((event) => event.user === user && event.conversationId === conversationId)
                .slice(-60)
                .map(({ at, requestId, operation, attempt, model, provider, finishReason, usage, outcome, httpStatus, upstreamStatus, retryable, error }) => ({
                    at, requestId, operation, attempt, model, provider, finishReason, usage, outcome, httpStatus, upstreamStatus, retryable, error
                }));
            res.json({
                generatedAt: new Date().toISOString(),
                app: {
                    name: 'Hestia', version: process.env.ADDON_VERSION || 'dev',
                    node: process.version, platform: process.platform, architecture: process.arch
                },
                runtime: {
                    uptimeSeconds: Math.floor(process.uptime()),
                    openRouterConfigured: Boolean(API_KEY),
                    providerHost: (() => { try { return new URL(BASE_URL).host; } catch { return ''; } })(),
                    defaultModel: process.env.OPENROUTER_MODEL || '',
                    autoApprove: AUTO_APPROVE,
                    mcp: {
                        configured: MCP_SERVERS.length,
                        loaded: Array.from(mcpSessions.values()).filter((session) => session.loaded).length,
                        tools: mcpToolRegistry.size,
                        hasRecentError: Boolean(mcpLastError)
                    },
                    customRulesPresent: Boolean(loadUserRules()),
                    skills: listSkills().map((skill) => skill.name),
                    factsCount: loadFacts().split('\n').filter((line) => line.trim().startsWith('- ')).length,
                    modelListError
                },
                settings: cleanSettings(userData.settings),
                selectedModel: modelList.find((model) => model.id === modelId) || null,
                systemPrompt: systemPrompt(),
                compactionPrompt: COMPACT_PROMPT,
                toolDefinitions,
                requestAttempts: events
            });
        } catch (error) {
            res.status(500).json({ error: error.message || 'Could not assemble debug diagnostics' });
        }
    });

    app.get('/api/agent/models', async (req, res) => {
        try {
            res.json({ models: await getModels() });
        } catch (error) {
            res.status(API_KEY ? 502 : 503).json({ error: error.message });
        }
    });

    app.post('/api/agent/chat', async (req, res) => {
        if (!API_KEY) return res.status(503).json({ error: 'Set openrouter_api_key in the add-on Configuration tab' });
        const model = req.body?.model;
        if (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/.test(model)) {
            return res.status(400).json({ error: 'Choose a valid model from the model list' });
        }

        let messages;
        try { messages = normalizeMessages(req.body.messages); }
        catch (error) { return res.status(400).json({ error: error.message }); }
        const debugContext = {
            user: sessionUser(req), conversationId: String(req.body?.conversation_id || '').slice(0, 100),
            requestId: randomUUID(), operation: 'chat'
        };

        try {
            const candidates = await modelCandidates(model);
            const result = await chatCompletion(withReasoningEffort({
                messages: [{ role: 'system', content: systemPrompt() }, ...messages],
                tools: await buildToolDefinitions(),
                tool_choice: 'auto'
            }, model, req.body?.reasoningEffort), candidates, debugContext);
            if (!result.ok) {
                const distinct = [...new Set(result.tried || [])];
                const alsoTried = distinct.length > 1 ? ' (tried ' + distinct.join(', ') + ')' : '';
                return res.status(result.status === 429 ? 429 : 502).json({
                    error: result.message + alsoTried,
                    requestId: debugContext.requestId,
                    attempts: (result.tried || []).length
                });
            }
            const payload = result.payload;
            const message = payload.choices?.[0]?.message;
            if (!message) {
                const finish = payload.choices?.[0]?.finish_reason;
                const reason = payloadError(payload) ||
                    (finish ? 'the model stopped with finish_reason "' + finish + '"' : 'the response carried no choices');
                return res.status(502).json({ error: 'No reply from the model - ' + reason });
            }

            const assistant = {
                role: 'assistant',
                content: typeof message.content === 'string' ? message.content : '',
                tool_calls: Array.isArray(message.tool_calls) ? message.tool_calls.slice(0, MAX_TOOL_CALLS_PER_TURN) : []
            };
            cleanExpiredApprovals();
            for (const call of assistant.tool_calls) {
                const name = call.function?.name;
                if (!['write_file', 'run_command'].includes(name) && !mcpParseName(name)) continue;
                let args = {};
                try { args = JSON.parse(call.function.arguments || '{}'); } catch { /* UI reports malformed arguments */ }
                const approvalToken = randomUUID();
                pendingApprovals.set(approvalToken, { name, args, expires: Date.now() + 5 * 60 * 1000 });
                call.approval_token = approvalToken;
            }
            res.json({
                message: assistant,
                finishReason: payload.choices?.[0]?.finish_reason || '',
                // OpenRouter always includes usage, cost included, so the client can price a
                // whole turn without guessing from token counts.
                usage: payload.usage || null,
                // Which model actually answered, so a fallback is visible rather than silent.
                model: result.model,
                fallbackUsed: result.model !== model,
                requestId: debugContext.requestId
            });
        } catch (error) {
            recordDebugAttempt(debugContext, {
                attempt: 1, model, outcome: 'failed', httpStatus: error.name === 'TimeoutError' ? 504 : 502,
                error: error.message
            });
            noteError('chat', error.message, error.name === 'TimeoutError' ? 504 : 502);
            res.status(502).json({
                error: error.name === 'TimeoutError'
                    ? 'OpenRouter request timed out'
                    : (error.message || 'The chat request failed with no stated reason'),
                requestId: debugContext.requestId
            });
        }
    });

    // Context compaction: once a conversation is long, older turns are replaced with a
    // brief, so the model keeps the goal, the entity ids and what already changed without
    // carrying every raw tool result forever.
    app.post('/api/agent/compact', async (req, res) => {
        if (!API_KEY) return res.status(503).json({ error: 'Set openrouter_api_key in the add-on Configuration tab' });
        const model = req.body?.model;
        if (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/.test(model)) {
            return res.status(400).json({ error: 'Choose a valid model from the model list' });
        }
        let messages;
        try { messages = normalizeMessages(req.body.messages); }
        catch (error) { return res.status(400).json({ error: error.message }); }
        if (!messages.length) return res.json({ summary: '' });
        const debugContext = {
            user: sessionUser(req), conversationId: String(req.body?.conversation_id || '').slice(0, 100),
            requestId: randomUUID(), operation: 'compact'
        };
        try {
            const result = await chatCompletion(withReasoningEffort({
                messages: [
                    { role: 'system', content: COMPACT_PROMPT },
                    ...messages,
                    { role: 'user', content: 'Write the brief now, as terse notes.' }
                ]
            }, model, req.body?.reasoningEffort), model, debugContext);
            if (!result.ok) return res.status(502).json({ error: result.message, requestId: debugContext.requestId, attempts: (result.tried || []).length });
            res.json({ summary: String(result.payload.choices?.[0]?.message?.content || '').trim(), requestId: debugContext.requestId });
        } catch (error) {
            recordDebugAttempt(debugContext, {
                attempt: 1, model, outcome: 'failed', httpStatus: error.name === 'TimeoutError' ? 504 : 502,
                error: error.message
            });
            noteError('compact', error.message, error.name === 'TimeoutError' ? 504 : 502);
            res.status(502).json({ error: error.name === 'TimeoutError' ? 'OpenRouter request timed out' : (error.message || 'Compaction failed with no stated reason') });
        }
    });

    app.get('/api/agent/sessions', (req, res) => {
        const user = sessionUser(req);
        try {
            const data = readUserFile(user);
            res.json({ user, sessions: data.sessions, settings: data.settings });
        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    });

    app.put('/api/agent/settings', (req, res) => {
        const user = sessionUser(req);
        try {
            const data = readUserFile(user);
            const settings = cleanSettings({ ...data.settings, ...(req.body || {}) });
            writeUserFile(user, { sessions: data.sessions, settings });
            res.json({ ok: true, settings });
        } catch (error) {
            res.status(507).json({ error: error.message });
        }
    });

    // What is left in the OpenRouter account. /credits needs a management key; a plain
    // inference key can still read its own usage from /auth/key, so try both and report
    // which one answered.
    app.get('/api/agent/credits', async (req, res) => {
        if (!API_KEY) return res.status(503).json({ error: 'Set openrouter_api_key in the add-on Configuration tab' });
        const result = { credits: null, key: null, note: '' };
        try {
            const response = await fetch(API_ROOT + '/credits', {
                headers: { Authorization: 'Bearer ' + API_KEY },
                signal: AbortSignal.timeout(15000)
            });
            const payload = await response.json().catch(() => ({}));
            if (response.ok && payload.data) {
                const total = Number(payload.data.total_credits);
                const used = Number(payload.data.total_usage);
                result.credits = {
                    total,
                    used,
                    remaining: Number.isFinite(total) && Number.isFinite(used) ? Math.round((total - used) * 1e6) / 1e6 : null
                };
            } else {
                result.note = payload.error?.message || ('credits lookup returned ' + response.status);
            }
        } catch (error) {
            result.note = error.message;
        }
        if (!result.credits) {
            try {
                const response = await fetch(API_ROOT + '/auth/key', {
                    headers: { Authorization: 'Bearer ' + API_KEY },
                    signal: AbortSignal.timeout(15000)
                });
                const payload = await response.json().catch(() => ({}));
                if (response.ok && payload.data) {
                    result.key = {
                        label: String(payload.data.label || ''),
                        usage: Number(payload.data.usage) || 0,
                        limit: payload.data.limit === null || payload.data.limit === undefined ? null : Number(payload.data.limit),
                        freeTier: Boolean(payload.data.is_free_tier)
                    };
                }
            } catch { /* the credits note above is the more useful error */ }
        }
        res.json(result);
    });

    app.put('/api/agent/sessions/:id', (req, res) => {
        const user = sessionUser(req);
        const session = cleanSession(req.body?.session);
        if (!session || session.id !== req.params.id) return res.status(400).json({ error: 'Invalid session' });
        try {
            const list = readUserSessions(user);
            list[session.id] = session;
            writeUserSessions(user, list);
            res.json({ ok: true, id: session.id });
        } catch (error) {
            res.status(507).json({ error: error.message });
        }
    });

    app.delete('/api/agent/sessions/:id', (req, res) => {
        const user = sessionUser(req);
        try {
            const list = readUserSessions(user);
            delete list[req.params.id];
            writeUserSessions(user, list);
            res.json({ ok: true });
        } catch (error) {
            res.status(507).json({ error: error.message });
        }
    });

    app.post('/api/agent/tool', async (req, res) => {
        const { name, args, approval_token: token, approved, conversation_id: conversationId } = req.body || {};
        const gated = ['write_file', 'run_command'].includes(name) || Boolean(mcpParseName(name));
        if (gated && !AUTO_APPROVE) {
            const pending = pendingApprovals.get(token);
            if (!pending || pending.expires < Date.now() || pending.name !== name || approved !== true) {
                pendingApprovals.delete(token);
                return res.status(403).json({ error: 'This action needs a fresh approval in the chat' });
            }
            pendingApprovals.delete(token);
            try {
                if (JSON.stringify(args) !== JSON.stringify(pending.args)) return res.status(400).json({ error: 'Approved arguments changed' });
            } catch {
                return res.status(400).json({ error: 'Invalid approved arguments' });
            }
        }
        try {
            res.json(boundToolResult(await runTool(name, args), conversationId));
        } catch (error) {
            res.status(400).json({ ok: false, error: error.message });
        }
    });
}

export { register, noteError };
