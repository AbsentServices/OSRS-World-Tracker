const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const http = require('http');
const WebSocket = require('ws');
const cors = require('cors');
const path = require('path');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// Custom Webhook Filters / Endpoints
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL || '';
const DISCORD_CRASH_WEBHOOK = process.env.DISCORD_CRASH_WEBHOOK || DISCORD_WEBHOOK_URL;
const DISCORD_SPIKE_WEBHOOK = process.env.DISCORD_SPIKE_WEBHOOK || DISCORD_WEBHOOK_URL;

const DISCORD_CRASH_ROLE_ID = process.env.DISCORD_CRASH_ROLE_ID || '';
const DISCORD_SPIKE_ROLE_ID = process.env.DISCORD_SPIKE_ROLE_ID || '';

const ALERT_THRESHOLD = parseInt(process.env.ALERT_THRESHOLD || '10', 10);
const POLL_INTERVAL = parseInt(process.env.POLL_INTERVAL_MS || '30000', 10);

if (!DISCORD_WEBHOOK_URL) {
    console.warn('⚠️ Warning: DISCORD_WEBHOOK_URL is not set in .env. Discord alerts are disabled.');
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

function detectChanges(currentData) {
    const timestamp = new Date().toLocaleTimeString();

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

                if (diff >= ALERT_THRESHOLD && DISCORD_SPIKE_WEBHOOK) {
                    sendDiscordWebhook(logEntry, DISCORD_SPIKE_WEBHOOK);
                }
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

                if (DISCORD_CRASH_WEBHOOK) {
                    sendDiscordWebhook(crashEntry, DISCORD_CRASH_WEBHOOK);
                }
            }
        }
    }
}

function sendDiscordWebhook(log, webhookUrl) {
    const isCrash = log.type === 'CRASH_DROP';
    const isLogin = log.type === 'LOGIN';

    let color = 0xFFA500;
    let title = `📊 Player Update on World ${log.world}`;
    let roleId = '';

    if (isLogin) {
        color = 0x4CAF50;
        title = `📈 Player Spike on World ${log.world}`;
        roleId = DISCORD_SPIKE_ROLE_ID;
    } else if (isCrash) {
        color = 0xF44336;
        title = `🚨 Potential World Crash / Lag Drop on World ${log.world}`;
        roleId = DISCORD_CRASH_ROLE_ID;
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

app.get('/api/state', (req, res) => {
    res.json({ worlds: previousWorldData, logs: activityLogs, history: populationHistory, stats: trackerStats });
});

setInterval(fetchWorldData, POLL_INTERVAL);
fetchWorldData();

const PORT = process.env.PORT || 4000;
const HOST = process.env.HOST || '0.0.0.0';

server.listen(PORT, HOST, () => {
    console.log(`OSRS World Tracker online at http://${HOST}:${PORT}`);
});