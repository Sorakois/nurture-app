const express = require('express');
const helmet = require('helmet');
const validator = require('validator');
const xss = require('xss');
const mongoose = require('mongoose');
const axios = require('axios');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const Game = require('./models/Game');
const User = require('./models/User');
const Contribution = require('./models/Contribution');
const { verifyKeyMiddleware, InteractionType, InteractionResponseType } = require('discord-interactions');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

// ============================================================================
// WEIGHTED CONTRIBUTION POINTS CONFIG
// Editing doesn't affect scores already in the databsae - only future contributions.
// ============================================================================
const POINT_WEIGHTS = {
    RATE_GAME: 1,              // Rating a game (awarded once per game per user)
    CREATE_GAME: 2,            // Suggesting a brand new game
    EDIT_GAME_INFO: 2,         // Updating trailer, age rating, tags, overview, or redeem URL
    CREATE_GUIDE: 2,           // Adding a new Guide or Tool
    EDIT_GUIDE: 2,             // Editing an existing Guide or Tool
    CREATE_MOD: 2,             // Adding a new Mod
    EDIT_MOD: 2,               // Editing an existing Mod
    CREATE_ASSET: 2,           // Adding Raw Assets
    EDIT_ASSET: 2,             // Editing Raw Assets
    CREATE_COMMUNITY: 2,       // Adding a Community link
    EDIT_COMMUNITY: 2,         // Editing a Community link
    CREATE_COUPON: 2,          // Adding a live Coupon Code
    REPORT_EXPIRED_COUPON: 2,  // Flagging an expired Coupon Code
    CREATE_SUBPAGETAG: 1,      // Suggesting a new Subpage Filter Tag
    CREATE_LORE: 2,            // Adding a Lore link/resource
    EDIT_LORE: 2,              // Editing a Lore link/resource
    CREATE_LORECHAPTER: 3,     // Suggesting a Story Master Chapter
    CREATE_LORENODE: 2,        // Adding a Story Master Chronological Node
    EDIT_LORENODE: 2,          // Editing a Story Master Node
    CREATE_LOREEDGE: 1,        // Connecting two Story Master Nodes (Edge)
    EDIT_PROFILEAVATAR: 0,
    CREATE_PROFILEAVATAR: 0,
    DEFAULT: 2                 // Fallback for any other approved action
};

// ============================================================================
// SUGGESTION RATE LIMITS (Persisted in MongoDB — Survives Serverless Cold Starts)
// ============================================================================
const CONTRIBUTION_LIMITS = {
    COOLDOWN_MS: 30 * 1000,      // 30 seconds between individual submissions
    MAX_PENDING_PER_USER: 8,     // Max unreviewed pending items in the Discord queue
    MAX_DAILY_PER_USER: 25       // Max total submissions per rolling 24-hour window
};

const isStaffExempt = (discordId) => {
    const raw = process.env.ADMIN_DISCORD_IDS || '';
    if (!raw || !discordId) return false;
    return raw.split(',').map(s => s.trim()).includes(String(discordId));
};

// Remove strict Mongoose enum validation on Contribution.itemCategory so Coupon, SubpageTag & Lore categories never fail
if (Contribution.schema && Contribution.schema.path('itemCategory')) {
    Contribution.schema.path('itemCategory').enumValues = [];
    Contribution.schema.path('itemCategory').validators = [];
}

const getContributionPoints = (contribution) => {
    const action = (contribution.actionType || 'EDIT').toUpperCase();
    const cat = (contribution.itemCategory || '').toUpperCase();
    const hasCode = Boolean(contribution.data && contribution.data.code);

    if (cat === 'COUPON' || hasCode) {
        return action === 'DELETE' ? POINT_WEIGHTS.REPORT_EXPIRED_COUPON : POINT_WEIGHTS.CREATE_COUPON;
    }
    if (cat === 'GAME' || cat === 'OVERVIEW') {
        return action === 'CREATE' ? POINT_WEIGHTS.CREATE_GAME : POINT_WEIGHTS.EDIT_GAME_INFO;
    }
    const key = `${action}_${cat}`;
    return POINT_WEIGHTS[key] !== undefined ? POINT_WEIGHTS[key] : POINT_WEIGHTS.DEFAULT;
};

const app = express();

// 1. Permanently terminate any legacy EventSource('/api/stream') clients (HTTP 204 stops browser retries forever)
app.get('/api/stream', (req, res) => {
    res.status(204).end();
});

// 2. Ultra-Fast In-Memory IP Rate Limiter (Runs BEFORE MongoDB or JSON parsing to block spam/bot testing in <0.1ms)
const ipRateWindows = new Map();
const RATE_WINDOW_MS = 60 * 1000;
const MAX_GET_PER_MIN = 45;
const MAX_POST_PER_MIN = 8;

app.use('/api', (req, res, next) => {
    if (req.path === '/interactions' || req.path === '/cron/sync-updates') return next();
    const forwarded = req.headers['x-forwarded-for'];
    const ip = forwarded ? String(forwarded).split(',')[0].trim() : (req.socket?.remoteAddress || 'unknown');
    const now = Date.now();

    let record = ipRateWindows.get(ip);
    if (!record || (now - record.start) > RATE_WINDOW_MS) {
        record = { start: now, getCount: 0, postCount: 0 };
        ipRateWindows.set(ip, record);
    }

    if (req.method === 'POST') {
        record.postCount++;
        if (record.postCount > MAX_POST_PER_MIN) {
            return res.status(429).json({ error: 'Rate limit exceeded. Please slow down and wait a minute.' });
        }
    } else {
        record.getCount++;
        if (record.getCount > MAX_GET_PER_MIN) {
            return res.status(429).json({ error: 'Too many requests from your IP. Please wait a minute.' });
        }
    }

    // Periodically prune old IPs so the Map never grows in memory
    if (ipRateWindows.size > 500) {
        for (const [k, v] of ipRateWindows.entries()) {
            if (now - v.start > RATE_WINDOW_MS) ipRateWindows.delete(k);
        }
    }
    next();
});

// 3. Serverless-optimized MongoDB connection
const connectDB = async () => {
    if (mongoose.connection.readyState >= 1) return;
    await mongoose.connect(process.env.MONGODB_URI, { 
        serverSelectionTimeoutMS: 4000,
        maxPoolSize: 4
    });
};

// Lightweight In-Memory Cache (persists across warm Vercel invocations)
const memCache = new Map();
const getCached = (key) => {
    const entry = memCache.get(key);
    if (entry && Date.now() < entry.expiresAt) return entry.data;
    return null;
};
const setCached = (key, data, ttlSeconds = 60) => {
    memCache.set(key, { data, expiresAt: Date.now() + ttlSeconds * 1000 });
};
const clearGameCache = (gameId = null) => {
    memCache.delete('all_games');
    memCache.delete('global_lb');
    if (gameId) {
        memCache.delete(`game_${gameId}`);
        memCache.delete(`game_lb_${gameId}`);
        memCache.delete(`game_seo_${gameId}`);
    }
};

app.use(cookieParser());

// 4. CRITICAL FIX: Skip express.json() & express.urlencoded() on /api/interactions so verifyKeyMiddleware receives a raw Buffer!
app.use((req, res, next) => {
    if (req.path === '/api/interactions') return next();
    express.json({ limit: '10mb' })(req, res, next);
});
app.use((req, res, next) => {
    if (req.path === '/api/interactions') return next();
    express.urlencoded({ extended: true, limit: '10mb' })(req, res, next);
});

const CANONICAL_ORIGIN = 'https://nurture.how';

const isCrawlerBot = (ua = '') => /Googlebot|Google-InspectionTool|GoogleOther|Storebot-Google|AdsBot-Google|APIs-Google|Bingbot|Slurp|DuckDuckBot|Baiduspider|YandexBot|Applebot|OAI-SearchBot|PerplexityBot|Discordbot|Twitterbot|Slackbot|facebookexternalhit|LinkedInBot|WhatsApp|TelegramBot|embedly|Pinterest/i.test(ua);

const safeJsonLd = (obj) => JSON.stringify(obj).replace(/</g, '\\u003c');

// 5. Only connect to MongoDB when a route actually needs database access
app.use(async (req, res, next) => {
    const p = req.path;
    if (p === '/api/point-weights' || p === '/robots.txt' || p === '/auth/discord' || p === '/auth/logout') {
        return next();
    }
    // Skip DB on / and /profile/:id for regular browsers (they load from localStorage/API)
    if ((p === '/' || p.startsWith('/profile/')) && !isCrawlerBot(req.headers['user-agent'])) {
        return next();
    }
    if ((p === '/api/auth/me' || p === '/api/mailbox') && !req.cookies.nurture_session) {
        return p === '/api/auth/me'
            ? res.status(200).json({ authenticated: false })
            : res.status(401).json({ error: 'Unauthorized' });
    }
    try {
        await connectDB();
        next();
    } catch (err) {
        console.error("Database connection error:", err);
        res.status(500).json({ error: "Database connection failed" });
    }
});

// Security middleware
app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false
}));

// Input validation
const validateInput = {
    // Only use xss() to strip malicious tags. Do NOT use validator.escape() as it ruins image URLs.
    sanitizeString: (str) => xss(str || ''),
    isValidSearch: (term) => validator.isLength(term || '', { min: 1, max: 100 })
};

// Helper to check if a game has extended data for sorting
const hasGameData = (game) => {
    return !!(game.overview_text || (game.guides && game.guides.length) || (game.assets && game.assets.length) || (game.communities && game.communities.length) || (game.lore && game.lore.length) || (game.mods && game.mods.length) || game.trailer_id || game.ratings);
};
// Helper to strip empty arrays so the frontend properly grays out inactive games
const cleanEmptyArrays = (game) => {
    if (game.guides && game.guides.length === 0) delete game.guides;
    if (game.assets && game.assets.length === 0) delete game.assets;
    if (game.communities && game.communities.length === 0) delete game.communities;
    if (game.lore && game.lore.length === 0) delete game.lore;
    if (game.mods && game.mods.length === 0) delete game.mods;
    if (game.mini_focuses && game.mini_focuses.length === 0) delete game.mini_focuses;
    return game;
};

// Extracts an 11-character YouTube Video ID from any YouTube URL or raw ID string
const extractYouTubeId = (input) => {
    if (!input || typeof input !== 'string') return '';
    const trimmed = input.trim();
    if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;
    const match = trimmed.match(/(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/(?:watch\?.*v=|embed\/|v\/|shorts\/))([a-zA-Z0-9_-]{11})/);
    return match ? match[1] : '';
};

// Converts raw contribution data into a clean, non-technical summary for Discord & User Mailboxes
const resolveAbsoluteHttpsUrl = (rawUrl) => {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) return '';
    if (/^https:\/\//i.test(trimmed)) return trimmed;
    if (trimmed.startsWith('/')) return `${CANONICAL_ORIGIN}${trimmed}`;
    return '';
};

