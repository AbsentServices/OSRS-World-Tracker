const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const http = require('http');
const WebSocket = require('ws');
const cors = require('cors');
const path = require('path');
require('dotenv').config();

const {
    getAllTargets,
    getEnabledTargetsByEvent,
    createTarget,
    updateTarget,
    deleteTarget
} = require('./db');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const POLL_INTERVAL = parseInt(process.env.POLL_INTERVAL_MS || '30000', 10);
const ADMIN_API_KEY = process.env.ADMIN_API_KEY || '';

if (!ADMIN_API_KEY) {
    console.warn('⚠️ Warning: ADMIN_API_KEY is not set in .env. Admin webhook routes are disabled.');
}

let previousWorldData = {};
let activityLogs = [];
let populationHistory = [];
let currentStatDate = new Date().toDateString();

function createFreshStats() {
    return {
        allTimePeakPlayers: 0,
        peakTimestamp: 'None',
        quietestWorldToday: { id: 'None', players: 9999, activity: '' },
        mostVolatileWorld: { id: 'None', netChange: 0, activity: '' }
    };
}

let trackerStats = createFreshStats();

const webhookQueue = [];
let isProcessingQueue = false;

async function processWebhookQueue() {
    if (isProcessingQueue || webhookQueue.length === 0) return;
    isProcessingQueue = true;

    while (webhookQueue.length > 0) {
        const { url, payload } = webhookQueue.shift();
        if (!url) continue;
        try {
            await axios.post(url, payload);
        } catch (err) {
            if (err.response?.status === 429) {
                const retryAfter = (err.response.data?.retry_after || 1) * 1000;
                webhookQueue.unshift({ url, payload });
                await new Promise(resolve => setTimeout(resolve, retryAfter));
                continue;
            }
            console.error('Failed to dispatch Discord webhook:', err.message);
        }
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    isProcessingQueue = false;
}

const F2P_WORLDS = new Set([
    301, 308, 316, 326, 335, 371, 372, 379, 380, 381, 382, 383, 384, 385,
    393, 394, 433, 434, 435, 436, 437, 469, 475, 476, 483, 501, 562, 563, 571
]);

const HCW_WORLDS = new Set([
    634, 635, 636, 637, 638, 639, 640, 641, 643, 644, 645, 646, 647, 648, 649, 650, 651, 652, 653,
    654, 655, 656, 657, 658, 659, 669, 670, 671, 672, 673, 674
]);

const SPEEDRUNNING_WORLDS = new Set([576, 540, 502, 549, 568]);
const DMM_WORLDS = new Set([345]);

async function fetchWorldData() {
    try {
        const response = await axios.get('https://oldschool.runescape.com/slu?order=WmpLA', {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
            timeout: 10000
        });

        const $ = cheerio.load(response.data);
        const currentData = {};

        $('table tr').each((_, row) => {
            const cells = $(row).find('td');
            if (cells.length < 5) return;

            const worldCellText = $(cells[0]).text().trim();
            const typeText = $(cells[3]).text().trim().toLowerCase();
            const activityText = $(cells[4]).text().trim().toLowerCase();

            if (typeText.includes('free')) return;
            if (typeText.includes('hardcore world') || activityText.includes('hardcore')) return;

            const worldIdMatch = worldCellText.match(/\d+/);
            if (worldIdMatch) {
                let rawId = parseInt(worldIdMatch[0], 10);
                const worldId = rawId < 300 ? rawId + 300 : rawId;

                if (F2P_WORLDS.has(worldId) || HCW_WORLDS.has(worldId) || SPEEDRUNNING_WORLDS.has(worldId) || DMM_WORLDS.has(worldId)) return;

                const players = parseInt($(cells[1]).text().trim().replace(/,/g, ''), 10) || 0;
                const rawActivityText = $(cells[4]).text().trim();

                currentData[worldId] = {
                    players,
                    location: $(cells[2]).text().trim() || 'Unknown',
                    activity: rawActivityText === '-' ? 'Standard' : (rawActivityText || 'Standard'),
                    type: $(cells[3]).text().trim() || 'Members'
                };
            }
        });

        if (Object.keys(currentData).length === 0) {
            console.warn('Scraper warning: No world rows found on the page.');
            return;
        }

        detectChanges(currentData);
        updateHistoryAndLeaderboards(currentData);
        previousWorldData = currentData;
    } catch (error) {
        console.error('Error querying OSRS servers:', error.message);
    }
}

function updateHistoryAndLeaderboards(currentData) {
    const today = new Date().toDateString();
    if (today !== currentStatDate) {
        currentStatDate = today;
        trackerStats = createFreshStats();
    }

    const totalPlayers = Object.values(currentData).reduce((acc, w) => acc + w.players, 0);
    const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    if (totalPlayers > trackerStats.allTimePeakPlayers) {
        trackerStats.allTimePeakPlayers = totalPlayers;
        trackerStats.peakTimestamp = timestamp;
    }

    let quietest = { id: 'None', players: 9999, activity: '' };
    for (const [id, data] of Object.entries(currentData)) {
        if (data.players < quietest.players && data.players > 0) {
            quietest = { id, players: data.players, activity: data.activity };
        }
    }
    trackerStats.quietestWorldToday = quietest;

    populationHistory.push({ time: timestamp, total: totalPlayers });
    if (populationHistory.length > 50) populationHistory.shift();
}

function dispatchToMatchingTargets(logEntry, targets, magnitude) {
    for (const target of targets) {
        if (magnitude >= target.min_diff) {
            sendDiscordWebhook(logEntry, target.webhook_url, target.role_id);
        }
    }
}

function detectChanges(currentData) {
    const timestamp = new Date().toLocaleTimeString();
    const spikeTargets = getEnabledTargetsByEvent('LOGIN');
    const crashTargets = getEnabledTargetsByEvent('CRASH_DROP');

    for (const [worldId, data] of Object.entries(currentData)) {
        if (previousWorldData[worldId]) {
            const prevCount = previousWorldData[worldId].players;
            const diff = data.players - prevCount;

            if (Math.abs(diff) > Math.abs(trackerStats.mostVolatileWorld.netChange)) {
                trackerStats.mostVolatileWorld = { id: worldId, netChange: Math.abs(diff), activity: data.activity };
            }

            if (diff >= 5) {
                const logEntry = {
                    timestamp,
                    world: worldId,
                    location: data.location,
                    type: 'LOGIN',
                    count: diff,
                    total: data.players,
                    activity: data.activity
                };

                activityLogs.unshift(logEntry);
                if (activityLogs.length > 200) activityLogs.pop();

                broadcast({ type: 'WORLD_UPDATE', data: logEntry, currentData, history: populationHistory, stats: trackerStats });
                dispatchToMatchingTargets(logEntry, spikeTargets, diff);
            }

            if (diff <= -25) {
                const crashEntry = {
                    timestamp,
                    world: worldId,
                    location: data.location,
                    type: 'CRASH_DROP',
                    count: Math.abs(diff),
                    total: data.players,
                    activity: data.activity
                };

                activityLogs.unshift(crashEntry);
                if (activityLogs.length > 200) activityLogs.pop();

                broadcast({ type: 'WORLD_UPDATE', data: crashEntry, currentData, history: populationHistory, stats: trackerStats });
                dispatchToMatchingTargets(crashEntry, crashTargets, Math.abs(diff));
            }
        }
    }
}

function sendDiscordWebhook(log, webhookUrl, roleId = '') {
    const isCrash = log.type === 'CRASH_DROP';
    const isLogin = log.type === 'LOGIN';

    let color = 0xFFA500;
    let title = `📊 Player Update on World ${log.world}`;
    if (isLogin) {
        color = 0x4CAF50;
        title = `📈 Player Spike on World ${log.world}`;
    } else if (isCrash) {
        color = 0xF44336;
        title = `🚨 Potential World Crash / Lag Drop on World ${log.world}`;
    }

    const payload = {
        username: 'OSRS World Monitor',
        avatar_url: 'https://oldschool.runescape.wiki/images/f/f6/Coins_detail.png',
        ...(roleId ? {
            content: `<@&${roleId}>`,
            allowed_mentions: { roles: [roleId] }
        } : {}),
        embeds: [{
            title,
            description: `A net change of **${isLogin ? '+' : '-'}${log.count} player(s)** was detected.`,
            color,
            fields: [
                { name: 'World', value: `World ${log.world}`, inline: true },
                { name: 'Location', value: log.location || 'Unknown', inline: true },
                { name: 'New Population', value: `${log.total} / 2000`, inline: true },
                { name: 'Activity', value: log.activity || 'Standard', inline: true }
            ],
            footer: { text: 'OSRS Tracker Alert System' },
            timestamp: new Date().toISOString()
        }]
    };

    webhookQueue.push({ url: webhookUrl, payload });
    processWebhookQueue();
}

function broadcast(payload) {
    wss.clients.forEach(client => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify(payload));
        }
    });
}

