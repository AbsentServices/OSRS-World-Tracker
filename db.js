const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

const dbDir = path.join(__dirname, 'database');
fs.mkdirSync(dbDir, { recursive: true });

const db = new Database(path.join(dbDir, 'tracker.db'));
db.pragma('journal_mode = WAL');

db.exec(`
    CREATE TABLE IF NOT EXISTS webhook_targets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        server_name TEXT NOT NULL DEFAULT 'Discord Server',
        event_type TEXT NOT NULL CHECK(event_type IN ('LOGIN', 'CRASH_DROP')),
        webhook_url TEXT NOT NULL DEFAULT '',
        role_id TEXT NOT NULL DEFAULT '',
        min_diff INTEGER NOT NULL DEFAULT 10,
        enabled INTEGER NOT NULL DEFAULT 1,
        updated_by TEXT NOT NULL DEFAULT 'system',
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
`);

// Migrate legacy single-row webhook_configs table if it exists and webhook_targets is empty
const legacyExists = db.prepare(`
    SELECT name FROM sqlite_master WHERE type='table' AND name='webhook_configs'
`).get();

const targetCount = db.prepare('SELECT COUNT(*) AS count FROM webhook_targets').get().count;

if (legacyExists && targetCount === 0) {
    const legacyRows = db.prepare('SELECT * FROM webhook_configs').all();
    const migrateStmt = db.prepare(`
        INSERT INTO webhook_targets (server_name, event_type, webhook_url, role_id, min_diff, enabled, updated_by, updated_at)
        VALUES (@server_name, @event_type, @webhook_url, @role_id, @min_diff, @enabled, @updated_by, @updated_at)
    `);
    const migrateTx = db.transaction((rows) => {
        for (const r of rows) {
            if (r.webhook_url || r.role_id) {
                migrateStmt.run({
                    server_name: 'Primary Server',
                    event_type: r.event_type,
                    webhook_url: r.webhook_url || '',
                    role_id: r.role_id || '',
                    min_diff: r.min_diff || (r.event_type === 'CRASH_DROP' ? 25 : 10),
                    enabled: r.enabled ?? 1,
                    updated_by: r.updated_by || 'migrated',
                    updated_at: r.updated_at || new Date().toISOString()
                });
            }
        }
    });
    migrateTx(legacyRows);
}

// Seed from .env only when there are still no targets in the database
const afterMigrateCount = db.prepare('SELECT COUNT(*) AS count FROM webhook_targets').get().count;
if (afterMigrateCount === 0) {
    const seedStmt = db.prepare(`
        INSERT INTO webhook_targets (server_name, event_type, webhook_url, role_id, min_diff, enabled, updated_by)
        VALUES (@server_name, @event_type, @webhook_url, @role_id, @min_diff, @enabled, 'env-seed')
    `);

    const initialSeeds = [
        {
            server_name: 'Default Spike Server',
            event_type: 'LOGIN',
            webhook_url: process.env.DISCORD_SPIKE_WEBHOOK || process.env.DISCORD_WEBHOOK_URL || '',
            role_id: process.env.DISCORD_SPIKE_ROLE_ID || '',
            min_diff: parseInt(process.env.ALERT_THRESHOLD || '10', 10),
            enabled: 1
        },
        {
            server_name: 'Default Crash Server',
            event_type: 'CRASH_DROP',
            webhook_url: process.env.DISCORD_CRASH_WEBHOOK || process.env.DISCORD_WEBHOOK_URL || '',
            role_id: process.env.DISCORD_CRASH_ROLE_ID || '',
            min_diff: 25,
            enabled: 1
        }
    ].filter((row) => row.webhook_url);

    const seedMany = db.transaction((rows) => {
        for (const row of rows) seedStmt.run(row);
    });
    seedMany(initialSeeds);
}

function getAllTargets() {
    return db.prepare('SELECT * FROM webhook_targets ORDER BY event_type ASC, id ASC').all();
}

function getTargetById(id) {
    return db.prepare('SELECT * FROM webhook_targets WHERE id = ?').get(id);
}

function getEnabledTargetsByEvent(eventType) {
    return db.prepare(`
        SELECT * FROM webhook_targets
        WHERE event_type = ? AND enabled = 1 AND webhook_url != ''
        ORDER BY id ASC
    `).all(eventType);
}

function createTarget({ server_name, event_type, webhook_url, role_id, min_diff, enabled, updated_by }) {
    const info = db.prepare(`
        INSERT INTO webhook_targets (server_name, event_type, webhook_url, role_id, min_diff, enabled, updated_by, updated_at)
        VALUES (@server_name, @event_type, @webhook_url, @role_id, @min_diff, @enabled, @updated_by, CURRENT_TIMESTAMP)
    `).run({
        server_name: (server_name || 'Discord Server').trim(),
        event_type,
        webhook_url: (webhook_url || '').trim(),
        role_id: (role_id || '').trim(),
        min_diff: Math.max(1, parseInt(min_diff, 10) || 1),
        enabled: enabled === false || enabled === 0 ? 0 : 1,
        updated_by: (updated_by || 'admin').trim()
    });

    return getTargetById(info.lastInsertRowid);
}

function updateTarget(id, { server_name, event_type, webhook_url, role_id, min_diff, enabled, updated_by }) {
    db.prepare(`
        UPDATE webhook_targets
        SET server_name = @server_name,
            event_type = @event_type,
            webhook_url = @webhook_url,
            role_id = @role_id,
            min_diff = @min_diff,
            enabled = @enabled,
            updated_by = @updated_by,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = @id
    `).run({
        id,
        server_name: (server_name || 'Discord Server').trim(),
        event_type,
        webhook_url: (webhook_url || '').trim(),
        role_id: (role_id || '').trim(),
        min_diff: Math.max(1, parseInt(min_diff, 10) || 1),
        enabled: enabled ? 1 : 0,
        updated_by: (updated_by || 'admin').trim()
    });

    return getTargetById(id);
}

function deleteTarget(id) {
    const info = db.prepare('DELETE FROM webhook_targets WHERE id = ?').run(id);
    return info.changes > 0;
}

module.exports = {
    getAllTargets,
    getTargetById,
    getEnabledTargetsByEvent,
    createTarget,
    updateTarget,
    deleteTarget
};