const resolveUserDiscordAvatarUrl = (user) => {
    if (!user) return `${CANONICAL_ORIGIN}/Assets/placeholder_pfp.webp`;
    if (user.customAvatar && /^https:\/\//i.test(user.customAvatar)) return user.customAvatar;
    if (user.avatar && /^https:\/\//i.test(user.avatar)) return user.avatar;
    if (user.avatar && user.discordId) {
        return `https://cdn.discordapp.com/avatars/${user.discordId}/${user.avatar}.png?size=256`;
    }
    return `${CANONICAL_ORIGIN}/Assets/placeholder_pfp.webp`;
};

const CONTRIB_LABEL_MAP = {
    name: 'Game Name',
    title: 'Title',
    developer: 'Developer',
    code: 'Coupon Code',
    rewards: 'Rewards',
    url: 'Link',
    download_url: 'Download Link',
    wiki_url: 'Mod Wiki Link',
    redeem_portal_url: 'Redemption Page Link',
    redeem_codes_url: 'Codes List Link',
    twitter_url: 'Official X / Twitter',
    youtube_channel_url: 'Official YouTube Channel',
    author: 'Author / Info',
    category: 'Category',
    platform: 'Platform',
    platform_tag: 'Platform',
    type: 'Format / Type',
    version: 'Version',
    targetMod: 'For Mod / Modpack',
    overview_text: 'Overview Text',
    new_player_guide: 'New Player Guide Video',
    new_player_video_id: 'New Player Video ID',
    trailer_id: 'Trailer Video ID',
    age: 'Age Rating (ESRB)',
    tags: 'Tags',
    banner_url: 'Game Icon',
    commitMessage: 'Contributor Note',
    chapterTitle: 'Chapter Title',
    description: 'Description',
    coverIcon: 'Chapter Icon',
    eraLabel: 'Time Period / Era',
    timeOrder: 'Chronological Row (1 = Oldest)',
    parallelSlot: 'Horizontal Slot',
    summary: 'Lore Summary',
    characters: 'Related Characters / Factions',
    fromTitle: 'From Event (Older)',
    toTitle: 'To Event (Newer / Concurrent)',
    relationLabel: 'Connection Label'
};

// Converts raw contribution data into a clean, non-technical summary for Discord & User Mailboxes
const formatContributionHumanReadable = (category, action, target, data, { forDiscord = false } = {}) => {
    if (!data || typeof data !== 'object') return 'No additional details.';

    const ignoredKeys = new Set([
        'id', 'platform', 'type', 'version',
        'latest_version', 'last_major_update_date', 'latest_update_images',
        'banner_url', 'customAvatar'
    ]);
    const lines = [];

    for (const [key, rawVal] of Object.entries(data)) {
        if (ignoredKeys.has(key) || rawVal === undefined || rawVal === null || rawVal === '') continue;
        if (Array.isArray(rawVal) && rawVal.length === 0) continue;

        let valStr = Array.isArray(rawVal) ? rawVal.join(', ') : String(rawVal).replace(/\\n/g, '\n').trim();
        if (!valStr) continue;
        if (valStr.length > 350) valStr = valStr.substring(0, 350) + '...';

        const friendlyLabel = CONTRIB_LABEL_MAP[key] || (key.charAt(0).toUpperCase() + key.slice(1).replace(/_/g, ' '));
        lines.push(`• **${friendlyLabel}:** ${valStr}`);
    }

    // Do not print a raw "[View Image]" link in Discord (Discord renders the image directly in embed.image)
    if (!forDiscord && data.banner_url) {
        lines.push('• **Game Icon:** Updated artwork attached');
    }

    return lines.length > 0 ? lines.join('\n') : `• **Target:** ${target || category}`;
};

// Builds a Discord ```diff``` block (Red '-' = removed/old, Green '+' = added/new) for EDIT submissions
const buildEditDiffBlock = (existingGame, category, targetIdentifier, newData) => {
    if (!existingGame || !newData || typeof newData !== 'object') return '';

    const normVal = (v) => {
        if (v === undefined || v === null) return '';
        if (Array.isArray(v)) return v.map(x => String(x).trim()).filter(Boolean).join(', ');
        return String(v).replace(/\r\n/g, '\n').replace(/\\n/g, '\n').trim();
    };

    const sanitizeDiffLine = (str) => String(str || '').replace(/```/g, "'''");

    const diffLines = [];
    const pushFieldDiff = (label, oldRaw, newRaw) => {
        const oldStr = normVal(oldRaw);
        const newStr = normVal(newRaw);
        if (oldStr === newStr) return;

        diffLines.push(`[${sanitizeDiffLine(label)}]`);

        const isMultiLine = oldStr.includes('\n') || newStr.includes('\n');
        if (!isMultiLine) {
            if (oldStr) diffLines.push(`- ${sanitizeDiffLine(oldStr)}`);
            if (newStr) diffLines.push(`+ ${sanitizeDiffLine(newStr)}`);
            return;
        }

        // Line-by-line diff for multi-line paragraphs (e.g. Overview Text or Lore Summary)
        const oldLines = oldStr ? oldStr.split('\n').map(l => l.trim()).filter(Boolean) : [];
        const newLines = newStr ? newStr.split('\n').map(l => l.trim()).filter(Boolean) : [];
        const newSet = new Set(newLines);
        const oldSet = new Set(oldLines);

        oldLines.forEach(line => {
            if (!newSet.has(line)) diffLines.push(`- ${sanitizeDiffLine(line)}`);
        });
        newLines.forEach(line => {
            if (!oldSet.has(line)) diffLines.push(`+ ${sanitizeDiffLine(line)}`);
        });
    };

    const cat = String(category || '');

    if (cat === 'Game' || cat === 'Overview') {
        const gameFields = [
            ['overview_text', existingGame.overview_text],
            ['new_player_guide', existingGame.new_player_guide || existingGame.new_player_video_id],
            ['redeem_portal_url', existingGame.redeem_portal_url],
            ['redeem_codes_url', existingGame.redeem_codes_url],
            ['twitter_url', existingGame.twitter_url],
            ['trailer_id', existingGame.trailer_id],
            ['youtube_channel_url', existingGame.youtube_channel_url],
            ['age', existingGame.ratings?.age],
            ['banner_url', existingGame.banner_url]
        ];

        gameFields.forEach(([key, oldVal]) => {
            if (newData[key] !== undefined && newData[key] !== '') {
                pushFieldDiff(CONTRIB_LABEL_MAP[key] || key, oldVal, newData[key]);
            }
        });

        if (Array.isArray(newData.tags) && newData.tags.length > 0) {
            pushFieldDiff('Tags', existingGame.tags || [], newData.tags);
        } else if (newData.platform_tag) {
            const oldPlat = (Array.isArray(existingGame.tags) ? existingGame.tags : [])
                .find(t => t === 'PC+Mobile' || t === 'PC' || t === 'Mobile') || 'Mobile';
            pushFieldDiff('Platform', oldPlat, newData.platform_tag);
        }
    } else if (cat === 'LoreNode') {
        const nodes = Array.isArray(existingGame.story_master?.nodes) ? existingGame.story_master.nodes : [];
        const existingNode = nodes.find(n => n.id === targetIdentifier || n.title === targetIdentifier);
        if (existingNode) {
            const nodeFields = [
                ['title', existingNode.title],
                ['eraLabel', existingNode.eraLabel],
                ['timeOrder', existingNode.timeOrder],
                ['parallelSlot', existingNode.parallelSlot],
                ['characters', existingNode.characters],
                ['summary', existingNode.summary],
                ['url', existingNode.sourceUrl || existingNode.url]
            ];
            nodeFields.forEach(([key, oldVal]) => {
                if (newData[key] !== undefined) {
                    pushFieldDiff(CONTRIB_LABEL_MAP[key] || key, oldVal, newData[key]);
                }
            });
        }
    } else {
        const lowerCat = cat.toLowerCase();
        const catKey = lowerCat === 'community' ? 'communities' : (lowerCat === 'lore' ? 'lore' : `${lowerCat}s`);
        const arr = Array.isArray(existingGame[catKey]) ? existingGame[catKey] : [];
        const existingItem = arr.find(item =>
            item._id?.toString() === targetIdentifier ||
            item.title === targetIdentifier ||
            item.name === targetIdentifier ||
            item.code === targetIdentifier
        );

        if (existingItem) {
            const fieldsByCat = {
                Guide: ['title', 'url', 'category', 'targetMod'],
                Asset: ['title', 'url', 'type'],
                Community: ['title', 'url', 'platform'],
                Lore: ['title', 'url', 'category'],
                Mod: ['title', 'url', 'category', 'version', 'wiki_url'],
                Coupon: ['code', 'rewards']
            };
            const keysToCheck = fieldsByCat[cat] || ['title', 'url', 'author'];
            keysToCheck.forEach(key => {
                if (newData[key] !== undefined) {
                    const oldVal = key === 'title'
                        ? (existingItem.title || existingItem.name)
                        : (key === 'url' ? (existingItem.url || existingItem.download_url) : existingItem[key]);
                    pushFieldDiff(CONTRIB_LABEL_MAP[key] || key, oldVal, newData[key]);
                }
            });
        }
    }

    if (diffLines.length === 0) return '';

    let rawDiff = diffLines.join('\n');
    if (rawDiff.length > 2600) {
        rawDiff = rawDiff.substring(0, 2600) + '\n... (diff truncated)';
    }
    return `**Changes (Old vs. New):**\n\`\`\`diff\n${rawDiff}\n\`\`\``;
};

// Ensures every game has at least the 'Mobile' platform tag if no platform tag is present
const ensureDefaultMobileTag = async (games) => {
    const bulkOps = [];
    games.forEach(g => {
        if (!Array.isArray(g.tags)) g.tags = [];
        const hasPlatform = g.tags.some(t => t === 'PC' || t === 'Mobile' || t === 'PC+Mobile');
        if (!hasPlatform) {
            g.tags.unshift('Mobile');
            if (g.id) {
                bulkOps.push({
                    updateOne: {
                        filter: { id: g.id },
                        update: { $set: { tags: g.tags } }
                    }
                });
            }
        }
    });
    if (bulkOps.length > 0) {
        try { await Game.collection.bulkWrite(bulkOps, { ordered: false }); } catch (e) {}
    }
};

const parseMajorMinor = (ver = '') => {
    const parts = String(ver || '').trim().split('.').map(p => parseInt(p.replace(/\D/g, ''), 10)).filter(n => !isNaN(n));
    if (parts.length === 0) return null;
    return [parts[0], parts[1] || 0];
};

const isNewerMajorMinor = (newVer, oldVer) => {
    const n = parseMajorMinor(newVer);
    const o = parseMajorMinor(oldVer);
    if (!n) return false;
    if (!o) return true;
    return n[0] > o[0] || (n[0] === o[0] && n[1] > o[1]);
};

// --- APP STORE MAJOR UPDATE DETECTOR (EXCLUDES TINY HOTFIXES ON SAME MINOR VERSION) ---
const isMajorAppStoreUpdate = (appData, previousVersion = '') => {
    if (!appData || !appData.currentVersionReleaseDate) return false;
    const version = (appData.version || '').trim();
    const notes = (appData.releaseNotes || '').trim();

    // Always accept if the major or minor version incremented (e.g. 4.6.x -> 4.7.x)
    if (previousVersion && isNewerMajorMinor(version, previousVersion)) {
        return true;
    }

    const bugFixOnlyRegex = /^(?:[-•*]\s*)?(?:minor\s+|various\s+|general\s+)?(?:bug\s*fix(?:es)?|issue\s*fix(?:es)?|fixed\s+(?:an?\s+|some\s+)?(?:bug|issue|crash|error)s?|stability\s+improvements?|performance\s+improvements?|optimization|text\s+fixes)(?:\s+and\s+(?:stability|performance|minor)\s+improvements?)*[\s.!]*$/i;
    const hasContentKeywords = /\b(new|event|character|hero|cookie|chapter|story|season|banner|mode|collab|anniversary|feature|stage|boss|level|system|rework|balance|expansion|outfit|skin|costume|weapon|update\s+\d)\b/i.test(notes);

    const verParts = version.split('.').map(p => parseInt(p.replace(/\D/g, ''), 10)).filter(n => !isNaN(n));
    const isZeroPatchVer = verParts.length >= 2 && (verParts.length === 2 || verParts[2] === 0);

    if (notes.length > 0 && notes.length < 180 && bugFixOnlyRegex.test(notes) && !isZeroPatchVer) {
        return false;
    }
    return isZeroPatchVer || hasContentKeywords || notes.length >= 180;
};

// Smart App Store matcher that prevents spin-offs/sequels (e.g. "Origin") from overwriting base games
const normalizeGameTitle = (str) => (str || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();

const findBestAppStoreMatch = (results, targetGame, allGames = []) => {
    if (!Array.isArray(results) || results.length === 0) return null;

    // 1. If this game already has a locked Apple trackId, prefer it unless another game also claims it
    if (targetGame.app_store_track_id) {
        const byId = results.find(r => r.trackId === targetGame.app_store_track_id);
        if (byId) return byId;
    }

    const targetNorm = normalizeGameTitle(targetGame.name);
    const otherGamesNorm = allGames
        .filter(g => g.id !== targetGame.id && g.name)
        .map(g => ({
            id: g.id,
            norm: normalizeGameTitle(g.name),
            banner: g.banner_url
        }));

    let bestMatch = null;
    let bestScore = -999;

    for (const candidate of results) {
        const candNorm = normalizeGameTitle(candidate.trackName);
        if (!candNorm) continue;

        // Block this candidate if its title or icon belongs more closely to ANOTHER game in our database
        // (e.g. Prevents "The Seven Deadly Sins" from grabbing "The Seven Deadly Sins: Origin")
        const claimedByOther = otherGamesNorm.some(other => {
            if (other.norm === candNorm && other.norm !== targetNorm) return true;
            if (other.norm.length > targetNorm.length && candNorm.startsWith(other.norm)) return true;
            if (other.banner && other.banner === candidate.artworkUrl512 && other.norm !== targetNorm) return true;
            return false;
        });
        if (claimedByOther) continue;

        let score = 0;
        if (candNorm === targetNorm) {
            score += 100; // Exact title match
        } else if (candNorm.startsWith(targetNorm)) {
            const extraWords = candNorm.slice(targetNorm.length).trim().split(' ').filter(Boolean);
            // Penalize extra subtitle words so base titles prefer exact matches or known mobile subtitles (like "grand cross")
            score += 60 - (extraWords.length * 10);
            if (targetNorm === 'the seven deadly sins' && candNorm.includes('grand cross')) {
                score += 45;
            }
        } else if (targetNorm.startsWith(candNorm)) {
            score += 40;
        } else if (candNorm.includes(targetNorm)) {
            score += 20;
        } else {
            continue;
        }

        if (score > bestScore) {
            bestScore = score;
            bestMatch = candidate;
        }
    }

    return bestMatch;
};

// Extracts clean text and attached images from Steam BBCode patch notes
const parseSteamAnnouncement = (rawContents = '') => {
    const clanImgRegex = /\{STEAM_CLAN_IMAGE\}\/([^\s\[\]"'<>]+)/gi;
    const attachedImages = [];
    for (const match of rawContents.matchAll(clanImgRegex)) {
        attachedImages.push(`https://clan.fastly.steamstatic.com/images/${match[1]}`);
    }

    const directImgRegex = /\[img\](https?:\/\/[^\[]+)\[\/img\]/gi;
    for (const match of rawContents.matchAll(directImgRegex)) {
        attachedImages.push(match[1].trim());
    }

    const cleanText = rawContents
        .replace(/\[img\][\s\S]*?\[\/img\]/gi, '')
        .replace(/\[url=([^\]]+)\]([\s\S]*?)\[\/url\]/gi, '$2 ($1)')
        .replace(/\[\/?(?:b|i|u|h1|h2|h3|p|list|\*|quote|spoiler|strike|code|table|tr|th|td|previewyoutube[^\]]*)\]/gi, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    return {
        cleanText: cleanText.substring(0, 2500),
        updateBannerUrl: attachedImages[0] || null
    };
};

const isMajorSteamAnnouncement = (item) => {
    if (!item || !item.title) return false;
    const title = item.title.trim();
    const combined = `${title} ${item.contents || ''}`;
    const hotfixOnly = /\b(hotfix|small patch|minor fix|bug\s*fix(?:es)? only|maintenance notice|server maintenance)\b/i.test(title);
    const majorKeywords = /\b(update|patch|version|v?\d+\.\d+|season|chapter|event|collab|expansion|anniversary|character|banner|major|release|roadmap)\b/i.test(combined);
    if (hotfixOnly && !majorKeywords) return false;
    return majorKeywords || (item.contents || '').length >= 300;
};

// Syncs one game using pre-fetched batch Apple data (or fallback search) + Steam News API
const syncSingleGameUpdate = async (g, allGames, appleByTrackId = new Map()) => {
    const gTags = Array.isArray(g.tags) ? g.tags : [];
    const isPcOnly = gTags.includes('PC') && !gTags.includes('Mobile') && !gTags.includes('PC+Mobile');
    const isMobileOnly = gTags.includes('Mobile') && !gTags.includes('PC') && !gTags.includes('PC+Mobile');
    const nowIso = new Date().toISOString();

    const updates = { app_store_checked_at: nowIso };
    let foundUpdate = false;
    let bestUpdateMs = g.last_major_update_date ? new Date(g.last_major_update_date).getTime() : 0;

    // 1. Apple App Store (Uses 1-call batch lookup first; only hits /search if trackId is missing)
    if (!isPcOnly && g.name) {
        try {
            let appData = g.app_store_track_id ? appleByTrackId.get(String(g.app_store_track_id)) : null;

            if (!appData) {
                const searchTerm = normalizeGameTitle(g.name) === 'the seven deadly sins'
                    ? 'The Seven Deadly Sins Grand Cross'
                    : g.name;
                const res = await axios.get(
                    `https://itunes.apple.com/search?term=${encodeURIComponent(searchTerm)}&country=us&entity=software&limit=8&t=${Date.now()}`,
                    { timeout: 3500 }
                );
                appData = findBestAppStoreMatch(res.data?.results || [], g, allGames);
            }

            if (appData) {
                updates.app_store_track_id = appData.trackId;
                const newIconUrl = (appData.artworkUrl512 || '').trim();
                const isCustomLocalBanner = g.banner_url && g.banner_url.startsWith('/Assets/') && !g.banner_url.includes('placeholder');
                if (newIconUrl && !isCustomLocalBanner && newIconUrl !== g.banner_url) {
                    updates.banner_url = newIconUrl;
                }

                const shots = (Array.isArray(appData.screenshotUrls) && appData.screenshotUrls.length > 0)
                    ? appData.screenshotUrls.slice(0, 5)
                    : (Array.isArray(appData.ipadScreenshotUrls) ? appData.ipadScreenshotUrls.slice(0, 5) : []);
                if (shots.length > 0) updates.promo_images = shots;

                if (isMajorAppStoreUpdate(appData, g.latest_version)) {
                    const releaseMs = new Date(appData.currentVersionReleaseDate).getTime();
                    const versionChanged = appData.version && appData.version !== g.latest_version;
                    if ((!isNaN(releaseMs) && releaseMs > bestUpdateMs) || versionChanged) {
                        if (!isNaN(releaseMs)) bestUpdateMs = releaseMs;
                        updates.last_major_update_date = appData.currentVersionReleaseDate;
                        updates.latest_version = appData.version;
                        updates.latest_patch_notes = appData.releaseNotes || 'No specific patch notes provided.';
                        foundUpdate = true;
                    }
                }
            }
        } catch (e) {}
    }

    // 2. Steam Official Announcements for PC & PC+Mobile games
    if (!isMobileOnly && g.name) {
        try {
            let steamAppId = g.steam_app_id || null;
            if (!steamAppId) {
                const searchRes = await axios.get(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(g.name)}&l=english&cc=US`, { timeout: 3000 });
                const items = searchRes.data?.items || [];
                const targetNorm = normalizeGameTitle(g.name);
                const exact = items.find(it => normalizeGameTitle(it.name) === targetNorm) ||
                              items.find(it => normalizeGameTitle(it.name).startsWith(targetNorm));
                if (exact && exact.id) {
                    steamAppId = exact.id;
                    updates.steam_app_id = steamAppId;
                }
            }

            if (steamAppId) {
                const newsRes = await axios.get(
                    `https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/?appid=${steamAppId}&count=5&maxlength=2500&feeds=steam_community_announcements`,
                    { timeout: 3000 }
                );
                const newsItems = newsRes.data?.appnews?.newsitems || [];
                const majorItem = newsItems.find(isMajorSteamAnnouncement);

                if (majorItem && majorItem.date) {
                    const newsMs = Number(majorItem.date) * 1000;
                    if (newsMs > bestUpdateMs) {
                        const parsed = parseSteamAnnouncement(majorItem.contents || '');
                        const verMatch = majorItem.title.match(/\b(v?\d+\.\d+(?:\.\d+)?)\b/i);
                        bestUpdateMs = newsMs;
                        updates.last_major_update_date = new Date(newsMs).toISOString();
                        updates.latest_version = verMatch ? verMatch[1].replace(/^v/i, '') : 'Patch';
                        updates.latest_patch_notes = `${majorItem.title}\n\n${parsed.cleanText}`;
                        if (parsed.updateBannerUrl) updates.update_banner_url = parsed.updateBannerUrl;
                        foundUpdate = true;
                    }
                }
            }
        } catch (e) {}
    }

    await Game.collection.updateOne({ id: g.id }, { $set: updates });
    return { id: g.id, updated: foundUpdate, version: updates.latest_version || g.latest_version || null };
};

// Protected Cron Endpoint: Refreshes stale games via 1 batched Apple Lookup + Steam News
app.get('/api/cron/sync-updates', async (req, res) => {
    const cronSecret = process.env.CRON_SECRET;
    const authHeader = req.headers.authorization || '';
    const provided = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : String(req.query.secret || '').trim();

    if (cronSecret && provided !== cronSecret) {
        return res.status(401).json({ error: 'Unauthorized cron trigger' });
    }

    try {
        const SIX_HOURS = 6 * 60 * 60 * 1000;
        const now = Date.now();
        const forceAll = req.query.force === '1';
        const cached = req.query.force === '1' ? null : getCached(cacheKey);
        const batchSize = Math.min(40, Math.max(1, parseInt(req.query.limit) || 25));

        const allGames = await Game.collection.find(
            {},
            {
                projection: {
                    id: 1, name: 1, tags: 1, banner_url: 1,
                    app_store_track_id: 1, steam_app_id: 1,
                    latest_version: 1, app_store_checked_at: 1, last_major_update_date: 1
                }
            }
        ).toArray();

        const staleGames = allGames
            .filter(g => {
                if (!g.name) return false;
                if (forceAll) return true;
                const lastChecked = g.app_store_checked_at ? new Date(g.app_store_checked_at).getTime() : 0;
                return (now - lastChecked) > SIX_HOURS;
            })
            .sort((a, b) => {
                const aT = a.app_store_checked_at ? new Date(a.app_store_checked_at).getTime() : 0;
                const bT = b.app_store_checked_at ? new Date(b.app_store_checked_at).getTime() : 0;
                return aT - bT;
            })
            .slice(0, batchSize);

        // Fetch ALL known Apple trackIds in a SINGLE cache-busted batch request (avoids 20 req/min throttle)
        const appleByTrackId = new Map();
        const knownTrackIds = [...new Set(staleGames.map(g => g.app_store_track_id).filter(Boolean))];
        if (knownTrackIds.length > 0) {
            try {
                const batchRes = await axios.get(
                    `https://itunes.apple.com/lookup?id=${knownTrackIds.join(',')}&country=us&t=${Date.now()}`,
                    { timeout: 4500 }
                );
                (batchRes.data?.results || []).forEach(item => {
                    if (item && item.trackId) appleByTrackId.set(String(item.trackId), item);
                });
            } catch (e) {}
        }

        const results = [];
        for (let i = 0; i < staleGames.length; i += 4) {
            const chunk = staleGames.slice(i, i + 4);
            const settled = await Promise.allSettled(chunk.map(g => syncSingleGameUpdate(g, allGames, appleByTrackId)));
            settled.forEach(r => {
                if (r.status === 'fulfilled') results.push(r.value);
            });
        }

        if (results.length > 0) {
            clearGameCache();
        }

        res.json({
            success: true,
            checked: results.length,
            updatedCount: results.filter(r => r.updated).length,
            updatedGames: results.filter(r => r.updated),
            remainingStale: Math.max(0, allGames.filter(g => !g.app_store_checked_at || (now - new Date(g.app_store_checked_at).getTime()) > SIX_HOURS).length - results.length)
        });
    } catch (err) {
        console.error('Cron sync error:', err);
        res.status(500).json({ error: 'Failed to sync updates' });
    }
});

// --- IP & DISCORD BAN ENFORCEMENT HELPER ---
const getClientIp = (req) => {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) return String(forwarded).split(',')[0].trim();
    return req.socket?.remoteAddress || 'unknown';
};

const checkUserOrIpBanned = async (user, clientIp) => {
    if (user && user.isBanned) {
        return true;
    }
    if (clientIp && clientIp !== 'unknown') {
        const bannedByIp = await User.collection.findOne({ isBanned: true, bannedIps: clientIp });
        if (bannedByIp) return true;
    }
    return false;
};

// --- REAL-TIME LIVE EVENT STREAM (DISCORD-STYLE PUSH UPDATES) ---
// const liveClients = new Set();

// const broadcastLiveEvent = (type, payload = {}) => {
//     const msg = `data: ${JSON.stringify({ type, payload, timestamp: Date.now() })}\n\n`;
//     for (const clientRes of liveClients) {
//         try { clientRes.write(msg); } catch (e) { liveClients.delete(clientRes); }
//     }
// };

// app.get('/api/stream', (req, res) => {
//     res.setHeader('Content-Type', 'text/event-stream');
//     res.setHeader('Cache-Control', 'no-cache');
//     res.setHeader('Connection', 'keep-alive');
//     if (res.flushHeaders) res.flushHeaders();

//     res.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`);
//     liveClients.add(res);

//     const keepAlive = setInterval(() => {
//         try { res.write(': ping\n\n'); } catch (e) { clearInterval(keepAlive); }
//     }, 25000);

//     req.on('close', () => {
//         clearInterval(keepAlive);
//         liveClients.delete(res);
//     });
// });
// No-op stub (SSE stream removed to prevent Vercel Serverless memory exhaustion)
const broadcastLiveEvent = (type, payload = {}) => {
    if (type === 'game_updated') clearGameCache(payload.gameId);
};

// --- API ROUTES ---
app.get('/api/games', async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, parseInt(req.query.limit) || 20);
    const startIndex = (page - 1) * limit;

    try {
        let allGames = getCached('all_games');
        if (!allGames) {
            allGames = await Game.collection.find({}, { projection: { _id: 0, story_master: 0 } }).toArray();

            const needsTagCheck = allGames.some(g => !Array.isArray(g.tags) || !g.tags.some(t => t === 'PC' || t === 'Mobile' || t === 'PC+Mobile'));
            if (needsTagCheck) {
                await ensureDefaultMobileTag(allGames);
            }

            allGames.sort((a, b) => {
                const aData = hasGameData(a);
                const bData = hasGameData(b);
                if (aData && !bData) return -1;
                if (!aData && bData) return 1;
                return (a.name || '').localeCompare(b.name || '');
            });

            setCached('all_games', allGames, 600);
        }

        const paginatedGames = allGames.slice(startIndex, startIndex + limit).map(g => cleanEmptyArrays({ ...g }));

        res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
        res.json({
            games: paginatedGames,
            pagination: { page, limit, total: allGames.length, pages: Math.ceil(allGames.length / limit) }
        });
    } catch (err) {
        console.error("Failed to fetch games:", err);
        res.status(500).json({ error: "Database error" });
    }
});

// Helper to tally public favorite counts for all subnav items in a game
const getGameItemFavoriteCounts = async (gameId) => {
    const cleanGameId = validateInput.sanitizeString(gameId).replace(/[.$]/g, '');
    if (!cleanGameId) return {};

    const fieldPath = `starredSubItems.${cleanGameId}`;
    const usersWithFavs = await User.collection.find(
        { [fieldPath]: { $exists: true, $not: { $size: 0 } } },
        { projection: { [fieldPath]: 1 } }
    ).toArray();

    const counts = {};
    usersWithFavs.forEach(u => {
        const list = u.starredSubItems && u.starredSubItems[cleanGameId];
        if (Array.isArray(list)) {
            [...new Set(list)].forEach(itemId => {
                counts[itemId] = (counts[itemId] || 0) + 1;
            });
        }
    });
    return counts;
};

app.get('/api/games/:id', async (req, res) => {
    try {
        const gameId = decodeURIComponent(req.params.id).trim();
        let game = await Game.collection.findOne({ id: gameId });
        if (!game) {
            const escaped = gameId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            game = await Game.collection.findOne({ id: new RegExp(`^${escaped}$`, 'i') });
        }
        if (!game) return res.status(404).json({ error: 'Game not found' });

        await ensureDefaultMobileTag([game]);

        const dbSetUpdates = {};
        if (!game.new_player_video_id && game.new_player_guide) {
            const extractedVid = extractYouTubeId(game.new_player_guide);
            if (extractedVid) {
                game.new_player_video_id = extractedVid;
                dbSetUpdates.new_player_video_id = extractedVid;
            }
        }

        // Prune coupons expired over 30 days ago
        const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
        const now = Date.now();
        if (Array.isArray(game.coupons)) {
            const filteredCoupons = game.coupons.filter(c => {
                if (!c.expiredAt) return true;
                const expMs = new Date(c.expiredAt).getTime();
                return !isNaN(expMs) && (now - expMs) <= THIRTY_DAYS_MS;
            });
            if (filteredCoupons.length !== game.coupons.length) {
                game.coupons = filteredCoupons;
                dbSetUpdates.coupons = filteredCoupons;
            }
        }

        if (Object.keys(dbSetUpdates).length > 0) {
            await Game.collection.updateOne({ id: game.id }, { $set: dbSetUpdates });
            clearGameCache(game.id);
        }

        game.favoriteCounts = await getGameItemFavoriteCounts(game.id);
        res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');
        res.json(game);
    } catch (err) {
        console.error("Failed to fetch game:", err);
        res.status(500).json({ error: "Database error" });
    }
});

// Helper: Extracts a UC... channel ID from any YouTube channel URL or HTML page
const resolveYouTubeChannelId = async (channelUrlOrHandle, trailerVideoId = '', fallbackGameName = '') => {
    const ytHeaders = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cookie': 'CONSENT=YES+cb.20210328-17-p0.en+FX+417'
    };

    const extractUcIdFromHtml = (html) => {
        if (!html) return null;
        const m = html.match(/"externalId":"(UC[a-zA-Z0-9_-]{22})"/) ||
                  html.match(/channel_id=(UC[a-zA-Z0-9_-]{22})/) ||
                  html.match(/"channelId":"(UC[a-zA-Z0-9_-]{22})"/) ||
                  html.match(/\/channel\/(UC[a-zA-Z0-9_-]{22})/);
        return m ? m[1] : null;
    };

    try {
        // 1. Check explicit channel URL or @handle if set on the game
        let input = (channelUrlOrHandle || '').trim();
        const directUc = input.match(/\b(UC[a-zA-Z0-9_-]{22})\b/);
        if (directUc) return { channelId: directUc[1], channelUrl: `https://www.youtube.com/channel/${directUc[1]}` };

        if (input) {
            if (input.startsWith('@')) input = `https://www.youtube.com/${input}`;
            if (/^https?:\/\/(www\.)?youtube\.com\//i.test(input)) {
                const res = await axios.get(input, { headers: ytHeaders, timeout: 3500 });
                const ucId = extractUcIdFromHtml(String(res.data || ''));
                if (ucId) return { channelId: ucId, channelUrl: input };
            }
        }

        // 2. Auto-discover the official channel from the uploader of the game's existing trailer_id!
        if (trailerVideoId && /^[a-zA-Z0-9_-]{11}$/.test(trailerVideoId)) {
            try {
                const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${trailerVideoId}`)}&format=json`;
                const oemRes = await axios.get(oembedUrl, { timeout: 3000 });
                const authorUrl = oemRes.data?.author_url;
                if (authorUrl) {
                    const directAuthorUc = authorUrl.match(/\b(UC[a-zA-Z0-9_-]{22})\b/);
                    if (directAuthorUc) return { channelId: directAuthorUc[1], channelUrl: authorUrl };

                    const chanPage = await axios.get(authorUrl, { headers: ytHeaders, timeout: 3500 });
                    const ucId = extractUcIdFromHtml(String(chanPage.data || ''));
                    if (ucId) return { channelId: ucId, channelUrl: authorUrl };
                }
            } catch (e) {}

            // Fallback: inspect the watch page of trailer_id for the uploader's channelId
            try {
                const watchRes = await axios.get(`https://www.youtube.com/watch?v=${trailerVideoId}`, { headers: ytHeaders, timeout: 3500 });
                const ucId = extractUcIdFromHtml(String(watchRes.data || ''));
                if (ucId) return { channelId: ucId, channelUrl: `https://www.youtube.com/channel/${ucId}` };
            } catch (e) {}
        }

        // 3. Last resort: Search YouTube specifically for the official Channel (sp=EgIQAg%3D%3D filters to Channels only)
        if (fallbackGameName) {
            const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(fallbackGameName + ' official')}&sp=EgIQAg%3D%3D`;
            const searchRes = await axios.get(searchUrl, { headers: ytHeaders, timeout: 3500 });
            const html = String(searchRes.data || '');
            const chanMatch = html.match(/"channelRenderer":\{"channelId":"(UC[a-zA-Z0-9_-]{22})"/);
            if (chanMatch) {
                return { channelId: chanMatch[1], channelUrl: `https://www.youtube.com/channel/${chanMatch[1]}` };
            }
        }
    } catch (e) {}

    return { channelId: null, channelUrl: null };
};