function requireAdmin(req, res, next) {
    if (!ADMIN_API_KEY) {
        return res.status(503).json({ error: 'ADMIN_API_KEY is not configured in .env' });
    }
    const token = req.headers['admin-key'] || req.headers['x-admin-key'];
    if (token !== ADMIN_API_KEY) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    next();
}

app.get('/api/state', (req, res) => {
    res.json({ worlds: previousWorldData, logs: activityLogs, history: populationHistory, stats: trackerStats });
});

app.get('/api/admin/webhooks', requireAdmin, (req, res) => {
    res.json({ targets: getAllTargets() });
});

app.post('/api/admin/webhooks', requireAdmin, (req, res) => {
    const { server_name, event_type, webhook_url, role_id, min_diff, enabled, updated_by } = req.body || {};
    if (!['LOGIN', 'CRASH_DROP'].includes(event_type)) {
        return res.status(400).json({ error: 'Invalid event_type' });
    }
    if (!webhook_url || !webhook_url.trim()) {
        return res.status(400).json({ error: 'webhook_url is required' });
    }
    const created = createTarget({ server_name, event_type, webhook_url, role_id, min_diff, enabled, updated_by });
    res.status(201).json({ target: created });
});

app.put('/api/admin/webhooks/:id', requireAdmin, (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: 'Invalid target id' });
    }
    const { server_name, event_type, webhook_url, role_id, min_diff, enabled, updated_by } = req.body || {};
    if (!['LOGIN', 'CRASH_DROP'].includes(event_type)) {
        return res.status(400).json({ error: 'Invalid event_type' });
    }
    const updated = updateTarget(id, { server_name, event_type, webhook_url, role_id, min_diff, enabled, updated_by });
    if (!updated) {
        return res.status(404).json({ error: 'Target not found' });
    }
    res.json({ target: updated });
});

app.delete('/api/admin/webhooks/:id', requireAdmin, (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: 'Invalid target id' });
    }
    const deleted = deleteTarget(id);
    if (!deleted) {
        return res.status(404).json({ error: 'Target not found' });
    }
    res.json({ deleted: true, id });
});

setInterval(fetchWorldData, POLL_INTERVAL);
fetchWorldData();

const PORT = process.env.PORT || 4000;
const HOST = process.env.HOST || '0.0.0.0';

server.listen(PORT, HOST, () => {
    console.log(`OSRS World Tracker online at http://${HOST}:${PORT}`);
});