// Helper: Reads YouTube's chronological XML feed (newest upload first) for a UC... channel ID
const fetchLatestVideoFromChannelXml = async (channelId) => {
    if (!channelId) return null;
    try {
        const xmlRes = await axios.get(`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`, { timeout: 3500 });
        const xml = String(xmlRes.data || '');
        const entryBlocks = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(m => m[1]);
        if (entryBlocks.length === 0) return null;

        const firstEntry = entryBlocks[0];
        const vidMatch = firstEntry.match(/<yt:videoId>([a-zA-Z0-9_-]{11})<\/yt:videoId>/);
        const titleMatch = firstEntry.match(/<title>([\s\S]*?)<\/title>/);
        const pubMatch = firstEntry.match(/<published>([\s\S]*?)<\/published>/);

        if (vidMatch) {
            return {
                videoId: vidMatch[1],
                title: titleMatch ? titleMatch[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'") : '',
                publishedAt: pubMatch ? pubMatch[1] : null
            };
        }
    } catch (e) {}
    return null;
};

// --- [i] MODAL MEDIA ENDPOINT: LATEST YOUTUBE CHANNEL VIDEO + OFFICIAL TRAILER + PROMO MEDIA ---
app.get('/api/games/:id/media', async (req, res) => {
    try {
        const gameId = validateInput.sanitizeString(req.params.id).replace(/[.$]/g, '');
        const cacheKey = `game_media_v2_${gameId}`;
        const cached = getCached(cacheKey);
        if (cached) {
            res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
            return res.json(cached);
        }

        const game = await Game.collection.findOne(
            { id: gameId },
            {
                projection: {
                    id: 1, name: 1, tags: 1, trailer_id: 1,
                    youtube_channel_url: 1, youtube_channel_id: 1,
                    latest_video_id: 1, latest_video_title: 1, latest_video_published: 1,
                    promo_images: 1, latest_update_images: 1,
                    media_checked_at: 1
                }
            }
        );
        if (!game) return res.status(404).json({ error: 'Game not found' });

        const SIX_HOURS = 6 * 60 * 60 * 1000;
        const now = Date.now();
        const lastChecked = game.media_checked_at ? new Date(game.media_checked_at).getTime() : 0;

        let promoImages = Array.isArray(game.promo_images) && game.promo_images.length > 0
            ? game.promo_images
            : (Array.isArray(game.latest_update_images) ? game.latest_update_images : []);
        let latestVideoId = game.latest_video_id || null;
        let latestVideoTitle = game.latest_video_title || null;
        let latestVideoPublished = game.latest_video_published || null;
        let channelId = game.youtube_channel_id || null;
        let channelUrl = game.youtube_channel_url || null;

        // Force re-sync if never checked with XML feed (!channelId) or if latest_video_id was accidentally set to trailer_id
        const needsChannelSync = !channelId || !latestVideoId || (latestVideoId === game.trailer_id && !game.latest_video_title);
        const dbUpdates = {};

        if ((now - lastChecked) > SIX_HOURS || promoImages.length === 0 || needsChannelSync) {
            dbUpdates.media_checked_at = new Date().toISOString();

            // 1. Discover official YouTube channel ID & fetch its newest XML upload
            if (!channelId || (now - lastChecked) > SIX_HOURS) {
                const resolved = await resolveYouTubeChannelId(channelUrl, game.trailer_id, game.name);
                if (resolved.channelId) {
                    channelId = resolved.channelId;
                    dbUpdates.youtube_channel_id = channelId;
                }
                if (resolved.channelUrl && !channelUrl) {
                    channelUrl = resolved.channelUrl;
                    dbUpdates.youtube_channel_url = channelUrl;
                }
            }

            if (channelId) {
                const latestXml = await fetchLatestVideoFromChannelXml(channelId);
                if (latestXml && latestXml.videoId) {
                    latestVideoId = latestXml.videoId;
                    latestVideoTitle = latestXml.title;
                    latestVideoPublished = latestXml.publishedAt;
                    dbUpdates.latest_video_id = latestVideoId;
                    dbUpdates.latest_video_title = latestVideoTitle;
                    dbUpdates.latest_video_published = latestVideoPublished;
                }
            }

            // 2. Backfill App Store or Steam promotional screenshots if missing
            if (promoImages.length === 0 && game.name) {
                const gTags = Array.isArray(game.tags) ? game.tags : [];
                const isPcOnly = gTags.includes('PC') && !gTags.includes('Mobile') && !gTags.includes('PC+Mobile');

                if (!isPcOnly) {
                    try {
                        const appleRes = await axios.get(`https://itunes.apple.com/search?term=${encodeURIComponent(game.name)}&entity=software&limit=5`, { timeout: 3000 });
                        const match = findBestAppStoreMatch(appleRes.data?.results || [], game, []);
                        if (match) {
                            const shots = (Array.isArray(match.screenshotUrls) && match.screenshotUrls.length > 0)
                                ? match.screenshotUrls.slice(0, 5)
                                : (Array.isArray(match.ipadScreenshotUrls) ? match.ipadScreenshotUrls.slice(0, 5) : []);
                            if (shots.length > 0) {
                                promoImages = shots;
                                dbUpdates.promo_images = shots;
                            }
                        }
                    } catch (e) {}
                }

                if (promoImages.length === 0) {
                    try {
                        const steamSearch = await axios.get(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(game.name)}&l=english&cc=US`, { timeout: 3000 });
                        const firstItem = steamSearch.data?.items && steamSearch.data.items[0];
                        if (firstItem && firstItem.id) {
                            const detailRes = await axios.get(`https://store.steampowered.com/api/appdetails?appids=${firstItem.id}&l=english`, { timeout: 3000 });
                            const sData = detailRes.data && detailRes.data[firstItem.id]?.data;
                            if (sData && Array.isArray(sData.screenshots)) {
                                promoImages = sData.screenshots.slice(0, 5).map(s => s.path_full || s.path_thumbnail).filter(Boolean);
                                if (promoImages.length > 0) dbUpdates.promo_images = promoImages;
                            }
                        }
                    } catch (e) {}
                }
            }

            if (Object.keys(dbUpdates).length > 0) {
                await Game.collection.updateOne({ id: gameId }, { $set: dbUpdates });
            }
        }

        const payload = {
            latest_video_id: latestVideoId || null,
            latest_video_title: latestVideoTitle || null,
            latest_video_published: latestVideoPublished || null,
            trailer_id: game.trailer_id || null,
            youtube_channel_url: channelUrl || (channelId ? `https://www.youtube.com/channel/${channelId}` : null),
            promo_images: promoImages
        };

        setCached(cacheKey, payload, 3600);
        res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
        res.json(payload);
    } catch (err) {
        res.status(500).json({ error: 'Failed to load game media' });
    }
});


// --- 1. LIVE GAME EVENTS & PATCH NOTES ENDPOINT (APPLE IN-APP EVENTS + STEAM EVENTS) ---
const extractAppleInAppEvents = (html, trackId) => {
    const events = [];
    if (!html) return events;

    const resolveArtwork = (art) => {
        if (!art) return null;
        let tmpl = typeof art === 'string' ? art : (art.template || art.url || '');
        if (!tmpl) return null;
        return tmpl
            .replace('{w}', '960')
            .replace('{h}', '540')
            .replace('{c}', 'sr')
            .replace('{f}', 'webp');
    };

    const collectFromObject = (obj, depth = 0) => {
        if (!obj || typeof obj !== 'object' || depth > 10) return;

        // Apple App Store serialized-server-data & Media API In-App Event shape
        const isEventObj = (
            (obj.type === 'app-events' || obj.eventId || obj.appEventId || (obj.badge && obj.shortDescription)) ||
            (obj.kind && obj.title && (obj.subtitle || obj.detail || obj.description) && (obj.artwork || obj.moduleArtwork))
        );

        if (isEventObj) {
            const attrs = obj.attributes || obj;
            const title = attrs.name || attrs.title || attrs.heading || '';
            const summary = attrs.shortDescription || attrs.subtitle || attrs.detail || attrs.description || '';
            const badge = attrs.badge || attrs.kind || attrs.eyebrow || 'MAJOR UPDATE';
            const status = attrs.formattedStatus || attrs.statusLabel || attrs.status || 'NOW AVAILABLE';
            const artwork = resolveArtwork(
                attrs.moduleArtwork || attrs.cardArtwork || attrs.artwork || attrs.detailArtwork || attrs.image
            );

            if (title && artwork && !events.some(e => e.title === title)) {
                events.push({
                    status: String(status).toUpperCase(),
                    badge: String(badge).toUpperCase(),
                    title: String(title).trim(),
                    summary: String(summary).trim(),
                    artworkUrl: artwork,
                    sourceUrl: attrs.url || `https://apps.apple.com/us/app/id${trackId}`,
                    source: 'App Store'
                });
            }
        }

        if (Array.isArray(obj)) {
            for (const item of obj) collectFromObject(item, depth + 1);
        } else {
            for (const val of Object.values(obj)) {
                if (val && typeof val === 'object') collectFromObject(val, depth + 1);
            }
        }
    };

    const scriptMatches = [
        ...html.matchAll(/<script[^>]+id="(?:serialized-server-data|shoebox-media-api-cache-apps)"[^>]*>([\s\S]*?)<\/script>/gi)
    ];

    for (const m of scriptMatches) {
        try {
            const parsed = JSON.parse(m[1]);
            collectFromObject(parsed);
        } catch (e) {}
    }

    return events.slice(0, 6);
};

app.get('/api/games/:id/updates', async (req, res) => {
    try {
        const gameId = decodeURIComponent(req.params.id).trim();
        const cacheKey = `game_updates_v2_${gameId}`;
        const cached = getCached(cacheKey);
        if (cached) {
            res.setHeader('Cache-Control', 'public, s-maxage=1800, stale-while-revalidate=7200');
            return res.json(cached);
        }

        const game = await Game.collection.findOne(
            { id: gameId },
            {
                projection: {
                    id: 1, name: 1, tags: 1, banner_url: 1,
                    app_store_track_id: 1, steam_app_id: 1,
                    latest_version: 1, last_major_update_date: 1,
                    latest_patch_notes: 1, update_banner_url: 1,
                    app_events: 1, updates_checked_at: 1
                }
            }
        );
        if (!game) return res.status(404).json({ error: 'Game not found' });

        const SIX_HOURS = 6 * 60 * 60 * 1000;
        const now = Date.now();
        const lastChecked = game.updates_checked_at ? new Date(game.updates_checked_at).getTime() : 0;

        let events = Array.isArray(game.app_events) ? game.app_events : [];
        let latestVersion = game.latest_version || null;
        let lastUpdateDate = game.last_major_update_date || null;
        let latestNotes = game.latest_patch_notes || '';
        const dbUpdates = {};

        const forceRefresh = req.query.force === '1';
        if (forceRefresh || (now - lastChecked) > SIX_HOURS || events.length === 0 || !latestNotes) {
            dbUpdates.updates_checked_at = new Date().toISOString();
            const gTags = Array.isArray(game.tags) ? game.tags : [];
            const isPcOnly = gTags.includes('PC') && !gTags.includes('Mobile') && !gTags.includes('PC+Mobile');
            const isMobileOnly = gTags.includes('Mobile') && !gTags.includes('PC') && !gTags.includes('PC+Mobile');
            const freshEvents = [];
            let bestUpdateMs = lastUpdateDate ? new Date(lastUpdateDate).getTime() : 0;

            // 1. Apple App Store Lookup (Always refreshes version & releaseNotes when stale) + In-App Events
            if (!isPcOnly && game.name) {
                try {
                    let trackId = game.app_store_track_id;
                    let appleMatch = null;

                    if (trackId) {
                        const lRes = await axios.get(
                            `https://itunes.apple.com/lookup?id=${encodeURIComponent(trackId)}&country=us&t=${Date.now()}`,
                            { timeout: 3500 }
                        );
                        appleMatch = lRes.data?.results && lRes.data.results[0];
                    } else {
                        const searchTerm = normalizeGameTitle(game.name) === 'the seven deadly sins'
                            ? 'The Seven Deadly Sins Grand Cross'
                            : game.name;
                        const sRes = await axios.get(
                            `https://itunes.apple.com/search?term=${encodeURIComponent(searchTerm)}&country=us&entity=software&limit=8&t=${Date.now()}`,
                            { timeout: 3500 }
                        );
                        appleMatch = findBestAppStoreMatch(sRes.data?.results || [], game, []);
                        if (appleMatch && appleMatch.trackId) {
                            trackId = appleMatch.trackId;
                            dbUpdates.app_store_track_id = trackId;
                        }
                    }

                    if (appleMatch) {
                        const appleReleaseMs = appleMatch.currentVersionReleaseDate
                            ? new Date(appleMatch.currentVersionReleaseDate).getTime()
                            : 0;
                        const isNewerApple = (appleMatch.version && appleMatch.version !== latestVersion) ||
                                             (!isNaN(appleReleaseMs) && appleReleaseMs > bestUpdateMs) ||
                                             !latestNotes;

                        if (isNewerApple && isMajorAppStoreUpdate(appleMatch, latestVersion)) {
                            if (!isNaN(appleReleaseMs)) bestUpdateMs = appleReleaseMs;
                            if (appleMatch.releaseNotes) {
                                latestNotes = appleMatch.releaseNotes;
                                dbUpdates.latest_patch_notes = latestNotes;
                            }
                            if (appleMatch.version) {
                                latestVersion = appleMatch.version;
                                dbUpdates.latest_version = latestVersion;
                            }
                            if (appleMatch.currentVersionReleaseDate) {
                                lastUpdateDate = appleMatch.currentVersionReleaseDate;
                                dbUpdates.last_major_update_date = lastUpdateDate;
                            }
                        }
                    }

                    if (trackId) {
                        const pageRes = await axios.get(`https://apps.apple.com/us/app/id${trackId}`, {
                            headers: {
                                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                                'Accept-Language': 'en-US,en;q=0.9'
                            },
                            timeout: 4000
                        });
                        const appleEvents = extractAppleInAppEvents(String(pageRes.data || ''), trackId);
                        freshEvents.push(...appleEvents);
                    }
                } catch (e) {}
            }

            // 2. Steam Official Events & Update Announcements
            if (!isMobileOnly && game.name) {
                try {
                    let steamAppId = game.steam_app_id;
                    if (!steamAppId) {
                        const stSearch = await axios.get(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(game.name)}&l=english&cc=US`, { timeout: 3000 });
                        const items = stSearch.data?.items || [];
                        const targetNorm = normalizeGameTitle(game.name);
                        const match = items.find(it => normalizeGameTitle(it.name) === targetNorm) ||
                                      items.find(it => normalizeGameTitle(it.name).startsWith(targetNorm));
                        if (match && match.id) {
                            steamAppId = match.id;
                            dbUpdates.steam_app_id = steamAppId;
                        }
                    }

                    if (steamAppId) {
                        const newsRes = await axios.get(
                            `https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/?appid=${steamAppId}&count=4&maxlength=1200&feeds=steam_community_announcements`,
                            { timeout: 3000 }
                        );
                        const newsItems = newsRes.data?.appnews?.newsitems || [];
                        newsItems.forEach(item => {
                            const clanImg = (item.contents || '').match(/\{STEAM_CLAN_IMAGE\}\/([^\s\[\]"'<>]+)/i);
                            const directImg = (item.contents || '').match(/\[img\](https?:\/\/[^\[]+)\[\/img\]/i);
                            const artwork = clanImg
                                ? `https://clan.fastly.steamstatic.com/images/${clanImg[1]}`
                                : (directImg ? directImg[1] : `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/header.jpg`);

                            const cleanSummary = (item.contents || '')
                                .replace(/\[img\][\s\S]*?\[\/img\]/gi, '')
                                .replace(/\[url=([^\]]+)\]([\s\S]*?)\[\/url\]/gi, '$2')
                                .replace(/\[\/?[^\]]+\]/g, '')
                                .replace(/\s+/g, ' ')
                                .trim();

                            freshEvents.push({
                                status: item.date ? new Date(item.date * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }).toUpperCase() : 'NOW AVAILABLE',
                                badge: 'MAJOR UPDATE',
                                title: item.title || 'Game Update',
                                summary: cleanSummary.substring(0, 180),
                                artworkUrl: artwork,
                                sourceUrl: item.url || `https://store.steampowered.com/news/app/${steamAppId}`,
                                source: 'Steam'
                            });
                        });

                        if (!latestNotes && newsItems[0]) {
                            latestNotes = `${newsItems[0].title}\n\n${(newsItems[0].contents || '').replace(/\[\/?[^\]]+\]/g, '').trim()}`;
                            dbUpdates.latest_patch_notes = latestNotes;
                            if (!lastUpdateDate && newsItems[0].date) {
                                lastUpdateDate = new Date(newsItems[0].date * 1000).toISOString();
                                dbUpdates.last_major_update_date = lastUpdateDate;
                            }
                        }
                    }
                } catch (e) {}
            }

            if (freshEvents.length > 0) {
                events = freshEvents.slice(0, 6);
                dbUpdates.app_events = events;
            }

            if (Object.keys(dbUpdates).length > 0) {
                await Game.collection.updateOne({ id: gameId }, { $set: dbUpdates });
                if (dbUpdates.latest_version || dbUpdates.latest_patch_notes) {
                    clearGameCache(gameId);
                }
            }
        }

        const payload = {
            version: latestVersion,
            date: lastUpdateDate,
            notes: latestNotes || 'No detailed patch notes provided by the developer yet.',
            update_banner_url: game.update_banner_url || null,
            events
        };

        setCached(cacheKey, payload, 1800);
        res.setHeader('Cache-Control', 'public, s-maxage=1800, stale-while-revalidate=7200');
        res.json(payload);
    } catch (err) {
        console.error('Game updates fetch error:', err);
        res.status(500).json({ error: 'Failed to load game updates' });
    }
});

// --- 2. PER-GAME LIVE STORE ICON LOOKUP (FOR MANUAL ICON REFRESH SUGGESTIONS) ---
app.get('/api/games/:id/icon-lookup', async (req, res) => {
    try {
        const gameId = decodeURIComponent(req.params.id).trim();
        const game = await Game.collection.findOne(
            { id: gameId },
            { projection: { id: 1, name: 1, banner_url: 1, app_store_track_id: 1, steam_app_id: 1 } }
        );
        if (!game) return res.status(404).json({ error: 'Game not found' });

        const candidates = [];
        const addCandidate = (source, label, url) => {
            if (!url || candidates.some(c => c.url === url)) return;
            candidates.push({ source, label, url });
        };

        const searchTerm = normalizeGameTitle(game.name) === 'the seven deadly sins'
            ? 'The Seven Deadly Sins Grand Cross'
            : game.name;

        const [appleLookup, steamSearch] = await Promise.allSettled([
            game.app_store_track_id
                ? axios.get(`https://itunes.apple.com/lookup?id=${game.app_store_track_id}`, { timeout: 3500 })
                : axios.get(`https://itunes.apple.com/search?term=${encodeURIComponent(searchTerm)}&entity=software&limit=6`, { timeout: 3500 }),
            axios.get(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(game.name)}&l=english&cc=US`, { timeout: 3500 })
        ]);

        if (appleLookup.status === 'fulfilled') {
            const results = appleLookup.value?.data?.results || [];
            const match = game.app_store_track_id ? results[0] : (findBestAppStoreMatch(results, game, []) || results[0]);
            if (match && match.artworkUrl512) {
                addCandidate('Apple App Store', `${match.trackName} (App Store HD)`, match.artworkUrl512);
            }
        }

        if (steamSearch.status === 'fulfilled') {
            const items = steamSearch.value?.data?.items || [];
            const targetNorm = normalizeGameTitle(game.name);
            const match = items.find(it => normalizeGameTitle(it.name) === targetNorm) || items[0];
            if (match && match.id) {
                addCandidate('Steam Store', `${match.name} (Steam Capsule)`, `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${match.id}/library_600x900.jpg`);
                addCandidate('Steam Header', `${match.name} (Steam Header)`, `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${match.id}/header.jpg`);
            }
        }

        res.json({
            current_icon: game.banner_url || '/Assets/placeholder.webp',
            candidates
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch fresh store icons' });
    }
});

app.get('/api/games/search/:term', async (req, res) => {
    const searchTerm = req.params.term;
    if (!validateInput.isValidSearch(searchTerm)) return res.status(400).json({ error: 'Invalid search term' });
    const sanitizedTerm = validateInput.sanitizeString(searchTerm);
    
    try {
        const results = await Game.collection.find({
            $or: [
                { name: { $regex: sanitizedTerm, $options: 'i' } },
                { developer: { $regex: sanitizedTerm, $options: 'i' } }
            ]
        }).limit(10).toArray();
        res.json(results.map(cleanEmptyArrays));
    } catch (err) {
        console.error("Search error:", err);
        res.status(500).json({ error: "Database error" });
    }
});

// IMPORTANT: Static '/game/' route MUST come before '/:gameId/:identifier' so Express does not shadow it
app.get('/api/history/game/:gameId', async (req, res) => {
    try {
        const gameId = decodeURIComponent(req.params.gameId).trim();
        const history = await Contribution.collection.find({
            gameId: gameId,
            status: 'approved'
        }).sort({ submittedAt: -1, createdAt: -1, _id: -1 }).limit(15).toArray();

        const formatted = history.map(h => ({
            ...h,
            date: h.submittedAt || h.createdAt || (h._id && typeof h._id.getTimestamp === 'function' ? h._id.getTimestamp() : new Date())
        }));

        res.setHeader('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=120');
        res.json(formatted);
    } catch (err) {
        console.error("Game History fetch error:", err);
        res.status(500).json({ error: "Failed to fetch history" });
    }
});

app.get('/api/history/:gameId/:identifier', async (req, res) => {
    try {
        const gameId = decodeURIComponent(req.params.gameId).trim();
        const identifier = decodeURIComponent(req.params.identifier).trim();
        const history = await Contribution.collection.find({
            gameId: gameId,
            targetIdentifier: identifier,
            status: 'approved'
        }).sort({ submittedAt: -1, createdAt: -1, _id: -1 }).limit(20).toArray();

        const formatted = history.map(h => ({
            ...h,
            date: h.submittedAt || h.createdAt || (h._id && typeof h._id.getTimestamp === 'function' ? h._id.getTimestamp() : new Date())
        }));

        res.json(formatted);
    } catch (err) {
        console.error("History fetch error:", err);
        res.status(500).json({ error: "Failed to fetch history" });
    }
});

app.post('/api/games/:id/rate', async (req, res) => {
    const sessionToken = req.cookies.nurture_session;
    if (!sessionToken) return res.status(401).json({ error: "Must be signed in to rate." });

    try {
        const decoded = jwt.verify(sessionToken, process.env.JWT_SECRET);
        const user = await User.findById(decoded.userId).select('discordId isBanned totalPoints gamePoints');
        if (!user) return res.status(401).json({ error: "User not found." });

        const clientIp = getClientIp(req);
        await User.collection.updateOne({ _id: user._id }, { $set: { lastIp: clientIp } });
        if (await checkUserOrIpBanned(user, clientIp)) {
            return res.status(403).json({ error: "Your account or IP address has been restricted from contributing." });
        }

        const gameId = req.params.id;
        const { f2p, afk, story, gameplay } = req.body;

        const game = await Game.collection.findOne({ id: gameId }, { projection: { _id: 0, id: 1, ratings: 1, user_ratings: 1 } });
        if (!game) return res.status(404).json({ error: "Game not found." });

        let userRatings = game.user_ratings || [];
        
        // 1. Find if the user already rated this game to enforce the 1-rating limit
        const existingIdx = userRatings.findIndex(r => r.discordId === user.discordId);
        const newScore = { discordId: user.discordId, f2p: Number(f2p), afk: Number(afk), story: Number(story), gameplay: Number(gameplay) };
        
        const isFirstTimeRating = existingIdx === -1;
        if (!isFirstTimeRating) {
            userRatings[existingIdx] = newScore; // Overwrite their old rating
        } else {
            userRatings.push(newScore); // Log their first rating
        }

        // Award +1 point on the user's first rating for this game
        if (isFirstTimeRating) {
            const ratePts = POINT_WEIGHTS.RATE_GAME;
            user.totalPoints = (user.totalPoints || 0) + ratePts;
            if (!user.gamePoints) user.gamePoints = new Map();
            if (typeof user.gamePoints.get === 'function') {
                user.gamePoints.set(gameId, (user.gamePoints.get(gameId) || 0) + ratePts);
            } else {
                user.gamePoints[gameId] = (user.gamePoints[gameId] || 0) + ratePts;
                user.markModified('gamePoints');
            }
            await user.save();
        }

        // 2. Mathematically recalculate the averages from scratch
        const totals = { f2p: 0, afk: 0, story: 0, gameplay: 0 };
        const counts = { f2p: 0, afk: 0, story: 0, gameplay: 0 };

        userRatings.forEach(r => {
            ['f2p', 'afk', 'story', 'gameplay'].forEach(cat => {
                if (r[cat] > 0) {
                    totals[cat] += r[cat];
                    counts[cat]++;
                }
            });
        });

        const newRatings = { ...game.ratings }; // Preserve Age Rating
        const newCounts = { total_reviews: userRatings.length };
        let overallTotal = 0;
        let overallCount = 0;

        ['f2p', 'afk', 'story', 'gameplay'].forEach(cat => {
            if (counts[cat] > 0) {
                newRatings[cat] = (totals[cat] / counts[cat]).toFixed(1);
                newCounts[cat] = counts[cat];
                overallTotal += totals[cat] / counts[cat];
                overallCount++;
            } else {
                newRatings[cat] = null;
                newCounts[cat] = 0;
            }
        });

        if (overallCount > 0) {
            newRatings.overall = (overallTotal / overallCount).toFixed(1);
        }
        
        // 3. Forcefully bypass schema restrictions to permanently save the new fields
        await Game.updateOne(
            { id: gameId }, 
            { $set: { ratings: newRatings, rating_counts: newCounts, user_ratings: userRatings } }, 
            { strict: false }
        );

        broadcastLiveEvent('game_updated', { gameId });
        res.json({ success: true, ratings: newRatings, rating_counts: newCounts, user_ratings: userRatings });
    } catch (err) {
        console.error("Rating error:", err);
        res.status(500).json({ error: "Failed to save rating." });
    }
});

// --- CONTRIBUTION ROUTES ---
app.post('/api/contribute', async (req, res) => {
    const sessionToken = req.cookies.nurture_session;
    if (!sessionToken) return res.status(401).json({ error: "Must be signed in to contribute." });

    try {
        const decoded = jwt.verify(sessionToken, process.env.JWT_SECRET);
        const user = await User.collection.findOne(
            { _id: new mongoose.Types.ObjectId(decoded.userId) },
            { projection: { discordId: 1, username: 1, avatar: 1, customAvatar: 1, isBanned: 1, bannedIps: 1, lastActionTimestamp: 1 } }
        );
        if (!user) return res.status(401).json({ error: "User not found." });

        const clientIp = getClientIp(req);
        if (await checkUserOrIpBanned(user, clientIp)) {
            return res.status(403).json({ error: "Your account or IP address has been restricted from contributing." });
        }

        // Anti-Spam / Queue Flood Protection (Bypassed only for ADMIN_DISCORD_IDS)
        const now = Date.now();
        const lastActionMs = user.lastActionTimestamp ? new Date(user.lastActionTimestamp).getTime() : 0;
        if (!isStaffExempt(user.discordId)) {
            if (lastActionMs && (now - lastActionMs) < CONTRIBUTION_LIMITS.COOLDOWN_MS) {
                const secsLeft = Math.ceil((CONTRIBUTION_LIMITS.COOLDOWN_MS - (now - lastActionMs)) / 1000);
                return res.status(429).json({ error: `Please wait ${secsLeft}s before submitting another suggestion.` });
            }

            const dayAgo = new Date(now - 24 * 60 * 60 * 1000);
            const [pendingCount, dailyCount] = await Promise.all([
                Contribution.collection.countDocuments({
                    submitterDiscordId: user.discordId,
                    status: 'pending'
                }),
                Contribution.collection.countDocuments({
                    submitterDiscordId: user.discordId,
                    $or: [{ submittedAt: { $gte: dayAgo } }, { createdAt: { $gte: dayAgo } }]
                })
            ]);

            if (pendingCount >= CONTRIBUTION_LIMITS.MAX_PENDING_PER_USER) {
                return res.status(429).json({
                    error: `You currently have ${pendingCount} pending suggestions awaiting staff review. Please wait for some to be reviewed before submitting more.`
                });
            }

            if (dailyCount >= CONTRIBUTION_LIMITS.MAX_DAILY_PER_USER) {
                return res.status(429).json({
                    error: `Daily suggestion limit reached (${CONTRIBUTION_LIMITS.MAX_DAILY_PER_USER} per 24 hours). Thank you for contributing — please try again tomorrow!`
                });
            }
        }

        await User.collection.updateOne(
            { _id: user._id },
            { $set: { lastIp: clientIp, lastActionTimestamp: new Date() } }
        );

        await user.save();

       // Recursive sanitization to strip script tags and prevent NoSQL operators
        const sanitizeObj = (obj) => {
            if (typeof obj === 'string') return validateInput.sanitizeString(obj);
            if (Array.isArray(obj)) return obj.map(sanitizeObj);
            if (typeof obj === 'object' && obj !== null) {
                const newObj = {};
                for (let key in obj) {
                    if (key.startsWith('$')) continue; // Drop malicious MongoDB operators
                    newObj[key] = sanitizeObj(obj[key]);
                }
                return newObj;
            }
            return obj;
        };

        const gameId = validateInput.sanitizeString(req.body.gameId);
        const itemCategory = validateInput.sanitizeString(req.body.itemCategory);
        const actionType = validateInput.sanitizeString(req.body.actionType);
        const targetIdentifier = validateInput.sanitizeString(req.body.targetIdentifier);
        const data = sanitizeObj(req.body.data);

        // Automatically extract YouTube video ID if a New Player Guide link was submitted
        if (data && data.new_player_guide) {
            const extractedId = extractYouTubeId(data.new_player_guide);
            if (extractedId) data.new_player_video_id = extractedId;
        }

        // 1. Save sanitized draft to MongoDB
        const newContribution = new Contribution({
            submitterDiscordId: user.discordId,
            submitterUsername: user.username,
            gameId,
            itemCategory,
            actionType,
            targetIdentifier,
            data
        });
        await newContribution.save({ validateBeforeSave: false });

        // 2. Build diff (for EDITs), top-right submitter avatar thumbnail, and directly rendered image preview
        const actionLabels = { CREATE: 'Add New', EDIT: 'Update', DELETE: 'Remove / Report Expired' };
        const friendlyAction = actionLabels[actionType] || actionType;
        const isAvatarSubmission = itemCategory === 'ProfileAvatar' && data && /^https:\/\//i.test(data.customAvatar || '');

        let existingGame = null;
        if (gameId && gameId !== 'profile' && (actionType === 'EDIT' || actionType === 'DELETE')) {
            existingGame = await Game.collection.findOne({ id: gameId });
        }

        const diffSection = (actionType === 'EDIT' && !isAvatarSubmission && existingGame)
            ? buildEditDiffBlock(existingGame, itemCategory, targetIdentifier, data)
            : '';

        const noteLine = data?.commitMessage ? `• **Contributor Note:** ${data.commitMessage}` : '';
        const bodyDetails = diffSection
            ? [diffSection, noteLine].filter(Boolean).join('\n\n')
            : formatContributionHumanReadable(itemCategory, actionType, targetIdentifier, data, { forDiscord: true });

        const submitterAvatarUrl = resolveUserDiscordAvatarUrl(user);
        const renderedImageUrl = isAvatarSubmission
            ? resolveAbsoluteHttpsUrl(data.customAvatar)
            : resolveAbsoluteHttpsUrl(data?.banner_url);

        let embedDescription = `**Submitted by:** ${user.username} (${user.discordId})\n**Target:** ${targetIdentifier || 'New Entry'}\n\n${bodyDetails}`;
        if (embedDescription.length > 4000) {
            embedDescription = embedDescription.substring(0, 3990) + '\n...';
        }

        const discordPayload = {
            embeds: [{
                title: isAvatarSubmission
                    ? `🖼️ Custom Profile Picture Request — ${user.username}`
                    : `📬 ${friendlyAction} ${itemCategory} — ${gameId || 'General'}`,
                description: embedDescription,
                color: isAvatarSubmission ? 0xFFD147 : (actionType === 'EDIT' ? 0xF6C85F : (actionType === 'DELETE' ? 0xE85D96 : 0x5CD69A)),
                thumbnail: { url: submitterAvatarUrl },
                ...(renderedImageUrl ? { image: { url: renderedImageUrl } } : {})
            }],
            components: [{
                type: 1,
                components: [
                    { type: 2, style: 3, label: "Approve", custom_id: `approve_${newContribution._id}` },
                    ...(isAvatarSubmission ? [] : [{ type: 2, style: 1, label: "Tweak & Approve", custom_id: `tweak_${newContribution._id}` }]),
                    { type: 2, style: 4, label: "Deny", custom_id: `deny_${newContribution._id}` },
                    { type: 2, style: 4, label: "Ban User + IP", custom_id: `banuser_${user.discordId}` }
                ]
            }]
        };

        await axios.post(`https://discord.com/api/v10/channels/1559219529593397279/messages`, discordPayload, {
            headers: {
                'Authorization': `Bot ${process.env.DISCORD_BOT_TOKEN}`,
                'Content-Type': 'application/json'
            }
        });

        res.json({ success: true, message: "Contribution submitted for review!" });
    } catch (err) {
        console.error("Contribution error:", err);
        // Expose the raw error message to the frontend alert
        res.status(500).json({ error: err.message || "Failed to process contribution." });
    }
});

// Expose live POINT_WEIGHTS so editing them at the top of server.js updates the UI automatically
app.get('/api/point-weights', (req, res) => {
    res.json(POINT_WEIGHTS);
});

// --- LEADERBOARD API ROUTES (STRICTLY MAX 11 USERS QUERIED: TOP 10 + 1 CURRENT USER) ---
app.get('/api/leaderboard', async (req, res) => {
    try {
        let top10 = getCached('global_lb');
        if (!top10) {
            top10 = await User.collection.find(
                { totalPoints: { $gt: 0 } },
                { projection: { _id: 0, username: 1, discordId: 1, avatar: 1, customAvatar: 1, totalPoints: 1 } }
            ).sort({ totalPoints: -1 }).limit(10).toArray();
            setCached('global_lb', top10, 600);
        }

        let userRank = null;
        const token = req.cookies.nurture_session;
        if (token) {
            try {
                const decoded = jwt.verify(token, process.env.JWT_SECRET);
                const inTop10Idx = top10.findIndex(u => u.discordId === decoded.discordId);
                if (inTop10Idx !== -1) {
                    userRank = { rank: inTop10Idx + 1, ...top10[inTop10Idx] };
                } else {
                    const me = await User.collection.findOne(
                        { discordId: decoded.discordId, totalPoints: { $gt: 0 } },
                        { projection: { _id: 0, username: 1, discordId: 1, avatar: 1, customAvatar: 1, totalPoints: 1 } }
                    );
                    if (me) {
                        const higherCount = await User.collection.countDocuments({ totalPoints: { $gt: me.totalPoints } });
                        userRank = {
                            rank: higherCount + 1,
                            username: me.username,
                            avatar: me.avatar,
                            customAvatar: me.customAvatar || '',
                            discordId: me.discordId,
                            totalPoints: me.totalPoints
                        };
                    }
                }
            } catch (e) {}
        }

        res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
        res.json({ top10, userRank });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch leaderboard" });
    }
});

app.get('/api/leaderboard/game/:gameId', async (req, res) => {
    try {
        const gameId = validateInput.sanitizeString(req.params.gameId).replace(/[.$]/g, '');
        const fieldPath = `gamePoints.${gameId}`;
        const cacheKey = `game_lb_${gameId}`;

        let top10 = getCached(cacheKey);
        if (!top10) {
            const rawTop10 = await User.collection.find(
                { [fieldPath]: { $gt: 0 } },
                { projection: { _id: 0, username: 1, discordId: 1, avatar: 1, [fieldPath]: 1 } }
            ).sort({ [fieldPath]: -1 }).limit(10).toArray();

            top10 = rawTop10.map(u => ({
                username: u.username,
                discordId: u.discordId,
                avatar: u.avatar,
                points: (u.gamePoints && u.gamePoints[gameId]) || 0
            }));
            setCached(cacheKey, top10, 600);
        }

        let userRank = null;
        const token = req.cookies.nurture_session;
        if (token) {
            try {
                const decoded = jwt.verify(token, process.env.JWT_SECRET);
                const inTop10Idx = top10.findIndex(u => u.discordId === decoded.discordId);
                if (inTop10Idx !== -1) {
                    userRank = { rank: inTop10Idx + 1, ...top10[inTop10Idx] };
                } else {
                    // Fetch ONLY the 11th user (the caller) + an index count for their rank
                    const me = await User.collection.findOne(
                        { discordId: decoded.discordId },
                        { projection: { _id: 0, username: 1, discordId: 1, avatar: 1, [fieldPath]: 1 } }
                    );
                    if (me) {
                        const myPts = (me.gamePoints && me.gamePoints[gameId]) || 0;
                        const higherCount = myPts > 0
                            ? await User.collection.countDocuments({ [fieldPath]: { $gt: myPts } })
                            : await User.collection.countDocuments({ [fieldPath]: { $gt: 0 } });
                        userRank = {
                            rank: higherCount + 1,
                            username: me.username,
                            avatar: me.avatar,
                            discordId: me.discordId,
                            points: myPts
                        };
                    }
                }
            } catch (e) {}
        }

        res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
        res.json({ top10, userRank });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch game leaderboard" });
    }
});

app.post('/api/user/star', async (req, res) => {
    const token = req.cookies.nurture_session;
    if (!token) return res.status(401).json({ error: 'Unauthorized' });

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
        const user = await User.collection.findOne({ _id: new mongoose.Types.ObjectId(decoded.userId) }, { projection: { starredGames: 1 } });
        if (!user) return res.status(401).json({ error: 'User not found' });

        const { gameId } = req.body;
        let starredGames = Array.isArray(user.starredGames) ? user.starredGames : [];

        if (starredGames.includes(gameId)) {
            starredGames = starredGames.filter(id => id !== gameId); 
        } else {
            starredGames.push(gameId); 
        }

        await User.collection.updateOne(
            { _id: user._id },
            { $set: { starredGames } }
        );
        res.json({ success: true, starredGames });
    } catch (err) {
        res.status(500).json({ error: 'Server error' });
    }
});

// Unified Cross-Device Sync Endpoint (Settings, Subnav Favorites, Changelog State)
app.post('/api/user/sync', async (req, res) => {
    const token = req.cookies.nurture_session;
    if (!token) return res.status(401).json({ error: 'Unauthorized' });

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
        const updates = {};

        // 1. Display & Accessibility Settings (showLb, lbSide, lowSpecMode, themeMode, textScale, dyslexicFont)
        if (req.body.settings && typeof req.body.settings === 'object') {
            const validThemes = ['dark', 'light', 'contrast'];
            const validScales = ['sm', 'md', 'lg', 'xl'];
            updates.settings = {
                showLb: Boolean(req.body.settings.showLb),
                lbSide: req.body.settings.lbSide === 'left' ? 'left' : 'right',
                lowSpecMode: Boolean(req.body.settings.lowSpecMode),
                themeMode: validThemes.includes(req.body.settings.themeMode) ? req.body.settings.themeMode : 'dark',
                textScale: validScales.includes(req.body.settings.textScale) ? req.body.settings.textScale : 'md',
                dyslexicFont: Boolean(req.body.settings.dyslexicFont)
            };
        }

        // 1.5 profile pitcure req
        if (req.body.clearCustomAvatar === true) {
            updates.customAvatar = '';
        }

        // 2. Collapsed Changelog Version ID
        if (req.body.collapsedChangelogId !== undefined) {
            updates.collapsedChangelogId = validateInput.sanitizeString(String(req.body.collapsedChangelogId || ''));
        }

       // 3. Per-Game Favorited Subnav Items
        const updatedFavGameIds = [];
        if (req.body.starredSubItems && typeof req.body.starredSubItems === 'object') {
            for (const [gId, items] of Object.entries(req.body.starredSubItems)) {
                const cleanGameId = validateInput.sanitizeString(gId).replace(/[.$]/g, '');
                if (cleanGameId && Array.isArray(items)) {
                    updates[`starredSubItems.${cleanGameId}`] = [...new Set(
                        items.slice(0, 200).map(id => validateInput.sanitizeString(String(id)))
                    )];
                    updatedFavGameIds.push(cleanGameId);
                }
            }
        }

        // 4. Copied Coupon Codes [historical]
        if (req.body.copiedCoupons && typeof req.body.copiedCoupons === 'object') {
            for (const [gId, codes] of Object.entries(req.body.copiedCoupons)) {
                const cleanGameId = validateInput.sanitizeString(gId).replace(/[.$]/g, '');
                if (cleanGameId && Array.isArray(codes)) {
                    updates[`copiedCoupons.${cleanGameId}`] = codes
                        .slice(0, 200)
                        .map(c => validateInput.sanitizeString(String(c)));
                }
            }
        }

       // Strict HTTPS & Domain Allowlist for Public Profile Canvas Nodes
        const ALLOWED_IFRAME_HOSTS = new Set([
            'youtube.com', 'www.youtube.com', 'www.youtube-nocookie.com', 'youtu.be',
            'docs.google.com', 'drive.google.com',
            'tiermaker.com', 'www.tiermaker.com',
            'enka.network', 'fribbels.github.io', 'prydwen.gg', 'www.prydwen.gg',
            'starrailstation.com', 'paimon.moe', 'wuwatracker.com', 'thebd2pulse.com',
            'open.spotify.com', 'w.soundcloud.com'
        ]);

        const isSafeCanvasUrl = (rawUrl, type) => {
            try {
                const parsed = new URL(rawUrl);
                if (parsed.protocol !== 'https:') return false;
                const host = parsed.hostname.toLowerCase();
                if (type === 'iframe') {
                    return ALLOWED_IFRAME_HOSTS.has(host);
                }
                // Images: allow any valid public HTTPS host (blocks javascript:, data:, localhost, private IPs)
                if (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[::1\])/.test(host)) {
                    return false;
                }
                return true;
            } catch (e) {
                return false;
            }
        };

        // 5. User Profile Canvas / Notebook Nodes (Hardened HTTPS + Allowlist)
        if (Array.isArray(req.body.canvasNodes)) {
            updates.canvasNodes = req.body.canvasNodes.slice(0, 40).map(node => {
                const type = node.type === 'iframe' ? 'iframe' : 'image';
                const cleanUrl = validateInput.sanitizeString(String(node.url || '')).trim().substring(0, 1200);
                if (!isSafeCanvasUrl(cleanUrl, type)) return null;
                return {
                    id: validateInput.sanitizeString(String(node.id || Date.now())).substring(0, 50),
                    title: validateInput.sanitizeString(String(node.title || 'Untitled Node')).substring(0, 80),
                    type,
                    url: cleanUrl,
                    width: Math.min(1400, Math.max(220, parseInt(node.width) || 360)),
                    height: Math.min(1000, Math.max(180, parseInt(node.height) || 280))
                };
            }).filter(Boolean);
        }

        // 6. Per-Game Friend Codes / UIDs ({ [gameId]: { uid, server, ign } })
        if (req.body.friendCodes && typeof req.body.friendCodes === 'object' && !Array.isArray(req.body.friendCodes)) {
            const cleanCodes = {};
            for (const [gId, entry] of Object.entries(req.body.friendCodes).slice(0, 100)) {
                const cleanGameId = validateInput.sanitizeString(gId).replace(/[.$]/g, '').trim();
                if (!cleanGameId || !entry || typeof entry !== 'object') continue;
                const uid = validateInput.sanitizeString(String(entry.uid || '')).trim().substring(0, 48);
                if (!uid) continue; // Omitting uid removes the friend code cleanly
                cleanCodes[cleanGameId] = {
                    uid,
                    server: validateInput.sanitizeString(String(entry.server || '')).trim().substring(0, 28),
                    ign: validateInput.sanitizeString(String(entry.ign || '')).trim().substring(0, 40)
                };
            }
            updates.friendCodes = cleanCodes;
        }

        if (Object.keys(updates).length > 0) {
            await User.collection.updateOne(
                { _id: new mongoose.Types.ObjectId(decoded.userId) },
                { $set: updates }
            );
            updatedFavGameIds.forEach(gId => {
                broadcastLiveEvent('game_updated', { gameId: gId });
            });
        }

        res.json({ success: true });
    } catch (err) {
        console.error("User sync error:", err);
        res.status(500).json({ error: 'Failed to sync preferences' });
    }
});

// --- PERMANENT DEVICE IMAGE UPLOAD ENDPOINT (IMGBB PRIMARY + CLOUDINARY FALLBACK) ---
app.post('/api/upload-image', async (req, res) => {
    const token = req.cookies.nurture_session;
    if (!token) return res.status(401).json({ error: 'Must be signed in to upload images.' });

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
        const user = await User.collection.findOne(
            { _id: new mongoose.Types.ObjectId(decoded.userId) },
            { projection: { isBanned: 1, bannedIps: 1 } }
        );
        if (!user) return res.status(401).json({ error: 'User not found.' });

        const clientIp = getClientIp(req);
        if (await checkUserOrIpBanned(user, clientIp)) {
            return res.status(403).json({ error: 'Your account has been restricted from uploading.' });
        }

        const { imageBase64, filename } = req.body;
        if (!imageBase64 || typeof imageBase64 !== 'string') {
            return res.status(400).json({ error: 'No image data provided.' });
        }

        const matches = imageBase64.match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,(.+)$/i);
        if (!matches) {
            return res.status(400).json({ error: 'Only PNG, JPG, WebP, and GIF images are allowed.' });
        }

        const base64Data = matches[2];
        const fileBuffer = Buffer.from(base64Data, 'base64');
        if (fileBuffer.length > 8 * 1024 * 1024) {
            return res.status(400).json({ error: 'Image must be under 8MB.' });
        }

        const safeName = (filename || `nurture_${Date.now()}`)
            .replace(/\.[^/.]+$/, '')
            .replace(/[^a-zA-Z0-9_-]/g, '_')
            .substring(0, 60);

        // 1. Primary Permanent Host: ImgBB (No expiration parameter = permanent storage)
        if (process.env.IMGBB_API_KEY) {
            try {
                const formParams = new URLSearchParams();
                formParams.append('image', base64Data);
                formParams.append('name', safeName);

                const imgbbRes = await axios.post(
                    `https://api.imgbb.com/1/upload?key=${encodeURIComponent(process.env.IMGBB_API_KEY)}`,
                    formParams.toString(),
                    {
                        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                        timeout: 12000
                    }
                );

                const hostedUrl = imgbbRes.data?.data?.url || imgbbRes.data?.data?.display_url;
                if (hostedUrl) {
                    return res.json({ success: true, url: hostedUrl, host: 'imgbb' });
                }
            } catch (imgbbErr) {
                console.warn('ImgBB upload failed, trying Cloudinary fallback:', imgbbErr.message);
            }
        }

        // 2. Automatic Permanent Fallback: Cloudinary Signed API (Auto-optimized WebP delivery)
        if (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET) {
            try {
                const timestamp = Math.floor(Date.now() / 1000);
                const folder = 'nurture_canvas';
                const sigPayload = `folder=${folder}&timestamp=${timestamp}${process.env.CLOUDINARY_API_SECRET}`;
                const signature = crypto.createHash('sha1').update(sigPayload).digest('hex');

                const cloudParams = new URLSearchParams();
                cloudParams.append('file', imageBase64);
                cloudParams.append('api_key', process.env.CLOUDINARY_API_KEY);
                cloudParams.append('timestamp', String(timestamp));
                cloudParams.append('folder', folder);
                cloudParams.append('signature', signature);

                const cloudRes = await axios.post(
                    `https://api.cloudinary.com/v1_1/${encodeURIComponent(process.env.CLOUDINARY_CLOUD_NAME)}/image/upload`,
                    cloudParams.toString(),
                    {
                        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                        timeout: 12000
                    }
                );

                const secureUrl = cloudRes.data?.secure_url;
                if (secureUrl) {
                    const optimizedUrl = secureUrl.replace('/upload/', '/upload/f_auto,q_auto/');
                    return res.json({ success: true, url: optimizedUrl, host: 'cloudinary' });
                }
            } catch (cloudErr) {
                console.warn('Cloudinary fallback failed:', cloudErr.message);
            }
        }

        return res.status(503).json({
            error: 'Image upload service is not configured yet. Add IMGBB_API_KEY (or Cloudinary keys) in Vercel Environment Variables, or paste a direct HTTPS image URL.'
        });
    } catch (err) {
        console.error('Image upload error:', err.message);
        res.status(500).json({ error: 'Failed to upload image. Please try again or paste a direct image URL.' });
    }
});

// Helper: Appends a mailbox entry directly in MongoDB so parentId/parentType are never stripped by Mongoose
const pushUserMailboxEntry = async (filter, entry) => {
    const doc = {
        _id: new mongoose.Types.ObjectId(),
        date: new Date(),
        read: false,
        ...entry
    };
    await User.collection.updateOne(filter, { $push: { mailbox: doc } });
    return doc;
};

app.get('/api/mailbox', async (req, res) => {
    const token = req.cookies.nurture_session;
    if (!token) return res.status(401).json({ error: "Unauthorized" });

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
        const user = await User.collection.findOne(
            { _id: new mongoose.Types.ObjectId(decoded.userId) },
            { projection: { mailbox: 1, discordId: 1 } }
        );
        if (!user) return res.status(401).json({ error: "Unauthorized" });

        const contributions = await Contribution.collection.find({ submitterDiscordId: user.discordId }).toArray();

        let allItems = (Array.isArray(user.mailbox) ? user.mailbox : []).map(m => ({
            id: String(m._id),
            parentId: m.parentId ? String(m.parentId) : null,
            parentType: m.parentType || null,
            direction: m.direction,
            subject: m.subject,
            content: m.content,
            adminUsername: m.adminUsername,
            adminAvatar: m.adminAvatar,
            date: m.date || new Date(),
            read: Boolean(m.read)
        }));

        const actionLabels = { CREATE: 'Added', EDIT: 'Edited', DELETE: 'Removed / Reported' };
        contributions.forEach(c => {
            const cleanSummary = formatContributionHumanReadable(c.itemCategory, c.actionType, c.targetIdentifier, c.data)
                .replace(/\*\*/g, '');

            allItems.push({
                id: String(c._id),
                parentId: null,
                parentType: 'CONTRIBUTION_ROOT',
                direction: 'OUTBOUND_CONTRIBUTION',
                category: c.itemCategory || 'Contribution',
                gameId: c.gameId || '',
                subject: `${actionLabels[c.actionType] || 'Suggested'} ${c.itemCategory}${c.gameId && c.gameId !== 'profile' ? ` — ${c.gameId}` : ''}`,
                content: cleanSummary,
                status: c.status || 'pending',
                date: c.submittedAt || c.createdAt || (c._id && typeof c._id.getTimestamp === 'function' ? c._id.getTimestamp() : new Date()),
                read: true
            });
        });

        res.setHeader('Cache-Control', 'private, no-cache, no-store');
        res.json(allItems.sort((a, b) => new Date(b.date) - new Date(a.date)));
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch mailbox" });
    }
});

app.post('/api/mailbox/send', async (req, res) => {
    const sessionToken = req.cookies.nurture_session;
    if (!sessionToken) return res.status(401).json({ error: "Unauthorized" });

    try {
        const decoded = jwt.verify(sessionToken, process.env.JWT_SECRET, { algorithms: ['HS256'] });
        const user = await User.collection.findOne(
            { _id: new mongoose.Types.ObjectId(decoded.userId) },
            { projection: { username: 1, discordId: 1, avatar: 1, customAvatar: 1, isBanned: 1, bannedIps: 1 } }
        );
        if (!user) return res.status(401).json({ error: "User not found." });

        const clientIp = getClientIp(req);
        await User.collection.updateOne({ _id: user._id }, { $set: { lastIp: clientIp } });
        if (await checkUserOrIpBanned(user, clientIp)) {
            return res.status(403).json({ error: "Your account or IP address has been restricted from messaging." });
        }

        let { subject, content, parentId } = req.body;
        if (!content || typeof content !== 'string') return res.status(400).json({ error: "Invalid message content." });

        content = content.trim().substring(0, 2000);
        if (!content) return res.status(400).json({ error: "Message content cannot be blank." });
        subject = (subject || 'User Inquiry').trim().substring(0, 100);

        const cleanParentId = (parentId && /^[a-f\d]{24}$/i.test(String(parentId))) ? String(parentId) : null;

        // 1. Save outbound message (or follow-up reply inside an existing thread)
        const savedEntry = await pushUserMailboxEntry({ _id: user._id }, {
            direction: 'OUTBOUND',
            parentId: cleanParentId,
            parentType: cleanParentId ? 'MAIL' : null,
            subject,
            content,
            read: true
        });

        const threadRootId = cleanParentId || String(savedEntry._id);

        const discordPayload = {
            embeds: [{
                title: `${cleanParentId ? '↩️ Thread Reply' : '📩 Mail'} from User: ${user.username} (${user.discordId})`,
                description: `**Subject:** ${subject}\n\n${content}`,
                color: 0x5865F2,
                thumbnail: { url: resolveUserDiscordAvatarUrl(user) }
            }],
            components: [{
                type: 1,
                components: [
                    { type: 2, style: 1, label: "Reply to User", custom_id: `replymail_${user._id}_${threadRootId}` }
                ]
            }]
        };

        await axios.post(`https://discord.com/api/v10/channels/1559219529593397279/messages`, discordPayload, {
            headers: { 'Authorization': `Bot ${process.env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' }
        });

        res.json({ success: true, messageId: String(savedEntry._id), threadId: threadRootId });
    } catch (err) {
        console.error("Mailbox send error:", err);
        res.status(500).json({ error: "Failed to send message" });
    }
});

app.post('/api/mailbox/mark-read', async (req, res) => {
    const token = req.cookies.nurture_session;
    if (!token) return res.status(401).json({ error: "Unauthorized" });

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
        const userObjectId = new mongoose.Types.ObjectId(decoded.userId);
        const { messageIds } = req.body;

        if (Array.isArray(messageIds) && messageIds.length > 0) {
            const objIds = messageIds
                .filter(id => /^[a-f\d]{24}$/i.test(String(id)))
                .map(id => new mongoose.Types.ObjectId(String(id)));
            if (objIds.length > 0) {
                await User.collection.updateOne(
                    { _id: userObjectId },
                    { $set: { 'mailbox.$[elem].read': true } },
                    { arrayFilters: [{ 'elem._id': { $in: objIds } }] }
                );
            }
        } else {
            await User.collection.updateOne(
                { _id: userObjectId },
                { $set: { 'mailbox.$[].read': true } }
            );
        }

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: "Failed to update mailbox" });
    }
});

// Applies approved LoreChapter, LoreNode, and LoreEdge contributions to game.story_master
const applyStoryMasterContribution = async (game, contribution, nowIso) => {
    const sm = (game.story_master && typeof game.story_master === 'object')
        ? {
            chapters: Array.isArray(game.story_master.chapters) ? [...game.story_master.chapters] : [],
            nodes: Array.isArray(game.story_master.nodes) ? [...game.story_master.nodes] : [],
            edges: Array.isArray(game.story_master.edges) ? [...game.story_master.edges] : []
        }
        : { chapters: [], nodes: [], edges: [] };

    const cat = contribution.itemCategory;
    const action = (contribution.actionType || 'CREATE').toUpperCase();
    const d = contribution.data || {};

    if (cat === 'LoreChapter') {
        if (action === 'CREATE') {
            const chapId = (d.id || d.title || `chapter_${Date.now()}`).toLowerCase().replace(/[^a-z0-9]+/g, '-');
            if (!sm.chapters.some(c => c.id === chapId)) {
                sm.chapters.push({
                    id: chapId,
                    title: d.title || 'Untitled Chapter',
                    description: d.description || 'Community-curated lore chapter.',
                    coverIcon: d.coverIcon || '📜',
                    submitterUsername: contribution.submitterUsername,
                    submitterDiscordId: contribution.submitterDiscordId,
                    createdAt: nowIso
                });
            }
        }
    } else if (cat === 'LoreNode') {
        if (action === 'CREATE') {
            sm.nodes.push({
                id: `node_${new mongoose.Types.ObjectId().toString()}`,
                chapterId: d.chapterId || 'main-storyline',
                title: d.title || 'Untitled Event',
                eraLabel: d.eraLabel || 'Unknown Era',
                timeOrder: Number(d.timeOrder) || 10,
                parallelSlot: Number(d.parallelSlot) || 0,
                summary: d.summary || '',
                characters: d.characters || '',
                sourceUrl: d.url || d.sourceUrl || '',
                iconUrl: d.iconUrl || '',
                submitterUsername: contribution.submitterUsername,
                submitterDiscordId: contribution.submitterDiscordId,
                createdAt: nowIso
            });
        } else if (action === 'EDIT') {
            const idx = sm.nodes.findIndex(n => n.id === contribution.targetIdentifier || n.title === contribution.targetIdentifier);
            if (idx !== -1) {
                sm.nodes[idx] = {
                    ...sm.nodes[idx],
                    title: d.title !== undefined ? d.title : sm.nodes[idx].title,
                    eraLabel: d.eraLabel !== undefined ? d.eraLabel : sm.nodes[idx].eraLabel,
                    timeOrder: d.timeOrder !== undefined ? Number(d.timeOrder) : sm.nodes[idx].timeOrder,
                    parallelSlot: d.parallelSlot !== undefined ? Number(d.parallelSlot) : sm.nodes[idx].parallelSlot,
                    summary: d.summary !== undefined ? d.summary : sm.nodes[idx].summary,
                    characters: d.characters !== undefined ? d.characters : sm.nodes[idx].characters,
                    sourceUrl: d.url !== undefined ? d.url : sm.nodes[idx].sourceUrl,
                    updatedAt: nowIso
                };
            }
        } else if (action === 'DELETE') {
            sm.nodes = sm.nodes.filter(n => n.id !== contribution.targetIdentifier && n.title !== contribution.targetIdentifier);
            sm.edges = sm.edges.filter(e => e.fromNodeId !== contribution.targetIdentifier && e.toNodeId !== contribution.targetIdentifier);
        }
    } else if (cat === 'LoreEdge') {
        if (action === 'CREATE' && d.fromNodeId && d.toNodeId && d.fromNodeId !== d.toNodeId) {
            const duplicate = sm.edges.some(e => e.fromNodeId === d.fromNodeId && e.toNodeId === d.toNodeId && e.chapterId === d.chapterId);
            if (!duplicate) {
                sm.edges.push({
                    id: `edge_${new mongoose.Types.ObjectId().toString()}`,
                    chapterId: d.chapterId || 'main-storyline',
                    fromNodeId: d.fromNodeId,
                    toNodeId: d.toNodeId,
                    relationLabel: d.relationLabel || 'Led to',
                    submitterUsername: contribution.submitterUsername,
                    submitterDiscordId: contribution.submitterDiscordId,
                    createdAt: nowIso
                });
            }
        } else if (action === 'DELETE') {
            sm.edges = sm.edges.filter(e => e.id !== contribution.targetIdentifier);
        }
    }

    await Game.collection.updateOne(
        { id: contribution.gameId },
        { $set: { story_master: sm, last_edited_at: nowIso } }
    );
};

// --- UPDATED DISCORD INTERACTIONS (APPROVE / DENY / REPLY LOGIC) ---
app.post('/api/interactions', verifyKeyMiddleware(process.env.DISCORD_PUBLIC_KEY), async (req, res) => {
    const interaction = req.body;
    if (interaction.type === InteractionType.PING) return res.send({ type: InteractionResponseType.PONG });

    if (interaction.type === InteractionType.MESSAGE_COMPONENT) {
        const customId = interaction.data.custom_id;
        const [action, targetId, threadRootId] = customId.split('_');

        try {
            if (action === 'replymail') {
                return res.send({
                    type: InteractionResponseType.MODAL,
                    data: {
                        custom_id: threadRootId ? `modal_replymail_${targetId}_${threadRootId}` : `modal_replymail_${targetId}`,
                        title: "Reply to User",
                        components: [{ type: 1, components: [{ type: 4, custom_id: "reply_text", label: "Message:", style: 2, min_length: 1, max_length: 2000, required: true }] }]
                    }
                });
            }

            const contribution = await Contribution.findById(targetId);
            if (!contribution) return res.send({ type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: "Contribution not found.", flags: 64 } });

            if (action === 'tweak') {
                return res.send({
                    type: InteractionResponseType.MODAL,
                    data: {
                        custom_id: `modal_tweak_${targetId}`,
                        title: "Tweak Contribution",
                        components: [{ type: 1, components: [{ type: 4, custom_id: "tweaked_data", label: "Edit JSON:", style: 2, value: JSON.stringify(contribution.data, null, 2), required: true }] }]
                    }
                });
            }

            const user = await User.findOne({ discordId: contribution.submitterDiscordId });
            const adminAvatar = interaction.member.user.avatar ? `https://cdn.discordapp.com/avatars/${interaction.member.user.id}/${interaction.member.user.avatar}.webp` : 'https://cdn.discordapp.com/embed/avatars/0.webp';

            // REMEMBER ME 1
            if (action === 'approve') {
                await Contribution.updateOne({ _id: contribution._id }, { $set: { status: 'approved' } });

                const nowIso = new Date().toISOString();

                if (contribution.itemCategory === 'ProfileAvatar') {
                    const newAvatarUrl = String(contribution.data?.customAvatar || '').trim();
                    if (/^https:\/\//i.test(newAvatarUrl)) {
                        await User.collection.updateOne(
                            { discordId: contribution.submitterDiscordId },
                            { $set: { customAvatar: newAvatarUrl } }
                        );
                        memCache.delete('global_lb');
                        for (const key of memCache.keys()) {
                            if (key.startsWith('game_lb_')) memCache.delete(key);
                        }
                    }
                    if (user) {
                        await pushUserMailboxEntry({ _id: user._id }, {
                            direction: 'INBOUND',
                            parentId: String(contribution._id),
                            parentType: 'CONTRIBUTION',
                            subject: 'Profile Picture Approved!',
                            content: 'Your custom profile picture has been approved and is now live across Nurture.',
                            adminUsername: interaction.member.user.username,
                            adminAvatar: adminAvatar
                        });
                    }
                    return res.send({
                        type: InteractionResponseType.UPDATE_MESSAGE,
                        data: { content: `✅ **Profile picture approved by <@${interaction.member.user.id}>**`, components: [] }
                    });
                }

                if (contribution.itemCategory === 'Game' && contribution.actionType === 'CREATE') {
                    const existing = await Game.collection.findOne({ id: contribution.gameId });
                    if (!existing) {
                        await Game.collection.insertOne({
                            ...contribution.data,
                            createdAt: nowIso
                        });
                    }
                } else if (contribution.gameId) {
                    const game = await Game.collection.findOne({ id: contribution.gameId });
                    if (game) {
                        // If a coupon code was submitted, always route it to game.coupons
                        const isCouponSubmission = contribution.itemCategory === 'Coupon' || Boolean(contribution.data && contribution.data.code);

                        if (!isCouponSubmission && (contribution.itemCategory === 'Overview' || contribution.itemCategory === 'Game')) {
                            let updates = { last_edited_at: nowIso };
                            
                            if (contribution.data.overview_text !== undefined) updates.overview_text = contribution.data.overview_text;
                            if (contribution.data.new_player_guide !== undefined) {
                                updates.new_player_guide = contribution.data.new_player_guide;
                                const extractedVid = extractYouTubeId(contribution.data.new_player_guide);
                                if (extractedVid) updates.new_player_video_id = extractedVid;
                            }
                            if (contribution.data.redeem_portal_url !== undefined) updates.redeem_portal_url = contribution.data.redeem_portal_url;
                            if (contribution.data.twitter_url !== undefined) updates.twitter_url = contribution.data.twitter_url;
                            if (contribution.data.redeem_codes_url !== undefined) updates.redeem_codes_url = contribution.data.redeem_codes_url;
                            if (contribution.data.new_player_video_id !== undefined) updates.new_player_video_id = contribution.data.new_player_video_id;
                            if (contribution.data.trailer_id !== undefined) updates.trailer_id = contribution.data.trailer_id; 

                            if (contribution.data.banner_url !== undefined && contribution.data.banner_url !== '') {
                                updates.banner_url = contribution.data.banner_url;
                            }
                            
                            if (contribution.data.youtube_channel_url !== undefined) {
                                updates.youtube_channel_url = contribution.data.youtube_channel_url;
                                updates.youtube_channel_id = null;
                                updates.media_checked_at = null; // Force fresh YouTube channel video pull
                            }
                            if (contribution.data.update_banner_url !== undefined) updates.update_banner_url = contribution.data.update_banner_url;
                            if (Array.isArray(contribution.data.promo_images) && contribution.data.promo_images.length > 0) {
                                updates.promo_images = contribution.data.promo_images;
                            }
                            
                            if (contribution.data.age !== undefined && contribution.data.age !== '') {
                                updates['ratings.age'] = contribution.data.age;
                            }

                            if (Array.isArray(contribution.data.tags) && contribution.data.tags.length > 0) {
                                updates.tags = contribution.data.tags;
                            } else if (contribution.data.platform_tag && ['PC', 'Mobile', 'PC+Mobile'].includes(contribution.data.platform_tag)) {
                                const existingTags = Array.isArray(game.tags) ? game.tags.filter(t => !['PC', 'Mobile', 'PC+Mobile'].includes(t)) : [];
                                updates.tags = [contribution.data.platform_tag, ...existingTags];
                            }
                            
                            await Game.collection.updateOne({ id: contribution.gameId }, { $set: updates });
                        } else if (contribution.itemCategory === 'SubpageTag') {
                            const secKey = (contribution.data.section || 'guides').toLowerCase();
                            const newTag = (contribution.data.tag || '').trim();
                            if (newTag) {
                                const customSubtags = (game.custom_subtags && typeof game.custom_subtags === 'object') ? { ...game.custom_subtags } : {};
                                const existingList = Array.isArray(customSubtags[secKey]) ? customSubtags[secKey] : [];
                                if (!existingList.some(t => t.toLowerCase() === newTag.toLowerCase())) {
                                    existingList.push(newTag);
                                }
                                customSubtags[secKey] = existingList;
                                await Game.collection.updateOne(
                                    { id: contribution.gameId },
                                    { $set: { custom_subtags: customSubtags, last_edited_at: nowIso } }
                                );
                            }
                        } else if (['LoreChapter', 'LoreNode', 'LoreEdge'].includes(contribution.itemCategory)) {
                            await applyStoryMasterContribution(game, contribution, nowIso);
                        } else {
                            const lowerCat = isCouponSubmission ? 'coupon' : contribution.itemCategory.toLowerCase();
                            const catKey = lowerCat === 'community' ? 'communities' : (lowerCat === 'lore' ? 'lore' : `${lowerCat}s`);
                            const catArray = Array.isArray(game[catKey]) ? [...game[catKey]] : [];

                            if (contribution.actionType === 'CREATE') {
                                catArray.push({ 
                                    ...contribution.data, 
                                    submitterUsername: contribution.submitterUsername,
                                    submitterDiscordId: contribution.submitterDiscordId,
                                    createdAt: nowIso,
                                    _id: new mongoose.Types.ObjectId() 
                                });
                            }
                            else if (contribution.actionType === 'EDIT') {
                                const idx = catArray.findIndex(item => item._id?.toString() === contribution.targetIdentifier || item.title === contribution.targetIdentifier || item.code === contribution.targetIdentifier);
                                if (idx !== -1) {
                                    catArray[idx] = { 
                                        ...catArray[idx], 
                                        ...contribution.data,
                                        updatedAt: nowIso
                                    };
                                }
                            }
                            else if (contribution.actionType === 'DELETE') {
                                const idx = catArray.findIndex(item => item._id?.toString() === contribution.targetIdentifier || item.title === contribution.targetIdentifier || item.code === contribution.targetIdentifier);
                                if (idx !== -1) {
                                    if (catKey === 'coupons') {
                                        // Wrap expired coupon in red for 30 days instead of deleting immediately
                                        catArray[idx] = { ...catArray[idx], expiredAt: nowIso };
                                    } else {
                                        catArray.splice(idx, 1);
                                    }
                                }
                            }

                            await Game.collection.updateOne(
                                { id: contribution.gameId },
                                { $set: { [catKey]: catArray, last_edited_at: nowIso } }
                            );
                        }
                    }
                }

                if (user) {
                    const ptsEarned = getContributionPoints(contribution);
                    user.totalPoints = (user.totalPoints || 0) + ptsEarned;
                    if (contribution.gameId) {
                        if (!user.gamePoints) user.gamePoints = new Map();
                        if (typeof user.gamePoints.get === 'function') {
                            user.gamePoints.set(contribution.gameId, (user.gamePoints.get(contribution.gameId) || 0) + ptsEarned);
                        } else {
                            user.gamePoints[contribution.gameId] = (user.gamePoints[contribution.gameId] || 0) + ptsEarned;
                            user.markModified('gamePoints');
                        }
                    }
                    await user.save();
                    await pushUserMailboxEntry({ _id: user._id }, {
                        direction: 'INBOUND',
                        parentId: String(contribution._id),
                        parentType: 'CONTRIBUTION',
                        subject: `Approved (+${ptsEarned} pt${ptsEarned !== 1 ? 's' : ''})`,
                        content: `Your ${contribution.itemCategory} submission was approved!`,
                        adminUsername: interaction.member.user.username,
                        adminAvatar: adminAvatar
                    });
                }
                // Send notification live to user
                broadcastLiveEvent('game_updated', { gameId: contribution.gameId, discordId: contribution.submitterDiscordId });
                return res.send({ type: InteractionResponseType.UPDATE_MESSAGE, data: { content: `✅ **Approved by <@${interaction.member.user.id}>**`, components: [] } });
            }

            if (action === 'deny') {
                await Contribution.updateOne({ _id: contribution._id }, { $set: { status: 'rejected' } });
                if (user) {
                    await pushUserMailboxEntry({ _id: user._id }, {
                        direction: 'INBOUND',
                        parentId: String(contribution._id),
                        parentType: 'CONTRIBUTION',
                        subject: 'Submission Denied',
                        content: `Your ${contribution.itemCategory} submission was reviewed and rejected.`,
                        adminUsername: interaction.member.user.username,
                        adminAvatar: adminAvatar
                    });
                }
                return res.send({ type: InteractionResponseType.UPDATE_MESSAGE, data: { content: `❌ **Denied by <@${interaction.member.user.id}>**`, components: [] } });
            }

            if (action === 'banuser') {
                const targetUser = await User.collection.findOne({ discordId: targetId });
                if (!targetUser) {
                    return res.send({ type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: "User not found.", flags: 64 } });
                }
                const bannedIps = Array.isArray(targetUser.bannedIps) ? targetUser.bannedIps : [];
                if (targetUser.lastIp && !bannedIps.includes(targetUser.lastIp)) {
                    bannedIps.push(targetUser.lastIp);
                }
                await User.collection.updateOne(
                    { discordId: targetId },
                    { $set: { isBanned: true, bannedIps, bannedAt: new Date().toISOString() } }
                );
                return res.send({
                    type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
                    data: { content: `🔨 **Banned user \`${targetUser.username}\` (${targetId}) and IP \`${targetUser.lastIp || 'N/A'}\` from contributing.**` }
                });
            }
        } catch (err) { console.error("Interaction error:", err); }
    }

    if (interaction.type === InteractionType.MODAL_SUBMIT) {
        const customId = interaction.data.custom_id;
        
        if (customId.startsWith('modal_replymail_')) {
            const parts = customId.split('_');
            const userId = parts[2];
            const parentMailId = parts[3] || null;
            const replyText = interaction.data.components[0].components[0].value;
            const user = await User.collection.findOne(
                { _id: new mongoose.Types.ObjectId(userId) },
                { projection: { _id: 1, discordId: 1 } }
            );
            if (user) {
                const adminAv = interaction.member.user.avatar
                    ? `https://cdn.discordapp.com/avatars/${interaction.member.user.id}/${interaction.member.user.avatar}.webp`
                    : 'https://cdn.discordapp.com/embed/avatars/0.webp';
                await pushUserMailboxEntry({ _id: user._id }, {
                    direction: 'INBOUND',
                    parentId: parentMailId,
                    parentType: parentMailId ? 'MAIL' : null,
                    subject: 'Staff Reply',
                    content: replyText,
                    adminUsername: interaction.member.user.username,
                    adminAvatar: adminAv
                });
                broadcastLiveEvent('mail_updated', { discordId: user.discordId });
            }
            return res.send({ type: InteractionResponseType.UPDATE_MESSAGE, data: { content: `✅ **Replied by <@${interaction.member.user.id}>:**\n> ${replyText.split('\n').join('\n> ')}`, components: [] } });
        }
        
        // REMEMBER ME 2
        if (customId.startsWith('modal_tweak_')) {
            const contributionId = customId.split('_')[2];
            const newJsonDataRaw = interaction.data.components[0].components[0].value;
            
            try {
                const parsedData = JSON.parse(newJsonDataRaw); 
                res.send({ type: InteractionResponseType.UPDATE_MESSAGE, data: { content: `⏳ **Saving tweak... (<@${interaction.member.user.id}>)**`, components: [] } });
                
                const contribution = await Contribution.findById(contributionId);
                await Contribution.updateOne({ _id: contribution._id }, { $set: { status: 'approved', data: parsedData } });
                contribution.data = parsedData;
                const nowIso = new Date().toISOString();

                if (contribution.itemCategory === 'Game' && contribution.actionType === 'CREATE') {
                    const existing = await Game.collection.findOne({ id: contribution.gameId });
                    if (!existing) {
                        await Game.collection.insertOne({
                            ...contribution.data,
                            createdAt: nowIso
                        });
                    }
                } else if (contribution.gameId) {
                    const game = await Game.findOne({ id: contribution.gameId });
                    if (game) {
                        if (contribution.itemCategory === 'Overview' || contribution.itemCategory === 'Game') {
                            let updates = { last_edited_at: nowIso };
                            
                            if (contribution.data.overview_text !== undefined) updates.overview_text = contribution.data.overview_text;
                            if (contribution.data.new_player_guide !== undefined) {
                                updates.new_player_guide = contribution.data.new_player_guide;
                                const extractedVid = extractYouTubeId(contribution.data.new_player_guide);
                                if (extractedVid) updates.new_player_video_id = extractedVid;
                            }
                            
                            // Save both "Where to Redeem" and "Where to Get Codes" links
                            if (contribution.data.redeem_portal_url !== undefined) updates.redeem_portal_url = contribution.data.redeem_portal_url;
                            if (contribution.data.redeem_codes_url !== undefined) updates.redeem_codes_url = contribution.data.redeem_codes_url;
                            
                            if (contribution.data.new_player_video_id !== undefined) updates.new_player_video_id = contribution.data.new_player_video_id;
                            if (contribution.data.trailer_id !== undefined) updates.trailer_id = contribution.data.trailer_id; 

                            if (contribution.data.banner_url !== undefined && contribution.data.banner_url !== '') {
                                updates.banner_url = contribution.data.banner_url;
                            }

                            if (contribution.data.youtube_channel_url !== undefined) {
                                updates.youtube_channel_url = contribution.data.youtube_channel_url;
                                updates.media_checked_at = null; // Force fresh YouTube channel video pull
                            }
                            if (contribution.data.update_banner_url !== undefined) updates.update_banner_url = contribution.data.update_banner_url;
                            if (Array.isArray(contribution.data.promo_images) && contribution.data.promo_images.length > 0) {
                                updates.promo_images = contribution.data.promo_images;
                            }
                            
                            if (contribution.data.age !== undefined && contribution.data.age !== '') {
                                updates['ratings.age'] = contribution.data.age;
                            }

                            if (Array.isArray(contribution.data.tags) && contribution.data.tags.length > 0) {
                                updates.tags = contribution.data.tags;
                            } else if (contribution.data.platform_tag && ['PC', 'Mobile', 'PC+Mobile'].includes(contribution.data.platform_tag)) {
                                const existingTags = Array.isArray(game.tags) ? game.tags.filter(t => !['PC', 'Mobile', 'PC+Mobile'].includes(t)) : [];
                                updates.tags = [contribution.data.platform_tag, ...existingTags];
                            }
                            
                            await Game.collection.updateOne({ id: contribution.gameId }, { $set: updates });
                        } else if (['LoreChapter', 'LoreNode', 'LoreEdge'].includes(contribution.itemCategory)) {
                            await applyStoryMasterContribution(game, contribution, nowIso);
                        } else {
                            // Supports Guide -> guides, Asset -> assets, Community -> communities, Mod -> mods, Coupon -> coupons
                            const lowerCat = contribution.itemCategory.toLowerCase();
                            const catKey = lowerCat === 'community' ? 'communities' : `${lowerCat}s`;
                            if (!Array.isArray(game[catKey])) game[catKey] = [];
                            const catArray = game[catKey];

                            if (contribution.actionType === 'CREATE') {
                                catArray.push({ 
                                    ...contribution.data, 
                                    submitterUsername: contribution.submitterUsername,
                                    submitterDiscordId: contribution.submitterDiscordId,
                                    createdAt: nowIso,
                                    _id: new mongoose.Types.ObjectId() 
                                });
                            }
                            else if (contribution.actionType === 'EDIT') {
                                const idx = catArray.findIndex(item => item._id?.toString() === contribution.targetIdentifier || item.title === contribution.targetIdentifier || item.code === contribution.targetIdentifier);
                                if (idx !== -1) {
                                    catArray[idx] = { 
                                        ...catArray[idx], 
                                        ...contribution.data,
                                        updatedAt: nowIso
                                    };
                                }
                            }
                            else if (contribution.actionType === 'DELETE') {
                                const idx = catArray.findIndex(item => item._id?.toString() === contribution.targetIdentifier || item.title === contribution.targetIdentifier || item.code === contribution.targetIdentifier);
                                if (idx !== -1) catArray.splice(idx, 1);
                            }

                            await Game.collection.updateOne(
                                { id: contribution.gameId },
                                { $set: { [catKey]: catArray, last_edited_at: nowIso } }
                            );
                        }
                    }
                }

                const user = await User.findOne({ discordId: contribution.submitterDiscordId });
                if (user) {
                    const ptsEarned = getContributionPoints(contribution);
                    user.totalPoints = (user.totalPoints || 0) + ptsEarned;
                    if (contribution.gameId) {
                        if (!user.gamePoints) user.gamePoints = new Map();
                        if (typeof user.gamePoints.get === 'function') {
                            user.gamePoints.set(contribution.gameId, (user.gamePoints.get(contribution.gameId) || 0) + ptsEarned);
                        } else {
                            user.gamePoints[contribution.gameId] = (user.gamePoints[contribution.gameId] || 0) + ptsEarned;
                            user.markModified('gamePoints');
                        }
                    }
                    await user.save();
                    await pushUserMailboxEntry({ _id: user._id }, {
                        direction: 'INBOUND',
                        parentId: String(contribution._id),
                        parentType: 'CONTRIBUTION',
                        subject: `Approved (+${ptsEarned} pt${ptsEarned !== 1 ? 's' : ''})`,
                        content: `Your ${contribution.itemCategory} submission was approved!`,
                        adminUsername: interaction.member.user.username,
                        adminAvatar: adminAvatar
                    });
                }

                broadcastLiveEvent('game_updated', { gameId: contribution.gameId, discordId: contribution.submitterDiscordId });

                return res.send({ type: InteractionResponseType.UPDATE_MESSAGE, data: { content: `✏️ ✅ **Tweaked & Approved by <@${interaction.member.user.id}>**`, components: [] } });
            } catch (error) {
                return res.send({ type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content: `❌ **Failed to save tweak! Invalid JSON syntax.**\n\`${error.message}\``, flags: 64 } });
            }
        }
    }
});

// --- PUBLIC PROFILE ROUTE (ZERO FULL-TABLE SCANS, STRICT FIELD PROJECTIONS) ---
app.get('/api/profile/:query', async (req, res) => {
    try {
        const query = validateInput.sanitizeString(req.params.query);
        const userProjection = {
            _id: 0,
            username: 1,
            avatar: 1,
            customAvatar: 1,
            discordId: 1,
            totalPoints: 1,
            gamePoints: 1,
            starredGames: 1,
            starredSubItems: 1,
            canvasNodes: 1,
            friendCodes: 1
        };

        let user = await User.collection.findOne({ discordId: query }, { projection: userProjection });
        if (!user) user = await User.collection.findOne({ username: new RegExp(`^${query}$`, 'i') }, { projection: userProjection });
        if (!user) return res.status(404).json({ error: "User not found" });

        // Calculate rank using countDocuments (0 user documents transferred into RAM)
        const userPts = user.totalPoints || 0;
        const rank = userPts > 0
            ? (await User.collection.countDocuments({ totalPoints: { $gt: userPts } })) + 1
            : null;

        const contributions = await Contribution.collection.find(
            { submitterDiscordId: user.discordId, status: 'approved', itemCategory: { $ne: 'ProfileAvatar' } }, // filter
            { projection: { gameId: 1, itemCategory: 1, actionType: 1, targetIdentifier: 1, 'data.commitMessage': 1, 'data.title': 1, 'data.name': 1, 'data.code': 1, createdAt: 1 } } // projection
        ).sort({ createdAt: -1 }).limit(100).toArray();

        // Only fetch id, name, and banner_url for the referenced games (never pull guides/mods/lore)
        const gameIds = [...new Set(contributions.map(c => c.gameId).filter(Boolean))];
        const games = gameIds.length > 0
            ? await Game.collection.find({ id: { $in: gameIds } }, { projection: { _id: 0, id: 1, name: 1, banner_url: 1 } }).toArray()
            : [];
        const gameMap = {};
        games.forEach(g => { gameMap[g.id] = g; });

        res.setHeader('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=120');
        res.json({
            username: user.username,
            avatar: user.avatar,
            customAvatar: user.customAvatar || '',
            discordId: user.discordId,
            totalPoints: userPts,
            gamePoints: user.gamePoints || {},
            rank,
            starredGames: user.starredGames || [],
            starredSubItems: user.starredSubItems || {},
            canvasNodes: user.canvasNodes || [],
            friendCodes: user.friendCodes || {},
            contributions: contributions.map(c => ({
                gameId: c.gameId,
                gameName: gameMap[c.gameId]?.name || c.gameId,
                gameIcon: gameMap[c.gameId]?.banner_url || '/Assets/placeholder.webp',
                category: c.itemCategory,
                action: c.actionType,
                points: getContributionPoints(c),
                commitMessage: c.data?.commitMessage || '',
                target: c.targetIdentifier || (c.data && (c.data.title || c.data.name || c.data.code)) || 'Approved Update',
                date: c.createdAt || c._id.getTimestamp()
            }))
        });
    } catch (err) {
        res.status(500).json({ error: "Failed to load profile" });
    }
});

// --- AUTH ROUTES ---
app.get('/auth/discord', (req, res) => {
    const clientId = process.env.DISCORD_CLIENT_ID;
    const redirectUri = encodeURIComponent(process.env.DISCORD_REDIRECT_URI);
    const scopes = 'identify guilds'; 
    
    // Generate and store CSRF state token
    const state = crypto.randomBytes(16).toString('hex');
    res.cookie('oauth_state', state, { httpOnly: true, secure: process.env.NODE_ENV === 'production', maxAge: 1000 * 60 * 10 }); // 10 mins

    const discordLoginUrl = `https://discord.com/api/oauth2/authorize?client_id=${clientId}&redirect_uri=${redirectUri}&response_type=code&scope=${encodeURIComponent(scopes)}&state=${state}`;
    res.redirect(discordLoginUrl);
});

// --- EXTERNAL GAME LOOKUP (SUPPORTS STEAM, APPLE APP STORE, OR BOTH) ---
app.get('/api/suggest/lookup', async (req, res) => {
    const term = (req.query.term || '').trim();
    const source = (req.query.source || 'both').toLowerCase(); // 'apple' | 'steam' | 'both'
    if (!term) return res.status(400).json({ error: "No search term provided" });

    try {
        const allGames = await Game.collection.find({}, { projection: { id: 1, name: 1, banner_url: 1 } }).toArray();
        const shouldCheckApple = source === 'apple' || source === 'both';
        const shouldCheckSteam = source === 'steam' || source === 'both';

        const [appleRes, steamSearchRes] = await Promise.allSettled([
            shouldCheckApple
                ? axios.get(`https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=software&limit=10`, { timeout: 4500 })
                : Promise.resolve(null),
            shouldCheckSteam
                ? axios.get(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(term)}&l=english&cc=US`, { timeout: 4500 })
                : Promise.resolve(null)
        ]);

        const appleResults = (appleRes.status === 'fulfilled' && appleRes.value?.data?.results) ? appleRes.value.data.results : [];
        const appleMatch = shouldCheckApple
            ? (findBestAppStoreMatch(appleResults, { id: '__lookup__', name: term }, allGames) || appleResults[0] || null)
            : null;

        const steamItems = (steamSearchRes.status === 'fulfilled' && steamSearchRes.value?.data?.items) ? steamSearchRes.value.data.items : [];
        const normTerm = normalizeGameTitle(term);
        const steamMatch = shouldCheckSteam
            ? (steamItems.find(item => normalizeGameTitle(item.name) === normTerm) ||
               steamItems.find(item => normalizeGameTitle(item.name).includes(normTerm)) ||
               steamItems[0])
            : null;

        let steamDetails = null;
        if (steamMatch && steamMatch.id) {
            try {
                const detailRes = await axios.get(`https://store.steampowered.com/api/appdetails?appids=${steamMatch.id}&l=english`, { timeout: 4500 });
                if (detailRes.data && detailRes.data[steamMatch.id]?.success) {
                    steamDetails = detailRes.data[steamMatch.id].data;
                }
            } catch (e) {}
        }

        if (!appleMatch && !steamDetails) {
            return res.json({ found: false });
        }

        // If user explicitly chose 'steam' (or only Steam matched), return Steam data directly
        if ((source === 'steam' && steamDetails) || (!appleMatch && steamDetails)) {
            const steamGenres = (steamDetails.genres || []).map(g => g.description).filter(Boolean);
            const steamShots = (steamDetails.screenshots || []).slice(0, 4).map(s => s.path_thumbnail).filter(Boolean);
            const cleanDesc = (steamDetails.short_description || steamDetails.detailed_description || '')
                .replace(/<[^>]*>/g, '')
                .trim();

            // Use square library icon/header image from Steam
            const steamIcon = `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${steamMatch.id}/header.jpg`;

            return res.json({
                found: true,
                source: 'Steam Store',
                platformTag: 'PC',
                name: steamDetails.name,
                developer: (steamDetails.developers && steamDetails.developers[0]) || (steamDetails.publishers && steamDetails.publishers[0]) || 'Unknown Developer',
                icon_url: steamDetails.header_image || steamIcon || (steamMatch && steamMatch.tiny_image),
                tags: ['PC', ...steamGenres],
                overview_text: cleanDesc,
                latest_version: null,
                last_major_update_date: null,
                promo_images: steamShots
            });
        }

        // Otherwise return Apple App Store data (marking PC+Mobile if Steam also matched the exact title)
        const alsoOnSteam = Boolean(steamDetails) && normalizeGameTitle(appleMatch.trackName) === normalizeGameTitle(steamDetails.name);
        const platformTag = alsoOnSteam ? 'PC+Mobile' : 'Mobile';
        const cleanGenres = (appleMatch.genres || []).filter(g => g !== 'Games' && g !== 'Entertainment');
        const majorUpdate = isMajorAppStoreUpdate(appleMatch);
        const shots = (Array.isArray(appleMatch.screenshotUrls) && appleMatch.screenshotUrls.length > 0)
            ? appleMatch.screenshotUrls.slice(0, 4)
            : (Array.isArray(appleMatch.ipadScreenshotUrls) ? appleMatch.ipadScreenshotUrls.slice(0, 4) : []);

        return res.json({
            found: true,
            source: alsoOnSteam ? 'Apple + Steam' : 'Apple App Store',
            platformTag,
            name: appleMatch.trackName,
            developer: appleMatch.artistName,
            icon_url: appleMatch.artworkUrl512,
            tags: [platformTag, ...cleanGenres],
            overview_text: appleMatch.description,
            latest_version: appleMatch.version || null,
            last_major_update_date: majorUpdate ? appleMatch.currentVersionReleaseDate : null,
            promo_images: shots
        });
    } catch (err) {
        console.error("External lookup error:", err);
        res.status(500).json({ error: "Failed to lookup game data." });
    }
});

// --- DYNAMIC XML SITEMAP (CACHED 1 HR IN RAM & AT VERCEL EDGE CDN) ---
app.get('/sitemap.xml', async (req, res) => {
    try {
        let xml = getCached('sitemap_xml');
        if (!xml) {
            const games = await Game.collection.find(
                {},
                { projection: { _id: 0, id: 1, last_edited_at: 1, last_major_update_date: 1, createdAt: 1 } }
            ).toArray();

            const today = new Date().toISOString().split('T')[0];
            const escXml = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

            const urlEntries = [
                `  <url>\n    <loc>${CANONICAL_ORIGIN}/</loc>\n    <lastmod>${today}</lastmod>\n    <changefreq>daily</changefreq>\n    <priority>1.0</priority>\n  </url>`
            ];

            games.forEach(g => {
                if (!g.id) return;
                const rawDate = g.last_edited_at || g.last_major_update_date || g.createdAt;
                const parsed = rawDate ? new Date(rawDate) : null;
                const lastmod = (parsed && !isNaN(parsed.getTime())) ? parsed.toISOString().split('T')[0] : today;
                urlEntries.push(
                    `  <url>\n    <loc>${CANONICAL_ORIGIN}/games/${escXml(encodeURIComponent(g.id))}</loc>\n    <lastmod>${lastmod}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.85</priority>\n  </url>`
                );
            });

            xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urlEntries.join('\n')}\n</urlset>`;
            setCached('sitemap_xml', xml, 3600);
        }

        res.setHeader('Content-Type', 'application/xml; charset=utf-8');
        res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
        res.send(xml);
    } catch (err) {
        console.error('Sitemap generation error:', err);
        res.status(500).send('Failed to generate sitemap');
    }
});

// Cache HTML templates in memory once so fs.readFileSync never blocks requests
let cachedIndexHtmlTemplate = null;
let cachedGameHtmlTemplate = null;
let cachedProfileHtmlTemplate = null;

// --- HOMEPAGE BOT SSR (INJECTS CRAWLABLE GAME DIRECTORY LINKS + ITEMLIST JSON-LD) ---
app.get('/', async (req, res) => {
    try {
        if (!cachedIndexHtmlTemplate) {
            cachedIndexHtmlTemplate = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
        }
        let html = cachedIndexHtmlTemplate;

        if (isCrawlerBot(req.headers['user-agent'])) {
            const games = await Game.collection.find(
                {},
                { projection: { _id: 0, id: 1, name: 1, developer: 1, tags: 1 } }
            ).sort({ name: 1 }).toArray();

            const esc = (str) => (str || '').toString().replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));

            const crawlableLinks = games
                .filter(g => g.id && g.name)
                .map(g => `<a href="/games/${encodeURIComponent(g.id)}" class="grid-item"><div class="grid-item-title">${esc(g.name)}</div>${g.developer ? `<div class="grid-item-dev">${esc(g.developer)}</div>` : ''}</a>`)
                .join('');

            const itemListLd = {
                "@context": "https://schema.org",
                "@type": "ItemList",
                "name": "Nurture Game Library",
                "numberOfItems": games.length,
                "itemListElement": games.filter(g => g.id && g.name).slice(0, 100).map((g, idx) => ({
                    "@type": "ListItem",
                    "position": idx + 1,
                    "name": g.name,
                    "url": `${CANONICAL_ORIGIN}/games/${encodeURIComponent(g.id)}`
                }))
            };

            html = html
                .replace('<div class="grid-container" id="gameGrid" style="padding: 0;"></div>', `<div class="grid-container" id="gameGrid" style="padding: 0;">${crawlableLinks}</div>`)
                .replace('</head>', `<script type="application/ld+json">${safeJsonLd(itemListLd)}</script>\n</head>`);
        }

        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'public, s-maxage=600, stale-while-revalidate=86400');
        res.send(html);
    } catch (err) {
        res.sendFile(path.join(process.cwd(), 'public', 'index.html'));
    }
});

// --- DYNAMIC SEO & OPEN GRAPH SSR ROUTE FOR GAME PAGES ---
app.get('/games/:id', async (req, res) => {
    try {
        if (!cachedGameHtmlTemplate) {
            cachedGameHtmlTemplate = fs.readFileSync(path.join(process.cwd(), 'public', 'game.html'), 'utf8');
        }
        let html = cachedGameHtmlTemplate;
        const cleanId = decodeURIComponent(req.params.id.split('?')[0].split('#')[0]).trim();
        const botVisit = isCrawlerBot(req.headers['user-agent']);

        // Only query MongoDB if a crawler is visiting (or if the game is already in RAM cache)
        const game = getCached(`game_${cleanId}`) || (botVisit ? await Game.collection.findOne({ id: cleanId }) : null);

        const escMeta = (str) => (str || '').toString().replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
        const canonicalUrl = `${CANONICAL_ORIGIN}/games/${encodeURIComponent(cleanId)}`;
        const title = game ? `${escMeta(game.name)} Guides, Redeem Codes, Assets & Mods | Nurture` : 'Nurture | Game Hub';
        const rawDesc = game && game.overview_text
            ? `${game.name} community hub on Nurture: guides, calculators, active redeem codes, raw assets, lore, and mods. ${game.overview_text.replace(/\s+/g, ' ').trim()}`.substring(0, 160)
            : 'Explore community-curated guides, active redeem codes, raw assets, lore, and mods on Nurture.';
        const imageUrl = game?.banner_url || `${CANONICAL_ORIGIN}/Assets/nurture_icon.webp`;

        let jsonLdTag = '';
        if (game) {
            const ratingsObj = (game.ratings?.overall && game.rating_counts?.total_reviews > 0) ? {
                "aggregateRating": {
                    "@type": "AggregateRating",
                    "ratingValue": Number(game.ratings.overall),
                    "ratingCount": Number(game.rating_counts.total_reviews),
                    "bestRating": 5,
                    "worstRating": 1
                }
            } : {};

            const schemaGraph = {
                "@context": "https://schema.org",
                "@graph": [
                    {
                        "@type": "VideoGame",
                        "name": game.name,
                        "url": canonicalUrl,
                        "image": imageUrl,
                        "description": rawDesc,
                        "author": game.developer ? { "@type": "Organization", "name": game.developer } : undefined,
                        "genre": Array.isArray(game.tags) ? game.tags.filter(t => !['PC', 'Mobile', 'PC+Mobile'].includes(t)) : undefined,
                        "gamePlatform": Array.isArray(game.tags) ? game.tags.filter(t => ['PC', 'Mobile', 'PC+Mobile'].includes(t)) : ['Mobile'],
                        ...ratingsObj
                    },
                    {
                        "@type": "BreadcrumbList",
                        "itemListElement": [
                            { "@type": "ListItem", "position": 1, "name": "Nurture", "item": `${CANONICAL_ORIGIN}/` },
                            { "@type": "ListItem", "position": 2, "name": game.name, "item": canonicalUrl }
                        ]
                    }
                ]
            };
            jsonLdTag = `<script type="application/ld+json">${safeJsonLd(schemaGraph)}</script>`;
        }

        html = html
            .replace(/<title>.*?<\/title>/i, `<title>${title}</title>`)
            .replace(/content="__META_DESC__"/g, `content="${escMeta(rawDesc)}"`)
            .replace(/href="__CANONICAL_URL__"/g, `href="${canonicalUrl}"`)
            .replace(/content="__OG_TITLE__"/g, `content="${title}"`)
            .replace(/content="__OG_DESC__"/g, `content="${escMeta(rawDesc)}"`)
            .replace(/content="__OG_IMAGE__"/g, `content="${escMeta(imageUrl)}"`)
            .replace(/content="__OG_URL__"/g, `content="${canonicalUrl}"`)
            .replace('<!-- __JSON_LD__ -->', jsonLdTag);

        // Give search bots real crawlable text & resource titles instead of "Loading..."
        if (botVisit && game) {
            const activeCoupons = (game.coupons || []).filter(c => !c.expiredAt).slice(0, 15);
            const buildBotSection = (heading, arr) => {
                if (!Array.isArray(arr) || arr.length === 0) return '';
                const list = arr.slice(0, 25).map(it => `<li>${escMeta(it.title || it.name || it.code)}</li>`).join('');
                return `<h3>${heading}</h3><ul>${list}</ul>`;
            };

            const ssrBody = `
                <h2>${escMeta(game.name)} Overview</h2>
                <p>${escMeta(game.overview_text || rawDesc)}</p>
                ${activeCoupons.length > 0 ? `<h3>Active Redeem Codes</h3><ul>${activeCoupons.map(c => `<li>${escMeta(c.code)} — ${escMeta(c.rewards || '')}</li>`).join('')}</ul>` : ''}
                ${buildBotSection('Guides & Tools', game.guides)}
                ${buildBotSection('Raw Assets', game.assets)}
                ${buildBotSection('Communities', game.communities)}
                ${buildBotSection('Lore & Story Master', game.lore)}
                ${buildBotSection('Mods', game.mods)}
            `;

            html = html
                .replace('<h1 class="game-title" id="gameTitle">Loading...</h1>', `<h1 class="game-title" id="gameTitle">${escMeta(game.name)}</h1>`)
                .replace('<p class="game-dev" id="gameDev">-</p>', `<p class="game-dev" id="gameDev">${escMeta(game.developer || '')}</p>`)
                .replace(/<div class="content-area" id="dynamicContent">[\s\S]*?<\/div>/, `<div class="content-area" id="dynamicContent">${ssrBody}</div>`);
        }

        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'public, s-maxage=600, stale-while-revalidate=86400');
        res.send(html);
    } catch (err) {
        res.sendFile(path.join(process.cwd(), 'public', 'game.html'));
    }
});

// --- DYNAMIC SEO & OPEN GRAPH ROUTE FOR PROFILE PAGES ---
app.get('/profile/:id', async (req, res) => {
    try {
        if (!cachedProfileHtmlTemplate) {
            cachedProfileHtmlTemplate = fs.readFileSync(path.join(process.cwd(), 'public', 'profile.html'), 'utf8');
        }
        let html = cachedProfileHtmlTemplate;
        const cleanId = decodeURIComponent(req.params.id.split('?')[0].split('#')[0]).trim();
        const botVisit = isCrawlerBot(req.headers['user-agent']);

        let user = null;
        if (botVisit) {
            user = await User.collection.findOne(
                { discordId: cleanId },
                { projection: { username: 1, discordId: 1, avatar: 1, totalPoints: 1 } }
            );
            if (!user) {
                user = await User.collection.findOne(
                    { username: new RegExp(`^${cleanId}$`, 'i') },
                    { projection: { username: 1, discordId: 1, avatar: 1, totalPoints: 1 } }
                );
            }
        }

        const escMeta = (str) => (str || '').toString().replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
        const canonicalUrl = `${CANONICAL_ORIGIN}/profile/${encodeURIComponent(user?.discordId || cleanId)}`;
        const title = user ? `${escMeta(user.username)}'s Contributor Profile | Nurture` : 'Nurture | User Profile';
        const desc = user
            ? `View ${user.username}'s ${user.totalPoints || 0} contributor points, starred games, friend codes, and approved guides on Nurture.`
            : 'View contributor profiles, favorite games, friend codes, and tools on Nurture.';
        const imageUrl = user?.avatar
            ? `https://cdn.discordapp.com/avatars/${user.discordId}/${user.avatar}.webp`
            : `${CANONICAL_ORIGIN}/Assets/nurture_icon.webp`;

        // Prevent thin/0-point profiles from wasting Google crawl budget
        const robotsContent = (user && (user.totalPoints || 0) > 0) ? 'index, follow' : 'noindex, follow';

        html = html
            .replace(/<title>.*?<\/title>/i, `<title>${title}</title>`)
            .replace(/content="__ROBOTS_META__"/g, `content="${robotsContent}"`)
            .replace(/content="__META_DESC__"/g, `content="${escMeta(desc)}"`)
            .replace(/href="__CANONICAL_URL__"/g, `href="${canonicalUrl}"`)
            .replace(/content="__OG_TITLE__"/g, `content="${title}"`)
            .replace(/content="__OG_DESC__"/g, `content="${escMeta(desc)}"`)
            .replace(/content="__OG_IMAGE__"/g, `content="${escMeta(imageUrl)}"`)
            .replace(/content="__OG_URL__"/g, `content="${canonicalUrl}"`);

        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', botVisit ? 'public, s-maxage=600, stale-while-revalidate=86400' : 'private, no-cache');
        res.send(html);
    } catch (err) {
        res.sendFile(path.join(process.cwd(), 'public', 'profile.html'));
    }
});

app.get('/auth/discord/callback', async (req, res) => {
    const code = req.query.code;
    const returnedState = req.query.state;
    const storedState = req.cookies.oauth_state;

    if (!code) return res.status(400).send('No code provided');
    if (!returnedState || returnedState !== storedState) return res.status(403).send('OAuth CSRF verification failed.');
    
    res.clearCookie('oauth_state'); // Clear the single-use token

    try {
        const tokenResponse = await axios.post('https://discord.com/api/oauth2/token', new URLSearchParams({
            client_id: process.env.DISCORD_CLIENT_ID,
            client_secret: process.env.DISCORD_CLIENT_SECRET,
            grant_type: 'authorization_code',
            code: code,
            redirect_uri: process.env.DISCORD_REDIRECT_URI
        }).toString(), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
        });

        const accessToken = tokenResponse.data.access_token;

        const userResponse = await axios.get('https://discord.com/api/users/@me', {
            headers: { Authorization: `Bearer ${accessToken}` }
        });
        const discordUser = userResponse.data;

        const guildsResponse = await axios.get('https://discord.com/api/users/@me/guilds', {
            headers: { Authorization: `Bearer ${accessToken}` }
        });
        
        const isMember = guildsResponse.data.some(guild => guild.id === process.env.NURTURE_GUILD_ID);

        let user = await User.findOne({ discordId: discordUser.id });
        if (user) {
            user.username = discordUser.username;
            user.avatar = discordUser.avatar;
            user.isNurtureMember = isMember;
            await user.save();
        } else {
            user = await User.create({
                discordId: discordUser.id,
                username: discordUser.username,
                avatar: discordUser.avatar,
                isNurtureMember: isMember
            });
        }

        const sessionToken = jwt.sign(
            { userId: user._id, discordId: user.discordId, isNurtureMember: user.isNurtureMember }, 
            process.env.JWT_SECRET, 
            { expiresIn: '365d' } // Extended to 1 Year
        );

        res.cookie('nurture_session', sessionToken, { 
            httpOnly: true, 
            secure: process.env.NODE_ENV === 'production', 
            sameSite: 'lax', // Safely allows cookies on external link clicks
            maxAge: 365 * 24 * 60 * 60 * 1000 
        });

        res.cookie('nurture_logged_in', '1', {
         httpOnly: false,
         secure: process.env.NODE_ENV === 'production',
         sameSite: 'lax',
         maxAge: 365 * 24 * 60 * 60 * 1000
     });

        res.redirect('/');
    } catch (error) {
        console.error('OAuth Error:', error.response ? error.response.data : error.message);
        res.status(500).send('Authentication failed');
    }
});

app.get('/api/auth/me', async (req, res) => {
    const token = req.cookies.nurture_session;
    if (!token) return res.status(401).json({ authenticated: false });

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
        const user = await User.collection.findOne(
         { _id: new mongoose.Types.ObjectId(decoded.userId) },
         {
             projection: {
                 username: 1,
                 discordId: 1,
                 avatar: 1,
                 customAvatar: 1,
                 isNurtureMember: 1,
                 starredGames: 1,
                 starredSubItems: 1,
                 settings: 1,
                 collapsedChangelogId: 1,
                 copiedCoupons: 1
             }
         }
     );
        
        if (!user) return res.status(401).json({ authenticated: false });

        res.json({
            authenticated: true,
            user: {
                username: user.username,
                discordId: user.discordId,
                avatar: user.avatar,
                customAvatar: user.customAvatar || '',
                isNurtureMember: user.isNurtureMember,
                starredGames: user.starredGames || [],
                starredSubItems: user.starredSubItems || {},
                settings: user.settings || null,
                collapsedChangelogId: user.collapsedChangelogId || '',
                copiedCoupons: user.copiedCoupons || {}
            }
        });
        
    } catch (err) {
        console.error("Auth validation error:", err);
        res.status(401).json({ authenticated: false });
    }
});

app.get('/auth/logout', (req, res) => {
    res.clearCookie('nurture_session', {
        path: '/',
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax'
    });
    res.clearCookie('nurture_logged_in', { path: '/' });
    res.redirect('/');
});

app.use('*', (req, res) => res.status(404).json({ error: 'API Endpoint not found' }));

if (process.env.NODE_ENV !== 'production') {
    const port = process.env.PORT || 3000;
    app.listen(port, () => console.log(`Server running at http://localhost:${port}`));
}

module.exports = app;