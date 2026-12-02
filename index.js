require('dotenv').config();
const {
    Client,
    GatewayIntentBits,
    EmbedBuilder,
    PermissionsBitField,
    AttachmentBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelType,
    MessageFlags,
    ModalBuilder,
    StringSelectMenuBuilder,
    ActivityType,
    TextInputBuilder,
    TextInputStyle,
    Events
} = require('discord.js');
const {
    joinVoiceChannel,
    createAudioPlayer,
    createAudioResource,
    entersState,
    getVoiceConnection,
    StreamType,
    AudioPlayerStatus,
    VoiceConnectionStatus
} = require('@discordjs/voice');
const play = require('play-dl');
const chalk = require('chalk');
const { exec, execFile, spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');

if (!process.env.DISCORD_TOKEN) {
    console.error('[1701winzrx]> Thieu DISCORD_TOKEN trong file .env!');
    process.exit(1);
}

const PREFIXES = ['*'];

// Trạng thái hiện trên bot khi online (đặt lại mỗi lần bot đăng nhập hoặc kết nối lại)
const PRESENCE = {
    status: 'online',
    activities: [{ name: '[N0V4SP4C3SYSTEM]>ONLINE||1701ONTOP!', type: ActivityType.Playing }]
};

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildVoiceStates
    ],
    presence: PRESENCE
});

// Trạng thái phát nhạc theo từng server: guildId -> { player, timer }
const musicState = new Map();

// Không để bot sập vì lỗi vặt chưa bắt
process.on('unhandledRejection', err => console.error('[unhandledRejection]', err));
process.on('uncaughtException', err => console.error('[uncaughtException]', err));

// Hàm tạo chữ 7 sắc cầu vồng cho console
function rainbowText(text) {
    const colors = [
        chalk.red,
        chalk.hex('#FF7F00'), // Cam
        chalk.yellow,
        chalk.green,
        chalk.cyan,
        chalk.blue,
        chalk.magenta
    ];
    return text.split('').map((char, index) => colors[index % colors.length](char)).join('');
}

// Hiệu ứng loading 0% -> 100% khi khởi động
async function showLoading() {
    const label = '[1701WINZRX]>loading horizon...';
    const width = 30;
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const tty = process.stdout.isTTY; // Console không hỗ trợ ghi đè dòng thì in mỗi 10%

    for (let i = 0; i <= 100; i++) {
        if (!tty && i % 10 !== 0) continue;
        const filled = Math.round((width * i) / 100);
        const bar = '█'.repeat(filled) + '░'.repeat(width - filled);
        const line = `${label} [${bar}] ${i}%`;
        if (tty) process.stdout.write('\r' + rainbowText(line));
        else console.log(rainbowText(line));
        await sleep(tty ? 30 : 250);
    }
    if (tty) process.stdout.write('\n');
}

const WARNS_FILE = path.join(__dirname, 'warns.json');
let warnsDB = {};
try {
    if (fs.existsSync(WARNS_FILE)) warnsDB = JSON.parse(fs.readFileSync(WARNS_FILE, 'utf8'));
} catch (e) {
    console.error('[warns.json lỗi, dùng dữ liệu rỗng]', e.message);
}
function saveWarns() {
    try { fs.writeFileSync(WARNS_FILE, JSON.stringify(warnsDB, null, 2)); }
    catch (e) { console.error('[Không lưu được warns.json]', e.message); }
}
function getWarns(guildId, userId) {
    return (warnsDB[guildId] && warnsDB[guildId][userId]) || [];
}
function addWarn(guildId, userId, entry) {
    warnsDB[guildId] = warnsDB[guildId] || {};
    warnsDB[guildId][userId] = warnsDB[guildId][userId] || [];
    warnsDB[guildId][userId].push(entry);
    saveWarns();
    return warnsDB[guildId][userId];
}
function clearWarns(guildId, userId) {
    if (warnsDB[guildId]) delete warnsDB[guildId][userId];
    saveWarns();
}

const STAY_FILE = path.join(__dirname, 'stay.json');
let stayDB = {};
try {
    if (fs.existsSync(STAY_FILE)) stayDB = JSON.parse(fs.readFileSync(STAY_FILE, 'utf8'));
} catch (e) {
    console.error('[stay.json lỗi, dùng dữ liệu rỗng]', e.message);
}
function saveStay() {
    try { fs.writeFileSync(STAY_FILE, JSON.stringify(stayDB, null, 2)); }
    catch (e) { console.error('[Không lưu được stay.json]', e.message); }
}

const stayRetry = new Map();    // guildId -> timeout thử lại
const watched = new WeakSet();  // connection đã gắn listener

// Dọn dẹp voice của 1 server (đang treo room thì giữ kết nối, trừ khi forceLeave)
function stopMusic(guildId, forceLeave = false) {
    const state = musicState.get(guildId);
    if (state) {
        clearTimeout(state.timer);
        state.player.stop(true);
        musicState.delete(guildId);
    }
    if (stayDB[guildId] && !forceLeave) return;

    const connection = getVoiceConnection(guildId);
    if (connection && connection.state.status !== VoiceConnectionStatus.Destroyed) {
        connection.destroy();
    }
}

// Gắn xử lý rớt kết nối (dùng chung cho *play và *treo)
function watchConnection(connection, guildId) {
    if (watched.has(connection)) return;
    watched.add(connection);

    connection.on('error', e => console.error('[voice error]', e.message));

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
        try {
            await Promise.race([
                entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
                entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
            ]);
        } catch {
            if (stayDB[guildId]) {
                // Đang treo room -> vào lại
                try { connection.destroy(); } catch {}
                setTimeout(() => joinStay(guildId, stayDB[guildId]), 5_000);
            } else {
                stopMusic(guildId, true);
            }
        }
    });
}

// Vào (hoặc vào lại) kênh thoại treo. Trả về connection hoặc null
async function joinStay(guildId, channelId) {
    clearTimeout(stayRetry.get(guildId));
    if (!stayDB[guildId]) return null; // đã bị *untreo

    const guild = client.guilds.cache.get(guildId);
    const channel = guild ? await guild.channels.fetch(channelId).catch(() => null) : null;
    if (!guild || !channel) {
        // Kênh bị xóa hoặc bot bị đá khỏi server -> bỏ treo
        delete stayDB[guildId];
        saveStay();
        return null;
    }

    try {
        const connection = joinVoiceChannel({
            channelId,
            guildId,
            adapterCreator: guild.voiceAdapterCreator,
            selfDeaf: true
        });
        watchConnection(connection, guildId);
        await entersState(connection, VoiceConnectionStatus.Ready, 60_000);
        return connection;
    } catch (e) {
        console.error('[treo room lỗi, thử lại sau 30s]', e.message);
        const c = getVoiceConnection(guildId);
        if (c && c.state.status !== VoiceConnectionStatus.Destroyed) c.destroy();
        stayRetry.set(guildId, setTimeout(() => joinStay(guildId, channelId), 30_000));
        return null;
    }
}

const COIN = '1701Coin';
let COIN_EMOJI = '🪙'; // đổi thành emoji ảnh đồng coin khi bot khởi động (xem setupCoinEmoji)
const START_COINS = 500;
const MAX_BET = 500_000;
const HUNT_COST = 5;
const TAX_RATE = 0.2;
const TAXABLE_CATS = ['daily', 'sell', 'battle', 'bet', 'fish', 'stock', 'work', 'rob', 'boss', 'level', 'dividend', 'quest', 'interest', 'bounty']; // thu nhập chịu thuế (không tính tiền được chuyển/tặng)
const taxableIncome = d => TAXABLE_CATS.reduce((s, c) => s + (d.earned[c] || 0), 0);
// Thu nhập chịu thuế từ lần đóng thuế gần nhất và số thuế phải đóng
const taxDue = d => {
    const income = Math.max(0, taxableIncome(d) - d.taxBase);
    return { income, due: Math.floor(income * TAX_RATE) };
};

const TAX_GRACE_USES = 5;        // dùng 1701Coin tối đa chừng này lần mà chưa đóng thuế
const TAX_EVASION_PENALTY = 0.5; // quá hạn thì bị phạt 50% số dư

// Gọi sau mỗi lần dùng 1701Coin (săn, cược, câu cá, chuyển tiền). Đủ TAX_GRACE_USES lần mà chưa *thue thì tự phạt và thông báo
function taxCheck(message, me) {
    me.taxUses = (me.taxUses || 0) + 1;
    if (me.taxUses < TAX_GRACE_USES) return;
    me.taxUses = 0;
    if (taxDue(me).due < 1) return; // chưa có thu nhập chịu thuế thì không có gì để trốn
    const fine = Math.floor(me.coins * TAX_EVASION_PENALTY);
    if (fine < 1) return;
    econCat = 'taxfine';
    me.coins -= fine;
    saveEcon();
    message.channel.send({
        content: `⚖️ <@${message.author.id}> bị phạt **${fmt(fine)}** ${COIN_EMOJI} (${TAX_EVASION_PENALTY * 100}% số dư), lý do: **không nộp thuế cho đất nước**. Còn **${fmt(me.coins)}** ${COIN_EMOJI}. Dùng \`*thue\` để đóng thuế!`,
        allowedMentions: { users: [message.author.id] }
    }).catch(() => {});
}

const POLICE_CHANCE = 0.05; // mỗi ván cờ bạc có 5% bị công an bắt
const POLICE_FINE = 0.75;   // bị trừ 75% tiền đang có

// Gọi sau mỗi ván cờ bạc (*cf, *slots, *tx)
function policeCheck(message, me) {
    const cut = buffActive(me, 'phasong'); // Thiết bị phá sóng: ít bị bắt hơn nhưng bị bắt thì phạt nặng hơn 30%
    if (Math.random() >= POLICE_CHANCE * (cut ? 0.4 : 1)) return;
    if (Math.floor(me.coins * POLICE_FINE) < 1) return;
    const bribed = useBribe(me); // có Hối lộ thì tự dùng: giảm 50% tiền phạt
    const mult = (bribed ? 0.5 : 1) * (cut ? 1.3 : 1);
    const fine = Math.min(me.coins, Math.floor(me.coins * POLICE_FINE * mult));
    econCat = 'police';
    me.coins -= fine;
    me.stats.arrests = (me.stats.arrests || 0) + 1;
    saveEcon();
    message.channel.send({
        content: `🚔 **CÔNG AN ẬP VÀO!** <@${message.author.id}> bị bắt và bị phạt **${fmt(fine)}** ${COIN_EMOJI} (${Math.round(POLICE_FINE * 100 * mult)}% tiền${bribed ? ', đã hối lộ nên được giảm 50%' : ''}${cut ? ', thiết bị phá sóng khiến bị phạt nặng hơn' : ''}), lý do: **tổ chức cờ bạc trái phép!** Còn **${fmt(me.coins)}** ${COIN_EMOJI}.`,
        allowedMentions: { users: [message.author.id] }
    }).catch(() => {});
}

const FISH_COST = 20;
const FISH = [
    { e: '🥾', name: 'Giày rách', w: 22, min: 0, max: 0 },
    { e: '🐟', name: 'Cá nhỏ', w: 36, min: 8, max: 20 },
    { e: '🐠', name: 'Cá nhiệt đới', w: 20, min: 20, max: 45 },
    { e: '🐡', name: 'Cá nóc', w: 11, min: 40, max: 80 },
    { e: '🦑', name: 'Mực khổng lồ', w: 6, min: 75, max: 150 },
    { e: '🦈', name: 'Cá mập', w: 3.5, min: 200, max: 400 },
    { e: '🐋', name: 'Cá voi', w: 0.9, min: 750, max: 1500 },
    { e: '💎', name: 'Rương kho báu', w: 0.6, min: 1000, max: 2000 }
];
const FISH_BOOST = { 'Mực khổng lồ': 2, 'Cá mập': 3, 'Cá voi': 3, 'Rương kho báu': 3 }; // buff Mồi câu xịn
function rollFish(boost = false) {
    const wt = f => f.w * (boost ? (FISH_BOOST[f.name] || 1) : 1);
    let x = Math.random() * FISH.reduce((s, f) => s + wt(f), 0);
    let pick = FISH[0];
    for (const f of FISH) { if ((x -= wt(f)) < 0) { pick = f; break; } }
    return { ...pick, reward: pick.min + Math.floor(Math.random() * (pick.max - pick.min + 1)) };
}
const ECON_FILE = path.join(__dirname, 'economy.json');
const MENTION_RE = /^<@!?\d+>$/;

let econDB = {};
try {
    if (fs.existsSync(ECON_FILE)) econDB = JSON.parse(fs.readFileSync(ECON_FILE, 'utf8'));
} catch (e) {
    console.error('[economy.json lỗi, dùng dữ liệu rỗng]', e.message);
}

// Ghi file gộp (tối đa 1 lần / 2 giây) và ghi nốt khi tắt bot
let econTimer = null;
function flushEcon() {
    clearTimeout(econTimer);
    econTimer = null;
    try {
        const tmp = ECON_FILE + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(econDB));
        fs.renameSync(tmp, ECON_FILE);
    } catch (e) { console.error('[Không lưu được economy.json]', e.message); }
}
function saveEcon() {
    if (!econTimer) econTimer = setTimeout(flushEcon, 2000);
}
process.on('exit', () => { if (econTimer) flushEcon(); });
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

// Lấy (hoặc tạo) tài khoản
// Mọi thay đổi `coins` đều được ghi vào lịch sử (log) và thống kê chi tiêu/thu nhập theo nhóm
const ECO_HANDLER = {
    set(t, prop, value) {
        if (prop === 'coins') {
            const delta = value - t.coins;
            if (delta !== 0) {
                const bucket = delta < 0 ? t.spent : t.earned;
                bucket[econCat] = (bucket[econCat] || 0) + Math.abs(delta);
                t.log.push([Date.now(), value]);
                if (t.log.length > 600) t.log.splice(0, t.log.length - 600);
            }
        }
        t[prop] = value;
        return true;
    }
};
function eco(userId) {
    let raw = econDB[userId];
    if (!raw) {
        raw = econDB[userId] = { coins: START_COINS, lastDaily: 0, streak: 0, zoo: {} };
        saveEcon();
    }
    if (!raw.log) { raw.log = [[Date.now(), raw.coins]]; raw.spent = {}; raw.earned = {}; }
    if (raw.taxBase === undefined) raw.taxBase = taxableIncome(raw);
    if (!raw.items) raw.items = {};
    if (!raw.buffs) raw.buffs = {};
    if (!raw.portfolio) raw.portfolio = {};
    for (const k of ['bank', 'powerBonus', 'jailUntil', 'protectUntil', 'lastWork']) if (raw[k] == null) raw[k] = 0;
    if (!raw.deposits) raw.deposits = [];
    if (!raw.shopLog) raw.shopLog = { day: 0, counts: {} };
    if (!raw.stats) raw.stats = {};
    if (!raw.quests) raw.quests = { day: 0, week: 0, daily: [], weekly: [] };
    if (raw.bankAt == null) raw.bankAt = Date.now();
    if (raw.loan === undefined) raw.loan = null;
    return new Proxy(raw, ECO_HANDLER);
}

const fmt = n => Number(n).toLocaleString('en-US');
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd');

// "1000", "5k", "1.5m", "1.000" (kiểu Việt), "all"
function parseAmount(raw, balance) {
    if (!raw) return null;
    raw = String(raw).toLowerCase().replace(/_/g, '');
    if (raw === 'all' || raw === 'max') return balance;
    if (/^\d{1,3}([.,]\d{3})+$/.test(raw)) raw = raw.replace(/[.,]/g, '');
    const m = raw.match(/^(\d+(?:\.\d+)?)([km]?)$/);
    if (!m) return null;
    const n = Math.floor(parseFloat(m[1]) * (m[2] === 'k' ? 1e3 : m[2] === 'm' ? 1e6 : 1));
    return n >= 1 ? n : null;
}

function parseBet(raw, u) {
    if (!raw) return { error: '⚠️ Nhập số tiền cược! Ví dụ: `1000`, `5k` hoặc `all`.' };
    const isAll = ['all', 'max'].includes(raw.toLowerCase());
    let amount = parseAmount(raw, u.coins);
    if (amount === null) return { error: '⚠️ Số tiền không hợp lệ! Ví dụ: `1000`, `5k`, `1m` hoặc `all`.' };
    if (isAll) amount = Math.min(u.coins, MAX_BET);
    if (amount < 1 || amount > u.coins) return { error: `❌ Bạn không đủ ${COIN_EMOJI}! Bạn đang có **${fmt(u.coins)}** ${COIN_EMOJI}.` };
    if (amount > MAX_BET) return { error: `⚠️ Cược tối đa **${fmt(MAX_BET)}** ${COIN_EMOJI}!` };
    return { amount };
}

// Cooldown theo người dùng. Trả về số giây còn phải chờ (0 = được dùng và bắt đầu tính cooldown)
const cooldowns = new Map();
function onCooldown(userId, key, ms) {
    const k = `${userId}:${key}`;
    const now = Date.now();
    const until = cooldowns.get(k) || 0;
    if (until > now) return Math.ceil((until - now) / 1000);
    cooldowns.set(k, now + ms);
    return 0;
}

const RARITIES = [
    { id: 'common',    name: 'Common',    emoji: '⚪', weight: 700, power: 1,  price: 5,    animals: ['🐛', '🐜', '🐀', '🐇', '🐓', '🐖'] },
    { id: 'uncommon',  name: 'Uncommon',  emoji: '🟢', weight: 200, power: 2,  price: 15,   animals: ['🐄', '🐑', '🐕', '🐈', '🦆', '🐢'] },
    { id: 'rare',      name: 'Rare',      emoji: '🔵', weight: 70,  power: 4,  price: 50,   animals: ['🦊', '🐺', '🦌', '🐻', '🐼', '🦘'] },
    { id: 'epic',      name: 'Epic',      emoji: '🟣', weight: 20,  power: 8,  price: 200,  animals: ['🦁', '🐯', '🦄', '🐘', '🦒'] },
    { id: 'mythical',  name: 'Mythical',  emoji: '🔴', weight: 8,   power: 16, price: 500,  animals: ['🐉', '🦅', '🦈', '🐋'] },
    { id: 'legendary', name: 'Legendary', emoji: '🟡', weight: 2,   power: 40, price: 2500, animals: ['🦖', '🦕', '🐲'] }
];
const ANIMAL_INFO = {};
for (const r of RARITIES) for (const a of r.animals) ANIMAL_INFO[a] = { rarity: r, power: r.power };

function rollAnimal(boost = false) {
    const mult = r => boost ? ({ rare: 2, epic: 2, mythical: 3, legendary: 3 }[r.id] || 1) : 1; // buff Súng săn
    const total = RARITIES.reduce((s, r) => s + r.weight * mult(r), 0);
    let x = Math.random() * total;
    let rarity = RARITIES[0];
    for (const r of RARITIES) { if ((x -= r.weight * mult(r)) < 0) { rarity = r; break; } }
    const emoji = rarity.animals[Math.floor(Math.random() * rarity.animals.length)];
    return { emoji, rarity };
}

// Đội hình = 3 con mạnh nhất
function teamOf(d) {
    const all = [];
    for (const [emoji, c] of Object.entries(d.zoo)) {
        const info = ANIMAL_INFO[emoji];
        if (!info) continue;
        for (let i = 0; i < Math.min(c, 3); i++) all.push({ emoji, power: info.power });
    }
    return all.sort((a, b) => b.power - a.power).slice(0, 3);
}

const SLOT_SYMBOLS = [
    { e: '🍒', w: 30, x: 3 }, { e: '🍋', w: 25, x: 4 }, { e: '🍇', w: 20, x: 5 },
    { e: '🔔', w: 14, x: 8 }, { e: '💎', w: 8, x: 15 }, { e: '7️⃣', w: 3, x: 30 }
];
// forced: true = ép thắng (3 ô giống nhau), false = ép thua, null = ngẫu nhiên
function rollSlots(forced = null) {
    const total = SLOT_SYMBOLS.reduce((s, x) => s + x.w, 0);
    const spin = () => {
        let r = Math.random() * total;
        for (const s of SLOT_SYMBOLS) { if ((r -= s.w) < 0) return s; }
        return SLOT_SYMBOLS[0];
    };
    const score = r => r[0] === r[1] && r[1] === r[2] ? r[0].x
        : (r[0] === r[1] || r[1] === r[2] || r[0] === r[2]) ? 1 : 0; // tổng tiền nhận lại = cược x score
    let reels;
    if (forced === true) {
        const w3 = SLOT_SYMBOLS.map(s => s.w ** 3);
        let r = Math.random() * w3.reduce((a, b) => a + b, 0), pick = SLOT_SYMBOLS[0];
        for (let i = 0; i < w3.length; i++) { if ((r -= w3[i]) < 0) { pick = SLOT_SYMBOLS[i]; break; } }
        reels = [pick, pick, pick];
    } else {
        do { reels = [spin(), spin(), spin()]; } while (forced === false && score(reels) !== 0);
    }
    return { reels: reels.map(s => s.e), multiplier: score(reels) };
}

// Tài xỉu (3 xúc xắc: 11-17 = Tài, 4-10 = Xỉu, 3 con giống nhau = Bão, nhà cái ăn hết)
function rollTaiXiu() {
    const dice = [0, 0, 0].map(() => 1 + Math.floor(Math.random() * 6));
    const total = dice[0] + dice[1] + dice[2];
    const triple = dice[0] === dice[1] && dice[1] === dice[2];
    return { dice, total, triple, result: total >= 11 ? 'tai' : 'xiu' };
}

// Ảnh đồng coin (nhúng sẵn ở cuối file: COIN_PNG)
const coinFile = () => new AttachmentBuilder(COIN_PNG, { name: '1701coin.png' });
const coinEmbed = () => new EmbedBuilder().setColor(0xE0A04B).setThumbnail('attachment://1701coin.png');

// Tạo (hoặc lấy lại) emoji ảnh đồng coin của ứng dụng bot, để hiện như cowoncy của OwO
async function setupCoinEmoji() {
    try {
        const emojis = await client.application.emojis.fetch();
        let e = emojis.find(x => x.name === 'coin1701');
        if (!e) e = await client.application.emojis.create({ attachment: COIN_PNG, name: 'coin1701' });
        COIN_EMOJI = e.toString();
        console.log(rainbowText(`[1701winzrx]> Emoji coin: ${COIN_EMOJI}`));
    } catch (err) {
        console.error('[coin emoji lỗi, dùng 🪙]', err.message);
    }
}

// Owner (không ghi trong help): cứ mỗi (OWNER_WINS + OWNER_LOSSES) ván cược thì thắng đúng OWNER_WINS, thua OWNER_LOSSES,
// thứ tự xáo trộn ngẫu nhiên nhưng không thắng/thua thông quá MAX_WIN_STREAK / MAX_LOSS_STREAK. Muốn đổi thì sửa các số bên dưới.
const OWNER_WINS = 10;
const OWNER_LOSSES = 7;
const MAX_WIN_STREAK = 3;  // thắng liên tiếp tối đa
const MAX_LOSS_STREAK = 2; // thua liên tiếp tối đa
const luckState = new Map(); // userId -> { bag: kết quả còn lại, last: kết quả vừa rồi, run: độ dài chuỗi hiện tại }

function runsOk(seq, last, run) {
    for (const v of seq) {
        run = (v === last) ? run + 1 : 1;
        last = v;
        if (run > (v ? MAX_WIN_STREAK : MAX_LOSS_STREAK)) return false;
    }
    return true;
}
function nextLuck(userId) {
    let st = luckState.get(userId);
    if (!st) { st = { bag: [], last: null, run: 0 }; luckState.set(userId, st); }
    if (!st.bag.length) {
        // Xáo túi 10 thắng / 7 thua, chọn thứ tự không có chuỗi thắng/thua quá dài (kể cả khi nối với túi trước)
        let bag;
        for (let attempt = 0; attempt < 5000; attempt++) {
            bag = [...Array(OWNER_WINS).fill(true), ...Array(OWNER_LOSSES).fill(false)];
            for (let i = bag.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [bag[i], bag[j]] = [bag[j], bag[i]];
            }
            if (runsOk(bag, st.last, st.run)) break;
        }
        st.bag = bag.reverse(); // pop() lấy từ cuối nên đảo ngược để đúng thứ tự
    }
    const v = st.bag.pop();
    st.run = (v === st.last) ? st.run + 1 : 1;
    st.last = v;
    return v;
}

let econCat = 'other';   // nhóm giao dịch hiện tại, đặt trong handler lệnh
const CAT_OF = {
    hunt: 'hunt', h: 'hunt', coinflip: 'bet', cf: 'bet', slots: 'bet', slot: 'bet', taixiu: 'bet', tx: 'bet',
    give: 'give', pay: 'give', daily: 'daily', sell: 'sell', battle: 'battle', b: 'battle', addcoin: 'addcoin',
    thue: 'tax', tax: 'tax', cau: 'fish', cauca: 'fish', fish: 'fish', trucoin: 'fine', chungkhoan: 'stockhold', ck: 'stockhold', stock: 'stockhold',
    cuop: 'rob', rob: 'rob', gui: 'stockhold', deposit: 'stockhold', rut: 'stockhold', withdraw: 'stockhold',
    lamviec: 'work', work: 'work', buy: 'shop', danhmuc: 'stockhold', portfolio: 'stockhold',
    tietkiem: 'stockhold', vay: 'loan', loan: 'loan', tra: 'loanrepay', repay: 'loanrepay', thachdau: 'bet', clan: 'clan', lixi: 'lixi', bat: 'bounty'
};

const GLYPHS = {
    '0': ['01110','10001','10011','10101','11001','10001','01110'],
    '1': ['00100','01100','00100','00100','00100','00100','01110'],
    '2': ['01110','10001','00001','00010','00100','01000','11111'],
    '3': ['11110','00001','00001','01110','00001','00001','11110'],
    '4': ['00010','00110','01010','10010','11111','00010','00010'],
    '5': ['11111','10000','11110','00001','00001','10001','01110'],
    '6': ['00110','01000','10000','11110','10001','10001','01110'],
    '7': ['11111','00001','00010','00100','01000','01000','01000'],
    '8': ['01110','10001','10001','01110','10001','10001','01110'],
    '9': ['01110','10001','10001','01111','00001','00010','01100'],
    '.': ['00000','00000','00000','00000','00000','01100','01100'],
    'k': ['10000','10000','10010','10100','11000','10100','10010'],
    'm': ['00000','00000','11010','10101','10101','10101','10101'],
    '-': ['00000','00000','00000','11111','00000','00000','00000']
};

// Gom lịch sử số dư thành tối đa maxCandles cây nến (open/high/low/close)
function buildCandles(log, maxCandles = 30) {
    const pts = log.map(x => x[1]);
    if (pts.length < 2) return null;
    const g = Math.ceil((pts.length - 1) / maxCandles);
    const candles = [];
    for (let i = 1; i < pts.length; i += g) {
        const seg = pts.slice(i, i + g);
        const open = pts[i - 1];
        candles.push({ open, close: seg[seg.length - 1], high: Math.max(open, ...seg), low: Math.min(open, ...seg) });
    }
    return { candles, perCandle: g };
}

const shortNum = n => {
    const a = Math.abs(n);
    const f = (v, u) => (v.toFixed(v >= 100 ? 0 : 1).replace(/\.0$/, '')) + u;
    return (n < 0 ? '-' : '') + (a >= 1e6 ? f(a / 1e6, 'm') : a >= 1e3 ? f(a / 1e3, 'k') : String(Math.round(a)));
};

let crcTable = null;
function crc32(buf) {
    if (!crcTable) {
        crcTable = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
            crcTable[n] = c >>> 0;
        }
    }
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}
function pngEncode(w, h, rgba) {
    const zlib = require('zlib');
    const raw = Buffer.alloc((w * 4 + 1) * h);
    for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
    const chunk = (type, data) => {
        const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
        const td = Buffer.concat([Buffer.from(type), data]);
        const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
        return Buffer.concat([len, td, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
        chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))
    ]);
}

function renderChart(candles, entry = null) {
    const W = 720, H = 360, L = 70, R = 14, T = 18, B = 18;
    const buf = Buffer.alloc(W * H * 4);
    const BG = [43, 45, 49], GRID = [66, 69, 75], TEXT = [185, 190, 198], UP = [59, 165, 93], DOWN = [237, 66, 69], LAST = [250, 166, 26];
    const rect = (x, y, w, h, c) => {
        x = Math.round(x); y = Math.round(y); w = Math.round(w); h = Math.max(1, Math.round(h));
        for (let yy = Math.max(0, y); yy < Math.min(H, y + h); yy++) {
            for (let xx = Math.max(0, x); xx < Math.min(W, x + w); xx++) {
                const i = (yy * W + xx) * 4;
                buf[i] = c[0]; buf[i + 1] = c[1]; buf[i + 2] = c[2]; buf[i + 3] = 255;
            }
        }
    };
    rect(0, 0, W, H, BG);
    const text = (str, xRight, yMid, s = 2) => {
        const width = str.length * 6 * s - s;
        let x = xRight - width;
        for (const ch of str) {
            const g = GLYPHS[ch];
            if (g) for (let r = 0; r < 7; r++) for (let c = 0; c < 5; c++) {
                if (g[r][c] === '1') rect(x + c * s, yMid - 3.5 * s + r * s, s, s, TEXT);
            }
            x += 6 * s;
        }
    };

    let lo = Math.min(...candles.map(c => c.low), entry ?? Infinity), hi = Math.max(...candles.map(c => c.high), entry ?? -Infinity);
    const pad = (hi - lo) * 0.08 || Math.max(1, hi * 0.05);
    lo = Math.min(...candles.map(c => c.low)) >= 0 ? Math.max(0, lo - pad) : lo - pad; // số dư không âm thì trục không xuống dưới 0
    hi += pad;
    const y = v => T + ((hi - v) / (hi - lo)) * (H - T - B);

    for (let i = 0; i < 5; i++) {
        const v = hi - ((hi - lo) * i) / 4;
        rect(L, y(v), W - L - R, 1, GRID);
        text(shortNum(v), L - 8, y(v));
    }
    const n = candles.length, slot = (W - L - R) / n, bw = Math.max(3, Math.min(24, slot * 0.6));
    candles.forEach((c, i) => {
        const col = c.close >= c.open ? UP : DOWN;
        const cx = L + slot * (i + 0.5);
        rect(cx - 1, y(c.high), 2, y(c.low) - y(c.high), col);
        rect(cx - bw / 2, y(Math.max(c.open, c.close)), bw, Math.max(2, y(Math.min(c.open, c.close)) - y(Math.max(c.open, c.close))), col);
    });
    const ly = y(candles[n - 1].close);
    for (let x = L; x < W - R; x += 10) rect(x, ly, 5, 1, LAST);
    if (entry != null) for (let x = L; x < W - R; x += 10) rect(x + 2, y(entry), 5, 1, [88, 166, 255]); // giá mua
    return pngEncode(W, H, buf);
}

(async () => {
    try {
        if (process.env.YT_COOKIE) {
            await play.setToken({ youtube: { cookie: process.env.YT_COOKIE } });
        }
        const clientID = await play.getFreeClientID();
        await play.setToken({ soundcloud: { client_id: clientID } });
    } catch (e) {
        console.error('[play-dl setup]', e.message);
    }
})();

function formatMs(ms) {
    const s = Math.floor((ms || 0) / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// Tùy chọn: file cookies.txt (định dạng Netscape) cạnh index.js, biến YT_PROXY (vd http://user:pass@host:port)
const YTDLP = path.join(__dirname, 'yt-dlp');
const COOKIES_FILE = process.env.YT_COOKIES_FILE || path.join(__dirname, 'cookies.txt');

async function ensureYtDlp() {
    if (!fs.existsSync(YTDLP)) {
        const file = process.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux';
        const res = await fetch(`https://github.com/yt-dlp/yt-dlp/releases/latest/download/${file}`);
        if (!res.ok) throw new Error(`Tải yt-dlp thất bại (HTTP ${res.status})`);
        fs.writeFileSync(YTDLP, Buffer.from(await res.arrayBuffer()), { mode: 0o755 });
        console.log('[yt-dlp] Đã tải xong.');
    }
    // Tự cập nhật mỗi lần khởi động vì YouTube đổi liên tục
    execFile(YTDLP, ['-U'], { timeout: 60000 }, (err, out) => {
        if (err) console.error('[yt-dlp -U]', err.message);
        else console.log('[yt-dlp]', out.trim().split('\n').pop());
    });
}
ensureYtDlp().catch(e => console.error('[yt-dlp setup]', e.message));

function ytdlpBaseArgs() {
    const a = ['--no-playlist', '--no-warnings', '--js-runtimes', 'node'];
    if (fs.existsSync(COOKIES_FILE)) a.push('--cookies', COOKIES_FILE);
    if (process.env.YT_PROXY) a.push('--proxy', process.env.YT_PROXY);
    return a;
}

// target: link YouTube hoặc "ytsearch1:tên bài"
function ytdlpTrack(target) {
    return new Promise((resolve, reject) => {
        if (!fs.existsSync(YTDLP)) return reject(new Error('yt-dlp chưa sẵn sàng'));
        execFile(
            YTDLP,
            [...ytdlpBaseArgs(), '--dump-single-json', target],
            { timeout: 45000, maxBuffer: 20 * 1024 * 1024 },
            (err, stdout, stderr) => {
                if (err) return reject(new Error((stderr || err.message).trim().split('\n').pop()));
                let d;
                try { d = JSON.parse(stdout); } catch { return reject(new Error('yt-dlp trả về dữ liệu lỗi')); }
                if (d.entries) d = d.entries[0];
                if (!d) return reject(new Error('Không tìm thấy bài hát nào!'));

                const url = d.webpage_url || d.url;
                const proc = spawn(YTDLP, [...ytdlpBaseArgs(), '-f', 'bestaudio/best', '-q', '-o', '-', url],
                    { stdio: ['ignore', 'pipe', 'pipe'] });
                proc.stderr.on('data', c => console.error('[yt-dlp stream]', c.toString().trim()));
                proc.on('error', e => console.error('[yt-dlp spawn]', e.message));
                proc.stdout.on('close', () => proc.kill());

                resolve({
                    stream: { stream: proc.stdout, type: StreamType.Arbitrary },
                    meta: {
                        title: d.title, url, source: 'YouTube',
                        thumbnail: d.thumbnail || null,
                        duration: d.is_live ? 'Live' : (d.duration_string || 'N/A')
                    }
                });
            }
        );
    });
}

// Link có &list=... / &index=... / youtu.be / shorts -> link 1 video sạch
function normalizeYtUrl(q) {
    let u;
    try { u = new URL(q); } catch { return q; }
    const host = u.hostname.replace(/^(www\.|m\.|music\.)/, '');
    let id = null;
    if (host === 'youtu.be') id = u.pathname.slice(1);
    else if (host === 'youtube.com') {
        id = u.searchParams.get('v') || (u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{11})/) || [])[1];
    }
    return id ? `https://www.youtube.com/watch?v=${id}` : q;
}

// Trả về { meta, stream }. Thứ tự: yt-dlp -> play-dl (YouTube) -> SoundCloud.
async function resolveTrack(query) {
    query = normalizeYtUrl(query.trim());
    const type = play.yt_validate(query);
    if (type === 'playlist') throw new Error('Chưa hỗ trợ playlist, hãy gửi link 1 video!');

    try {
        return await ytdlpTrack(type === 'video' ? query : `ytsearch1:${query}`);
    } catch (e) {
        console.error('[yt-dlp lỗi -> thử play-dl]', e.message);
    }

    try {
        if (type === 'video') {
            const info = await play.video_info(query);
            const v = info.video_details;
            return {
                stream: await play.stream_from_info(info),
                meta: {
                    title: v.title, url: v.url, source: 'YouTube',
                    thumbnail: v.thumbnails?.[0]?.url || null,
                    duration: v.durationRaw || 'Live'
                }
            };
        }
        const [v] = await play.search(query, { limit: 1, source: { youtube: 'video' } });
        if (!v) throw new Error('Không tìm thấy bài hát nào!');
        return {
            stream: await play.stream(v.url),
            meta: {
                title: v.title, url: v.url, source: 'YouTube',
                thumbnail: v.thumbnails?.[0]?.url || null,
                duration: v.durationRaw || 'Live'
            }
        };
    } catch (ytErr) {
        console.error('[YouTube lỗi -> thử SoundCloud]', ytErr.message);
        // Link YouTube cụ thể thì không có tên để tìm trên SoundCloud
        if (type === 'video') throw new Error('YouTube đang chặn bot. Hãy thử gõ tên bài hát thay vì link.');

        const [sc] = await play.search(query, { limit: 1, source: { soundcloud: 'tracks' } });
        if (!sc) throw new Error('Không tìm thấy bài hát (YouTube bị chặn, SoundCloud cũng không có).');
        return {
            stream: await play.stream(sc.url),
            meta: {
                title: sc.name, url: sc.url, source: 'SoundCloud',
                thumbnail: sc.thumbnail || null,
                duration: formatMs(sc.durationInMs)
            }
        };
    }
}

// Bot KHÔNG lưu người gửi, chỉ lưu kênh, số thứ tự và id tin mới nhất (giữ nút).
const CONF_FILE = path.join(__dirname, 'confession.json');
let confDB = {};
try {
    if (fs.existsSync(CONF_FILE)) confDB = JSON.parse(fs.readFileSync(CONF_FILE, 'utf8'));
} catch (e) {
    console.error('[confession.json lỗi, dùng dữ liệu rỗng]', e.message);
}
function saveConf() {
    try { fs.writeFileSync(CONF_FILE, JSON.stringify(confDB, null, 2)); }
    catch (e) { console.error('[Không lưu được confession.json]', e.message); }
}

// Nút "Gửi confession" / "Bài tiếp theo" (ai bấm cũng mở form nhập, không cần gõ lệnh)
const confRow = label => new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('conf:new').setLabel(label).setStyle(ButtonStyle.Primary).setEmoji('✍️')
);
const confModal = () => new ModalBuilder()
    .setCustomId('conf:submit')
    .setTitle('Gửi confession ẩn danh')
    .addComponents(new ActionRowBuilder().addComponents(
        new TextInputBuilder()
            .setCustomId('content')
            .setLabel('Nội dung confession')
            .setStyle(TextInputStyle.Paragraph)
            .setPlaceholder('Viết gì đó... Không ai biết bạn là ai.')
            .setMinLength(5)
            .setMaxLength(1500)
            .setRequired(true)
    ));

// Thị trường chứng khoán giả lập: 20 mã, giá đổi mỗi 3 giây (random walk có kéo nhẹ về giá gốc).
// Đầu tư = một phiên 30 giây: lãi/lỗ theo % giá thay đổi, có thể bán hoặc mua thêm giữa chừng.
const STOCK_TICK_MS = 3000;
const STOCK_SESSION_MS = 30_000;
const STOCK_MAX = 2_000_000; // vốn tối đa mỗi phiên
const STOCKS = [
    ['NOVA', 'Nova Space', 12500, 0.012], ['ZRX', 'ZRX Holdings', 48000, 0.018],
    ['WINZ', 'Winz Entertainment', 21000, 0.022], ['HRZN', 'Horizon Tech', 67000, 0.015],
    ['BANK', '1701 Bank', 35000, 0.006], ['FISH', 'Ngư Nghiệp Biển Xanh', 8200, 0.010],
    ['ZOO', 'Sở Thú Việt', 5600, 0.014], ['DRGN', 'Rồng Vàng Group', 92000, 0.028],
    ['MOON', 'Moon Mining', 3400, 0.030], ['CAFE', 'Cà Phê Sài Gòn', 15500, 0.008],
    ['PHO', 'Phở 24h', 9800, 0.007], ['BANH', 'Bánh Mì Express', 6100, 0.009],
    ['GAME', 'Game Net 24', 27000, 0.020], ['SKY', 'SkyAir', 54000, 0.016],
    ['OIL', 'Dầu Khí Biển Đông', 73000, 0.005], ['GOLD', 'Vàng 9999', 118000, 0.004],
    ['CHIP', 'Chip Việt', 41000, 0.025], ['FARM', 'Nông Sản Xanh', 7300, 0.006],
    ['CAR', 'Xe Điện Tương Lai', 86000, 0.024], ['AI', 'Trí Tuệ Nhân Tạo VN', 150000, 0.030]
]; // [mã, tên, giá gốc, độ biến động mỗi 3 giây]

const stockMarket = new Map(STOCKS.map(([code, name, base, vol]) => [code, { code, name, base, vol, price: base, hist: [base] }]));
const stockSessions = new Map(); // userId -> phiên đang mở

// Giá được lưu vào market.json để cổ phiếu trong *danhmuc có giá trị liên tục kể cả khi bot khởi động lại
const MARKET_FILE = path.join(__dirname, 'market.json');
let marketLoaded = false;
try {
    const saved = JSON.parse(fs.readFileSync(MARKET_FILE, 'utf8'));
    for (const [code, d] of Object.entries(saved)) {
        const st = stockMarket.get(code);
        if (st && d.price > 0 && Array.isArray(d.hist) && d.hist.length > 10) { st.price = d.price; st.hist = d.hist.slice(-120); marketLoaded = true; }
    }
    if (saved.__meta) marketMeta = saved.__meta;
} catch (e) { /* chưa có file */ }
function saveMarket() {
    try {
        const o = {};
        for (const [c, st] of stockMarket) o[c] = { price: st.price, hist: st.hist };
        o.__meta = marketMeta;
        fs.writeFileSync(MARKET_FILE, JSON.stringify(o));
    } catch (e) { console.error('[Không lưu được market.json]', e.message); }
}

const marketFlags = { volUntil: 0, fishUntil: 0 }; // sự kiện ngắn: Biến động sàn / Giờ vàng câu cá
let marketMeta = { nextDivAt: 0 };              // lịch chia cổ tức (lưu trong market.json)
const gauss = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
function tickMarket() {
    for (const st of stockMarket.values()) {
        const news = st.news && st.news.until > Date.now() ? st.news.dir * 0.006 : 0; // tin tức: kéo giá mạnh, biến động gấp đôi
        const volMult = (news ? 2 : 1) * (marketFlags.volUntil > Date.now() ? 2.5 : 1);
        const next = st.price * Math.exp(st.vol * volMult * gauss() - 0.03 * Math.log(st.price / st.base) + news);
        st.price = Math.max(100, Math.round(next));
        st.hist.push(st.price);
        if (st.hist.length > 120) st.hist.shift();
    }
}
if (!marketLoaded) for (let i = 0; i < 60; i++) tickMarket(); // có sẵn lịch sử để vẽ biểu đồ

const stockChange = (st, ticks = 10) => st.hist.length > ticks ? st.price / st.hist[st.hist.length - 1 - ticks] - 1 : 0;
const pct = x => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
const trendIcon = x => x > 0.0005 ? '🟢' : x < -0.0005 ? '🔴' : '⚪';
const stockValue = s => Math.floor(s.shares * stockMarket.get(s.code).price);
const stockChart = (st, entry) => renderChart(buildCandles(st.hist.slice(-40).map((p, i) => [i, p]), 30).candles, entry);

function stockPayload(s, done = false) {
    const st = stockMarket.get(s.code);
    const value = stockValue(s), pl = value - s.invested;
    const name = `ck_${Date.now()}.png`;
    const left = Math.max(0, Math.ceil((s.endAt - Date.now()) / 1000));
    const embed = new EmbedBuilder()
        .setColor(pl >= 0 ? 0x3BA55D : 0xED4245)
        .setTitle(`${done ? '🏁 Kết thúc' : '📊'} ${st.code} — ${st.name}`)
        .setDescription(
            `Giá hiện tại: **${fmt(st.price)}** • Giá mua TB: **${fmt(Math.round(s.invested / s.shares))}**\n` +
            `Vốn: **${fmt(s.invested)}** ${COIN_EMOJI} → Giá trị: **${fmt(value)}** ${COIN_EMOJI}\n` +
            `${pl >= 0 ? '🟢 Lãi' : '🔴 Lỗ'}: **${pl >= 0 ? '+' : ''}${fmt(pl)}** (${pct(pl / s.invested)})\n` +
            (done ? `<@${s.userId}> đã chốt phiên.` : `⏳ Còn **${left}s** • Đường cam = giá hiện tại, xanh dương = giá mua`)
        )
        .setImage(`attachment://${name}`);
    return {
        embeds: [embed],
        files: [new AttachmentBuilder(stockChart(st, s.invested / s.shares), { name })],
        components: done ? [] : [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`stk:sell:${s.userId}`).setLabel('Bán hết').setStyle(ButtonStyle.Danger).setEmoji('💰'),
            new ButtonBuilder().setCustomId(`stk:add:${s.userId}`).setLabel('Mua thêm').setStyle(ButtonStyle.Success).setEmoji('➕')
        )],
        allowedMentions: { parse: [] }
    };
}

// Chốt phiên: trả vốn (không tính thuế), phần lãi tính là thu nhập chứng khoán, phần lỗ ghi vào thống kê
function settleStock(s) {
    if (stockSessions.get(s.userId) !== s) return null;
    stockSessions.delete(s.userId);
    clearTimeout(s.timer);
    const value = stockValue(s);
    creditHold(eco(s.userId), s.invested, value, 'stock');
    saveEcon();
    return { value, profit: Math.max(0, value - s.invested), loss: Math.max(0, s.invested - value) };
}

function finishStock(s) {
    if (!settleStock(s)) return;
    if (s.msg) s.msg.edit({ ...stockPayload(s, true), attachments: [] }).catch(() => {});
}
function updateStocks() {
    for (const s of stockSessions.values()) {
        if (s.msg) s.msg.edit({ ...stockPayload(s), attachments: [] }).catch(() => {});
    }
}
let marketTicks = 0;
setInterval(() => { tickMarket(); updateStocks(); if (++marketTicks % 10 === 0) saveMarket(); }, STOCK_TICK_MS);
process.on('exit', saveMarket);

// Nút Bán hết / Mua thêm trong phiên chứng khoán
client.on(Events.InteractionCreate, async i => {
    try {
        if (!i.customId || !i.customId.startsWith('stk:')) return;
        const [, kind, ownerId] = i.customId.split(':');
        const ephemeral = content => i.reply({ content, flags: MessageFlags.Ephemeral });
        if (i.user.id !== ownerId) return ephemeral('⛔ Đây không phải phiên của bạn!');
        const s = stockSessions.get(ownerId);

        if (i.isButton() && kind === 'sell') {
            if (!s || !settleStock(s)) return ephemeral('⚠️ Phiên này đã kết thúc.');
            return i.update({ ...stockPayload(s, true), attachments: [] });
        }

        if (i.isButton() && kind === 'add') {
            if (!s) return ephemeral('⚠️ Phiên này đã kết thúc.');
            return i.showModal(new ModalBuilder()
                .setCustomId(`stk:addm:${ownerId}`)
                .setTitle(`Mua thêm ${s.code}`)
                .addComponents(new ActionRowBuilder().addComponents(
                    new TextInputBuilder().setCustomId('amount').setLabel('Số tiền (vd: 5000, 5k, all)').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(15)
                )));
        }

        if (i.isModalSubmit() && kind === 'addm') {
            if (!s) return ephemeral('⚠️ Phiên này đã kết thúc.');
            const me = eco(ownerId);
            const raw = i.fields.getTextInputValue('amount').trim().toLowerCase();
            const amount = ['all', 'max'].includes(raw) ? Math.min(me.coins, STOCK_MAX - s.invested) : parseAmount(raw, 0);
            if (!amount) return ephemeral('⚠️ Số tiền không hợp lệ!');
            if (s.invested + amount > STOCK_MAX) return ephemeral(`⚠️ Mỗi phiên tối đa **${fmt(STOCK_MAX)}** ${COIN_EMOJI}!`);
            if (amount > me.coins) return ephemeral(`❌ Bạn không đủ ${COIN_EMOJI}! Bạn đang có **${fmt(me.coins)}**.`);
            const price = stockMarket.get(s.code).price;
            econCat = 'stockhold';
            me.coins -= amount;
            me.stockHold = (me.stockHold || 0) + amount;
            s.shares += amount / price;
            s.invested += amount;
            saveEcon();
            taxCheck({ author: i.user, channel: i.channel }, me); // mua thêm cũng tính là dùng coin
            return ephemeral(`✅ Đã mua thêm **${fmt(amount)}** ${COIN_EMOJI} **${s.code}** ở giá ${fmt(price)}. Vốn hiện tại: **${fmt(s.invested)}**.`);
        }
    } catch (e) {
        console.error('[chứng khoán lỗi]', e);
    }
});

const getOwners = () => (process.env.OWNERS_ID || '').split(';').map(id => id.trim()).filter(Boolean);

const HELP_DESC = {
    '🎵': 'Phát nhạc, treo bot trong kênh thoại 24/7',
    '🪙': 'Ví, daily, săn thú, câu cá, thuế, biểu đồ chi tiêu',
    '📊': 'Đầu tư 20 mã chứng khoán, xem biểu đồ',
    '🎰': 'Tung xu, slots, tài xỉu',
    '💌': 'Gửi confession ẩn danh bằng nút',
    '🛠️': 'Xóa tin, kick, ban, cảnh cáo, kênh thông báo',
    '👑': 'Lệnh dành cho Owner',
    'ℹ️': 'Thông tin bot và danh sách lệnh',
    '🏦': 'Gửi/rút tiền, làm việc, cướp',
    '🐾': 'Nâng cấp thú, boss thế giới, sự kiện',
    '🛒': 'Mua vật phẩm hỗ trợ',
    '💍': 'Kết hôn, level và bảng xếp hạng chat',
    '🃏': 'Bầu cua, blackjack nhiều người',
    '💰': 'Tiết kiệm có kỳ hạn, vay, cổ tức',
    '📜': 'Nhiệm vụ ngày/tuần, sự kiện, truy nã',
    '⚔️': 'Thách đấu, hồ sơ, lì xì',
    '🏰': 'Bang hội và buff chung'
};

// Các mục của *help (mỗi mục là một trang trong menu chọn)
function helpPages(p, isAdmin1) {
    const fields = [

                    {
                        name: '🎵 Âm nhạc',
                        value:
                            `\`${p}play <tên bài / link YouTube>\` (hoặc \`${p}phatnhac\`) - Phát nhạc\n` +
                            `\`${p}stop\` - Dừng nhạc (đang treo room thì bot vẫn ở lại)\n` +
                            `\`${p}treo\` (hoặc \`${p}join\`) - Treo bot trong kênh thoại 24/7 *(cần quyền Manage Channels)*\n` +
                            `\`${p}untreo\` (hoặc \`${p}leave\`) - Bỏ treo, bot rời kênh *(cần quyền Manage Channels)*`
                    },
                    {
                        name: `🪙 Kinh tế & Thú cưng (${COIN})`,
                        value:
                            `\`${p}cash [@user]\` (hoặc \`${p}coin\`, \`${p}bal\`) - Xem số dư\n` +
                            `\`${p}daily\` - Nhận ${COIN} mỗi ngày (liên tiếp càng nhiều ngày thưởng càng cao)\n` +
                            `\`${p}give @user <số tiền>\` (hoặc \`${p}pay\`) - Chuyển ${COIN} cho người khác\n` +
                            `\`${p}top\` (hoặc \`${p}lb\`) - Bảng xếp hạng giàu nhất\n` +
                            `\`${p}thue [xem]\` (hoặc \`${p}tax\`) - Đóng thuế ${TAX_RATE * 100}% thu nhập kể từ lần đóng trước (dùng coin ${TAX_GRACE_USES} lần mà chưa đóng sẽ bị phạt ${TAX_EVASION_PENALTY * 100}% số dư)\n` +
                            `\`${p}tieusai [@user]\` - Biểu đồ nến kiểu chứng khoán về số dư và chi tiêu ${COIN}\n` +
                            `\`${p}hunt\` (hoặc \`${p}h\`) - Đi săn thú (tốn ${HUNT_COST} ${COIN})\n` +
                            `\`${p}cau\` (hoặc \`${p}fish\`) - Câu cá kiếm ${COIN} (tốn ${FISH_COST} ${COIN} mồi)\n` +
                            `\`${p}zoo [@user]\` (hoặc \`${p}z\`) - Xem sở thú\n` +
                            `\`${p}sell <all|common|uncommon|rare|epic|mythical|legendary>\` - Bán thú lấy ${COIN}\n` +
                            `\`${p}battle [@user]\` (hoặc \`${p}b\`) - Đấu bằng thú với quái hoặc người chơi`
                    },
                    {
                        name: '📊 Chứng khoán',
                        value:
                            `\`${p}chungkhoan\` (hoặc \`${p}ck\`) - Xem 20 mã trên thị trường\n` +
                            `\`${p}chungkhoan <mã>\` - Xem biểu đồ của mã\n` +
                            `\`${p}chungkhoan <mã> <số tiền>\` - Đầu tư phiên 30 giây, lãi/lỗ theo % giá thay đổi. Bấm **Bán hết** hoặc **Mua thêm** giữa chừng\n` +
                            `\`${p}danhmuc\` - Xem danh mục cổ phiếu giữ dài hạn\n` +
                            `\`${p}danhmuc mua <mã> <số tiền>\` / \`${p}danhmuc ban <mã> [số tiền|all]\` - Mua cất túi, bán lúc nào cũng được`
                    },
                    {
                        name: '🏦 Ngân hàng & Việc làm',
                        value:
                            `\`${p}gui <số tiền|all>\` (hoặc \`${p}deposit\`) - Gửi tiền vào 1701 Bank (phí ${BANK_FEE * 100}%). Tiền trong bank không bị cướp, không bị công an tịch thu\n` +
                            `\`${p}rut <số tiền|all>\` - Rút tiền (miễn phí)\n` +
                            `\`${p}bank\` - Xem số dư ngân hàng\n` +
                            `\`${p}lamviec\` (hoặc \`${p}work\`) - Làm nghề lương thiện, an toàn, cooldown 30 phút\n` +
                            `\`${p}cuop @user\` - Cướp 10–25% tiền trong ví (thành công ${ROB_SUCCESS_MIN * 100}–${ROB_SUCCESS_MAX * 100}%). Thất bại hoặc bị công an tóm: bị phạt và vào tù 2–3 phút`
                    },
                    {
                        name: '🐾 Thú & Boss',
                        value:
                            `\`${p}nangcap <độ hiếm>\` (hoặc \`${p}evolve\`) - Ghép 3 thú cùng độ hiếm thành 1 thú bậc cao hơn\n` +
                            `\`${p}nangcap power <độ hiếm>\` - Hy sinh 3 thú để tăng sức mạnh đội hình vĩnh viễn\n` +
                            `\`${p}boss\` - Xem boss thế giới (4 tiếng xuất hiện một lần, bấm nút Tham chiến, chia thưởng theo sát thương)\n` +
                            `\`${p}sukien on|off\` - Bật/tắt kênh sự kiện (boss + tin tức thị trường) *(cần quyền Manage Channels)*`
                    },
                    {
                        name: '🛒 Cửa hàng',
                        value:
                            `\`${p}shop\` - Xem vật phẩm (có giới hạn mua mỗi ngày): Hối lộ công an, Lệnh ân xá, Giấy thông hành, Thiết bị phá sóng, Hóa đơn khống, Mồi câu xịn, Súng săn\n` +
                            `\`${p}buy <mã vật phẩm> [số lượng]\` - Mua vật phẩm (vd: \`${p}buy hoilo 2\`)\n` +
                            `\`${p}dung anxa\` - Dùng Lệnh ân xá để ra tù ngay`
                    },
                    {
                        name: '💍 Hôn nhân & Level',
                        value:
                            `\`${p}kethon @user\` - Cầu hôn (tốn ${fmt(RING_PRICE)} ${COIN} mua nhẫn). \`${p}kethon\` xem ngày kỷ niệm\n` +
                            `\`${p}lyhon\` - Ly hôn\n` +
                            `Đã kết hôn được cộng thêm % thưởng khi \`${p}daily\`\n` +
                            `\`${p}rank [@user]\` - Xem cấp độ chat • \`${p}rank top\` - Bảng xếp hạng. Nhắn tin để tích XP, lên cấp có thưởng ${COIN}`
                    },
                    {
                        name: '🃏 Nhiều người chơi',
                        value:
                            `\`${p}baucua\` - Mở ván bầu cua 30 giây, mọi người bấm con vật để đặt cược\n` +
                            `\`${p}blackjack\` (hoặc \`${p}bj\`) - Mở bàn blackjack, bấm Tham gia rồi Bốc bài / Dừng`
                    },
                    {
                        name: '💰 Tiết kiệm, vay & cổ tức',
                        value:
                            `\`${p}tietkiem\` - Xem lãi suất và các sổ tiết kiệm\n` +
                            `\`${p}tietkiem <6h|24h|3d|7d> <số tiền>\` - Gửi có kỳ hạn, lãi cao hơn gửi thường (rút trước hạn mất lãi và phạt phí)\n` +
                            `\`${p}tietkiem rut <số thứ tự>\` - Rút sổ trước hạn\n` +
                            `\`${p}vay <số tiền>\` - Vay tiền (lãi ${LOAN_INTEREST * 100}%, ${LOAN_TERM_MS / 3600_000} giờ, hạn mức theo cấp độ, tiền gửi và cổ phiếu)\n` +
                            `\`${p}tra [số tiền|all]\` - Trả nợ. Quá hạn bị lãi phạt ${LOAN_PENALTY_PER_DAY * 100}%/ngày và bị thu hồi tài sản\n` +
                            `Cổ tức: giữ cổ phiếu trong \`${p}danhmuc\` sẽ tự nhận cổ tức mỗi ${DIV_EVERY / 3600_000} giờ (BANK ${DIV_YIELD.BANK * 100}%, mã khác ${DIV_DEFAULT * 100}%)`
                    },
                    {
                        name: '📜 Nhiệm vụ & Sự kiện',
                        value:
                            `\`${p}nhiemvu\` - Nhiệm vụ ngày và tuần, hoàn thành tự nhận thưởng 1701Coin, XP, rương thú\n` +
                            `\`${p}bat\` - Truy bắt tội phạm khi có lệnh Truy nã (tỉ lệ 40%)\n` +
                            `\`${p}dung anxa\` - Dùng Lệnh ân xá để ra tù\n` +
                            `Sự kiện ngắn tự xuất hiện ở kênh đã bật \`${p}sukien on\`: Giờ vàng câu cá, Biến động sàn, Truy nã`
                    },
                    {
                        name: '⚔️ Thách đấu, Hồ sơ & Lì xì',
                        value:
                            `\`${p}thachdau @user [tiền cược]\` - Thách đấu bằng đội hình thú, đối phương bấm Nhận kèo\n` +
                            `\`${p}profile [@user]\` (hoặc \`${p}hoso\`) - Thẻ sinh viên (ảnh đại diện, MSSV, ngành, GPA, hạnh kiểm)\n` +
                            `\`${p}lixi <tổng tiền> <số người> [chia]\` - Tạo bao lì xì, mọi người bấm nút nhận (ngẫu nhiên hoặc chia đều)`
                    },
                    {
                        name: '🏰 Bang hội',
                        value:
                            `\`${p}clan\` - Xem bang của bạn • \`${p}clan top\` - Top bang\n` +
                            `\`${p}clan tao <tên>\` - Lập bang (${fmt(CLAN_CREATE_COST)} ${COIN})\n` +
                            `\`${p}clan moi @user\` / \`${p}clan kick @user\` / \`${p}clan roi\` - Quản lý thành viên\n` +
                            `\`${p}clan gop <tiền>\` - Góp quỹ bang • \`${p}clan nangcap\` - Chủ bang nâng cấp\n` +
                            `Mỗi cấp bang: XP chat +5%, thưởng boss +5%, daily +2% cho mọi thành viên • \`${p}clan giaitan\` - Giải tán`
                    },
                    {
                        name: '🎰 Cờ bạc',
                        value:
                            `\`${p}coinflip <tiền> [h|t]\` (hoặc \`${p}cf\`) - Tung đồng xu\n` +
                            `\`${p}slots <tiền>\` (hoặc \`${p}slot\`) - Quay slot\n` +
                            `\`${p}taixiu <tai|xiu> <tiền>\` (hoặc \`${p}tx\`) - Tài xỉu 3 xúc xắc (bão = nhà cái ăn)\n` +
                            `Số tiền hỗ trợ \`all\`, \`5k\`, \`1m\`. Cược tối đa ${fmt(MAX_BET)} ${COIN}.\n` +
                            `⚠️ Mỗi ván có ${POLICE_CHANCE * 100}% bị công an bắt, trừ ${POLICE_FINE * 100}% tiền.`
                    },
                    {
                        name: '💌 Confession ẩn danh',
                        value:
                            `Bấm nút **✍️ Gửi confession** / **Bài tiếp theo** trong kênh confession, không cần gõ lệnh.\n` +
                            `\`${p}confession\` - Tạo kênh confession có nút gửi, hoặc đăng lại nút *(cần quyền Manage Channels)*\n` +
                            `\`${p}confession off\` - Tắt confession *(cần quyền Manage Channels)*`
                    },
                    {
                        name: '🛠️ Quản lý server',
                        value:
                            `\`${p}clear <1-99>\` (hoặc \`${p}xoa\`) - Xóa tin nhắn *(cần quyền Manage Messages)*\n` +
                            `\`${p}kick @user [lý do]\` - Kick thành viên *(cần quyền Kick Members)*\n` +
                            `\`${p}ban @user [lý do]\` - Ban thành viên *(cần quyền Ban Members)*\n` +
                            `\`${p}warn @user [lý do]\` - Cảnh cáo thành viên *(cần quyền Moderate Members)*\n` +
                            `\`${p}warns [@user]\` - Xem cảnh cáo\n` +
                            `\`${p}clearwarns @user\` - Xóa cảnh cáo *(cần quyền Moderate Members)*\n` +
                            `\`${p}noti <#kênh>\` - Chọn kênh nhận thông báo của bot: level up, boss, tin tức thị trường *(cần quyền Manage Channels)*\n` +
                            `\`${p}noti off\` - Bỏ kênh thông báo *(cần quyền Manage Channels)*`
                    },
                    {
                        name: '👑 Owner',
                        value:
                            `\`${p}addcoin @user <số tiền>\` - Cộng ${COIN} cho người chơi *(chỉ Owner trong OWNERS_ID)*\n` +
                            `\`${p}trucoin @user <lý do> <số tiền>\` - Trừ ${COIN} của người chơi *(chỉ Owner trong OWNERS_ID)*\n` +
                            `\`${p}sukien chay <giovang|bien|truyna>\` - Chạy sự kiện ngắn thủ công *(chỉ Owner)*\n` +
                            `\`${p}servers\` (hoặc \`${p}quetsv\`) - Quét các server bot đang ở, tạo link tham gia dùng 1 lần và gửi riêng qua DM *(chỉ Owner)*\n` +
                            `\`${p}servers list\` - Chỉ liệt kê server, không tạo link *(chỉ Owner)*\n` +
                            `\`${p}baotri on <lý do>\` / \`${p}baotri off\` - Bật/tắt chế độ bảo trì (trang \`/status\` báo "Đang bảo trì") *(chỉ Owner)*`
                    },
                    {
                        name: 'ℹ️ Khác',
                        value:
                            `\`${p}info\` - Thông tin bot và admin\n` +
                            `\`${p}help\` (hoặc \`${p}lenh\`) - Xem danh sách lệnh`
                    }
                
    ];
    return fields.map((f, i) => {
        const [emoji, ...rest] = f.name.split(' ');
        let value = f.value;
        if (emoji === '👑' && isAdmin1) value += `\n\`${p}cmd <lệnh>\` (hoặc \`${p}run\`) - Chạy lệnh shell trên host *(chỉ Admin 1)*`;
        return { id: String(i), emoji, label: rest.join(' '), desc: HELP_DESC[emoji] || '', value };
    });
}

function helpPayload(p, userId, pageId = 'home') {
    const pages = helpPages(p, getOwners()[0] === userId);
    const page = pages.find(x => x.id === pageId);
    const embed = new EmbedBuilder().setColor(0x5865F2).setFooter({ text: '[1701winzrx]> Powered by ZRX' });
    if (page) {
        embed.setTitle(`${page.emoji} ${page.label}`).setDescription(page.value);
    } else {
        embed.setTitle('📖 DANH SÁCH LỆNH').setDescription(
            `Prefix: \`${p}\`\nChọn một mục trong menu bên dưới để xem lệnh.\n\n` +
            pages.map(x => `${x.emoji} **${x.label}** — ${x.desc}`).join('\n')
        );
    }
    const menu = new StringSelectMenuBuilder()
        .setCustomId(`help:${userId}`)
        .setPlaceholder('📂 Chọn mục lục...')
        .addOptions([
            { label: 'Mục lục', value: 'home', emoji: '📖', description: 'Quay về trang chủ' },
            ...pages.map(x => ({ label: x.label.slice(0, 100), value: x.id, emoji: x.emoji, description: x.desc.slice(0, 100) }))
        ]);
    return { embeds: [embed], components: [new ActionRowBuilder().addComponents(menu)], allowedMentions: { parse: [] } };
}

// Menu chọn mục của *help (chỉ người gõ lệnh được dùng)
client.on(Events.InteractionCreate, async i => {
    try {
        if (!i.isStringSelectMenu() || !i.customId.startsWith('help:')) return;
        if (i.user.id !== i.customId.split(':')[1]) {
            return i.reply({ content: '⛔ Menu này của người khác, hãy gõ `*help` để mở menu của bạn!', flags: MessageFlags.Ephemeral });
        }
        return i.update(helpPayload(PREFIXES[0], i.user.id, i.values[0]));
    } catch (e) {
        console.error('[help lỗi]', e);
    }
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
const pickOne = a => a[Math.floor(Math.random() * a.length)];
const randInt = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));
const loadJson = (file, fallback) => {
    try { return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback; }
    catch (e) { console.error(`[${path.basename(file)} lỗi, dùng dữ liệu rỗng]`, e.message); return fallback; }
};
function debouncedSaver(file, getData) {
    let t = null;
    return () => {
        if (t) return;
        t = setTimeout(() => {
            t = null;
            try { fs.writeFileSync(file, JSON.stringify(getData())); }
            catch (e) { console.error(`[Không lưu được ${path.basename(file)}]`, e.message); }
        }, 2000);
    };
}

// Mọi tin nhắn chữ của bot khi trả lời lệnh sẽ tự thành embed, màu theo biểu tượng đầu dòng (❌ đỏ, ⚠️ vàng, ✅ xanh...).
// Giữ nguyên dạng chữ khi cần ping người dùng, hoặc đã có embed/ảnh kèm theo.
const EMBED_COLORS = [['❌', 0xED4245], ['⛔', 0xED4245], ['💢', 0xED4245], ['🚔', 0xED4245], ['⚠️', 0xFEE75C], ['⏳', 0x99AAB5], ['✅', 0x57F287], ['🎉', 0x57F287], ['🏆', 0xF1C40F], ['💰', 0xF1C40F], ['🪙', 0xF1C40F], ['🏦', 0x2ECC71], ['🛒', 0xF1C40F]];
function chatToEmbed(opts) {
    if (typeof opts === 'string') opts = { content: opts };
    if (!opts || typeof opts.content !== 'string' || !opts.content.trim()) return opts;
    if (opts.embeds || opts.files) return opts;
    if (opts.allowedMentions && opts.allowedMentions.users && opts.allowedMentions.users.length) return opts; // cần ping thì giữ chữ
    const text = opts.content.trim();
    const hit = EMBED_COLORS.find(([e]) => text.startsWith(e));
    const { content, ...rest } = opts;
    return { ...rest, embeds: [new EmbedBuilder().setColor(hit ? hit[1] : 0x5865F2).setDescription(text.slice(0, 4000))] };
}
function chatToEmbedEdit(opts) {
    const o = chatToEmbed(opts);
    if (o === opts && typeof opts !== 'string') return opts;
    return { content: '', ...o };
}
function wrapReply(message) {
    const rawReply = message.reply.bind(message);
    message.replyRaw = rawReply; // dùng cho hiệu ứng quay (cần giữ dạng chữ để sửa từng khung)
    message.reply = async opts => {
        const sent = await rawReply(chatToEmbed(opts));
        if (sent && typeof sent.edit === 'function') {
            const rawEdit = sent.edit.bind(sent);
            sent.edit = o => rawEdit(chatToEmbedEdit(o));
        }
        return sent;
    };
}

// Hiệu ứng: gửi các khung rồi sửa dần thành kết quả (slots, xúc xắc, tung xu)
async function spin(message, frames, final, ms = 700) {
    const m = await (message.replyRaw || message.reply.bind(message))({ content: frames[0], allowedMentions: { parse: [] } });
    for (const f of frames.slice(1)) { await sleep(ms); await m.edit({ content: f }); }
    await sleep(ms);
    return m.edit(typeof final === 'string' ? { content: final } : final);
}
const rndSlot = () => pickOne(SLOT_SYMBOLS).e;
const slotFrames = reels => [
    `🎰 | ${rndSlot()} | ${rndSlot()} | ${rndSlot()} |`,
    `🎰 | ${reels[0]} | ${rndSlot()} | ${rndSlot()} |`,
    `🎰 | ${reels[0]} | ${reels[1]} | ${rndSlot()} |`
];
const rollDie = () => randInt(1, 6);

// Tù: không dùng được các lệnh kiếm tiền
const JAIL_BLOCKED = new Set([
    'daily', 'hunt', 'h', 'cau', 'fish', 'cauca', 'battle', 'b', 'lamviec', 'work', 'cuop', 'rob',
    'coinflip', 'cf', 'slots', 'slot', 'taixiu', 'tx', 'chungkhoan', 'ck', 'stock', 'baucua', 'blackjack', 'bj', 'thachdau', 'bat'
]);
const jailLeft = d => Math.max(0, Math.ceil(((d.jailUntil || 0) - Date.now()) / 1000));
let lastJailPass = false;
function sendToJail(me) {
    let ms = randInt(120, 180) * 1000; // 2–3 phút
    lastJailPass = (me.items.thonghanh || 0) > 0; // Giấy thông hành tự dùng: giảm 50% thời gian tù
    if (lastJailPass) { me.items.thonghanh -= 1; ms = Math.floor(ms / 2); }
    me.jailUntil = Date.now() + ms;
    me.stats.jails = (me.stats.jails || 0) + 1;
    return ms;
}

// Cửa hàng
const SHOP = {
    hoilo: { name: '🕴️ Hối lộ công an', price: 15_000, type: 'item', limit: 5, desc: 'Tự dùng khi bị công an bắt: giảm 50% tiền phạt và không bị tù' },
    anxa: { name: '📜 Lệnh ân xá', price: 30_000, type: 'item', limit: 2, desc: 'Dùng `*dung anxa` để xóa án tù ngay lập tức' },
    thonghanh: { name: '🪪 Giấy thông hành', price: 10_000, type: 'item', limit: 3, desc: 'Tự dùng khi bị tù: giảm 50% thời gian ngồi tù' },
    phasong: { name: '📡 Thiết bị phá sóng', price: 12_000, type: 'buff', ms: 1_800_000, limit: 3, desc: '30 phút: giảm xác suất bị công an tóm (cờ bạc 5%→2%, cướp 10%→4%), nhưng nếu bị bắt thì phạt nặng hơn 30%' },
    hoadon: { name: '🧾 Hóa đơn khống', price: 8_000, type: 'item', limit: 2, desc: 'Tự dùng khi `*thue`: khai thấp 50% thuế, nhưng 30% bị kiểm toán và phạt gấp 3 phần trốn' },
    moicau: { name: '🪝 Mồi câu xịn', price: 3_000, type: 'buff', ms: 600_000, limit: 10, desc: '10 phút: dễ câu được cá mập, cá voi, rương kho báu (x3)' },
    sungsan: { name: '🔫 Súng săn', price: 3_000, type: 'buff', ms: 600_000, limit: 10, desc: '10 phút: dễ săn được thú Mythical/Legendary (x3), Rare/Epic (x2)' }
};

const buffActive = (d, id) => (d.buffs[id] || 0) > Date.now();
function useBribe(me) {
    if ((me.items.hoilo || 0) < 1) return false;
    me.items.hoilo -= 1;
    return true;
}

// Giữ tiền trong ván (chứng khoán, bầu cua, blackjack...): trả vốn không tính thuế, lãi là thu nhập, lỗ ghi vào thống kê
function creditHold(me, invested, value, cat, release = true) {
    const back = Math.min(value, invested), profit = Math.max(0, value - invested), loss = Math.max(0, invested - value);
    econCat = 'stockhold';
    me.coins += back;
    if (profit) { econCat = cat; me.coins += profit; }
    if (loss) me.spent[cat] = (me.spent[cat] || 0) + loss;
    if (release) me.stockHold = Math.max(0, (me.stockHold || 0) - invested);
}
// Sau mỗi ván cờ bạc nhiều người: thuế + công an như các trò chơi khác
function afterGamble(channel, userId, me) {
    const fake = { author: { id: userId }, channel };
    taxCheck(fake, me);
    policeCheck(fake, me);
}
function holdBet(me, amount) {
    econCat = 'stockhold';
    me.coins -= amount;
    me.stockHold = (me.stockHold || 0) + amount;
}
const amountModal = (customId, title) => new ModalBuilder().setCustomId(customId).setTitle(title).addComponents(
    new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('amount').setLabel('Số tiền cược (vd: 1000, 5k, all)').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(15)
    )
);

// Ngân hàng 1701 Bank, cướp, việc làm
const BANK_FEE = 0.02;
const ROB_SUCCESS_MIN = 0.35, ROB_SUCCESS_MAX = 0.40;
const ROB_POLICE_CHANCE = 0.10; // công an tóm khi đang cướp
const ROB_FINE = 0.20;          // phạt 20% tiền trong ví
const ROB_MIN_ROBBER = 200, ROB_MIN_VICTIM = 200;
const ROB_PROTECT_MS = 5 * 60_000; // nạn nhân vừa bị cướp được bảo vệ 5 phút
const WORK_COOLDOWN = 30 * 60_000;
const JOBS = [
    ['💻', 'lập trình viên', 2200, 4200], ['🛵', 'shipper', 1200, 2600], ['💂', 'bảo vệ', 1000, 2200],
    ['👨‍🍳', 'đầu bếp', 1500, 3000], ['🚕', 'tài xế', 1400, 2800], ['👩‍🏫', 'giáo viên', 1600, 3200],
    ['🧑‍🌾', 'nông dân', 900, 2000], ['🔧', 'thợ sửa xe', 1300, 2600]
];
// Phí gửi tiền đẩy giá cổ phiếu BANK (liên kết ngân hàng và sàn chứng khoán)
function bumpStock(code, ratio) {
    const st = stockMarket.get(code);
    if (st) st.price = Math.max(100, Math.round(st.price * (1 + ratio)));
}

// Nâng cấp thú
const POWER_GAIN = { common: 1, uncommon: 1, rare: 2, epic: 3, mythical: 5, legendary: 12 };
const POWER_CAP = 150;
const rarityOf = arg => RARITIES.find(r => r.id === norm(arg) || norm(r.name) === norm(arg));
function takeAnimals(me, rarity, n) {
    const have = rarity.animals.filter(a => me.zoo[a] > 0).sort((a, b) => me.zoo[b] - me.zoo[a]);
    let left = n;
    for (const a of have) {
        while (left > 0 && me.zoo[a] > 0) { me.zoo[a]--; left--; }
        if (!me.zoo[a]) delete me.zoo[a];
    }
}
function chestAnimal(minIdx) {
    const pool = RARITIES.slice(minIdx);
    let x = Math.random() * pool.reduce((s, r) => s + r.weight, 0), rarity = pool[0];
    for (const r of pool) { if ((x -= r.weight) < 0) { rarity = r; break; } }
    return { emoji: pickOne(rarity.animals), rarity };
}

// Kết hôn
const RING_PRICE = 20_000;
const wedPending = new Map(); // `${người cầu hôn}:${người được cầu hôn}` -> true
function weddingBonus(me) {
    if (!me.spouse || !me.marriedAt) return 0;
    const weeks = Math.floor((Date.now() - me.marriedAt) / (7 * 86_400_000));
    return Math.min(0.5, 0.2 + weeks * 0.01); // +20% khi daily, mỗi tuần bên nhau thêm 1%, tối đa +50%
}

// Level theo tin nhắn (lưu vào levels.json)
const LEVEL_FILE = path.join(__dirname, 'levels.json');
const levelDB = loadJson(LEVEL_FILE, {});
const saveLevels = debouncedSaver(LEVEL_FILE, () => levelDB);
const xpFor = lvl => 100 + lvl * 50;
const xpCooldown = new Map();
function addXp(message) {
    const key = `${message.guild.id}:${message.author.id}`;
    const now = Date.now();
    if ((xpCooldown.get(key) || 0) > now) return;
    xpCooldown.set(key, now + 60_000);
    grantXp(message.guild.id, message.author.id, Math.round(randInt(15, 25) * (1 + clanBonus(message.author.id).xp)), message.channel);
}
const rankList = gid => Object.entries(levelDB[gid] || {}).sort((a, b) => b[1].level - a[1].level || b[1].xp - a[1].xp);

// Sự kiện server (lưu vào events.json): boss thế giới + tin tức thị trường trong kênh đã bật bằng *sukien on
const EVENT_FILE = path.join(__dirname, 'events.json');
const eventDB = loadJson(EVENT_FILE, {}); // guildId -> { channelId, bossAt }
const saveEvents = debouncedSaver(EVENT_FILE, () => eventDB);

// Kênh nhận thông báo của bot (lưu vào noti.json): level up, boss, tin tức thị trường. Chọn bằng *noti <kênh>
const NOTI_FILE = path.join(__dirname, 'noti.json');
const notiDB = loadJson(NOTI_FILE, {}); // guildId -> channelId
const saveNoti = debouncedSaver(NOTI_FILE, () => notiDB);
const notiChannelId = (gid, fallback) => notiDB[gid] || fallback;

// Chế độ bảo trì (lưu vào status.json): chỉ Owner dùng được lệnh, website sẽ hiện "Đang bảo trì"
const STATUS_FILE = path.join(__dirname, 'status.json');
const maint = loadJson(STATUS_FILE, { on: false, message: '', since: 0 });
const saveMaint = debouncedSaver(STATUS_FILE, () => maint);
const MAINT_PRESENCE = { status: 'dnd', activities: [{ name: '🛠️ Đang bảo trì', type: ActivityType.Playing }] };

// Đặt STATUS_PORT trong .env thì bot mở GET /status (JSON) cho website đọc: online / bảo trì. Bot tắt thì website tự hiện offline.
if (process.env.STATUS_PORT) {
    http.createServer((req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'no-store');
        if (!req.url.startsWith('/status')) { res.writeHead(404); return res.end(); }
        const ready = client.isReady();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
            status: !ready ? 'offline' : maint.on ? 'maintenance' : 'online',
            message: maint.on ? maint.message : '',
            since: maint.on ? maint.since : 0,
            uptime: ready ? Math.floor(client.uptime / 1000) : 0,
            ping: ready ? Math.round(client.ws.ping) : null,
            guilds: ready ? client.guilds.cache.size : 0,
            users: ready ? client.guilds.cache.reduce((n, g) => n + (g.memberCount || 0), 0) : 0,
            time: Date.now()
        }));
    }).listen(Number(process.env.STATUS_PORT), () => console.log(rainbowText(`[1701winzrx]> Trang trạng thái: cổng ${process.env.STATUS_PORT}`)));
}

const BOSSES = [['🐉', 'Rồng Lửa Cổ Đại'], ['🦖', 'Khủng Long Chúa'], ['🦑', 'Kraken Biển Sâu'], ['👹', 'Quỷ Vương'], ['🐋', 'Leviathan'], ['🦍', 'King Kong']];
const BOSS_EVERY = 4 * 3600_000; // 4 tiếng xuất hiện một lần
const BOSS_LIFE = 30 * 60_000;   // tồn tại 30 phút
const BOSS_HIT_COOLDOWN = 8_000;
const bosses = new Map(); // guildId -> boss đang xuất hiện
const hpBar = (cur, max, n = 20) => { const f = Math.round((cur / max) * n); return '█'.repeat(f) + '░'.repeat(n - f); };

function bossPayload(b, result = null) {
    const top = [...b.damage.entries()].sort((x, y) => y[1] - x[1]).slice(0, 5);
    const embed = new EmbedBuilder()
        .setColor(result === 'win' ? 0x3BA55D : result === 'lose' ? 0x99AAB5 : 0xED4245)
        .setTitle(`${b.emoji} BOSS: ${b.name}`)
        .setDescription(
            `❤️ \`${hpBar(b.hp, b.maxHp)}\` **${fmt(b.hp)} / ${fmt(b.maxHp)}**\n` +
            (result === 'win' ? '🏆 Boss đã bị hạ gục!' : result === 'lose' ? '💨 Boss đã bỏ chạy...' :
                `⏳ Biến mất <t:${Math.floor(b.endAt / 1000)}:R>. Bấm nút để tham chiến (cần có thú trong \`*zoo\`)!`) +
            (top.length ? '\n\n**Top sát thương:**\n' + top.map(([id, d], i) => `${i + 1}. <@${id}> — ${fmt(d)}`).join('\n') : '')
        );
    return {
        embeds: [embed],
        components: result ? [] : [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('boss:hit').setLabel('Tham chiến').setStyle(ButtonStyle.Danger).setEmoji('⚔️')
        )],
        allowedMentions: { parse: [] }
    };
}

async function spawnBoss(gid) {
    const cfg = eventDB[gid];
    if (!cfg || bosses.has(gid)) return false;
    const ch = await client.channels.fetch(notiChannelId(gid, cfg.channelId)).catch(() => null);
    if (!ch) return false;
    const [emoji, name] = pickOne(BOSSES);
    const maxHp = randInt(40_000, 60_000);
    const b = { gid, emoji, name, maxHp, hp: maxHp, damage: new Map(), endAt: Date.now() + BOSS_LIFE, msg: null, edit: null };
    bosses.set(gid, b);
    cfg.bossAt = Date.now() + BOSS_EVERY;
    saveEvents();
    try {
        b.msg = await ch.send({ content: '🚨 **BOSS THẾ GIỚI XUẤT HIỆN!** Mọi người hãy hợp sức đánh bại nó!', ...bossPayload(b) });
    } catch (e) {
        bosses.delete(gid);
        return false;
    }
    b.timer = setTimeout(() => endBoss(b, false), BOSS_LIFE);
    return true;
}

function endBoss(b, won) {
    if (bosses.get(b.gid) !== b) return;
    bosses.delete(b.gid);
    clearTimeout(b.timer);
    clearTimeout(b.edit);
    const lines = [];
    if (won && b.damage.size) {
        const total = [...b.damage.values()].reduce((a, c) => a + c, 0);
        const pool = Math.min(300_000, 30_000 + 8_000 * b.damage.size);
        [...b.damage.entries()].sort((x, y) => y[1] - x[1]).forEach(([id, dmg], idx) => {
            const me = eco(id);
            const coins = Math.max(500, Math.floor(pool * dmg / total * (1 + clanBonus(id).boss)));
            econCat = 'boss';
            me.coins += coins;
            const chest = chestAnimal(idx === 0 ? 3 : idx < 3 ? 2 : 1); // top 1: Epic+, top 2–3: Rare+, còn lại: Uncommon+
            me.zoo[chest.emoji] = (me.zoo[chest.emoji] || 0) + 1;
            if (idx < 10) lines.push(`${idx + 1}. <@${id}> **+${fmt(coins)}** ${COIN_EMOJI} • rương: ${chest.rarity.emoji}${chest.emoji}`);
        });
        saveEcon();
    }
    if (b.msg) {
        b.msg.edit(bossPayload(b, won ? 'win' : 'lose')).catch(() => {});
        if (won) {
            b.msg.channel.send({
                embeds: [new EmbedBuilder().setColor(0x3BA55D).setTitle(`🏆 Đã hạ ${b.name}!`).setDescription(`Phần thưởng chia theo sát thương:\n${lines.join('\n')}`)],
                allowedMentions: { parse: [] }
            }).catch(() => {});
        }
    }
}

// Tin tức thị trường: thỉnh thoảng bot tự đăng và ép giá mã đó biến động mạnh 1–2 phút
const NEWS_GOOD = [
    (n, c) => `🚀 ${n} (${c}) công bố lợi nhuận kỷ lục, giá tăng vọt!`,
    (n, c) => `📈 ${n} (${c}) ký hợp đồng khổng lồ, nhà đầu tư đổ xô mua!`,
    (n, c) => `🏆 ${n} (${c}) được vinh danh doanh nghiệp của năm, cổ phiếu bay cao!`
];
const NEWS_BAD = [
    (n, c) => `🚨 ${n} (${c}) bị thanh tra, cổ phiếu lao dốc!`,
    (n, c) => `📉 ${n} (${c}) báo lỗ nặng, nhà đầu tư hoảng loạn bán tháo!`,
    (n, c) => `💥 Sự cố tại ${n} (${c}), giá cổ phiếu rơi tự do!`
];
const NEWS_SPECIAL = {
    BANK: { bad: '🚨 1701 Bank bị rò rỉ dữ liệu, cổ phiếu BANK lao dốc!', good: '🏦 1701 Bank công bố lãi kỷ lục quý này, cổ phiếu BANK tăng mạnh!' },
    AI: { good: '🚀 Trí Tuệ Nhân Tạo VN (AI) ra mắt chip mới, giá tăng vọt!', bad: '⚠️ Trí Tuệ Nhân Tạo VN (AI) bị tố vi phạm dữ liệu, giá lao dốc!' },
    GOLD: { good: '🥇 Giá vàng thế giới phá đỉnh, cổ phiếu GOLD tăng vọt!', bad: '📉 Vàng bị bán tháo mạnh, cổ phiếu GOLD lao dốc!' },
    OIL: { good: '🛢️ OPEC cắt giảm sản lượng, cổ phiếu OIL tăng mạnh!', bad: '📉 Giá dầu sụp đổ, cổ phiếu OIL lao dốc!' }
};
let nextNewsAt = Date.now() + 15 * 60_000;
function marketNews() {
    if (Date.now() < nextNewsAt || !Object.keys(eventDB).length) return;
    nextNewsAt = Date.now() + randInt(20, 40) * 60_000;
    const st = pickOne([...stockMarket.values()]);
    const dir = Math.random() < 0.5 ? -1 : 1;
    const special = NEWS_SPECIAL[st.code] && NEWS_SPECIAL[st.code][dir > 0 ? 'good' : 'bad'];
    const text = special || pickOne(dir > 0 ? NEWS_GOOD : NEWS_BAD)(st.name, st.code);
    st.news = { dir, until: Date.now() + randInt(60, 120) * 1000 };
    const payload = {
        embeds: [new EmbedBuilder()
            .setColor(dir > 0 ? 0x3BA55D : 0xED4245)
            .setTitle('📰 TIN NÓNG THỊ TRƯỜNG')
            .setDescription(`${text}\n\nMã **${st.code}** sẽ biến động mạnh trong 1–2 phút tới. Xem biểu đồ: \`*chungkhoan ${st.code}\``)]
    };
    for (const [gid, cfg] of Object.entries(eventDB)) client.channels.fetch(notiChannelId(gid, cfg.channelId)).then(ch => ch.send(payload)).catch(() => {});
}
setInterval(() => {
    if (!client.user || maint.on) return; // đang bảo trì thì tạm dừng boss và tin tức
    marketNews();
    for (const [gid, cfg] of Object.entries(eventDB)) {
        if (!bosses.has(gid) && cfg.bossAt <= Date.now()) spawnBoss(gid).catch(() => {});
    }
}, 30_000);

// Bầu cua nhiều người: bấm nút con vật để đặt cược trong 30 giây
const BAUCUA = [['🦀', 'Cua'], ['🦐', 'Tôm'], ['🐟', 'Cá'], ['🐓', 'Gà'], ['🦌', 'Nai'], ['🎃', 'Bầu']];
const BC_MS = 30_000;
const baucuaGames = new Map(); // channelId -> ván

function bcPayload(g, dice = null, results = []) {
    const lines = [...g.bets.entries()].map(([id, b]) => `<@${id}>: ` + Object.entries(b).map(([i, a]) => `${BAUCUA[i][0]} ${fmt(a)}`).join(' • '));
    const embed = new EmbedBuilder().setColor(dice ? 0x3BA55D : 0xE67E22).setTitle('🎲 Bầu Cua');
    if (dice) {
        embed.setDescription(`Kết quả: **${dice.map(d => BAUCUA[d][0]).join(' ')}**\n\n` + (results.join('\n') || 'Không ai đặt cược.'));
    } else {
        embed.setDescription(
            `Bấm con vật để đặt cược (nhiều người cùng chơi, có thể đặt nhiều con). Trúng 1 con trả x2, 2 con x3, 3 con x4.\n⏳ Mở bàn đến <t:${Math.floor(g.endAt / 1000)}:R>\n\n` +
            (lines.join('\n') || '_Chưa ai đặt cược_')
        );
    }
    const rows = [0, 1].map(r => new ActionRowBuilder().addComponents([0, 1, 2].map(k => {
        const i = r * 3 + k;
        return new ButtonBuilder().setCustomId(`bc:${i}:${g.channelId}`).setLabel(BAUCUA[i][1]).setEmoji(BAUCUA[i][0]).setStyle(ButtonStyle.Secondary);
    })));
    return { embeds: [embed], components: dice ? [] : rows, allowedMentions: { parse: [] } };
}
function finishBaucua(g) {
    if (baucuaGames.get(g.channelId) !== g) return;
    baucuaGames.delete(g.channelId);
    clearTimeout(g.timer);
    const dice = [randInt(0, 5), randInt(0, 5), randInt(0, 5)];
    const results = [];
    for (const [id, bets] of g.bets) {
        const me = eco(id);
        let stake = 0, payout = 0;
        for (const [i, a] of Object.entries(bets)) {
            stake += a;
            const hits = dice.filter(d => d === Number(i)).length;
            if (hits) payout += a * (1 + hits);
        }
        creditHold(me, stake, payout, 'bet');
        if (payout > stake) questHit(me, id, 'win', 1, { gid: g.channel.guildId, channel: g.channel });
        results.push(`<@${id}> ${payout >= stake ? '🟢 +' : '🔴 -'}${fmt(Math.abs(payout - stake))} ${COIN_EMOJI}`);
        afterGamble(g.channel, id, me);
    }
    saveEcon();
    if (g.msg) g.msg.edit(bcPayload(g, dice, results)).catch(() => {});
}

// Blackjack nhiều người: mở bàn 25 giây, rồi mỗi người bấm Bốc bài / Dừng
const BJ_JOIN_MS = 25_000, BJ_PLAY_MS = 40_000, BJ_MAX_PLAYERS = 6;
const bjGames = new Map(); // channelId -> bàn
function bjDeck() {
    const d = [];
    for (const s of ['♠', '♥', '♦', '♣']) for (const r of ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K']) d.push({ r, s });
    for (let i = d.length - 1; i > 0; i--) { const j = randInt(0, i); [d[i], d[j]] = [d[j], d[i]]; }
    return d;
}
const cardPoints = r => r === 'A' ? 11 : ['J', 'Q', 'K'].includes(r) ? 10 : Number(r);
function handValue(h) {
    let v = h.reduce((s, c) => s + cardPoints(c.r), 0), aces = h.filter(c => c.r === 'A').length;
    while (v > 21 && aces > 0) { v -= 10; aces--; }
    return v;
}
const showHand = h => h.map(c => `\`${c.r}${c.s}\``).join(' ');
const BJ_STATE = { play: '🤔', stand: '✋', bust: '💥 quắc', bj: '🃏 Blackjack!' };

function bjPayload(g, results = null) {
    const embed = new EmbedBuilder().setColor(g.phase === 'done' ? 0x3BA55D : 0x1ABC9C).setTitle('🃏 Blackjack');
    let components = [];
    if (g.phase === 'join') {
        embed.setDescription(
            `Bấm **Tham gia** để vào bàn (tối đa ${BJ_MAX_PLAYERS} người). Bàn chia bài <t:${Math.floor(g.endAt / 1000)}:R>.\n\n` +
            ([...g.players.entries()].map(([id, p]) => `<@${id}> — cược ${fmt(p.bet)}`).join('\n') || '_Chưa ai tham gia_')
        );
        components = [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`bj:join:${g.channelId}`).setLabel('Tham gia').setStyle(ButtonStyle.Success).setEmoji('🃏'))];
    } else {
        const dealer = g.phase === 'done' ? `${showHand(g.dealer)} (${handValue(g.dealer)})` : `${showHand([g.dealer[0]])} \`??\``;
        embed.setDescription(
            `**Nhà cái:** ${dealer}\n\n` +
            [...g.players.entries()].map(([id, p]) => `<@${id}> (cược ${fmt(p.bet)}): ${showHand(p.hand)} = **${handValue(p.hand)}** ${BJ_STATE[p.state] || ''}`).join('\n') +
            (results ? '\n\n' + results.join('\n') : `\n\n⏳ Hết giờ <t:${Math.floor(g.endAt / 1000)}:R>`)
        );
        if (g.phase === 'play') {
            components = [new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`bj:hit:${g.channelId}`).setLabel('Bốc bài').setStyle(ButtonStyle.Primary).setEmoji('🃏'),
                new ButtonBuilder().setCustomId(`bj:stand:${g.channelId}`).setLabel('Dừng').setStyle(ButtonStyle.Secondary).setEmoji('✋')
            )];
        }
    }
    return { embeds: [embed], components, allowedMentions: { parse: [] } };
}
function startBj(g) {
    if (bjGames.get(g.channelId) !== g || g.phase !== 'join') return;
    clearTimeout(g.timer);
    if (!g.players.size) {
        bjGames.delete(g.channelId);
        if (g.msg) g.msg.edit({ embeds: [new EmbedBuilder().setColor(0x99AAB5).setTitle('🃏 Blackjack').setDescription('Không ai tham gia, bàn đã đóng.')], components: [] }).catch(() => {});
        return;
    }
    g.phase = 'play';
    g.deck = bjDeck();
    g.dealer = [g.deck.pop(), g.deck.pop()];
    for (const p of g.players.values()) {
        p.hand = [g.deck.pop(), g.deck.pop()];
        p.state = handValue(p.hand) === 21 ? 'bj' : 'play';
    }
    g.endAt = Date.now() + BJ_PLAY_MS;
    g.timer = setTimeout(() => {
        for (const p of g.players.values()) if (p.state === 'play') p.state = 'stand';
        finishBj(g);
    }, BJ_PLAY_MS);
    if ([...g.players.values()].every(p => p.state !== 'play')) return finishBj(g);
    if (g.msg) g.msg.edit(bjPayload(g)).catch(() => {});
}
function finishBj(g) {
    if (bjGames.get(g.channelId) !== g || g.phase === 'done') return;
    g.phase = 'done';
    bjGames.delete(g.channelId);
    clearTimeout(g.timer);
    while (handValue(g.dealer) < 17) g.dealer.push(g.deck.pop());
    const dv = handValue(g.dealer), dealerBJ = g.dealer.length === 2 && dv === 21;
    const results = [];
    for (const [id, p] of g.players) {
        const v = handValue(p.hand);
        let payout = 0;
        if (p.state === 'bust') payout = 0;
        else if (p.state === 'bj') payout = dealerBJ ? p.bet : Math.floor(p.bet * 2.5);
        else if (dealerBJ) payout = 0;
        else if (dv > 21 || v > dv) payout = p.bet * 2;
        else if (v === dv) payout = p.bet;
        const me = eco(id);
        creditHold(me, p.bet, payout, 'bet');
        if (payout > p.bet) questHit(me, id, 'win', 1, { gid: g.channel.guildId, channel: g.channel });
        results.push(`<@${id}> ${payout > p.bet ? '🟢 thắng +' + fmt(payout - p.bet) : payout === p.bet ? '⚪ hòa' : '🔴 thua -' + fmt(p.bet)}`);
        afterGamble(g.channel, id, me);
    }
    saveEcon();
    if (g.msg) g.msg.edit(bjPayload(g, results)).catch(() => {});
}

// Nút / form của boss, bầu cua, blackjack, cầu hôn
client.on(Events.InteractionCreate, async i => {
    try {
        const id = i.customId || '';
        if (!/^(boss|bc|bcm|bj|bjm|wed):/.test(id)) return;
        const ephemeral = content => i.reply({ content, flags: MessageFlags.Ephemeral });
        const [kind, a, b] = id.split(':');

        // --- Boss ---
        if (kind === 'boss' && i.isButton()) {
            const boss = bosses.get(i.guildId);
            if (!boss) return ephemeral('⚠️ Boss đã biến mất hoặc bị hạ rồi!');
            const me = eco(i.user.id);
            const jail = jailLeft(me);
            if (jail) return ephemeral(`⛓️ Bạn đang ở tù, còn **${jail}s**!`);
            const team = teamOf(me);
            if (!team.length) return ephemeral('❌ Bạn chưa có thú nào! Dùng `*hunt` trước.');
            const wait = onCooldown(i.user.id, 'boss', BOSS_HIT_COOLDOWN);
            if (wait) return ephemeral(`⏳ Chờ **${wait}s** nữa để đánh tiếp!`);
            const power = team.reduce((s, t) => s + t.power, 0) + (me.powerBonus || 0);
            const crit = Math.random() < 0.1;
            const dmg = Math.min(boss.hp, Math.floor((power * 10 + 20) * (0.8 + Math.random() * 0.4)) * (crit ? 2 : 1));
            if (!boss.damage.has(i.user.id)) questHit(me, i.user.id, 'boss', 1, { gid: i.guildId, channel: i.channel });
            boss.hp -= dmg;
            boss.damage.set(i.user.id, (boss.damage.get(i.user.id) || 0) + dmg);
            const mine = boss.damage.get(i.user.id);
            if (boss.hp <= 0) endBoss(boss, true);
            else if (!boss.edit && boss.msg) {
                boss.edit = setTimeout(() => { boss.edit = null; boss.msg.edit(bossPayload(boss)).catch(() => {}); }, 3000);
            }
            return ephemeral(`💥 Bạn gây **${fmt(dmg)}** sát thương${crit ? ' (CHÍ MẠNG!)' : ''}! Tổng của bạn: **${fmt(mine)}**`);
        }

        // --- Bầu cua ---
        if (kind === 'bc' && i.isButton()) {
            const g = baucuaGames.get(b);
            if (!g) return ephemeral('⚠️ Ván này đã kết thúc.');
            const jail = jailLeft(eco(i.user.id));
            if (jail) return ephemeral(`⛓️ Bạn đang ở tù, còn **${jail}s**!`);
            return i.showModal(amountModal(`bcm:${a}:${b}`, `Cược ${BAUCUA[a][0]} ${BAUCUA[a][1]}`));
        }
        if (kind === 'bcm' && i.isModalSubmit()) {
            const g = baucuaGames.get(b);
            if (!g) return ephemeral('⚠️ Ván này đã kết thúc.');
            const me = eco(i.user.id);
            const bet = parseBet(i.fields.getTextInputValue('amount').trim(), me);
            if (bet.error) return ephemeral(bet.error);
            holdBet(me, bet.amount);
            const mine = g.bets.get(i.user.id) || {};
            mine[a] = (mine[a] || 0) + bet.amount;
            g.bets.set(i.user.id, mine);
            saveEcon();
            if (g.msg) g.msg.edit(bcPayload(g)).catch(() => {});
            return ephemeral(`✅ Đã cược **${fmt(bet.amount)}** ${COIN_EMOJI} vào ${BAUCUA[a][0]} **${BAUCUA[a][1]}**!`);
        }

        // --- Blackjack ---
        if (kind === 'bj' && i.isButton()) {
            const g = bjGames.get(b);
            if (!g) return ephemeral('⚠️ Bàn này đã kết thúc.');
            if (a === 'join') {
                if (g.phase !== 'join') return ephemeral('⚠️ Bàn đã chia bài rồi!');
                if (g.players.has(i.user.id)) return ephemeral('⚠️ Bạn đã ở trong bàn!');
                if (g.players.size >= BJ_MAX_PLAYERS) return ephemeral('⚠️ Bàn đã đủ người!');
                const jail = jailLeft(eco(i.user.id));
                if (jail) return ephemeral(`⛓️ Bạn đang ở tù, còn **${jail}s**!`);
                return i.showModal(amountModal(`bjm:join:${b}`, 'Tham gia Blackjack'));
            }
            const p = g.players.get(i.user.id);
            if (g.phase !== 'play') return ephemeral('⚠️ Bàn chưa chia bài hoặc đã kết thúc.');
            if (!p) return ephemeral('⚠️ Bạn không ở trong bàn này!');
            if (p.state !== 'play') return ephemeral('⚠️ Bạn đã dừng rồi!');
            if (a === 'hit') {
                p.hand.push(g.deck.pop());
                const v = handValue(p.hand);
                if (v > 21) p.state = 'bust';
                else if (v === 21) p.state = 'stand';
            } else {
                p.state = 'stand';
            }
            if ([...g.players.values()].every(x => x.state !== 'play')) {
                await i.deferUpdate();
                return finishBj(g);
            }
            return i.update(bjPayload(g));
        }
        if (kind === 'bjm' && i.isModalSubmit()) {
            const g = bjGames.get(b);
            if (!g || g.phase !== 'join') return ephemeral('⚠️ Bàn đã chia bài hoặc kết thúc rồi!');
            if (g.players.has(i.user.id) || g.players.size >= BJ_MAX_PLAYERS) return ephemeral('⚠️ Không vào được bàn!');
            const me = eco(i.user.id);
            const bet = parseBet(i.fields.getTextInputValue('amount').trim(), me);
            if (bet.error) return ephemeral(bet.error);
            holdBet(me, bet.amount);
            g.players.set(i.user.id, { bet: bet.amount, hand: [], state: 'play' });
            saveEcon();
            if (g.players.size >= BJ_MAX_PLAYERS) startBj(g);
            else if (g.msg) g.msg.edit(bjPayload(g)).catch(() => {});
            return ephemeral(`✅ Đã vào bàn với **${fmt(bet.amount)}** ${COIN_EMOJI}!`);
        }

        // --- Cầu hôn ---
        if (kind === 'wed' && i.isButton()) {
            const [proposerId, targetId] = [b, id.split(':')[3]];
            if (i.user.id !== targetId) return ephemeral('⛔ Chỉ người được cầu hôn mới bấm được!');
            const key = `${proposerId}:${targetId}`;
            if (!wedPending.has(key)) return ephemeral('⚠️ Lời cầu hôn này đã hết hạn.');
            wedPending.delete(key);
            if (a === 'no') {
                return i.update({ content: `💔 <@${targetId}> đã từ chối lời cầu hôn của <@${proposerId}>.`, components: [], allowedMentions: { parse: [] } });
            }
            const p1 = eco(proposerId), p2 = eco(targetId);
            if (p1.spouse || p2.spouse) return i.update({ content: '⚠️ Một trong hai người đã kết hôn rồi.', components: [], allowedMentions: { parse: [] } });
            if (p1.coins < RING_PRICE) return i.update({ content: `💸 <@${proposerId}> không đủ tiền mua nhẫn (**${fmt(RING_PRICE)}** ${COIN_EMOJI}).`, components: [], allowedMentions: { parse: [] } });
            econCat = 'ring';
            p1.coins -= RING_PRICE;
            const now = Date.now();
            p1.spouse = targetId; p1.marriedAt = now;
            p2.spouse = proposerId; p2.marriedAt = now;
            saveEcon();
            return i.update({
                content: `💒 Chúc mừng <@${proposerId}> và <@${targetId}> đã kết hôn! Ngày cưới: <t:${Math.floor(now / 1000)}:D>. Cả hai được cộng thêm **${Math.round(weddingBonus(p1) * 100)}%** thưởng khi làm \`*daily\`.`,
                components: [], allowedMentions: { parse: [] }
            });
        }
    } catch (e) {
        console.error('[trò chơi lỗi]', e);
    }
});

// ---------- Ngày/tuần theo giờ Việt Nam ----------
const vnDay = () => Math.floor((Date.now() + 7 * 3600_000) / 86_400_000);
const vnWeek = () => Math.floor((vnDay() + 3) / 7); // tuần bắt đầu từ thứ Hai
const broadcastAll = payload => {
    for (const [gid, cfg] of Object.entries(eventDB)) client.channels.fetch(notiChannelId(gid, cfg.channelId)).then(ch => ch.send(payload)).catch(() => {});
};
function notifyGuild(gid, payload, fallback) {
    const id = notiDB[gid] || (eventDB[gid] && eventDB[gid].channelId);
    return (id ? client.channels.fetch(id).catch(() => fallback) : Promise.resolve(fallback)).then(ch => ch && ch.send(payload)).catch(() => {});
}

// ---------- Level: cộng XP trực tiếp (có thưởng lên cấp) ----------
function grantXp(gid, uid, amount, fallbackChannel) {
    const g = levelDB[gid] || (levelDB[gid] = {});
    const u = g[uid] || (g[uid] = { xp: 0, level: 0 });
    u.xp += amount;
    let reward = 0;
    while (u.xp >= xpFor(u.level)) { u.xp -= xpFor(u.level); u.level++; reward += 200 + u.level * 50; }
    saveLevels();
    if (reward) {
        const me = eco(uid);
        econCat = 'level';
        me.coins += reward;
        saveEcon();
        notifyGuild(gid, { content: `🎉 <@${uid}> đã lên **cấp ${u.level}**! Thưởng **${fmt(reward)}** ${COIN_EMOJI}`, allowedMentions: { users: [uid] } }, fallbackChannel);
    }
}

// ---------- Tiết kiệm & lãi ngân hàng ----------
const BANK_INTEREST_RATE = 0.005; // gửi thường: 0.5%/ngày trên tối đa 500k trong bank
const BANK_INTEREST_CAP = 500_000;
const TERMS = {
    '6h': { ms: 6 * 3600_000, rate: 0.008, name: '6 giờ' },
    '24h': { ms: 24 * 3600_000, rate: 0.025, name: '24 giờ' },
    '3d': { ms: 3 * 86_400_000, rate: 0.09, name: '3 ngày' },
    '7d': { ms: 7 * 86_400_000, rate: 0.22, name: '7 ngày' }
};
const TERM_MAX = 1_000_000, TERM_SLOTS = 5, TERM_EARLY_FEE = 0.03;
// Tính lãi gửi thường + đáo hạn sổ tiết kiệm + nhắc nợ. Trả về các dòng thông báo.
function bankTick(me) {
    const notes = [], now = Date.now();
    const hours = (now - (me.bankAt || now)) / 3600_000;
    if (hours >= 1) {
        const gain = Math.floor(Math.min(me.bank, BANK_INTEREST_CAP) * BANK_INTEREST_RATE * (hours / 24));
        me.bankAt = now;
        if (gain > 0) { me.bank += gain; me.earned.interest = (me.earned.interest || 0) + gain; notes.push(`nhận lãi gửi thường **+${fmt(gain)}**`); }
    }
    for (const d of [...me.deposits]) {
        if (d.endAt > now) continue;
        const interest = Math.floor(d.amount * d.rate);
        me.bank += d.amount + interest;
        me.earned.interest = (me.earned.interest || 0) + interest;
        me.deposits.splice(me.deposits.indexOf(d), 1);
        notes.push(`sổ tiết kiệm **${fmt(d.amount)}** đáo hạn, lãi **+${fmt(interest)}** (đã vào ngân hàng)`);
    }
    if (me.loan && now > me.loan.dueAt) notes.push(`⚠️ đang **nợ quá hạn** ${fmt(loanTotal(me.loan))}, hãy \`*tra\` ngay kẻo bị thu hồi tài sản`);
    return notes;
}

// ---------- Vay tiền ----------
const LOAN_INTEREST = 0.10, LOAN_TERM_MS = 24 * 3600_000, LOAN_PENALTY_PER_DAY = 0.05, LOAN_GRACE_MS = 3600_000, LOAN_MAX = 1_000_000;
function bestLevel(id) { let m = 0; for (const g of Object.values(levelDB)) if (g[id] && g[id].level > m) m = g[id].level; return m; }
function portfolioValue(me) {
    let v = 0;
    for (const [code, p] of Object.entries(me.portfolio)) { const st = stockMarket.get(code); if (st && p.shares > 0) v += Math.floor(p.shares * st.price); }
    return v;
}
const loanLimit = (me, id) => Math.min(LOAN_MAX, 5000 + 1000 * bestLevel(id) + Math.floor(0.5 * (me.bank + portfolioValue(me))));
function loanTotal(l) {
    const over = Date.now() > l.dueAt ? Math.ceil((Date.now() - l.dueAt) / 86_400_000) : 0;
    return Math.ceil(l.owed * (1 + LOAN_PENALTY_PER_DAY * over));
}
// Quá hạn quá thời gian ân hạn: tự trừ thẳng vào ví, rồi ngân hàng, rồi bán cổ phiếu trong danh mục
function enforceLoans() {
    for (const id of Object.keys(econDB)) {
        const u = econDB[id];
        if (!u.loan || Date.now() < u.loan.dueAt + LOAN_GRACE_MS) continue;
        const me = eco(id);
        let owe = loanTotal(me.loan), taken = 0;
        const take = n => { const t = Math.min(n, owe); owe -= t; taken += t; return t; };
        econCat = 'loanseize';
        me.coins -= take(me.coins);
        me.bank -= take(me.bank);
        for (const [code, p] of Object.entries(me.portfolio)) {
            if (owe <= 0) break;
            const st = stockMarket.get(code);
            const value = st ? Math.floor(p.shares * st.price) : 0;
            if (value < 1) continue;
            const t = take(value), frac = t / value;
            p.shares -= p.shares * frac; p.cost -= p.cost * frac;
            if (p.shares < 1e-6) delete me.portfolio[code];
        }
        if (owe <= 0) me.loan = null; else { me.loan.owed = owe; me.loan.dueAt = Date.now() + 6 * 3600_000; }
        saveEcon();
        client.users.fetch(id).then(user => user.send(`🏚️ **1701 Bank** đã thu hồi **${fmt(taken)}** ${COIN} từ ví, ngân hàng và danh mục của bạn vì nợ quá hạn.${me.loan ? ` Còn nợ ${fmt(owe)}.` : ' Khoản vay đã được xóa.'}`)).catch(() => {});
    }
}

// ---------- Cổ tức định kỳ ----------
const DIV_EVERY = 6 * 3600_000, DIV_YIELD = { BANK: 0.012 }, DIV_DEFAULT = 0.004;
function payDividends() {
    let total = 0, holders = 0;
    for (const id of Object.keys(econDB)) {
        const u = econDB[id];
        if (!u.portfolio) continue;
        let sum = 0;
        for (const [code, p] of Object.entries(u.portfolio)) {
            const st = stockMarket.get(code);
            if (st && p.shares > 0) sum += Math.floor(p.shares * st.price * (DIV_YIELD[code] || DIV_DEFAULT));
        }
        if (sum > 0) { const me = eco(id); econCat = 'dividend'; me.coins += sum; total += sum; holders++; }
    }
    saveEcon();
    if (holders) {
        broadcastAll({ embeds: [new EmbedBuilder().setColor(0xF1C40F).setTitle('💰 CHI TRẢ CỔ TỨC')
            .setDescription(`**${holders}** nhà đầu tư nhận tổng **${fmt(total)}** ${COIN_EMOJI}.\nCổ tức: **BANK ${DIV_YIELD.BANK * 100}%**, các mã khác **${DIV_DEFAULT * 100}%** giá trị cổ phiếu trong \`*danhmuc\`. Chu kỳ ${DIV_EVERY / 3600_000} giờ.`)] });
    }
}

// ---------- Nhiệm vụ ngày / tuần ----------
const QUESTS_DAILY = [
    { id: 'hunt', text: 'Săn thú 5 lần', target: 5, coins: 800, xp: 60, chest: 0 },
    { id: 'fishrare', text: 'Câu được cá Hiếm trở lên', target: 1, coins: 1500, xp: 100, chest: 1 },
    { id: 'work', text: 'Đi làm 1 lần (`*lamviec`)', target: 1, coins: 1000, xp: 60, chest: 0 },
    { id: 'win', text: 'Thắng 3 ván cờ bạc', target: 3, coins: 1500, xp: 100, chest: 0 },
    { id: 'tax', text: 'Đóng thuế (`*thue`)', target: 1, coins: 1200, xp: 80, chest: 0 },
    { id: 'boss', text: 'Tham gia đánh boss', target: 1, coins: 2000, xp: 120, chest: 1 },
    { id: 'stock', text: 'Chơi 1 phiên chứng khoán', target: 1, coins: 1000, xp: 80, chest: 0 }
];
const QUESTS_WEEKLY = [
    { id: 'hunt', text: 'Săn thú 40 lần', target: 40, coins: 6000, xp: 400, chest: 2 },
    { id: 'fishrare', text: 'Câu được 5 cá Hiếm trở lên', target: 5, coins: 8000, xp: 500, chest: 2 },
    { id: 'win', text: 'Thắng 20 ván cờ bạc', target: 20, coins: 9000, xp: 500, chest: 2 },
    { id: 'boss', text: 'Đánh boss 5 lần', target: 5, coins: 10000, xp: 600, chest: 3 },
    { id: 'work', text: 'Đi làm 6 lần', target: 6, coins: 7000, xp: 400, chest: 2 },
    { id: 'tax', text: 'Đóng thuế 3 lần', target: 3, coins: 8000, xp: 400, chest: 2 }
];
function seededPick(list, n, seedStr) {
    let h = 2166136261;
    for (const c of seedStr) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
    const rnd = () => { h = Math.imul(h ^ (h >>> 15), 2246822519); h = Math.imul(h ^ (h >>> 13), 3266489917); h ^= h >>> 16; return (h >>> 0) / 4294967296; };
    const pool = [...list], out = [];
    while (out.length < n && pool.length) out.push(pool.splice(Math.floor(rnd() * pool.length), 1)[0]);
    return out;
}
function ensureQuests(me, uid) {
    const q = me.quests;
    if (q.day !== vnDay()) { q.day = vnDay(); q.daily = seededPick(QUESTS_DAILY, 3, `${uid}:d:${q.day}`).map(x => ({ id: x.id, progress: 0, done: false })); }
    if (q.week !== vnWeek()) { q.week = vnWeek(); q.weekly = seededPick(QUESTS_WEEKLY, 2, `${uid}:w:${q.week}`).map(x => ({ id: x.id, progress: 0, done: false })); }
}
// Ghi nhận tiến độ nhiệm vụ; hoàn thành thì thưởng ngay và thông báo
function questHit(me, uid, key, n, ctx) {
    ensureQuests(me, uid);
    for (const [list, defs, label] of [[me.quests.daily, QUESTS_DAILY, 'ngày'], [me.quests.weekly, QUESTS_WEEKLY, 'tuần']]) {
        for (const q of list) {
            if (q.id !== key || q.done) continue;
            const def = defs.find(d => d.id === q.id);
            q.progress += n;
            if (q.progress < def.target) continue;
            q.done = true;
            econCat = 'quest';
            me.coins += def.coins;
            let chestText = '';
            if (def.chest) { const c = chestAnimal(def.chest); me.zoo[c.emoji] = (me.zoo[c.emoji] || 0) + 1; chestText = ` • rương: ${c.rarity.emoji}${c.emoji}`; }
            saveEcon();
            if (ctx) {
                if (def.xp) grantXp(ctx.gid, uid, def.xp, ctx.channel);
                if (ctx.channel) ctx.channel.send({ content: `📜 <@${uid}> hoàn thành nhiệm vụ ${label}: **${def.text}**! **+${fmt(def.coins)}** ${COIN_EMOJI} • **+${def.xp}** XP${chestText}`, allowedMentions: { users: [uid] } }).catch(() => {});
            }
        }
    }
}

// ---------- Bang hội (lưu vào clans.json) ----------
const CLAN_FILE = path.join(__dirname, 'clans.json');
const clanDB = loadJson(CLAN_FILE, {}); // clanId -> { name, ownerId, members[], treasury, points{}, level }
const saveClans = debouncedSaver(CLAN_FILE, () => clanDB);
const clanOf = {}; // userId -> clanId
for (const [cid, c] of Object.entries(clanDB)) for (const m of c.members) clanOf[m] = cid;
const CLAN_CREATE_COST = 50_000, CLAN_MAX_LEVEL = 10;
const clanUpgradeCost = lvl => 30_000 * (lvl + 1) ** 2;
const clanMax = c => 10 + 2 * c.level;
const clanSlug = name => norm(name).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
// Buff chung theo cấp bang: +5% XP chat, +5% thưởng boss, +2% daily cho mỗi cấp
function clanBonus(uid) {
    const c = clanDB[clanOf[uid]];
    return c ? { xp: 0.05 * c.level, boss: 0.05 * c.level, daily: 0.02 * c.level } : { xp: 0, boss: 0, daily: 0 };
}
const clanInvites = new Map(); // `${clanId}:${target}` -> true

// ---------- Thách đấu ----------
const duelPending = new Map();
function duelFight(a, b) {
    const ta = teamOf(a), tb = teamOf(b);
    const pa = ta.reduce((s, t) => s + t.power, 0) + (a.powerBonus || 0), pb = tb.reduce((s, t) => s + t.power, 0) + (b.powerBonus || 0);
    return { ta, tb, pa, pb, aWins: pa * (0.7 + Math.random() * 0.6) >= pb * (0.7 + Math.random() * 0.6) };
}

// ---------- Lì xì ----------
const lixiGames = new Map();
let lixiSeq = 0;
function lixiPayload(g, done = false) {
    const left = g.amounts.length;
    const embed = new EmbedBuilder().setColor(0xE74C3C).setTitle('🧧 Lì xì')
        .setDescription(
            `<@${g.senderId}> gửi **${fmt(g.total)}** ${COIN_EMOJI} chia **${g.n}** phần (${g.mode === 'equal' ? 'chia đều' : 'ngẫu nhiên'}).\n` +
            (done ? `Đã kết thúc. ${left ? `Hoàn lại phần còn dư cho người gửi.` : 'Đã nhận hết!'}` : `Còn **${left}** phần • hết hạn <t:${Math.floor(g.endAt / 1000)}:R>`) +
            (g.claimed.size ? '\n\n' + [...g.claimed.entries()].map(([id, a]) => `<@${id}> +${fmt(a)}`).join('\n') : '')
        );
    return {
        embeds: [embed], allowedMentions: { parse: [] },
        components: done ? [] : [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`lixi:claim:${g.id}`).setLabel('Nhận lì xì').setStyle(ButtonStyle.Danger).setEmoji('🧧'))]
    };
}
function finishLixi(g) {
    if (lixiGames.get(g.id) !== g) return;
    lixiGames.delete(g.id);
    clearTimeout(g.timer);
    const rem = g.amounts.reduce((a, b) => a + b, 0);
    if (rem > 0) { const s = eco(g.senderId); econCat = 'stockhold'; s.coins += rem; s.stockHold = Math.max(0, (s.stockHold || 0) - rem); saveEcon(); }
    if (g.msg) g.msg.edit(lixiPayload(g, true)).catch(() => {});
}

// ---------- Sự kiện ngắn: Giờ vàng câu cá, Biến động sàn, Truy nã ----------
let miniActive = null, nextMiniAt = Date.now() + 20 * 60_000, wanted = null;
// Tạo link tham gia 1 lần, hết hạn sau 24 giờ, ở kênh chữ đầu tiên bot được phép tạo lời mời
async function createGuildInvite(guild, byTag) {
    const me = guild.members.me;
    const flags = PermissionsBitField.Flags;
    const channels = [guild.systemChannel, guild.rulesChannel, ...guild.channels.cache.filter(c => c.type === ChannelType.GuildText).values()];
    const ch = channels.find(c => {
        const p = c && c.permissionsFor(me);
        return p && p.has(flags.ViewChannel) && p.has(flags.CreateInstantInvite);
    });
    if (!ch) return { error: 'bot thiếu quyền Tạo lời mời' };
    try {
        const inv = await ch.createInvite({ maxAge: 86_400, maxUses: 1, unique: true, reason: `Owner bot yêu cầu (${byTag})` });
        return { url: inv.url };
    } catch (e) {
        return { error: e.message };
    }
}
function startMiniEvent(type) {
    if (miniActive) return false;
    const minutes = randInt(10, 15), until = Date.now() + minutes * 60_000;
    let embed;
    if (type === 'giovang') {
        marketFlags.fishUntil = until;
        embed = new EmbedBuilder().setColor(0xF1C40F).setTitle('🎣 GIỜ VÀNG CÂU CÁ').setDescription(`Trong **${minutes} phút**, mọi mẻ cá được **x2** tiền! Dùng \`*cau\` ngay!`);
    } else if (type === 'bien') {
        marketFlags.volUntil = until;
        embed = new EmbedBuilder().setColor(0x9B59B6).setTitle('📊 BIẾN ĐỘNG SÀN CHỨNG KHOÁN').setDescription(`Trong **${minutes} phút**, giá cổ phiếu biến động mạnh gấp **2,5 lần**. Cơ hội (và rủi ro) rất lớn! \`*chungkhoan\``);
    } else if (type === 'truyna') {
        const top = Object.entries(econDB).filter(([, u]) => u.stats && u.stats.robs > 0 && !(u.jailUntil > Date.now())).sort((a, b) => b[1].stats.robs - a[1].stats.robs)[0];
        if (!top) return false;
        wanted = { id: top[0], bounty: 15_000, until };
        embed = new EmbedBuilder().setColor(0xED4245).setTitle('🚨 LỆNH TRUY NÃ')
            .setDescription(`<@${top[0]}> (cướp thành công **${top[1].stats.robs}** vụ) đang bị truy nã! Treo thưởng **${fmt(wanted.bounty)}** ${COIN_EMOJI} cho ai dùng \`*bat\` bắt được trong **${minutes} phút** (tỉ lệ 40%).`);
    } else return false;
    miniActive = { type, until };
    broadcastAll({ embeds: [embed] });
    setTimeout(() => {
        if (!miniActive || miniActive.until !== until) return;
        miniActive = null; wanted = null;
        broadcastAll({ embeds: [new EmbedBuilder().setColor(0x99AAB5).setDescription('⏰ Sự kiện đã kết thúc.')] });
    }, minutes * 60_000);
    return true;
}

// Vòng lặp mỗi phút: thu hồi nợ, chia cổ tức, sự kiện ngắn
setInterval(() => {
    if (!client.user) return;
    try { enforceLoans(); } catch (e) { console.error('[thu hồi nợ lỗi]', e.message); }
    if (!marketMeta.nextDivAt) marketMeta.nextDivAt = Date.now() + DIV_EVERY;
    if (Date.now() >= marketMeta.nextDivAt) { marketMeta.nextDivAt = Date.now() + DIV_EVERY; try { payDividends(); } catch (e) { console.error('[cổ tức lỗi]', e.message); } }
    if (!maint.on && !miniActive && Object.keys(eventDB).length && Date.now() >= nextMiniAt) {
        nextMiniAt = Date.now() + randInt(40, 90) * 60_000;
        startMiniEvent(pickOne(['giovang', 'bien', 'truyna']));
    }
}, 60_000);

// Nút / form: thách đấu, bang hội, lì xì
client.on(Events.InteractionCreate, async i => {
    try {
        const id = i.customId || '';
        if (!/^(duel|clan|lixi):/.test(id) || !i.isButton()) return;
        const ephemeral = content => i.reply({ content, flags: MessageFlags.Ephemeral });
        const [kind, act, a, b, c] = id.split(':');

        if (kind === 'lixi') {
            // customId: lixi:claim:<id>
            const gg = lixiGames.get(Number(a));
            if (!gg) return ephemeral('⚠️ Lì xì này đã hết hạn hoặc đã được nhận hết.');
            if (i.user.id === gg.senderId) return ephemeral('🧧 Bạn không thể tự nhận lì xì của mình!');
            if (gg.claimed.has(i.user.id)) return ephemeral('⚠️ Bạn đã nhận lì xì này rồi!');
            const amt = gg.amounts.pop();
            gg.claimed.set(i.user.id, amt);
            const sender = eco(gg.senderId);
            sender.stockHold = Math.max(0, (sender.stockHold || 0) - amt);
            const me = eco(i.user.id);
            econCat = 'lixi';
            me.coins += amt;
            saveEcon();
            if (!gg.amounts.length) finishLixi(gg);
            else if (gg.msg && !gg.edit) gg.edit = setTimeout(() => { gg.edit = null; gg.msg.edit(lixiPayload(gg)).catch(() => {}); }, 1500);
            return ephemeral(`🧧 Bạn nhận được **${fmt(amt)}** ${COIN_EMOJI} từ <@${gg.senderId}>!`);
        }

        if (kind === 'duel') { // duel:yes|no:<người thách>:<người nhận>:<cược>
            if (i.user.id !== b) return ephemeral('⛔ Chỉ người được thách đấu mới bấm được!');
            const key = `${a}:${b}`;
            if (!duelPending.has(key)) return ephemeral('⚠️ Lời thách đấu này đã hết hạn.');
            duelPending.delete(key);
            if (act === 'no') return i.update({ content: `🏳️ <@${b}> đã từ chối lời thách đấu của <@${a}>.`, embeds: [], components: [], allowedMentions: { parse: [] } });
            const bet = Number(c) || 0;
            const A = eco(a), B = eco(b);
            const bad = jailLeft(A) || jailLeft(B) ? 'Một trong hai người đang ở tù!' : !teamOf(A).length || !teamOf(B).length ? 'Một trong hai người chưa có thú!' : (A.coins < bet || B.coins < bet) ? `Một trong hai người không đủ ${fmt(bet)} ${COIN_EMOJI} để cược!` : '';
            if (bad) return i.update({ content: `⚠️ Hủy kèo: ${bad}`, embeds: [], components: [], allowedMentions: { parse: [] } });
            if (bet > 0) { holdBet(A, bet); holdBet(B, bet); }
            const r = duelFight(A, B);
            const [winner, loser, wId, lId] = r.aWins ? [A, B, a, b] : [B, A, b, a];
            const payout = Math.floor(bet * 2 * 0.95);
            if (bet > 0) { creditHold(winner, bet, payout, 'bet'); creditHold(loser, bet, 0, 'bet'); }
            saveEcon();
            const embed = new EmbedBuilder().setColor(0xE67E22).setTitle('⚔️ Kết quả thách đấu')
                .setDescription(
                    `<@${a}> ${r.ta.map(t => t.emoji).join(' ')} (⚡${r.pa})\n**vs**\n<@${b}> ${r.tb.map(t => t.emoji).join(' ')} (⚡${r.pb})\n\n` +
                    `🏆 <@${wId}> thắng!` + (bet > 0 ? ` Nhận **${fmt(payout)}** ${COIN_EMOJI} (phí 5%).` : ' (kèo giao hữu)')
                );
            return i.update({ content: '', embeds: [embed], components: [], allowedMentions: { parse: [] } });
        }

        if (kind === 'clan') { // clan:yes|no:<clanId>:<người được mời>
            if (i.user.id !== b) return ephemeral('⛔ Lời mời này không dành cho bạn!');
            const key = `${a}:${b}`;
            if (!clanInvites.has(key)) return ephemeral('⚠️ Lời mời đã hết hạn.');
            clanInvites.delete(key);
            const cl = clanDB[a];
            if (act === 'no' || !cl) return i.update({ content: `🏳️ <@${b}> đã từ chối lời mời vào bang.`, components: [], allowedMentions: { parse: [] } });
            if (clanOf[b]) return i.update({ content: '⚠️ Bạn đã ở trong một bang rồi!', components: [], allowedMentions: { parse: [] } });
            if (cl.members.length >= clanMax(cl)) return i.update({ content: '⚠️ Bang đã đủ thành viên!', components: [], allowedMentions: { parse: [] } });
            cl.members.push(b); clanOf[b] = a; saveClans();
            return i.update({ content: `🏰 Chào mừng <@${b}> gia nhập bang **${cl.name}**!`, components: [], allowedMentions: { parse: [] } });
        }
    } catch (e) {
        console.error('[thách đấu/bang/lì xì lỗi]', e);
    }
});

// ---------- Thẻ sinh viên cho *profile (vẽ ảnh bằng @napi-rs/canvas; thiếu thư viện thì dùng embed) ----------
let cardLib;
function loadCardLib() {
    if (cardLib !== undefined) return cardLib;
    try {
        const lib = require('@napi-rs/canvas');
        lib.GlobalFonts.register(Buffer.from(CARD_FONT_REGULAR, 'base64'), 'CardFont');
        lib.GlobalFonts.register(Buffer.from(CARD_FONT_BOLD, 'base64'), 'CardFont');
        cardLib = lib;
    } catch (e) {
        console.error('[thẻ sinh viên] không dùng được @napi-rs/canvas, sẽ dùng embed thay thế:', e.message);
        cardLib = null;
    }
    return cardLib;
}

// Vẽ thẻ lên ctx (chỉ dùng API canvas 2D chuẩn). d: dữ liệu đã định dạng sẵn
function drawStudentCard(ctx, W, H, d, avatar, logo) {
    const rr = (x, y, w, h, r) => {
        ctx.beginPath(); ctx.moveTo(x + r, y);
        ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
        ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
    };
    const font = (w, s) => `${w} ${s}px CardFont, sans-serif`;
    const fit = (text, maxW, size, weight) => {
        let s = size; ctx.font = font(weight, s);
        while (ctx.measureText(text).width > maxW && s > 13) { s -= 1; ctx.font = font(weight, s); }
    };
    const label = (text, x, y) => { ctx.fillStyle = '#7a82b4'; ctx.font = font(700, 17); ctx.fillText(text, x, y); };
    const NAVY = '#16225e';
    ctx.clearRect(0, 0, W, H);
    ctx.save();
    rr(0, 0, W, H, 36); ctx.clip();

    // nền + hoa văn
    let g = ctx.createLinearGradient(0, 0, W, H); g.addColorStop(0, '#fbfcff'); g.addColorStop(1, '#e4eaff');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = 'rgba(80,90,200,0.06)'; ctx.lineWidth = 2;
    for (let x = -H; x < W; x += 34) { ctx.beginPath(); ctx.moveTo(x, H); ctx.lineTo(x + H, 0); ctx.stroke(); }
    if (logo) { ctx.globalAlpha = 0.08; ctx.drawImage(logo, W - 480, 150, 420, 420); ctx.globalAlpha = 1; }

    // phần đầu thẻ
    g = ctx.createLinearGradient(0, 0, W, 0); g.addColorStop(0, '#16225e'); g.addColorStop(0.55, '#4b35c9'); g.addColorStop(1, '#c2368c');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, 150);
    ctx.fillStyle = '#ffc857'; ctx.fillRect(0, 150, W, 6);
    ctx.fillStyle = '#ffffff'; ctx.beginPath(); ctx.arc(98, 75, 56, 0, Math.PI * 2); ctx.fill();
    if (logo) ctx.drawImage(logo, 56, 33, 84, 84);
    ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'left';
    ctx.fillStyle = '#ffffff'; ctx.font = font(700, 42); ctx.fillText('ĐẠI HỌC 1701WINZRX', 178, 74);
    ctx.fillStyle = 'rgba(255,255,255,0.85)'; ctx.font = font(400, 21); ctx.fillText('1701WINZRX UNIVERSITY  •  N0V4SP4C3 SYSTEM', 178, 108);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#ffffff'; ctx.font = font(700, 30); ctx.fillText('THẺ SINH VIÊN', W - 46, 70);
    ctx.fillStyle = 'rgba(255,255,255,0.85)'; ctx.font = font(400, 19); ctx.fillText('STUDENT ID CARD', W - 46, 100);
    ctx.textAlign = 'left';

    // ảnh thẻ
    const px = 48, py = 190, pw = 250, ph = 320;
    ctx.save();
    ctx.shadowColor = 'rgba(20,30,90,0.35)'; ctx.shadowBlur = 24; ctx.shadowOffsetY = 8;
    ctx.fillStyle = '#ffffff'; rr(px, py, pw, ph, 18); ctx.fill();
    ctx.restore();
    ctx.save();
    rr(px + 8, py + 8, pw - 16, ph - 16, 12); ctx.clip();
    const dx = px + 8, dy = py + 8, dw = pw - 16, dh = ph - 16;
    if (avatar) {
        const want = dw / dh; let sw = avatar.width, sh = avatar.height;
        let sx = 0, sy = 0;
        if (sw / sh > want) { const nw = sh * want; sx = (sw - nw) / 2; sw = nw; } else { const nh = sw / want; sy = (sh - nh) / 2; sh = nh; }
        ctx.drawImage(avatar, sx, sy, sw, sh, dx, dy, dw, dh);
    } else {
        g = ctx.createLinearGradient(dx, dy, dx, dy + dh); g.addColorStop(0, '#c9d2ff'); g.addColorStop(1, '#8e9bf0');
        ctx.fillStyle = g; ctx.fillRect(dx, dy, dw, dh);
        ctx.fillStyle = 'rgba(255,255,255,0.85)';
        ctx.beginPath(); ctx.arc(dx + dw / 2, dy + 120, 52, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.ellipse(dx + dw / 2, dy + dh + 10, 100, 120, 0, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
    // nhãn xếp loại dưới ảnh
    ctx.fillStyle = d.rankColor; rr(px, 526, pw, 46, 23); ctx.fill();
    ctx.fillStyle = '#ffffff'; ctx.textAlign = 'center'; fit(`XẾP LOẠI: ${d.rank.toUpperCase()}`, pw - 20, 22, 700);
    ctx.fillText(`XẾP LOẠI: ${d.rank.toUpperCase()}`, px + pw / 2, 557); ctx.textAlign = 'left';

    // thông tin
    const x0 = 335, x1 = 700;
    label('HỌ VÀ TÊN', x0, 208);
    ctx.fillStyle = NAVY; fit(d.name.toUpperCase(), 628, 44, 700); ctx.fillText(d.name.toUpperCase(), x0, 254);
    label('MSSV', x0, 296); ctx.fillStyle = '#c2368c'; ctx.font = font(700, 33); ctx.fillText(d.mssv, x0, 332);
    label('NĂM HỌC', x1, 296); ctx.fillStyle = NAVY; ctx.font = font(700, 33); ctx.fillText(`Cấp ${d.level}`, x1, 332);
    label('NGÀNH', x0, 372); ctx.fillStyle = NAVY; fit(d.major, 500, 31, 700); ctx.fillText(d.major, x0, 408);
    label('LỚP / BANG HỘI', x0, 448); ctx.fillStyle = NAVY; fit(d.clan, 330, 31, 700); ctx.fillText(d.clan, x0, 484);
    label('GPA', x1, 448); ctx.fillStyle = NAVY; ctx.font = font(700, 31); ctx.fillText(`${d.gpa} / 4.0`, x1, 484);

    // tem hologram
    const hx = 912, hy = 352;
    g = ctx.createRadialGradient(hx - 12, hy - 14, 4, hx, hy, 50); g.addColorStop(0, '#ffffff'); g.addColorStop(0.35, '#bfe9ff'); g.addColorStop(0.7, '#e6c7ff'); g.addColorStop(1, '#ffd9a8');
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(hx, hy, 48, 0, Math.PI * 2); ctx.fill();
    const rainbow = ['#ff6b81', '#ffb86b', '#7cf5a0', '#59b9ff', '#b388ff'];
    rainbow.forEach((c, i) => { ctx.strokeStyle = c; ctx.globalAlpha = 0.55; ctx.lineWidth = 5; ctx.beginPath(); ctx.arc(hx, hy, 40 - i * 7, Math.PI * 0.15 + i * 0.18, Math.PI * 1.15 + i * 0.18); ctx.stroke(); });
    ctx.globalAlpha = 1; ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(hx, hy, 48, 0, Math.PI * 2); ctx.stroke();
    if (logo) { ctx.globalAlpha = 0.9; ctx.drawImage(logo, hx - 20, hy - 20, 40, 40); ctx.globalAlpha = 1; }

    // mã vạch trang trí theo MSSV
    let seed = 7; for (const ch of d.mssv) seed = (seed * 31 + ch.charCodeAt(0)) % 2147483647;
    const rnd = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
    ctx.fillStyle = NAVY;
    let bx = x0; const bw = 628;
    while (bx < x0 + bw) {
        const w = 2 + Math.floor(rnd() * 4), gap = 2 + Math.floor(rnd() * 3);
        if (bx + w > x0 + bw) break;
        ctx.fillRect(bx, 508, w, 52); bx += w + gap;
    }
    ctx.fillStyle = '#4a5190'; ctx.font = font(400, 16); ctx.textAlign = 'center'; ctx.fillText(d.mssv.split('').join(' '), x0 + bw / 2, 580); ctx.textAlign = 'left';

    // chân thẻ
    g = ctx.createLinearGradient(0, 0, W, 0); g.addColorStop(0, '#16225e'); g.addColorStop(0.55, '#4b35c9'); g.addColorStop(1, '#c2368c');
    ctx.fillStyle = g; ctx.fillRect(0, 598, W, 40);
    ctx.fillStyle = '#ffffff'; const foot = `Ngày cấp ${d.issue}  •  Hạn thẻ ${d.expiry}  •  Hạnh kiểm: ${d.conduct}  •  ${d.married}  •  Tài sản ${d.wealth}`;
    fit(foot, W - 60, 18, 400); ctx.fillText(foot, 30, 624);
    ctx.restore();
}

async function renderStudentCard(d, avatarBuf) {
    const lib = loadCardLib();
    if (!lib) return null;
    const W = 1011, H = 638;
    const canvas = lib.createCanvas(W, H), ctx = canvas.getContext('2d');
    let avatar = null;
    if (avatarBuf) { try { avatar = await lib.loadImage(avatarBuf); } catch (e) { avatar = null; } }
    let logo = null;
    try { logo = await lib.loadImage(COIN_PNG); } catch (e) { logo = null; }
    drawStudentCard(ctx, W, H, d, avatar, logo);
    return canvas.toBuffer('image/png');
}
async function fetchAvatar(user) {
    try {
        if (!user || !user.displayAvatarURL) return null;
        const r = await fetch(user.displayAvatarURL({ extension: 'png', size: 256 }), { signal: AbortSignal.timeout(5000) });
        return r.ok ? Buffer.from(await r.arrayBuffer()) : null;
    } catch (e) { return null; }
}
// Dữ liệu hiển thị trên thẻ từ hồ sơ người chơi
const MAJORS = { stock: 'Đầu tư chứng khoán', work: 'Quản trị nhân lực', bet: 'Xác suất & Thống kê (cờ bạc)', rob: 'Tội phạm học ứng dụng', fish: 'Thủy sản học', boss: 'Săn quái vật học', sell: 'Thương mại thú cưng', daily: 'Chuyên cần học', dividend: 'Tài chính ngân hàng', interest: 'Tài chính ngân hàng', quest: 'Nhiệm vụ học', battle: 'Võ thuật thú cưng' };
function studentCardData(t, d, lv, cl, net) {
    const st = d.stats || {};
    const gpaNum = Math.max(0, Math.min(4, 2 + lv.level * 0.06 + (st.tax || 0) * 0.03 - (st.arrests || 0) * 0.1 - (st.jails || 0) * 0.05));
    const rank = gpaNum >= 3.6 ? ['Xuất sắc', '#d99a00'] : gpaNum >= 3.2 ? ['Giỏi', '#1f9d63'] : gpaNum >= 2.5 ? ['Khá', '#2f80ed'] : gpaNum >= 2.0 ? ['Trung bình', '#7a82b4'] : ['Yếu', '#d64545'];
    const bad = (st.arrests || 0) + (st.jails || 0);
    const conduct = bad === 0 ? 'Xuất sắc' : bad <= 2 ? 'Tốt' : bad <= 5 ? 'Khá' : bad <= 9 ? 'Trung bình' : 'Yếu';
    let major = 'Đại cương', best = 0;
    for (const [k, v] of Object.entries(d.earned || {})) if (MAJORS[k] && v > best) { best = v; major = MAJORS[k]; }
    const issued = new Date((d.log && d.log[0] && d.log[0][0]) || Date.now());
    const vn = date => new Date(date.getTime() + 7 * 3600_000);
    const iv = vn(issued), pad = n => String(n).padStart(2, '0');
    return {
        name: t.displayName || t.username, mssv: `SV${String(t.id).replace(/\D/g, '').slice(-8).padStart(8, '0')}`,
        level: lv.level, major, clan: cl ? cl.name : 'Tự do (chưa vào bang)', gpa: gpaNum.toFixed(2),
        rank: rank[0], rankColor: rank[1], conduct,
        issue: `${pad(iv.getUTCDate())}/${pad(iv.getUTCMonth() + 1)}/${iv.getUTCFullYear()}`, expiry: `${pad(iv.getUTCMonth() + 1)}/${iv.getUTCFullYear() + 4}`,
        married: d.spouse ? 'Đã kết hôn' : 'Độc thân', wealth: `${shortNum(net)} 1701Coin`
    };
}

client.once(Events.ClientReady, () => {
    console.log(rainbowText('=================================================='));
    console.log(rainbowText(`[1701winzrx]> Ket noi thanh cong: ${client.user.tag}`));
    console.log(rainbowText(`[1701winzrx]> Prefix hoat dong: [ * ]`));
    console.log(rainbowText('=================================================='));

    client.user.setPresence(maint.on ? MAINT_PRESENCE : PRESENCE);
    setupCoinEmoji(); // emoji ảnh đồng 1701Coin

    // Phiên chứng khoán đang chạy dở khi bot tắt: hoàn lại vốn
    for (const id of Object.keys(econDB)) {
        if (econDB[id].stockHold > 0) {
            const u = eco(id);
            econCat = 'stockhold';
            u.coins += u.stockHold;
            u.stockHold = 0;
            saveEcon();
        }
    }

    // Vào lại các kênh đã treo
    for (const [guildId, channelId] of Object.entries(stayDB)) {
        joinStay(guildId, channelId).then(c => {
            if (c) console.log(rainbowText(`[1701winzrx]> Treo room: ${guildId}`));
        });
    }
});

client.on(Events.MessageCreate, async message => {
    try {
        if (message.author.bot || !message.guild || !message.member) return;
        wrapReply(message);
        addXp(message);

        if (
            message.mentions.has(client.user, { ignoreEveryone: true, ignoreRoles: true }) &&
            !PREFIXES.some(p => message.content.startsWith(p))
        ) {
            return message.reply('1701OnTopBr,want to dm admin?please *info br');
        }

        // Kiểm tra prefix *
        const usedPrefix = PREFIXES.find(p => message.content.startsWith(p));
        if (!usedPrefix) return;

        const args = message.content.slice(usedPrefix.length).trim().split(/ +/);
        const command = (args.shift() || '').toLowerCase();
        if (!command) return;

        // Lấy danh sách owner từ biến môi trường
        const ownersRaw = process.env.OWNERS_ID || '';
        const ownersList = ownersRaw.split(';').map(id => id.trim()).filter(id => id.length > 0);
        const primaryOwner = ownersList[0] || '';

        // *baotri on <lý do> | off  (Owner): bật/tắt chế độ bảo trì
        if (command === 'baotri') {
            if (!ownersList.includes(message.author.id)) return message.reply('⛔ Chỉ **Owner** mới được dùng lệnh này!');
            const sub = (args[0] || '').toLowerCase();
            const reply = content => message.reply({ content, allowedMentions: { parse: [] } });
            if (sub === 'on') {
                maint.on = true;
                maint.message = args.slice(1).join(' ').trim().slice(0, 200) || 'Bot đang được bảo trì, vui lòng quay lại sau.';
                maint.since = Date.now();
                saveMaint();
                client.user.setPresence(MAINT_PRESENCE);
                return reply(`🛠️ Đã bật **chế độ bảo trì**: chỉ Owner dùng được lệnh. Lý do: ${maint.message}`);
            }
            if (sub === 'off') {
                if (!maint.on) return reply('⚠️ Bot không ở chế độ bảo trì!');
                maint.on = false;
                saveMaint();
                client.user.setPresence(PRESENCE);
                return reply('✅ Đã tắt chế độ bảo trì, bot hoạt động bình thường.');
            }
            return reply(maint.on
                ? `🛠️ Đang bảo trì từ <t:${Math.floor(maint.since / 1000)}:R>: ${maint.message}\nTắt: \`*baotri off\``
                : '✅ Bot đang hoạt động bình thường. Bật bảo trì: `*baotri on <lý do>`');
        }
        // *servers [list]  (Owner): quét các server bot đang ở, tạo link tham gia dùng 1 lần (24 giờ) và gửi riêng qua DM
        if (command === 'servers' || command === 'quetsv') {
            if (!ownersList.includes(message.author.id)) return message.reply('⛔ Chỉ **Owner** mới được dùng lệnh này!');
            const listOnly = ['list', 'ds'].includes((args[0] || '').toLowerCase());
            const guilds = [...client.guilds.cache.values()].sort((a, b) => (b.memberCount || 0) - (a.memberCount || 0));
            const progress = await message.reply({ content: `⏳ Đang quét **${guilds.length}** server${listOnly ? '' : ' và tạo link tham gia'}...`, allowedMentions: { parse: [] } });
            const rows = [];
            for (const g of guilds) {
                let line = `**${g.name}** (\`${g.id}\`)\n👥 ${fmt(g.memberCount || 0)} thành viên • 👑 <@${g.ownerId}> • tạo <t:${Math.floor((g.createdTimestamp || Date.now()) / 1000)}:D>`;
                if (!listOnly) {
                    const inv = await createGuildInvite(g, message.author.tag || message.author.username);
                    line += inv.url ? `\n🔗 ${inv.url}` : `\n⚠️ Không tạo được link: ${inv.error}`;
                    await sleep(300);
                }
                rows.push(line);
            }
            const pages = [];
            for (let i = 0; i < rows.length; i += 8) pages.push(rows.slice(i, i + 8).map((r, k) => `${i + k + 1}. ${r}`).join('\n\n'));
            try {
                for (let i = 0; i < pages.length; i++) {
                    await message.author.send({
                        embeds: [new EmbedBuilder().setColor(0x5865F2).setTitle(`📬 Danh sách server (${i + 1}/${pages.length})`).setDescription(pages[i])
                            .setFooter({ text: listOnly ? 'Chỉ liệt kê' : 'Link dùng 1 lần, hết hạn sau 24 giờ' })],
                        allowedMentions: { parse: [] }
                    });
                }
                if (!pages.length) await message.author.send('Bot chưa ở server nào.');
                return progress.edit({ content: `✅ Đã gửi danh sách **${guilds.length}** server vào tin nhắn riêng của bạn.`, allowedMentions: { parse: [] } });
            } catch (e) {
                return progress.edit({ content: '❌ Không gửi được tin nhắn riêng. Hãy bật nhận tin nhắn từ thành viên server rồi thử lại.', allowedMentions: { parse: [] } });
            }
        }
        if (maint.on && !ownersList.includes(message.author.id)) {
            return message.reply({ content: `🛠️ Bot đang **bảo trì**: ${maint.message}`, allowedMentions: { parse: [] } });
        }

        if (command === 'help' || command === 'lenh') {
            return message.reply(helpPayload(usedPrefix, message.author.id));
        }

        if (command === 'info') {
            const admin1 = ownersList[0] ? `<@${ownersList[0]}>` : 'Chưa cập nhật';
            const admin2 = ownersList[1] ? `<@${ownersList[1]}>` : 'Trống';

            const restOwners = ownersList.slice(2);
            const adminRestFormatted = restOwners.length > 0
                ? restOwners.map(id => `<@${id}>`).join(', ')
                : 'Trống';

            const embed = new EmbedBuilder()
                .setColor(0x57F287)
                .setTitle('🤖 1701WINZRX - SYSTEM INFO')
                .addFields(
                    { name: '🌐 Website', value: '[17016789.oneapp.dev](https://17016789.oneapp.dev)', inline: false },
                    { name: '👑 Admin 1', value: admin1, inline: true },
                    { name: '🛡️ Admin 2', value: admin2, inline: true },
                    { name: '👥 Admin 3; 4; 5; 6...', value: adminRestFormatted, inline: false },
                    { name: '📘 Facebook', value: '[facebook.com/botenlaZRX](https://www.facebook.com/botenlaZRX)', inline: false },
                    { name: '💬 LIÊN HỆ DEV Ở ĐÓ NHÉ!!!', value: '✨ Hỗ trợ cấu hình, sửa lỗi và custom bot theo yêu cầu.', inline: false }
                )
                .setFooter({ text: '[1701winzrx]> Powered by ZRX' })
                .setTimestamp();

            return message.reply({ embeds: [embed], allowedMentions: { parse: [] } });
        }

        if (command === 'phatnhac' || command === 'play') {
            const query = args.join(' ');
            if (!query) {
                return message.reply('❌ Nhập tên bài hát hoặc link YouTube! Ví dụ: `*phatnhac Son Tung MTP`');
            }

            const voiceChannel = message.member.voice.channel;
            if (!voiceChannel) {
                return message.reply('⚠️ Bạn cần vào một kênh thoại (Voice Channel) trước!');
            }

            const perms = voiceChannel.permissionsFor(message.guild.members.me);
            if (!perms || !perms.has([PermissionsBitField.Flags.Connect, PermissionsBitField.Flags.Speak])) {
                return message.reply('⛔ Bot không có quyền **Connect/Speak** trong kênh thoại này!');
            }

            if (stayDB[message.guild.id] && stayDB[message.guild.id] !== voiceChannel.id) {
                return message.reply(`⚠️ Bot đang treo ở <#${stayDB[message.guild.id]}>. Vào kênh đó để phát nhạc, hoặc dùng \`*untreo\` trước!`);
            }

            const loadingMsg = await message.reply(`🔍 Đang tìm kiếm: **${query}**...`);

            try {
                const { meta, stream } = await resolveTrack(query);

                // Dừng bài đang phát (nếu có) trước khi phát bài mới
                const old = musicState.get(message.guild.id);
                if (old) {
                    clearTimeout(old.timer);
                    old.player.removeAllListeners();
                    old.player.stop(true);
                    musicState.delete(message.guild.id);
                }

                const connection = joinVoiceChannel({
                    channelId: voiceChannel.id,
                    guildId: message.guild.id,
                    adapterCreator: message.guild.voiceAdapterCreator,
                    selfDeaf: true
                });

                try {
                    await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
                } catch {
                    if (!stayDB[message.guild.id]) connection.destroy();
                    return loadingMsg.edit('❌ Không thể kết nối vào kênh thoại (quá thời gian).');
                }

                // Tự dọn khi bị kick/ngắt kết nối khỏi voice (treo room thì tự vào lại)
                watchConnection(connection, message.guild.id);

                const resource = createAudioResource(stream.stream, { inputType: stream.type });
                const player = createAudioPlayer();
                const state = { player, timer: null };
                musicState.set(message.guild.id, state);

                player.on('error', err => {
                    console.error('[player error]', err.message);
                    message.channel.send(`❌ Lỗi khi phát: \`${err.message}\``).catch(() => {});
                    stopMusic(message.guild.id);
                });

                // Hết bài thì rời kênh sau 15s (bị hủy nếu có bài mới; đang treo thì ở lại)
                player.on(AudioPlayerStatus.Idle, () => {
                    state.timer = setTimeout(() => stopMusic(message.guild.id), 15_000);
                });

                connection.subscribe(player);
                player.play(resource);

                const musicEmbed = new EmbedBuilder()
                    .setTitle('🎶 Đang Phát Nhạc')
                    .setDescription(`**[${meta.title}](${meta.url})**\n*Nguồn: ${meta.source}*`)
                    .setThumbnail(meta.thumbnail)
                    .addFields(
                        { name: 'Thời lượng', value: meta.duration, inline: true },
                        { name: 'Yêu cầu bởi', value: `${message.author}`, inline: true }
                    )
                    .setColor(0xFF007F);

                return loadingMsg.edit({ content: '', embeds: [musicEmbed] });
            } catch (err) {
                console.error(err);
                return loadingMsg.edit(`❌ Lỗi khi phát nhạc: \`${err.message}\``);
            }
        }

        // Lệnh dừng nhạc (*stop)
        if (command === 'stop') {
            if (!getVoiceConnection(message.guild.id)) {
                return message.reply('⚠️ Bot đang không ở trong kênh thoại nào!');
            }
            if (message.member.voice.channelId !== message.guild.members.me.voice.channelId) {
                return message.reply('⚠️ Bạn phải ở cùng kênh thoại với bot!');
            }
            stopMusic(message.guild.id);
            return message.reply(
                stayDB[message.guild.id]
                    ? '⏹️ Đã dừng nhạc (bot vẫn đang treo room, dùng `*untreo` để rời).'
                    : '⏹️ Đã dừng nhạc và rời kênh thoại.'
            );
        }

        // Treo room: *treo (vào kênh thoại bạn đang ở và ở lì đó)
        if (command === 'treo' || command === 'join') {
            if (!message.member.permissions.has(PermissionsBitField.Flags.ManageChannels)) {
                return message.reply('⛔ Bạn không có quyền **Manage Channels** để dùng lệnh này!');
            }
            const voiceChannel = message.member.voice.channel;
            if (!voiceChannel) {
                return message.reply('⚠️ Bạn cần vào một kênh thoại trước rồi gõ `*treo`!');
            }
            const perms = voiceChannel.permissionsFor(message.guild.members.me);
            if (!perms || !perms.has([PermissionsBitField.Flags.Connect, PermissionsBitField.Flags.Speak])) {
                return message.reply('⛔ Bot không có quyền **Connect/Speak** trong kênh thoại này!');
            }

            stayDB[message.guild.id] = voiceChannel.id;
            saveStay();

            const msg = await message.reply('⏳ Đang vào kênh thoại...');
            const conn = await joinStay(message.guild.id, voiceChannel.id);
            return msg.edit(
                conn
                    ? `📌 Đã treo room tại **${voiceChannel.name}**. Bot sẽ ở đây 24/7 (dùng \`*untreo\` để rời).`
                    : '❌ Chưa vào được kênh thoại, bot sẽ tự thử lại mỗi 30 giây.'
            );
        }

        // Bỏ treo: *untreo
        if (command === 'untreo' || command === 'leave') {
            if (!message.member.permissions.has(PermissionsBitField.Flags.ManageChannels)) {
                return message.reply('⛔ Bạn không có quyền **Manage Channels** để dùng lệnh này!');
            }
            if (!stayDB[message.guild.id]) {
                return message.reply('⚠️ Bot đang không treo room nào ở server này!');
            }
            delete stayDB[message.guild.id];
            saveStay();
            clearTimeout(stayRetry.get(message.guild.id));
            stopMusic(message.guild.id, true);
            return message.reply('👋 Đã bỏ treo room và rời kênh thoại.');
        }

        const ECON_CMDS = [
            'cash', 'coin', 'bal', 'balance', 'money', 'daily', 'give', 'pay', 'top', 'lb',
            'hunt', 'h', 'zoo', 'z', 'sell', 'battle', 'b',
            'coinflip', 'cf', 'slots', 'slot', 'taixiu', 'tx', 'tieusai', 'chungkhoan', 'ck', 'stock', 'addcoin',
            'thue', 'tax', 'cau', 'cauca', 'fish', 'trucoin',
            'cuop', 'rob', 'gui', 'deposit', 'rut', 'withdraw', 'bank', 'lamviec', 'work', 'nangcap', 'evolve',
            'boss', 'sukien', 'shop', 'buy', 'danhmuc', 'portfolio', 'kethon', 'lyhon', 'baucua', 'blackjack', 'bj', 'rank', 'level', 'noti',
            'tietkiem', 'vay', 'loan', 'tra', 'repay', 'dung', 'use', 'nhiemvu', 'quest', 'thachdau', 'bat', 'clan', 'profile', 'hoso', 'lixi'
        ];
        if (ECON_CMDS.includes(command)) {
            const say = content => message.reply({ content, allowedMentions: { parse: [] } });
            const me = eco(message.author.id);
            const uname = message.author.username;
            const plain = args.filter(a => !MENTION_RE.test(a));
            const target = message.mentions.users.first();
            econCat = CAT_OF[command] || 'other';
            // Owner: kết quả thắng/thua lấy từ túi 10 thắng / 7 thua (true/false). Người khác: null = ngẫu nhiên thật
            const luck = () => ownersList.includes(message.author.id) ? nextLuck(message.author.id) : null;
            if (JAIL_BLOCKED.has(command)) {
                const left = jailLeft(me);
                if (left) return say(`⛓️ Bạn đang ở tù! Còn **${left}s** mới được dùng lệnh kiếm tiền.`);
            }
            const quest = (key, n = 1) => questHit(me, message.author.id, key, n, { gid: message.guild.id, channel: message.channel });
            const bankNotes = bankTick(me);
            if (bankNotes.length) message.channel.send({ content: `🏦 <@${message.author.id}> ${bankNotes.join(' • ')}`, allowedMentions: { users: [message.author.id] } }).catch(() => {});

            let coinUsed = false;
            let gambled = false;
            try {
                switch (command) {
                    // *cash [@user]
                    case 'cash': case 'coin': case 'bal': case 'balance': case 'money': {
                        const t = target || message.author;
                        if (t.bot) return say('❌ Bot không có tài khoản!');
                        const td = eco(t.id);
                        const cashEmbed = coinEmbed()
                            .setTitle(`Ví của ${t.username}`)
                            .setDescription(`${COIN_EMOJI} **${fmt(td.coins)}** ${COIN}\n🏦 Ngân hàng: **${fmt(td.bank)}**` + (jailLeft(td) ? `\n⛓️ Đang ở tù: còn **${jailLeft(td)}s**` : ''));
                        return message.reply({ embeds: [cashEmbed], files: [coinFile()], allowedMentions: { parse: [] } });
                    }

                    // *daily
                    case 'daily': {
                        const DAY = 86_400_000;
                        const now = Date.now();
                        if (now - me.lastDaily < DAY) {
                            const next = Math.floor((me.lastDaily + DAY) / 1000);
                            return say(`⏳ Bạn đã nhận daily rồi! Nhận lại <t:${next}:R>.`);
                        }
                        me.streak = (now - me.lastDaily < 2 * DAY) ? me.streak + 1 : 1;
                        const wedBonus = weddingBonus(me);
                        const reward = Math.floor((500 + Math.min(me.streak - 1, 100) * 50) * (1 + wedBonus + clanBonus(message.author.id).daily));
                        me.lastDaily = now;
                        me.coins += reward;
                        saveEcon();
                        const dailyEmbed = coinEmbed()
                            .setTitle('🎁 Daily')
                            .setDescription(`**${uname}** nhận **${fmt(reward)}** ${COIN_EMOJI}\nChuỗi: **${me.streak}** ngày${wedBonus ? ` • 💍 +${Math.round(wedBonus * 100)}%` : ''} • Số dư: **${fmt(me.coins)}** ${COIN_EMOJI}`);
                        return message.reply({ embeds: [dailyEmbed], files: [coinFile()], allowedMentions: { parse: [] } });
                    }

                    // *give @user <số tiền>
                    case 'give': case 'pay': {
                        if (!target) return say('⚠️ Cú pháp: `*give @user <số tiền>`');
                        if (target.bot) return say('❌ Không thể chuyển tiền cho bot!');
                        if (target.id === message.author.id) return say('❌ Bạn không thể tự chuyển tiền cho mình!');
                        const amount = parseAmount(plain[0], me.coins);
                        if (!amount) return say('⚠️ Số tiền không hợp lệ! Ví dụ: `*give @user 1000`');
                        if (amount > me.coins) return say(`❌ Bạn không đủ ${COIN_EMOJI}! Bạn đang có **${fmt(me.coins)}**.`);
                        const to = eco(target.id);
                        me.coins -= amount;
                        to.coins += amount;
                        coinUsed = true;
                        saveEcon();
                        return say(`💸 **${uname}** đã gửi **${fmt(amount)}** ${COIN_EMOJI} cho **${target.username}**.`);
                    }

                    // *top
                    case 'top': case 'lb': {
                        const rows = Object.entries(econDB).sort((a, b) => (b[1].coins + (b[1].bank || 0)) - (a[1].coins + (a[1].bank || 0))).slice(0, 10);
                        const medals = ['🥇', '🥈', '🥉'];
                        const lines = rows.map(([id, d], i) => `${medals[i] || `**${i + 1}.**`} <@${id}> — ${fmt(d.coins + (d.bank || 0))} ${COIN_EMOJI}`);
                        const topEmbed = coinEmbed()
                            .setTitle(`🏆 Top giàu nhất ${COIN_EMOJI}`)
                            .setDescription(lines.join('\n') || 'Chưa có ai.');
                        return message.reply({ embeds: [topEmbed], files: [coinFile()], allowedMentions: { parse: [] } });
                    }

                    // *hunt
                    case 'hunt': case 'h': {
                        if (me.coins < HUNT_COST) return say(`❌ Cần ít nhất **${HUNT_COST}** ${COIN_EMOJI} để đi săn!`);
                        const wait = onCooldown(message.author.id, 'hunt', 15_000);
                        if (wait) return say(`⏳ Chờ **${wait}s** nữa để đi săn tiếp!`);
                        me.coins -= HUNT_COST;
                        coinUsed = true;
                        const r = Math.random();
                        const n = r < 0.7 ? 1 : r < 0.95 ? 2 : 3;
                        const caught = [];
                        for (let i = 0; i < n; i++) {
                            const a = rollAnimal(buffActive(me, 'sungsan'));
                            me.zoo[a.emoji] = (me.zoo[a.emoji] || 0) + 1;
                            caught.push(a);
                        }
                        saveEcon();
                        quest('hunt');
                    return say(`🌱 **${uname}** tốn **${HUNT_COST}** ${COIN_EMOJI} đi săn và bắt được: ${caught.map(a => `${a.rarity.emoji}${a.emoji}`).join(' ')}`);
                    }

                    // *zoo [@user]
                    case 'zoo': case 'z': {
                        const t = (target && !target.bot) ? target : message.author;
                        const d = eco(t.id);
                        const lines = RARITIES.map(r => {
                            const items = r.animals.filter(a => d.zoo[a] > 0).map(a => `${a}x${d.zoo[a]}`);
                            return items.length ? `${r.emoji} **${r.name}** (${fmt(r.price)}/con): ${items.join(' ')}` : null;
                        }).filter(Boolean);
                        const zooEmbed = new EmbedBuilder()
                            .setColor(0x2ECC71)
                            .setTitle(`🦁 Sở thú của ${t.username}`)
                            .setDescription(lines.join('\n') || 'Sở thú trống, hãy dùng `*hunt` để săn thú!');
                        return message.reply({ embeds: [zooEmbed], allowedMentions: { parse: [] } });
                    }

                    // *sell <all|rarity>
                    case 'sell': {
                        const key = (plain[0] || '').toLowerCase();
                        const list = key === 'all' ? RARITIES : RARITIES.filter(r => r.id === key);
                        if (!list.length) return say('⚠️ Cú pháp: `*sell all` hoặc `*sell <common|uncommon|rare|epic|mythical|legendary>`');
                        let total = 0, count = 0;
                        for (const r of list) {
                            for (const a of r.animals) {
                                const c = me.zoo[a] || 0;
                                if (c) { total += c * r.price; count += c; delete me.zoo[a]; }
                            }
                        }
                        if (!count) return say('⚠️ Bạn không có con thú nào để bán!');
                        me.coins += total;
                        saveEcon();
                        return say(`💰 **${uname}** đã bán **${count}** con thú và nhận **${fmt(total)}** ${COIN_EMOJI}.`);
                    }

                    // *battle [@user]
                    case 'battle': case 'b': {
                        const mine = teamOf(me);
                        if (!mine.length) return say('❌ Bạn chưa có thú nào! Dùng `*hunt` trước.');
                        if (target && (target.bot || target.id === message.author.id)) return say('❌ Không thể đấu với đối tượng này!');

                        let foeTeam = null, foeName = 'Quái vật hoang dã', foePower;
                        if (target) {
                            foeTeam = teamOf(eco(target.id));
                            if (!foeTeam.length) return say(`❌ **${target.username}** chưa có thú nào!`);
                            foeName = target.username;
                            foePower = foeTeam.reduce((s, a) => s + a.power, 0) + (eco(target.id).powerBonus || 0);
                        }
                        const wait = onCooldown(message.author.id, 'battle', 20_000);
                        if (wait) return say(`⏳ Chờ **${wait}s** nữa để đấu tiếp!`);

                        const myPower = mine.reduce((s, a) => s + a.power, 0) + (me.powerBonus || 0);
                        if (!target) foePower = Math.max(3, Math.round(myPower * (0.6 + Math.random() * 0.8)));

                        const L = luck();
                        const win = L !== null ? L : myPower * (0.7 + Math.random() * 0.6) >= foePower * (0.7 + Math.random() * 0.6);
                        let reward = 0;
                        if (win) {
                            reward = target ? 50 : 20 + Math.floor(Math.random() * 41);
                            me.coins += reward;
                            saveEcon();
                        }
                        const battleEmbed = new EmbedBuilder()
                            .setColor(win ? 0x57F287 : 0xED4245)
                            .setTitle(win ? '⚔️ Chiến thắng!' : '⚔️ Thất bại!')
                            .setDescription(
                                `**${uname}** ${mine.map(a => a.emoji).join(' ')} (⚡${myPower})\n**vs**\n` +
                                `**${foeName}** ${foeTeam ? foeTeam.map(a => a.emoji).join(' ') : '👹'} (⚡${foePower})\n\n` +
                                (win ? `🏆 Bạn nhận **${reward}** ${COIN_EMOJI}!` : '💀 Bạn đã thua, thử lại sau nhé!')
                            );
                        return message.reply({ embeds: [battleEmbed], allowedMentions: { parse: [] } });
                    }

                    // *coinflip <tiền> [h|t]
                    case 'coinflip': case 'cf': {
                        const bet = parseBet(plain[0], me);
                        if (bet.error) return say(bet.error);
                        const s = norm(plain[1] || 'h');
                        const side = ['h', 'head', 'heads', 'ngua'].includes(s) ? 'h' : ['t', 'tail', 'tails', 'sap'].includes(s) ? 't' : null;
                        if (!side) return say('⚠️ Chọn `h` (ngửa) hoặc `t` (sấp)! Ví dụ: `*cf 1000 t`');
                        const wait = onCooldown(message.author.id, 'bet', 4_000);
                        if (wait) return say(`⏳ Chờ **${wait}s** nữa!`);

                        const L = luck();
                        const result = L === null ? (Math.random() < 0.5 ? 'h' : 't') : (L ? side : (side === 'h' ? 't' : 'h'));
                        const win = result === side;
                        me.coins += win ? bet.amount : -bet.amount;
                        coinUsed = true;
                        gambled = true;
                        if (win) quest('win');
                        saveEcon();
                        return spin(message, ['🪙 Đang tung đồng xu...', '🪙 Đồng xu xoay trên không... 🌀'],
                            `🪙 Đồng xu ra **${result === 'h' ? 'ngửa' : 'sấp'}**! ` +
                            (win ? `Bạn thắng **+${fmt(bet.amount)}** ${COIN_EMOJI} 🎉` : `Bạn thua **-${fmt(bet.amount)}** ${COIN_EMOJI} 💸`) +
                            ` (còn **${fmt(me.coins)}**)`
                        );
                    }

                    // *slots <tiền>
                    case 'slots': case 'slot': {
                        const bet = parseBet(plain[0], me);
                        if (bet.error) return say(bet.error);
                        const wait = onCooldown(message.author.id, 'bet', 4_000);
                        if (wait) return say(`⏳ Chờ **${wait}s** nữa!`);

                        const { reels, multiplier } = rollSlots(luck());
                        const payout = bet.amount * multiplier;
                        me.coins += payout - bet.amount;
                        if (multiplier > 1) quest('win');
                        coinUsed = true;
                        gambled = true;
                        saveEcon();
                        const text = multiplier > 1
                            ? `🎉 Bạn thắng **+${fmt(payout - bet.amount)}** ${COIN_EMOJI} (x${multiplier})!`
                            : multiplier === 1 ? '😐 Được 2 ô giống nhau, hoàn lại tiền cược.'
                            : `💸 Bạn thua **-${fmt(bet.amount)}** ${COIN_EMOJI}.`;
                        return spin(message, slotFrames(reels), `🎰 | ${reels.join(' | ')} |\n${text} (còn **${fmt(me.coins)}**)`);
                    }

                    // *taixiu <tai|xiu> <tiền>
                    case 'taixiu': case 'tx': {
                        const choiceIdx = plain.findIndex(a => ['tai', 'xiu'].includes(norm(a)));
                        if (choiceIdx === -1) return say('⚠️ Cú pháp: `*taixiu <tai|xiu> <tiền>`. Ví dụ: `*tx tai 1000`');
                        const choice = norm(plain[choiceIdx]);
                        const bet = parseBet(plain.find((_, i) => i !== choiceIdx), me);
                        if (bet.error) return say(bet.error);
                        const wait = onCooldown(message.author.id, 'bet', 4_000);
                        if (wait) return say(`⏳ Chờ **${wait}s** nữa!`);

                        const L = luck();
                        let roll;
                        do { roll = rollTaiXiu(); } while (L !== null && (!roll.triple && roll.result === choice) !== L);
                        const { dice, total, triple, result } = roll;
                        const win = !triple && result === choice;
                        me.coins += win ? bet.amount : -bet.amount;
                        coinUsed = true;
                        gambled = true;
                        if (win) quest('win');
                        saveEcon();
                        const label = triple ? '🌪️ BÃO (nhà cái ăn hết)' : result === 'tai' ? '🔺 TÀI' : '🔻 XỈU';
                        const txEmbed = new EmbedBuilder()
                            .setColor(win ? 0x57F287 : 0xED4245)
                            .setTitle('🎲 Tài Xỉu')
                            .setDescription(
                                `🎲 **${dice.join(' + ')} = ${total}** → ${label}\n` +
                                `Bạn chọn **${choice === 'tai' ? 'TÀI' : 'XỈU'}**: ` +
                                (win ? `thắng **+${fmt(bet.amount)}** ${COIN_EMOJI} 🎉` : `thua **-${fmt(bet.amount)}** ${COIN_EMOJI} 💸`) +
                                `\nSố dư: **${fmt(me.coins)}** ${COIN_EMOJI}`
                            );
                        return spin(message, ['🎲 Đang lắc xúc xắc... 🥁', `🎲 ${rollDie()} ${rollDie()} ${rollDie()} ...`], { content: '', embeds: [txEmbed], allowedMentions: { parse: [] } });
                    }

                    // *tieusai [@user]  (biểu đồ nến kiểu chứng khoán về số dư / chi tiêu)
                    case 'tieusai': {
                        const t = (target && !target.bot) ? target : message.author;
                        const d = eco(t.id);
                        const built = buildCandles(d.log);
                        if (!built) return say('📉 Chưa đủ dữ liệu để vẽ biểu đồ! Hãy dùng `*daily`, `*hunt`, `*cf`... vài lần trước.');

                        const png = renderChart(built.candles);
                        const first = d.log[0][1], now = d.coins;
                        const pct = first > 0 ? ((now - first) / first) * 100 : 0;
                        const balances = d.log.map(x => x[1]);
                        const up = now >= first;
                        const SPENT = { hunt: '🌱 Săn thú', fish: '🎣 Câu cá (lỗ)', bet: '🎰 Cờ bạc (lỗ)', give: '💸 Chuyển đi', tax: '🏛️ Thuế', taxfine: '⚖️ Phạt trốn thuế', police: '🚔 Bị công an phạt', shop: '🛒 Mua đồ', ring: '💍 Nhẫn cưới', bankfee: '🏦 Phí ngân hàng', robfine: '⚖️ Phạt đi cướp', robbed: '🔫 Bị cướp', loanrepay: '📑 Trả nợ', loanseize: '🏚️ Bị thu hồi nợ', clan: '🏰 Góp bang hội', lixi: '🧧 Lì xì', stock: '📉 Chứng khoán (lỗ)', fine: '⚖️ Bị trừ (phạt)' };
                        const EARNED = { daily: '🎁 Daily', fish: '🎣 Câu cá (lãi)', sell: '💰 Bán thú', battle: '⚔️ Battle', bet: '🎰 Cờ bạc (lãi)', give: '🤝 Nhận chuyển', addcoin: '👑 Owner tặng', stock: '📈 Chứng khoán (lãi)', work: '💼 Làm việc', rob: '🔫 Cướp', boss: '🐲 Boss', level: '⭐ Lên cấp', interest: '🏦 Lãi ngân hàng', dividend: '💰 Cổ tức', quest: '📜 Nhiệm vụ', bounty: '🎯 Thưởng truy nã' };
                        const lines = (map, src) => Object.entries(map).filter(([k]) => src[k] > 0).map(([k, v]) => `${v} **${fmt(src[k])}**`).join('\n') || '—';
                        const sum = (map, src) => Object.keys(map).reduce((a, k) => a + (src[k] || 0), 0);

                        const chartEmbed = new EmbedBuilder()
                            .setColor(up ? 0x3BA55D : 0xED4245)
                            .setTitle(`📈 Tiêu xài ${COIN} — ${t.username}`)
                            .setDescription(
                                `${COIN_EMOJI} **${fmt(now)}** ${up ? '🟢' : '🔴'} **${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%** so với lúc đầu (${fmt(first)})\n` +
                                `Cao nhất **${fmt(Math.max(...balances))}** • Thấp nhất **${fmt(Math.min(...balances))}**`
                            )
                            .addFields(
                                { name: `💸 Đã tiêu (${fmt(sum(SPENT, d.spent))})`, value: lines(SPENT, d.spent), inline: true },
                                { name: `💰 Đã nhận (${fmt(sum(EARNED, d.earned))})`, value: lines(EARNED, d.earned), inline: true }
                            )
                            .setImage('attachment://tieusai.png')
                            .setFooter({ text: `Mỗi nến = ${built.perCandle} giao dịch • 🟩 tăng 🟥 giảm` });
                        return message.reply({
                            embeds: [chartEmbed],
                            files: [new AttachmentBuilder(png, { name: 'tieusai.png' })],
                            allowedMentions: { parse: [] }
                        });
                    }

                    // *thue [xem]  (thuế 20% thu nhập kể từ lần đóng trước)
                    case 'thue': case 'tax': {
                        const { income, due } = taxDue(me);
                        if (due < 1) {
                            me.taxUses = 0;
                            return say(`🏛️ **${uname}** chưa có thu nhập chịu thuế mới. Thuế là **${TAX_RATE * 100}%** thu nhập từ daily, bán thú, battle, cược, câu cá, làm việc, cổ tức, lãi và nhiệm vụ.`);
                        }
                        if ((args[0] || '').toLowerCase() === 'xem') {
                            return say(`🏛️ Thu nhập chịu thuế: **${fmt(income)}** ${COIN_EMOJI} → thuế ${TAX_RATE * 100}%: **${fmt(due)}** ${COIN_EMOJI}. Dùng \`*thue\` để đóng.`);
                        }
                        // Hóa đơn khống: khai thấp 50% thuế, nhưng 30% bị kiểm toán và phạt gấp 3 phần trốn
                        const useInvoice = (me.items.hoadon || 0) > 0;
                        const declared = Math.floor(due * 0.5), evaded = due - declared;
                        const audited = useInvoice && Math.random() < 0.3;
                        const pay = !useInvoice ? due : audited ? due + evaded * 3 : declared;
                        const needed = useInvoice ? due + evaded * 3 : due; // phải đủ tiền cho trường hợp xấu nhất
                        if (me.coins < needed) return say(`❌ Bạn không đủ ${COIN_EMOJI} để đóng thuế! Cần **${fmt(needed)}**${useInvoice ? ' (phòng bị kiểm toán vì dùng hóa đơn khống)' : ''}, đang có **${fmt(me.coins)}**.`);
                        if (useInvoice) me.items.hoadon -= 1;
                        me.coins -= pay;
                        me.taxBase = taxableIncome(me);
                        me.taxPaid = (me.taxPaid || 0) + pay;
                        me.taxUses = 0;
                        me.stats.tax = (me.stats.tax || 0) + 1;
                        saveEcon();
                        quest('tax');
                        return say(
                            `🏛️ **${uname}** đã đóng thuế **${fmt(pay)}** ${COIN_EMOJI} (${TAX_RATE * 100}% của thu nhập **${fmt(income)}**). Tổng đã đóng: **${fmt(me.taxPaid)}**. Còn **${fmt(me.coins)}** ${COIN_EMOJI}.` +
                            (audited ? `\n🔎 **Bị kiểm toán!** Hóa đơn khống bị phát hiện, nộp đủ thuế và phạt thêm **${fmt(evaded * 3)}**.` : useInvoice ? `\n🧾 Hóa đơn khống giúp bạn khai thấp, tiết kiệm **${fmt(evaded)}**.` : '')
                        );
                    }

                    // *cau (câu cá kiếm tiền)
                    case 'cau': case 'fish': case 'cauca': {
                        if (me.coins < FISH_COST) return say(`❌ Cần ít nhất **${FISH_COST}** ${COIN_EMOJI} để mua mồi câu!`);
                        const wait = onCooldown(message.author.id, 'fish', 30_000);
                        if (wait) return say(`⏳ Chờ **${wait}s** nữa để câu tiếp!`);
                        const f = rollFish(buffActive(me, 'moicau'));
                        if (marketFlags.fishUntil > Date.now()) f.reward *= 2; // sự kiện Giờ vàng câu cá
                        const net = f.reward - FISH_COST;
                        me.coins += net;
                        coinUsed = true;
                        if (f.max >= 300) quest('fishrare');
                        saveEcon();
                        return say(
                            `🎣 **${uname}** tốn **${FISH_COST}** ${COIN_EMOJI} mồi và kéo được ${f.e} **${f.name}**` +
                            (f.reward ? `, bán được **${fmt(f.reward)}** ${COIN_EMOJI}` : ' (không bán được gì)') +
                            (f.reward >= 750 ? ' 🎉' : '') +
                            `. ${net >= 0 ? 'Lãi' : 'Lỗ'} **${net >= 0 ? '+' : ''}${fmt(net)}** (còn **${fmt(me.coins)}**)`
                        );
                    }

                    // *trucoin @user <lý do> <số tiền>  (chỉ Admin trong OWNERS_ID)
                    case 'trucoin': {
                        if (!ownersList.includes(message.author.id)) return say('⛔ Chỉ **Admin** mới được dùng lệnh này!');
                        const usage = '⚠️ Cú pháp: `*trucoin @user <lý do> <số tiền>`. Ví dụ: `*trucoin @user spam lệnh 5000`';
                        if (!target) return say(usage);
                        if (target.bot) return say('❌ Không thể trừ tiền bot!');
                        const amount = parseAmount(plain[plain.length - 1], 0);
                        const reason = plain.slice(0, -1).join(' ').trim().slice(0, 200);
                        if (plain.length < 2 || !reason || !amount || amount > 1e12) return say(usage);

                        const d = eco(target.id);
                        const taken = Math.min(amount, d.coins);
                        if (taken < 1) return say(`⚠️ **${target.username}** không còn ${COIN_EMOJI} để trừ!`);
                        d.coins -= taken;
                        saveEcon();
                        fs.appendFile(path.join(__dirname, 'trucoin.log'),
                            JSON.stringify({ t: Date.now(), guild: message.guild.id, admin: message.author.id, user: target.id, amount: taken, reason }) + '\n', () => {});
                        target.send(`⚖️ Bạn bị trừ **${fmt(taken)}** ${COIN} ở **${message.guild.name}**. Lý do: ${reason}`).catch(() => {});
                        return say(
                            `⚖️ Đã trừ **${fmt(taken)}** ${COIN_EMOJI} của **${target.username}**` +
                            (taken < amount ? ` (số dư không đủ nên chỉ trừ được ${fmt(taken)}/${fmt(amount)})` : '') +
                            `. Lý do: *${reason}*. Còn **${fmt(d.coins)}** ${COIN_EMOJI}.`
                        );
                    }

                    // *chungkhoan [mã] [số tiền]
                case 'chungkhoan': case 'ck': case 'stock': {
                    const code = (args[0] || '').toUpperCase();
                    if (!code) {
                        const rows = [...stockMarket.values()].map(st => `${trendIcon(stockChange(st))} **${st.code}** · ${st.name} · ${fmt(st.price)} · ${pct(stockChange(st))}`);
                        const listEmbed = new EmbedBuilder()
                            .setColor(0x3498DB)
                            .setTitle('📊 Thị trường chứng khoán (20 mã)')
                            .setDescription(
                                rows.join('\n') +
                                '\n\n% = biến động 30 giây gần nhất.\n`*chungkhoan <mã>` xem biểu đồ • `*chungkhoan <mã> <số tiền>` đầu tư (phiên 30 giây, bấm nút để bán hoặc mua thêm giữa chừng)'
                            );
                        return message.reply({ embeds: [listEmbed], allowedMentions: { parse: [] } });
                    }
                    const st = stockMarket.get(code);
                    if (!st) return say(`❌ Không có mã **${code}**! Gõ \`*chungkhoan\` để xem 20 mã trên thị trường.`);

                    if (!args[1]) {
                        const fileName = `ck_${Date.now()}.png`;
                        const viewEmbed = new EmbedBuilder()
                            .setColor(stockChange(st) >= 0 ? 0x3BA55D : 0xED4245)
                            .setTitle(`📊 ${st.code} — ${st.name}`)
                            .setDescription(`Giá: **${fmt(st.price)}** • 30 giây qua: **${pct(stockChange(st))}**\nĐầu tư: \`*chungkhoan ${st.code} <số tiền>\``)
                            .setImage(`attachment://${fileName}`);
                        return message.reply({ embeds: [viewEmbed], files: [new AttachmentBuilder(stockChart(st), { name: fileName })], allowedMentions: { parse: [] } });
                    }

                    if (stockSessions.has(message.author.id)) return say('⚠️ Bạn đang có một phiên chứng khoán đang chạy! Hãy bán hoặc đợi hết 30 giây.');
                    const isAll = ['all', 'max'].includes(args[1].toLowerCase());
                    const amount = isAll ? Math.min(me.coins, STOCK_MAX) : parseAmount(args[1], 0);
                    if (!amount) return say('⚠️ Số tiền không hợp lệ! Ví dụ: `*chungkhoan NOVA 5000`, `5k` hoặc `all`.');
                    if (amount > STOCK_MAX) return say(`⚠️ Mỗi phiên tối đa **${fmt(STOCK_MAX)}** ${COIN_EMOJI}!`);
                    if (amount > me.coins) return say(`❌ Bạn không đủ ${COIN_EMOJI}! Bạn đang có **${fmt(me.coins)}**.`);

                    me.coins -= amount;
                    me.stockHold = (me.stockHold || 0) + amount; // tiền đang đầu tư (hoàn lại nếu bot khởi động lại giữa phiên)
                    coinUsed = true;
                    const session = { userId: message.author.id, code, shares: amount / st.price, invested: amount, endAt: Date.now() + STOCK_SESSION_MS, msg: null };
                    stockSessions.set(session.userId, session);
                    session.timer = setTimeout(() => finishStock(session), STOCK_SESSION_MS);
                    quest('stock');
                    try {
                        session.msg = await message.reply(stockPayload(session));
                        if (!stockSessions.has(session.userId)) session.msg.edit({ ...stockPayload(session, true), attachments: [] }).catch(() => {});
                    } catch (e) {
                        settleStock(session); // không gửi được tin nhắn thì chốt luôn để không mất tiền
                        throw e;
                    }
                    return;
                }

                // *cuop @user
                case 'cuop': case 'rob': {
                    if (!target) return say('⚠️ Cú pháp: `*cuop @user`');
                    if (target.bot || target.id === message.author.id) return say('❌ Không thể cướp đối tượng này!');
                    if (me.coins < ROB_MIN_ROBBER) return say(`❌ Bạn cần ít nhất **${ROB_MIN_ROBBER}** ${COIN_EMOJI} trong ví để đi cướp (phòng bị phạt)!`);
                    const victim = eco(target.id);
                    if ((victim.protectUntil || 0) > Date.now()) {
                        return say(`🛡️ **${target.username}** vừa bị cướp nên đang được bảo vệ. Thử lại <t:${Math.floor(victim.protectUntil / 1000)}:R>.`);
                    }
                    if (victim.coins < ROB_MIN_VICTIM) {
                        return say(`❌ Ví của **${target.username}** quá nghèo (dưới ${ROB_MIN_VICTIM}), không đáng cướp! Tiền gửi ngân hàng thì không cướp được.`);
                    }
                    const wait = onCooldown(message.author.id, 'rob', 60_000);
                    if (wait) return say(`⏳ Chờ **${wait}s** nữa để cướp tiếp!`);

                    const policeCaught = Math.random() < ROB_POLICE_CHANCE * (buffActive(me, 'phasong') ? 0.4 : 1);
                    const chance = ROB_SUCCESS_MIN + Math.random() * (ROB_SUCCESS_MAX - ROB_SUCCESS_MIN);
                    if (!policeCaught && Math.random() < chance) {
                        const ratio = 0.10 + Math.random() * 0.15;
                        const steal = Math.max(1, Math.floor(victim.coins * ratio));
                        econCat = 'robbed';
                        victim.coins -= steal;
                        econCat = 'rob';
                        me.coins += steal;
                        victim.protectUntil = Date.now() + ROB_PROTECT_MS;
                        me.stats.robs = (me.stats.robs || 0) + 1;
                        saveEcon();
                        return message.reply({
                            content: `🔫 **${uname}** đã cướp **${fmt(steal)}** ${COIN_EMOJI} (${Math.round(ratio * 100)}% ví) của <@${target.id}>!`,
                            allowedMentions: { users: [target.id] }
                        });
                    }

                    // Thất bại hoặc bị công an tóm: phạt tiền và vào tù
                    const bribed = policeCaught && useBribe(me);
                    let fine = Math.min(me.coins, Math.floor(Math.max(50, Math.floor(me.coins * ROB_FINE)) * (buffActive(me, 'phasong') ? 1.3 : 1)));
                    if (bribed) fine = Math.floor(fine / 2);
                    econCat = 'robfine';
                    me.coins -= fine;
                    if (!policeCaught) { econCat = 'compensation'; victim.coins += fine; } // thất bại thì tiền phạt bồi thường cho nạn nhân
                    const jailText = bribed ? ' Nhờ **hối lộ** nên bạn không phải đi tù.' : ` Bạn bị tống vào tù **${Math.round(sendToJail(me) / 1000)}s** (không dùng được lệnh kiếm tiền).${lastJailPass ? ' Giấy thông hành giúp giảm 50% thời gian.' : ''}`;
                    saveEcon();
                    return say(policeCaught
                        ? `🚔 Công an tóm **${uname}** khi đang cướp! Bị phạt **${fmt(fine)}** ${COIN_EMOJI}.${jailText}`
                        : `💢 Vụ cướp của **${uname}** thất bại! Bị phạt **${fmt(fine)}** ${COIN_EMOJI} (đền cho nạn nhân).${jailText}`);
                }

                // *gui <số tiền|all>  /  *rut <số tiền|all>  /  *bank
                case 'gui': case 'deposit': {
                    const isAll = ['all', 'max'].includes((plain[0] || '').toLowerCase());
                    const amount = isAll ? me.coins : parseAmount(plain[0], 0);
                    if (!amount) return say('⚠️ Cú pháp: `*gui <số tiền|all>`. Ví dụ: `*gui 5000`');
                    if (amount > me.coins) return say(`❌ Bạn không đủ ${COIN_EMOJI}! Ví đang có **${fmt(me.coins)}**.`);
                    const fee = Math.ceil(amount * BANK_FEE);
                    me.coins -= amount;
                    me.bank += amount - fee;
                    me.spent.bankfee = (me.spent.bankfee || 0) + fee;
                    bumpStock('BANK', Math.min(0.02, fee / 5_000_000)); // phí ngân hàng làm giá cổ phiếu BANK nhích lên
                    saveEcon();
                    return say(`🏦 Đã gửi **${fmt(amount - fee)}** ${COIN_EMOJI} vào 1701 Bank (phí ${BANK_FEE * 100}%: ${fmt(fee)}). Ngân hàng: **${fmt(me.bank)}** • Ví: **${fmt(me.coins)}**`);
                }
                case 'rut': case 'withdraw': {
                    const isAll = ['all', 'max'].includes((plain[0] || '').toLowerCase());
                    const amount = isAll ? me.bank : parseAmount(plain[0], 0);
                    if (!amount) return say('⚠️ Cú pháp: `*rut <số tiền|all>`. Ví dụ: `*rut 5000`');
                    if (amount > me.bank) return say(`❌ Ngân hàng chỉ có **${fmt(me.bank)}** ${COIN_EMOJI}!`);
                    me.bank -= amount;
                    me.coins += amount;
                    saveEcon();
                    return say(`🏦 Đã rút **${fmt(amount)}** ${COIN_EMOJI}. Ngân hàng: **${fmt(me.bank)}** • Ví: **${fmt(me.coins)}**`);
                }
                case 'bank': {
                    const st = stockMarket.get('BANK');
                    return say(`🏦 **1701 Bank** — Ngân hàng: **${fmt(me.bank)}** ${COIN_EMOJI} • Ví: **${fmt(me.coins)}**\nTiền trong bank không bị cướp và không bị công an tịch thu. Phí gửi ${BANK_FEE * 100}%, rút miễn phí. Cổ phiếu BANK: **${fmt(st.price)}** (${pct(stockChange(st))}).`);
                }

                // *lamviec
                case 'lamviec': case 'work': {
                    const left = WORK_COOLDOWN - (Date.now() - (me.lastWork || 0));
                    if (left > 0) return say(`⏳ Bạn vừa đi làm xong, nghỉ thêm **${Math.ceil(left / 60_000)} phút** nữa!`);
                    const [emoji, job, lo, hi] = pickOne(JOBS);
                    const pay = randInt(lo, hi);
                    me.lastWork = Date.now();
                    me.coins += pay;
                    saveEcon();
                    quest('work');
                    return say(`${emoji} **${uname}** làm **${job}** và nhận lương **${fmt(pay)}** ${COIN_EMOJI}. Việc lương thiện nên không sợ công an! (còn **${fmt(me.coins)}**)`);
                }

                // *nangcap [power] <độ hiếm>
                case 'nangcap': case 'evolve': {
                    const owned = r => r.animals.reduce((n, a) => n + (me.zoo[a] || 0), 0);
                    const mode = norm(plain[0] || '');
                    if (!mode) {
                        const infoEmbed = new EmbedBuilder()
                            .setColor(0x9B59B6)
                            .setTitle('🧬 Nâng cấp thú')
                            .setDescription(
                                RARITIES.map(r => `${r.emoji} **${r.name}**: ${owned(r)} con`).join('\n') +
                                `\n\n⚡ Sức mạnh cộng thêm vĩnh viễn: **+${me.powerBonus || 0}** (tối đa ${POWER_CAP})\n` +
                                '`*nangcap <độ hiếm>` — ghép 3 thú cùng độ hiếm thành 1 thú bậc cao hơn\n' +
                                '`*nangcap power <độ hiếm>` — hy sinh 3 thú để tăng sức mạnh đội hình vĩnh viễn'
                            );
                        return message.reply({ embeds: [infoEmbed], allowedMentions: { parse: [] } });
                    }
                    const power = mode === 'power';
                    const r = rarityOf(power ? plain[1] : plain[0]);
                    if (!r) return say('⚠️ Độ hiếm: `common`, `uncommon`, `rare`, `epic`, `mythical`, `legendary`. Ví dụ: `*nangcap rare`');
                    if (!power && r.id === 'legendary') return say('👑 Legendary là bậc cao nhất! Dùng `*nangcap power legendary` để tăng sức mạnh.');
                    if (owned(r) < 3) return say(`❌ Cần ít nhất **3** thú ${r.emoji} ${r.name} (bạn có ${owned(r)}).`);
                    if (power && (me.powerBonus || 0) >= POWER_CAP) return say(`⚡ Sức mạnh cộng thêm đã đạt tối đa (**${POWER_CAP}**)!`);
                    takeAnimals(me, r, 3);
                    if (power) {
                        const gain = Math.min(POWER_GAIN[r.id], POWER_CAP - (me.powerBonus || 0));
                        me.powerBonus = (me.powerBonus || 0) + gain;
                        saveEcon();
                        return say(`⚡ Đã hy sinh 3 thú ${r.emoji} ${r.name}. Sức mạnh đội hình **+${gain}** vĩnh viễn (tổng **+${me.powerBonus}**)!`);
                    }
                    const next = RARITIES[RARITIES.indexOf(r) + 1];
                    const emoji = pickOne(next.animals);
                    me.zoo[emoji] = (me.zoo[emoji] || 0) + 1;
                    saveEcon();
                    return say(`🧬 Đã ghép 3 thú ${r.emoji} ${r.name} thành ${next.emoji}${emoji} **${next.name}**!`);
                }

                // *shop  /  *buy <vật phẩm> [số lượng]  (có giới hạn mua mỗi ngày)
                case 'shop': {
                    if (me.shopLog.day !== vnDay()) me.shopLog = { day: vnDay(), counts: {} };
                    const lines = Object.entries(SHOP).map(([id, it]) =>
                        `${it.name} (\`${id}\`) — **${fmt(it.price)}** ${COIN_EMOJI}\n${it.desc}\n_Hôm nay còn ${it.limit - (me.shopLog.counts[id] || 0)}/${it.limit} lượt mua_`);
                    const have = [`🕴️ Hối lộ: **${me.items.hoilo || 0}**`, `📜 Ân xá: **${me.items.anxa || 0}**`, `🪪 Thông hành: **${me.items.thonghanh || 0}**`, `🧾 Hóa đơn khống: **${me.items.hoadon || 0}**`];
                    for (const [id, it] of Object.entries(SHOP)) if (it.type === 'buff' && buffActive(me, id)) have.push(`${it.name}: hết <t:${Math.floor(me.buffs[id] / 1000)}:R>`);
                    const shopEmbed = new EmbedBuilder()
                        .setColor(0xF1C40F)
                        .setTitle('🛒 Cửa hàng')
                        .setDescription(lines.join('\n\n') + '\n\nMua: `*buy <mã vật phẩm> [số lượng]`, ví dụ `*buy hoilo 2`\n**Đang có:** ' + have.join(' • '));
                    return message.reply({ embeds: [shopEmbed], allowedMentions: { parse: [] } });
                }
                case 'buy': {
                    const id = norm(plain[0] || '');
                    const it = SHOP[id];
                    if (!it) return say(`⚠️ Không có vật phẩm này! Gõ \`*shop\` để xem (mã: ${Object.keys(SHOP).map(k => `\`${k}\``).join(', ')}).`);
                    if (me.shopLog.day !== vnDay()) me.shopLog = { day: vnDay(), counts: {} };
                    const left = it.limit - (me.shopLog.counts[id] || 0);
                    if (left < 1) return say(`⛔ Hôm nay bạn đã mua hết **${it.limit}** lượt ${it.name}. Quay lại vào ngày mai!`);
                    const qty = it.type === 'item' ? Math.min(left, Math.max(1, parseInt(plain[1] || '1', 10) || 1)) : 1;
                    const cost = it.price * qty;
                    if (cost > me.coins) return say(`❌ Không đủ ${COIN_EMOJI}! Cần **${fmt(cost)}**, bạn có **${fmt(me.coins)}**.`);
                    me.coins -= cost;
                    coinUsed = true;
                    me.shopLog.counts[id] = (me.shopLog.counts[id] || 0) + qty;
                    if (it.type === 'item') me.items[id] = (me.items[id] || 0) + qty;
                    else me.buffs[id] = Math.max(Date.now(), me.buffs[id] || 0) + it.ms;
                    saveEcon();
                    return say(`🛒 Đã mua **${qty}x ${it.name}** với **${fmt(cost)}** ${COIN_EMOJI} (còn ${left - qty}/${it.limit} lượt hôm nay).` + (it.type === 'buff' ? ` Hiệu lực đến <t:${Math.floor(me.buffs[id] / 1000)}:R>.` : ''));
                }

                // *danhmuc [mua <mã> <tiền> | ban <mã> [tiền|all]]  (giữ cổ phiếu dài hạn)
                case 'danhmuc': case 'portfolio': {
                    const sub = norm(plain[0] || '');
                    const port = me.portfolio;
                    if (!sub) {
                        let totalValue = 0, totalCost = 0;
                        const rows = Object.entries(port).filter(([, p]) => p.shares > 0).map(([code, p]) => {
                            const st = stockMarket.get(code);
                            const value = Math.floor(p.shares * st.price), pl = value - Math.round(p.cost);
                            totalValue += value; totalCost += p.cost;
                            return `${trendIcon(p.cost ? pl / p.cost : 0)} **${code}** · giá trị ${fmt(value)} ${COIN_EMOJI} · ${pl >= 0 ? '+' : ''}${fmt(pl)} (${pct(p.cost ? pl / p.cost : 0)})`;
                        });
                        const pfEmbed = new EmbedBuilder()
                            .setColor(0x3498DB)
                            .setTitle(`💼 Danh mục của ${uname}`)
                            .setDescription(
                                (rows.join('\n') || '_Chưa giữ cổ phiếu nào._') +
                                (rows.length ? `\n\n**Tổng:** ${fmt(totalValue)} ${COIN_EMOJI} (${pct(totalCost ? (totalValue - totalCost) / totalCost : 0)})` : '') +
                                '\n\n`*danhmuc mua <mã> <số tiền>` • `*danhmuc ban <mã> [số tiền|all]`'
                            );
                        return message.reply({ embeds: [pfEmbed], allowedMentions: { parse: [] } });
                    }
                    const code = (plain[1] || '').toUpperCase();
                    const st = stockMarket.get(code);
                    if (!['mua', 'buy', 'ban', 'sell'].includes(sub)) return say('⚠️ Cú pháp: `*danhmuc mua <mã> <số tiền>` hoặc `*danhmuc ban <mã> [số tiền|all]`');
                    if (!st) return say(`❌ Không có mã **${code}**! Gõ \`*chungkhoan\` để xem 20 mã.`);

                    if (sub === 'mua' || sub === 'buy') {
                        const isAll = ['all', 'max'].includes((plain[2] || '').toLowerCase());
                        const amount = isAll ? Math.min(me.coins, STOCK_MAX) : parseAmount(plain[2], 0);
                        if (!amount) return say('⚠️ Nhập số tiền! Ví dụ: `*danhmuc mua NOVA 5000`');
                        if (amount > STOCK_MAX) return say(`⚠️ Mỗi lần mua tối đa **${fmt(STOCK_MAX)}** ${COIN_EMOJI}!`);
                        if (amount > me.coins) return say(`❌ Bạn không đủ ${COIN_EMOJI}! Bạn đang có **${fmt(me.coins)}**.`);
                        me.coins -= amount;
                        coinUsed = true;
                        const p = port[code] || (port[code] = { shares: 0, cost: 0 });
                        p.shares += amount / st.price;
                        p.cost += amount;
                        saveEcon();
                        return say(`💼 Đã mua **${fmt(amount)}** ${COIN_EMOJI} **${code}** ở giá ${fmt(st.price)} và cất vào danh mục.`);
                    }

                    const p = port[code];
                    if (!p || p.shares <= 0) return say(`⚠️ Bạn không giữ cổ phiếu **${code}**!`);
                    const value = Math.floor(p.shares * st.price);
                    const isAll = !plain[2] || ['all', 'max'].includes(plain[2].toLowerCase());
                    const sellValue = isAll ? value : Math.min(parseAmount(plain[2], 0) || 0, value);
                    if (sellValue < 1) return say('⚠️ Số tiền không hợp lệ!');
                    const frac = sellValue / value;
                    const costPart = p.cost * frac;
                    p.shares -= p.shares * frac;
                    p.cost -= costPart;
                    if (p.shares < 1e-6 || frac >= 1) delete port[code];
                    creditHold(me, Math.round(costPart), sellValue, 'stock', false);
                    saveEcon();
                    const pl = sellValue - Math.round(costPart);
                    return say(`💼 Đã bán **${fmt(sellValue)}** ${COIN_EMOJI} **${code}**: ${pl >= 0 ? '🟢 lãi +' : '🔴 lỗ '}${fmt(pl)} (còn **${fmt(me.coins)}**)`);
                }

                // *kethon [@user]  /  *lyhon
                case 'kethon': {
                    if (!target) {
                        if (!me.spouse) return say(`💍 Bạn chưa kết hôn. Cầu hôn bằng \`*kethon @user\` (nhẫn **${fmt(RING_PRICE)}** ${COIN_EMOJI}).`);
                        const days = Math.floor((Date.now() - me.marriedAt) / 86_400_000);
                        const now = new Date(), ann = new Date(me.marriedAt);
                        ann.setFullYear(now.getFullYear());
                        if (ann < now) ann.setFullYear(now.getFullYear() + 1);
                        const weddingEmbed = new EmbedBuilder()
                            .setColor(0xFF69B4)
                            .setTitle('💍 Hôn nhân')
                            .setDescription(
                                `<@${message.author.id}> ❤️ <@${me.spouse}>\n` +
                                `Ngày cưới: <t:${Math.floor(me.marriedAt / 1000)}:D> • Bên nhau **${days}** ngày\n` +
                                `Thưởng \`*daily\`: **+${Math.round(weddingBonus(me) * 100)}%**\n` +
                                `Kỷ niệm tiếp theo: <t:${Math.floor(ann.getTime() / 1000)}:D> (<t:${Math.floor(ann.getTime() / 1000)}:R>)`
                            );
                        return message.reply({ embeds: [weddingEmbed], allowedMentions: { parse: [] } });
                    }
                    if (target.bot || target.id === message.author.id) return say('❌ Không thể cầu hôn đối tượng này!');
                    if (me.spouse) return say('⚠️ Bạn đã kết hôn rồi! Dùng `*lyhon` nếu muốn ly hôn.');
                    if (eco(target.id).spouse) return say(`⚠️ **${target.username}** đã kết hôn rồi!`);
                    if (me.coins < RING_PRICE) return say(`💸 Bạn cần **${fmt(RING_PRICE)}** ${COIN_EMOJI} để mua nhẫn (bạn có ${fmt(me.coins)}).`);
                    const key = `${message.author.id}:${target.id}`;
                    wedPending.set(key, true);
                    setTimeout(() => wedPending.delete(key), 120_000);
                    const row = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId(`wed:yes:${message.author.id}:${target.id}`).setLabel('Đồng ý').setStyle(ButtonStyle.Success).setEmoji('💍'),
                        new ButtonBuilder().setCustomId(`wed:no:${message.author.id}:${target.id}`).setLabel('Từ chối').setStyle(ButtonStyle.Danger).setEmoji('💔')
                    );
                    return message.reply({
                        content: `💍 <@${message.author.id}> cầu hôn <@${target.id}>! Nhẫn giá **${fmt(RING_PRICE)}** ${COIN_EMOJI} (người cầu hôn trả khi được đồng ý). <@${target.id}> hãy chọn trong 2 phút:`,
                        components: [row], allowedMentions: { users: [target.id] }
                    });
                }
                case 'lyhon': {
                    if (!me.spouse) return say('💔 Bạn chưa kết hôn!');
                    const ex = eco(me.spouse), exId = me.spouse;
                    ex.spouse = null; ex.marriedAt = 0;
                    me.spouse = null; me.marriedAt = 0;
                    saveEcon();
                    return message.reply({ content: `💔 <@${message.author.id}> và <@${exId}> đã ly hôn.`, allowedMentions: { parse: [] } });
                }

                // *rank [@user]  /  *rank top
                case 'rank': case 'level': {
                    const gid = message.guild.id;
                    const list = rankList(gid);
                    if (norm(plain[0] || '') === 'top') {
                        const medals = ['🥇', '🥈', '🥉'];
                        const rankEmbed = new EmbedBuilder()
                            .setColor(0xF1C40F)
                            .setTitle('🏆 Bảng xếp hạng chat')
                            .setDescription(list.slice(0, 10).map(([id, u], i) => `${medals[i] || `**${i + 1}.**`} <@${id}> — cấp **${u.level}** (${u.xp}/${xpFor(u.level)} XP)`).join('\n') || 'Chưa có ai.');
                        return message.reply({ embeds: [rankEmbed], allowedMentions: { parse: [] } });
                    }
                    const t = (target && !target.bot) ? target : message.author;
                    const u = (levelDB[gid] || {})[t.id] || { xp: 0, level: 0 };
                    const need = xpFor(u.level), filled = Math.round((u.xp / need) * 10);
                    const pos = list.findIndex(([id]) => id === t.id) + 1;
                    const cardEmbed = new EmbedBuilder()
                        .setColor(0x5865F2)
                        .setTitle(`⭐ ${t.username}`)
                        .setDescription(
                            `Cấp **${u.level}** • Hạng **${pos ? '#' + pos : '—'}**\n` +
                            `${'▰'.repeat(filled)}${'▱'.repeat(10 - filled)} ${u.xp}/${need} XP\n` +
                            `Lên cấp tiếp theo thưởng **${fmt(200 + (u.level + 1) * 50)}** ${COIN_EMOJI}. Nhắn tin để tích XP (mỗi 60 giây tính 1 lần)!`
                        );
                    return message.reply({ embeds: [cardEmbed], allowedMentions: { parse: [] } });
                }

                // *sukien on|off  (kênh sự kiện: boss thế giới + tin tức thị trường)
                case 'sukien': {
                    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageChannels)) return say('⛔ Bạn không có quyền **Manage Channels** để dùng lệnh này!');
                    const gid = message.guild.id;
                    const sub = norm(plain[0] || '');
                    if (sub === 'on') {
                        eventDB[gid] = { channelId: message.channel.id, bossAt: Date.now() + 2 * 60_000 };
                        saveEvents();
                        return say(`✅ Đã bật sự kiện ở kênh này: boss thế giới (4 tiếng một lần, con đầu tiên sau ~2 phút) và tin tức thị trường ngẫu nhiên.`);
                    }
                    if (sub === 'chay') {
                        if (!ownersList.includes(message.author.id)) return say('⛔ Chỉ **Owner** mới được chạy sự kiện thủ công!');
                        const type = norm(plain[1] || '');
                        return say(startMiniEvent(type) ? `✅ Đã chạy sự kiện **${type}**!` : '⚠️ Không chạy được. Dùng: `giovang`, `bien`, `truyna` (cần đã bật `*sukien on`, không có sự kiện nào đang chạy; truy nã cần có người từng cướp).');
                    }
                    if (sub === 'off') {
                        if (!eventDB[gid]) return say('⚠️ Server chưa bật sự kiện!');
                        delete eventDB[gid];
                        saveEvents();
                        return say('🔕 Đã tắt sự kiện (boss và tin tức) ở server này.');
                    }
                    return say(eventDB[gid] ? `ℹ️ Sự kiện đang bật ở <#${eventDB[gid].channelId}>. Tắt: \`*sukien off\`` : 'ℹ️ Sự kiện đang tắt. Bật ở kênh này: `*sukien on`');
                }

                // *boss  /  *boss spawn (Owner)
                case 'boss': {
                    const gid = message.guild.id;
                    if (norm(plain[0] || '') === 'spawn') {
                        if (!ownersList.includes(message.author.id)) return say('⛔ Chỉ **Owner** mới được gọi boss!');
                        if (!eventDB[gid]) return say('⚠️ Hãy bật kênh sự kiện trước bằng `*sukien on`!');
                        return say(await spawnBoss(gid) ? '✅ Đã gọi boss!' : '⚠️ Không gọi được boss (đang có boss hoặc không gửi được vào kênh).');
                    }
                    const b = bosses.get(gid);
                    if (b) return say(`${b.emoji} Boss **${b.name}** đang xuất hiện! HP **${fmt(b.hp)} / ${fmt(b.maxHp)}**. Bấm nút Tham chiến ở tin nhắn boss${b.msg ? ': ' + b.msg.url : ''}`);
                    const cfg = eventDB[gid];
                    return say(cfg ? `🕐 Boss tiếp theo xuất hiện <t:${Math.floor(cfg.bossAt / 1000)}:R> tại <#${notiChannelId(gid, cfg.channelId)}>.` : 'ℹ️ Server chưa bật boss. Admin hãy dùng `*sukien on` ở kênh muốn boss xuất hiện.');
                }

                // *baucua  (nhiều người cùng cược)
                case 'baucua': {
                    if (baucuaGames.has(message.channel.id)) return say('⚠️ Kênh này đang có ván bầu cua!');
                    const g = { channelId: message.channel.id, channel: message.channel, bets: new Map(), endAt: Date.now() + BC_MS, msg: null };
                    baucuaGames.set(g.channelId, g);
                    g.timer = setTimeout(() => finishBaucua(g), BC_MS);
                    g.msg = await message.reply(bcPayload(g));
                    return;
                }

                // *blackjack / *bj  (nhiều người cùng bàn)
                case 'blackjack': case 'bj': {
                    if (bjGames.has(message.channel.id)) return say('⚠️ Kênh này đang có bàn blackjack!');
                    const g = { channelId: message.channel.id, channel: message.channel, phase: 'join', players: new Map(), dealer: [], deck: [], endAt: Date.now() + BJ_JOIN_MS, msg: null };
                    bjGames.set(g.channelId, g);
                    g.timer = setTimeout(() => startBj(g), BJ_JOIN_MS);
                    g.msg = await message.reply(bjPayload(g));
                    return;
                }

                // *noti <#kênh> | *noti off  (chọn kênh nhận thông báo của bot)
                case 'noti': {
                    if (!message.member.permissions.has(PermissionsBitField.Flags.ManageChannels)) return say('⛔ Bạn không có quyền **Manage Channels** để dùng lệnh này!');
                    const gid = message.guild.id;
                    const arg = plain[0] || '';
                    if (!arg) {
                        return say(notiDB[gid]
                            ? `🔔 Kênh thông báo hiện tại: <#${notiDB[gid]}>. Đổi: \`*noti #kênh\` • Tắt: \`*noti off\``
                            : '🔔 Chưa chọn kênh thông báo (bot sẽ gửi tại kênh đang dùng). Chọn: `*noti #kênh`');
                    }
                    if (norm(arg) === 'off') {
                        if (!notiDB[gid]) return say('⚠️ Server chưa chọn kênh thông báo!');
                        delete notiDB[gid];
                        saveNoti();
                        return say('🔕 Đã bỏ kênh thông báo. Bot sẽ gửi tại kênh mặc định.');
                    }
                    const idMatch = arg.match(/^<#(\d+)>$|^(\d{15,})$/);
                    const wanted = norm(arg).replace(/^#/, '');
                    const ch = (message.mentions.channels && message.mentions.channels.first())
                        || (idMatch && message.guild.channels.cache.get(idMatch[1] || idMatch[2]))
                        || message.guild.channels.cache.find(c => norm(c.name) === wanted);
                    if (!ch || ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(ch.type)) {
                        return say('⚠️ Không tìm thấy kênh chữ đó! Ví dụ: `*noti #thong-bao`');
                    }
                    const can = ch.permissionsFor(message.guild.members.me);
                    if (!can || !can.has([PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages, PermissionsBitField.Flags.EmbedLinks])) {
                        return say(`❌ Bot không có quyền **Xem kênh / Gửi tin nhắn / Nhúng liên kết** trong ${ch}!`);
                    }
                    notiDB[gid] = ch.id;
                    saveNoti();
                    await ch.send('🔔 Kênh này đã được chọn làm **kênh thông báo** của bot: level up, boss thế giới và tin tức thị trường sẽ hiện ở đây.').catch(() => {});
                    return say(`✅ Đã chọn ${ch} làm kênh thông báo (level up, boss, tin tức thị trường).`);
                }

                // *tietkiem [<6h|24h|3d|7d> <tiền> | rut <số thứ tự>]
                case 'tietkiem': {
                    const sub = norm(plain[0] || '');
                    const listText = () => me.deposits.length
                        ? me.deposits.map((d, k) => `**${k + 1}.** ${fmt(d.amount)} ${COIN_EMOJI} • lãi ${d.rate * 100}% • đáo hạn <t:${Math.floor(d.endAt / 1000)}:R>`).join('\n')
                        : '_Chưa có sổ tiết kiệm nào._';
                    if (!sub) {
                        const ratesText = Object.entries(TERMS).map(([k, t]) => `\`${k}\` (${t.name}): **+${(t.rate * 100).toFixed(1).replace(/\.0$/, '')}%**`).join(' • ');
                        const tkEmbed = new EmbedBuilder().setColor(0x2ECC71).setTitle('🏦 Tiết kiệm có kỳ hạn')
                            .setDescription(
                                `${ratesText}\nGửi thường chỉ được ${BANK_INTEREST_RATE * 100}%/ngày. Rút trước hạn mất hết lãi và phạt ${TERM_EARLY_FEE * 100}% gốc. Tối đa ${fmt(TERM_MAX)} mỗi sổ, ${TERM_SLOTS} sổ cùng lúc. Đáo hạn tiền về ngân hàng.\n\n${listText()}\n\n` +
                                '`*tietkiem 24h 5000` • `*tietkiem rut <số thứ tự>`'
                            );
                        return message.reply({ embeds: [tkEmbed], allowedMentions: { parse: [] } });
                    }
                    if (sub === 'rut' || sub === 'withdraw') {
                        const idx = parseInt(plain[1], 10) - 1;
                        const d = me.deposits[idx];
                        if (!d) return say('⚠️ Không có sổ đó! Xem số thứ tự bằng `*tietkiem`.');
                        const fee = Math.ceil(d.amount * TERM_EARLY_FEE);
                        me.deposits.splice(idx, 1);
                        econCat = 'stockhold';
                        me.coins += d.amount - fee;
                        me.spent.bankfee = (me.spent.bankfee || 0) + fee;
                        saveEcon();
                        return say(`🏦 Rút trước hạn: nhận lại **${fmt(d.amount - fee)}** ${COIN_EMOJI} vào ví (mất lãi và phí ${TERM_EARLY_FEE * 100}% = ${fmt(fee)}).`);
                    }
                    const term = TERMS[sub];
                    if (!term) return say('⚠️ Kỳ hạn: `6h`, `24h`, `3d`, `7d`. Ví dụ: `*tietkiem 24h 5000`');
                    const isAll = ['all', 'max'].includes((plain[1] || '').toLowerCase());
                    const amount = isAll ? Math.min(me.coins, TERM_MAX) : parseAmount(plain[1], 0);
                    if (!amount) return say('⚠️ Nhập số tiền! Ví dụ: `*tietkiem 24h 5000`');
                    if (amount > TERM_MAX) return say(`⚠️ Mỗi sổ tối đa **${fmt(TERM_MAX)}** ${COIN_EMOJI}!`);
                    if (amount > me.coins) return say(`❌ Bạn không đủ ${COIN_EMOJI}! Ví đang có **${fmt(me.coins)}**.`);
                    if (me.deposits.length >= TERM_SLOTS) return say(`⚠️ Bạn đã có ${TERM_SLOTS} sổ tiết kiệm, hãy đợi đáo hạn hoặc rút bớt.`);
                    econCat = 'stockhold';
                    me.coins -= amount;
                    me.deposits.push({ amount, rate: term.rate, endAt: Date.now() + term.ms });
                    bumpStock('BANK', Math.min(0.01, amount / 20_000_000));
                    saveEcon();
                    return say(`🏦 Đã gửi tiết kiệm **${fmt(amount)}** ${COIN_EMOJI} kỳ hạn **${term.name}**, lãi **+${(term.rate * 100).toFixed(1).replace(/\.0$/, '')}%** (**+${fmt(Math.floor(amount * term.rate))}**) đáo hạn <t:${Math.floor((Date.now() + term.ms) / 1000)}:R>.`);
                }

                // *vay <số tiền>  /  *tra [số tiền|all]
                case 'vay': case 'loan': {
                    const limit = loanLimit(me, message.author.id);
                    if (me.loan) {
                        return say(`📑 Bạn đang nợ **${fmt(loanTotal(me.loan))}** ${COIN_EMOJI}, đến hạn <t:${Math.floor(me.loan.dueAt / 1000)}:R>. Trả bằng \`*tra\`. Quá hạn sẽ bị tính lãi phạt ${LOAN_PENALTY_PER_DAY * 100}%/ngày và bị thu hồi tài sản.`);
                    }
                    const amount = parseAmount(plain[0], limit);
                    if (!plain[0]) return say(`📑 Hạn mức vay của bạn: **${fmt(limit)}** ${COIN_EMOJI} (tăng theo cấp độ, tiền gửi ngân hàng và danh mục cổ phiếu). Lãi ${LOAN_INTEREST * 100}%, kỳ hạn ${LOAN_TERM_MS / 3600_000} giờ. Vay: \`*vay <số tiền>\``);
                    if (!amount) return say('⚠️ Số tiền không hợp lệ! Ví dụ: `*vay 10000`');
                    if (amount > limit) return say(`❌ Vượt hạn mức! Bạn chỉ được vay tối đa **${fmt(limit)}** ${COIN_EMOJI}.`);
                    const owed = Math.ceil(amount * (1 + LOAN_INTEREST));
                    me.loan = { principal: amount, owed, dueAt: Date.now() + LOAN_TERM_MS };
                    econCat = 'loan';
                    me.coins += amount;
                    saveEcon();
                    return say(`📑 Đã vay **${fmt(amount)}** ${COIN_EMOJI}. Phải trả **${fmt(owed)}** trước <t:${Math.floor(me.loan.dueAt / 1000)}:R>. Quá hạn sẽ bị lãi phạt và trừ thẳng vào ví, ngân hàng và cổ phiếu!`);
                }
                case 'tra': case 'repay': {
                    if (!me.loan) return say('✅ Bạn không có khoản vay nào.');
                    const total = loanTotal(me.loan);
                    const isAll = !plain[0] || ['all', 'max'].includes(plain[0].toLowerCase());
                    const want = isAll ? total : parseAmount(plain[0], total);
                    if (!want) return say('⚠️ Số tiền không hợp lệ!');
                    const pay = Math.min(want, total, me.coins);
                    if (pay < 1) return say(`❌ Ví của bạn không có ${COIN_EMOJI} để trả nợ!`);
                    econCat = 'loanrepay';
                    me.coins -= pay;
                    if (pay >= total) me.loan = null;
                    else { me.loan.owed = total - pay; me.loan.dueAt = Math.max(me.loan.dueAt, Date.now() + 3600_000); }
                    saveEcon();
                    return say(me.loan ? `📑 Đã trả **${fmt(pay)}** ${COIN_EMOJI}. Còn nợ **${fmt(loanTotal(me.loan))}**.` : `✅ Đã trả hết nợ (**${fmt(pay)}** ${COIN_EMOJI}). Bạn đã sạch nợ!`);
                }

                // *dung <vật phẩm>  (hiện hỗ trợ: anxa)
                case 'dung': case 'use': {
                    const item = norm(plain[0] || '');
                    if (item !== 'anxa') return say('⚠️ Dùng vật phẩm: `*dung anxa` (Lệnh ân xá xóa án tù). Các vật phẩm khác tự kích hoạt khi cần.');
                    if ((me.items.anxa || 0) < 1) return say('❌ Bạn không có Lệnh ân xá! Mua ở `*shop`.');
                    if (!jailLeft(me)) return say('⚠️ Bạn đâu có đang ở tù!');
                    me.items.anxa -= 1;
                    me.jailUntil = 0;
                    saveEcon();
                    return say('📜 Đã dùng **Lệnh ân xá**, bạn được thả tự do ngay!');
                }

                // *nhiemvu
                case 'nhiemvu': case 'quest': {
                    ensureQuests(me, message.author.id);
                    const lines = (list, defs) => list.map(q => {
                        const d = defs.find(x => x.id === q.id);
                        return `${q.done ? '✅' : '🔸'} ${d.text} — **${Math.min(q.progress, d.target)}/${d.target}** • thưởng ${fmt(d.coins)} ${COIN_EMOJI} + ${d.xp} XP${d.chest ? ' + rương thú' : ''}`;
                    }).join('\n');
                    const dayEnd = Math.floor(((vnDay() + 1) * 86_400_000 - 7 * 3600_000) / 1000);
                    const weekEnd = Math.floor((((vnWeek() + 1) * 7 - 3) * 86_400_000 - 7 * 3600_000) / 1000);
                    const qEmbed = new EmbedBuilder().setColor(0x3498DB).setTitle('📜 Nhiệm vụ')
                        .addFields(
                            { name: `Hôm nay (làm mới <t:${dayEnd}:R>)`, value: lines(me.quests.daily, QUESTS_DAILY) },
                            { name: `Tuần này (làm mới <t:${weekEnd}:R>)`, value: lines(me.quests.weekly, QUESTS_WEEKLY) }
                        );
                    return message.reply({ embeds: [qEmbed], allowedMentions: { parse: [] } });
                }

                // *thachdau @user [tiền cược]
                case 'thachdau': {
                    if (!target || target.bot || target.id === message.author.id) return say('⚠️ Cú pháp: `*thachdau @user [tiền cược]`');
                    const bet = plain[0] ? parseAmount(plain[0], 0) : 0;
                    if (plain[0] && !bet) return say('⚠️ Tiền cược không hợp lệ! Ví dụ: `*thachdau @user 1000`');
                    if (bet > MAX_BET) return say(`⚠️ Cược tối đa **${fmt(MAX_BET)}** ${COIN_EMOJI}!`);
                    if (!teamOf(me).length) return say('❌ Bạn chưa có thú nào! Dùng `*hunt` trước.');
                    if (!teamOf(eco(target.id)).length) return say(`❌ **${target.username}** chưa có thú nào!`);
                    if (me.coins < bet) return say(`❌ Bạn không đủ ${COIN_EMOJI} để cược! Ví có **${fmt(me.coins)}**.`);
                    const key = `${message.author.id}:${target.id}`;
                    duelPending.set(key, true);
                    setTimeout(() => duelPending.delete(key), 120_000);
                    const row = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId(`duel:yes:${message.author.id}:${target.id}:${bet}`).setLabel('Nhận kèo').setStyle(ButtonStyle.Success).setEmoji('⚔️'),
                        new ButtonBuilder().setCustomId(`duel:no:${message.author.id}:${target.id}:${bet}`).setLabel('Từ chối').setStyle(ButtonStyle.Secondary)
                    );
                    return message.reply({
                        content: `⚔️ <@${message.author.id}> thách đấu <@${target.id}> bằng đội hình thú, ${bet ? `cược **${fmt(bet)}** ${COIN_EMOJI} mỗi người (thắng ăn cả, phí 5%)` : 'kèo giao hữu không cược'}! <@${target.id}> bấm nhận trong 2 phút:`,
                        components: [row], allowedMentions: { users: [target.id] }
                    });
                }

                // *bat  (trong sự kiện Truy nã)
                case 'bat': {
                    if (!wanted || wanted.until < Date.now()) return say('🚔 Hiện không có lệnh truy nã nào!');
                    if (wanted.id === message.author.id) return say('😅 Bạn chính là kẻ bị truy nã mà!');
                    const wait = onCooldown(message.author.id, 'bat', 30_000);
                    if (wait) return say(`⏳ Chờ **${wait}s** nữa để truy bắt tiếp!`);
                    const crook = eco(wanted.id);
                    if (Math.random() < 0.4) {
                        const bounty = wanted.bounty, crookId = wanted.id;
                        wanted = null;
                        econCat = 'bounty';
                        me.coins += bounty;
                        sendToJail(crook);
                        saveEcon();
                        return message.reply({ content: `🚔 **${uname}** đã bắt được <@${crookId}> và nhận thưởng **${fmt(bounty)}** ${COIN_EMOJI}! Tội phạm bị tống vào tù.`, allowedMentions: { users: [crookId] } });
                    }
                    const fine = Math.min(me.coins, 500);
                    econCat = 'robfine';
                    me.coins -= fine;
                    saveEcon();
                    return say(`💨 Tên tội phạm đã chuồn mất! **${uname}** bị phạt **${fmt(fine)}** ${COIN_EMOJI} vì làm ồn.`);
                }

                // *clan ...
                case 'clan': {
                    const sub = norm(plain[0] || 'info');
                    const uid = message.author.id;
                    const myId = clanOf[uid], mine = myId && clanDB[myId];
                    const showClan = (cl, cid) => {
                        const top = Object.entries(cl.points).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([id, p], k) => `${k + 1}. <@${id}> — ${fmt(p)}`).join('\n') || '_Chưa có đóng góp._';
                        const next = cl.level < CLAN_MAX_LEVEL ? `Nâng cấp lên cấp ${cl.level + 1} cần **${fmt(clanUpgradeCost(cl.level))}** từ quỹ` : 'Đã đạt cấp tối đa';
                        const ce = new EmbedBuilder().setColor(0x8E44AD).setTitle(`🏰 ${cl.name} — cấp ${cl.level}`)
                            .setDescription(
                                `Chủ bang: <@${cl.ownerId}> • Thành viên: **${cl.members.length}/${clanMax(cl)}**\n` +
                                `Quỹ bang: **${fmt(cl.treasury)}** ${COIN_EMOJI}\n` +
                                `Buff chung: XP chat **+${cl.level * 5}%** • Thưởng boss **+${cl.level * 5}%** • Daily **+${cl.level * 2}%**\n${next}\n\n**Top đóng góp:**\n${top}`
                            );
                        return message.reply({ embeds: [ce], allowedMentions: { parse: [] } });
                    };
                    if (sub === 'info') {
                        const name = plain.slice(1).join(' ');
                        if (name) { const cid = clanSlug(name); return clanDB[cid] ? showClan(clanDB[cid], cid) : say('❌ Không tìm thấy bang đó!'); }
                        if (!mine) return say(`🏰 Bạn chưa ở bang nào. Tạo bang: \`*clan tao <tên>\` (**${fmt(CLAN_CREATE_COST)}** ${COIN_EMOJI}) hoặc nhờ chủ bang \`*clan moi @bạn\`. Xem bang: \`*clan top\``);
                        return showClan(mine, myId);
                    }
                    if (sub === 'top') {
                        const rows = Object.values(clanDB).sort((a, b) => b.level - a.level || Object.values(b.points).reduce((x, y) => x + y, 0) - Object.values(a.points).reduce((x, y) => x + y, 0)).slice(0, 10);
                        const te = new EmbedBuilder().setColor(0x8E44AD).setTitle('🏆 Top bang hội')
                            .setDescription(rows.map((c, k) => `**${k + 1}.** ${c.name} — cấp **${c.level}** • ${c.members.length} thành viên • quỹ ${fmt(c.treasury)}`).join('\n') || 'Chưa có bang nào.');
                        return message.reply({ embeds: [te], allowedMentions: { parse: [] } });
                    }
                    if (sub === 'tao' || sub === 'create') {
                        if (mine) return say('⚠️ Bạn đã ở trong một bang rồi!');
                        const name = plain.slice(1).join(' ').trim();
                        const cid = clanSlug(name);
                        if (name.length < 3 || name.length > 16 || !cid || /[@<>`*_~|]/.test(name)) return say('⚠️ Tên bang dài 3–16 ký tự, không chứa ký tự đặc biệt! Ví dụ: `*clan tao Rồng Vàng`');
                        if (clanDB[cid]) return say('⚠️ Tên bang này đã có người dùng!');
                        if (me.coins < CLAN_CREATE_COST) return say(`❌ Lập bang cần **${fmt(CLAN_CREATE_COST)}** ${COIN_EMOJI} (bạn có ${fmt(me.coins)}).`);
                        econCat = 'clan';
                        me.coins -= CLAN_CREATE_COST;
                        clanDB[cid] = { name, ownerId: uid, members: [uid], treasury: 0, points: {}, level: 0 };
                        clanOf[uid] = cid;
                        saveClans(); saveEcon();
                        return say(`🏰 Đã lập bang **${name}**! Mời thành viên bằng \`*clan moi @user\`, góp quỹ bằng \`*clan gop <tiền>\`.`);
                    }
                    if (!mine) return say('⚠️ Bạn chưa ở trong bang nào! Xem `*clan`.');
                    const isOwner = mine.ownerId === uid;
                    if (sub === 'moi' || sub === 'invite') {
                        if (!isOwner) return say('⛔ Chỉ chủ bang mới mời được thành viên!');
                        if (!target || target.bot) return say('⚠️ Cú pháp: `*clan moi @user`');
                        if (clanOf[target.id]) return say(`⚠️ **${target.username}** đã ở trong một bang!`);
                        if (mine.members.length >= clanMax(mine)) return say('⚠️ Bang đã đủ thành viên! Nâng cấp bang để tăng chỗ.');
                        const key = `${myId}:${target.id}`;
                        clanInvites.set(key, true);
                        setTimeout(() => clanInvites.delete(key), 120_000);
                        const row = new ActionRowBuilder().addComponents(
                            new ButtonBuilder().setCustomId(`clan:yes:${myId}:${target.id}`).setLabel('Gia nhập').setStyle(ButtonStyle.Success).setEmoji('🏰'),
                            new ButtonBuilder().setCustomId(`clan:no:${myId}:${target.id}`).setLabel('Từ chối').setStyle(ButtonStyle.Secondary)
                        );
                        return message.reply({ content: `🏰 <@${uid}> mời <@${target.id}> gia nhập bang **${mine.name}**! Bấm trong 2 phút:`, components: [row], allowedMentions: { users: [target.id] } });
                    }
                    if (sub === 'roi' || sub === 'leave') {
                        if (isOwner) return say('⚠️ Chủ bang không thể rời, hãy `*clan giaitan` hoặc để bang tiếp tục.');
                        mine.members = mine.members.filter(m => m !== uid);
                        delete clanOf[uid]; saveClans();
                        return say(`👋 Bạn đã rời bang **${mine.name}**.`);
                    }
                    if (sub === 'gop' || sub === 'donate') {
                        const amount = parseAmount(plain[1], me.coins);
                        if (!amount) return say('⚠️ Cú pháp: `*clan gop <số tiền>`');
                        if (amount > me.coins) return say(`❌ Bạn không đủ ${COIN_EMOJI}! Ví có **${fmt(me.coins)}**.`);
                        econCat = 'clan';
                        me.coins -= amount;
                        mine.treasury += amount;
                        mine.points[uid] = (mine.points[uid] || 0) + amount;
                        saveClans(); saveEcon();
                        return say(`🏰 Đã góp **${fmt(amount)}** ${COIN_EMOJI} vào quỹ bang **${mine.name}** (quỹ: ${fmt(mine.treasury)}).`);
                    }
                    if (sub === 'nangcap' || sub === 'upgrade') {
                        if (!isOwner) return say('⛔ Chỉ chủ bang mới nâng cấp được!');
                        if (mine.level >= CLAN_MAX_LEVEL) return say('🏰 Bang đã đạt cấp tối đa!');
                        const cost = clanUpgradeCost(mine.level);
                        if (mine.treasury < cost) return say(`❌ Quỹ bang không đủ! Cần **${fmt(cost)}**, hiện có **${fmt(mine.treasury)}**.`);
                        mine.treasury -= cost; mine.level += 1; saveClans();
                        return say(`🏰 Bang **${mine.name}** lên **cấp ${mine.level}**! Buff chung: XP +${mine.level * 5}%, thưởng boss +${mine.level * 5}%, daily +${mine.level * 2}%.`);
                    }
                    if (sub === 'kick') {
                        if (!isOwner) return say('⛔ Chỉ chủ bang mới kick được!');
                        if (!target || target.id === uid || !mine.members.includes(target.id)) return say('⚠️ Cú pháp: `*clan kick @thành_viên`');
                        mine.members = mine.members.filter(m => m !== target.id);
                        delete clanOf[target.id]; saveClans();
                        return say(`👢 Đã kick **${target.username}** khỏi bang.`);
                    }
                    if (sub === 'giaitan' || sub === 'disband') {
                        if (!isOwner) return say('⛔ Chỉ chủ bang mới giải tán được!');
                        for (const m of mine.members) delete clanOf[m];
                        const refund = mine.treasury;
                        delete clanDB[myId];
                        if (refund > 0) { econCat = 'clan'; me.coins += refund; }
                        saveClans(); saveEcon();
                        return say(`🏚️ Đã giải tán bang **${mine.name}**.${refund ? ` Quỹ **${fmt(refund)}** ${COIN_EMOJI} được trả về ví chủ bang.` : ''}`);
                    }
                    return say('⚠️ Lệnh bang: `info`, `top`, `tao <tên>`, `moi @user`, `roi`, `gop <tiền>`, `nangcap`, `kick @user`, `giaitan`.');
                }

                // *profile [@user]
                case 'profile': case 'hoso': {
                    const t = (target && !target.bot) ? target : message.author;
                    const d = eco(t.id);
                    bankTick(d);
                    const lv = (levelDB[message.guild.id] || {})[t.id] || { xp: 0, level: 0 };
                    const best = Object.keys(d.zoo).filter(e => ANIMAL_INFO[e]).sort((a, b) => ANIMAL_INFO[b].power - ANIMAL_INFO[a].power)[0];
                    const team = teamOf(d), power = team.reduce((s, x) => s + x.power, 0) + (d.powerBonus || 0);
                    const net = d.coins + d.bank + portfolioValue(d) + d.deposits.reduce((s, x) => s + x.amount, 0);
                    const st = d.stats || {};
                    const cl = clanDB[clanOf[t.id]];
                    // Thẻ sinh viên dạng ảnh; thiếu @napi-rs/canvas thì dùng embed bên dưới
                    try {
                        const card = studentCardData(t, d, lv, cl, net);
                        const png = await renderStudentCard(card, await fetchAvatar(t));
                        if (png) {
                            const cardEmbed = new EmbedBuilder().setColor(0x5865F2).setTitle(`🎓 Thẻ sinh viên • ${t.username}`)
                                .setDescription(`**${card.major}** • Cấp ${card.level} • GPA ${card.gpa} (${card.rank}) • Hạnh kiểm ${card.conduct}`)
                                .setImage('attachment://thesinhvien.png');
                            return message.reply({ embeds: [cardEmbed], files: [new AttachmentBuilder(png, { name: 'thesinhvien.png' })], allowedMentions: { parse: [] } });
                        }
                    } catch (e) { console.error('[thẻ sinh viên lỗi]', e.message); }
                    const pEmbed = new EmbedBuilder().setColor(0x5865F2).setTitle(`👤 Hồ sơ ${t.username}`)
                        .setThumbnail(t.displayAvatarURL ? t.displayAvatarURL() : null)
                        .addFields(
                            { name: '💰 Tài sản', value: `Ví: **${fmt(d.coins)}**\nNgân hàng: **${fmt(d.bank)}**\nTổng: **${fmt(net)}** ${COIN_EMOJI}`, inline: true },
                            { name: '⭐ Cấp độ', value: `Cấp **${lv.level}**\n${lv.xp}/${xpFor(lv.level)} XP`, inline: true },
                            { name: '💍 Gia đình', value: `${d.spouse ? `<@${d.spouse}>` : 'Độc thân'}\n🏰 ${cl ? cl.name : 'Chưa vào bang'}`, inline: true },
                            { name: '🐾 Thú mạnh nhất', value: best ? `${ANIMAL_INFO[best].rarity.emoji}${best} • ⚡ đội hình **${power}**` : 'Chưa có thú', inline: true },
                            { name: '📋 Hồ sơ vi phạm', value: `Nộp thuế: **${st.tax || 0}** lần\nBị công an bắt: **${st.arrests || 0}** lần\nVào tù: **${st.jails || 0}** lần\nCướp thành công: **${st.robs || 0}**`, inline: true },
                            { name: '📑 Tình trạng', value: (d.loan ? `Đang nợ **${fmt(loanTotal(d.loan))}**` : 'Không nợ') + (jailLeft(d) ? `\n⛓️ Đang ở tù ${jailLeft(d)}s` : '') + (d.deposits.length ? `\n🏦 ${d.deposits.length} sổ tiết kiệm` : ''), inline: true }
                        );
                    return message.reply({ embeds: [pEmbed], allowedMentions: { parse: [] } });
                }

                // *lixi <tổng tiền> <số người> [chia]
                case 'lixi': {
                    const total = parseAmount(plain[0], 0), n = parseInt(plain[1], 10);
                    const equal = ['chia', 'deu', 'equal'].includes(norm(plain[2] || ''));
                    if (!total || !n) return say('⚠️ Cú pháp: `*lixi <tổng tiền> <số người> [chia]`. Ví dụ: `*lixi 5000 5` (ngẫu nhiên) hoặc `*lixi 5000 5 chia` (chia đều)');
                    if (n < 2 || n > 20) return say('⚠️ Số người nhận từ 2 đến 20!');
                    if (total > 1_000_000 || total < n * 10) return say(`⚠️ Tổng tiền từ **${n * 10}** (mỗi người tối thiểu 10) đến **1,000,000** ${COIN_EMOJI}!`);
                    if (total > me.coins) return say(`❌ Bạn không đủ ${COIN_EMOJI}! Ví có **${fmt(me.coins)}**.`);
                    let amounts;
                    if (equal) {
                        amounts = Array(n).fill(Math.floor(total / n));
                        amounts[0] += total - amounts.reduce((a, b) => a + b, 0);
                    } else {
                        const w = Array.from({ length: n }, () => Math.random() + 0.2), sw = w.reduce((a, b) => a + b, 0);
                        amounts = w.map(x => Math.max(1, Math.floor(total * x / sw)));
                        const diff = total - amounts.reduce((a, b) => a + b, 0);
                        amounts[amounts.indexOf(Math.max(...amounts))] += diff;
                    }
                    holdBet(me, total);
                    saveEcon();
                    const g = { id: ++lixiSeq, senderId: message.author.id, total, n, mode: equal ? 'equal' : 'random', amounts, claimed: new Map(), endAt: Date.now() + 300_000, msg: null, edit: null };
                    lixiGames.set(g.id, g);
                    g.timer = setTimeout(() => finishLixi(g), 300_000);
                    g.msg = await message.reply(lixiPayload(g));
                    return;
                }

                // *addcoin @user <số tiền>  (chỉ Owner trong OWNERS_ID)
                    case 'addcoin': {
                        if (!ownersList.includes(message.author.id)) return say('⛔ Chỉ **Owner** mới được dùng lệnh này!');
                        if (!target) return say('⚠️ Cú pháp: `*addcoin @user <số tiền>`');
                        if (target.bot) return say('❌ Không thể cho tiền bot!');
                        const amount = parseAmount(plain[0], 0);
                        if (!amount || amount > 1e12) return say('⚠️ Số tiền không hợp lệ! Ví dụ: `*addcoin @user 100000`');
                        const d = eco(target.id);
                        d.coins += amount;
                        saveEcon();
                        return say(`✅ Đã cộng **${fmt(amount)}** ${COIN_EMOJI} cho **${target.username}**. Số dư mới: **${fmt(d.coins)}**.`);
                    }
                }
            } finally {
                if (coinUsed) taxCheck(message, me);
                if (gambled) policeCheck(message, me);
            }
            return;
        }

        if (command === 'confession') {
            if (!message.member.permissions.has(PermissionsBitField.Flags.ManageChannels)) {
                return message.reply('⛔ Bạn không có quyền **Manage Channels** để dùng lệnh này!');
            }
            const gid = message.guild.id;

            if ((args[0] || '').toLowerCase() === 'off') {
                if (!confDB[gid]) return message.reply('⚠️ Server này chưa bật confession!');
                delete confDB[gid];
                saveConf();
                return message.reply('🔕 Đã tắt confession. Kênh cũ vẫn còn, bạn có thể xóa thủ công.');
            }

            const intro = new EmbedBuilder()
                .setColor(0x9B59B6)
                .setTitle('💌 Confession ẩn danh')
                .setDescription('Bấm nút **✍️ Gửi confession** bên dưới, viết nội dung rồi gửi. Bot sẽ đăng lên đây và **không ai biết bạn là ai**.');

            let ch = confDB[gid] ? await message.guild.channels.fetch(confDB[gid].channelId).catch(() => null) : null;
            const existed = !!ch;
            if (!ch) {
                if (!message.guild.members.me.permissions.has(PermissionsBitField.Flags.ManageChannels)) {
                    return message.reply('❌ Bot không có quyền **Manage Channels** để tạo kênh!');
                }
                ch = await message.guild.channels.create({
                    name: 'confession',
                    type: ChannelType.GuildText,
                    topic: 'Bấm nút ✍️ bên dưới để gửi confession ẩn danh.',
                    permissionOverwrites: [
                        {
                            id: message.guild.roles.everyone.id,
                            allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.ReadMessageHistory],
                            deny: [PermissionsBitField.Flags.SendMessages]
                        },
                        {
                            id: client.user.id,
                            allow: [
                                PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages,
                                PermissionsBitField.Flags.EmbedLinks, PermissionsBitField.Flags.ReadMessageHistory
                            ]
                        }
                    ]
                });
            }

            // Gỡ nút ở tin cũ (nếu có) rồi đăng nút mới
            const old = confDB[gid] && confDB[gid].lastMessageId;
            if (old) ch.messages.fetch(old).then(m => m.edit({ components: [] })).catch(() => {});
            const panel = await ch.send({ embeds: [intro], components: [confRow('Gửi confession')] });
            confDB[gid] = { channelId: ch.id, count: (confDB[gid] && confDB[gid].count) || 0, lastMessageId: panel.id };
            saveConf();
            return message.reply(existed
                ? `🔄 Đã đăng lại nút gửi confession ở ${ch}.`
                : `✅ Đã tạo kênh ${ch} có nút gửi confession. Mọi người chỉ cần bấm nút, không cần gõ lệnh.`);
        }

        // Xóa tin nhắn: *clear [số lượng]
        if (command === 'clear' || command === 'xoa') {
            if (!message.member.permissions.has(PermissionsBitField.Flags.ManageMessages)) {
                return message.reply('⛔ Bạn không có quyền **Manage Messages** để dùng lệnh này!');
            }
            if (!message.channel.permissionsFor(message.guild.members.me)?.has(PermissionsBitField.Flags.ManageMessages)) {
                return message.reply('❌ Bot không có quyền **Manage Messages** trong kênh này!');
            }
            const deleteCount = parseInt(args[0], 10);
            if (!deleteCount || deleteCount < 1 || deleteCount > 99) {
                return message.reply('⚠️ Vui lòng nhập số lượng tin nhắn muốn xóa từ `1` đến `99`! Ví dụ: `*clear 10`');
            }

            // +1 để xóa luôn tin nhắn lệnh; true = bỏ qua tin cũ hơn 14 ngày
            const deleted = await message.channel.bulkDelete(deleteCount + 1, true);
            const msg = await message.channel.send(`🧹 Đã xóa thành công **${Math.max(deleted.size - 1, 0)}** tin nhắn.`);
            setTimeout(() => msg.delete().catch(() => {}), 3000);
            return;
        }

        // Cảnh cáo thành viên: *warn @user [lý do]
        if (command === 'warn') {
            if (!message.member.permissions.has(PermissionsBitField.Flags.ModerateMembers)) {
                return message.reply('⛔ Bạn không có quyền **Moderate Members**!');
            }
            const member = message.mentions.members.first();
            if (!member) return message.reply('⚠️ Hãy tag thành viên cần cảnh cáo! Ví dụ: `*warn @user Spam`');
            if (member.user.bot) return message.reply('❌ Không thể cảnh cáo bot.');
            if (member.id === message.author.id) return message.reply('❌ Bạn không thể tự cảnh cáo chính mình.');
            if (
                message.guild.ownerId !== message.author.id &&
                member.roles.highest.position >= message.member.roles.highest.position
            ) {
                return message.reply('❌ Bạn không thể cảnh cáo người có chức vụ cao hơn hoặc ngang bằng bạn.');
            }

            const reason = (args.slice(1).join(' ') || 'Không có lý do').slice(0, 500);
            const list = addWarn(message.guild.id, member.id, {
                reason, by: message.author.id, at: Date.now()
            });

            // Nhắn riêng cho người bị cảnh cáo (bỏ qua nếu họ khóa DM)
            member.send(`⚠️ Bạn đã bị cảnh cáo ở **${message.guild.name}** (lần ${list.length}). Lý do: ${reason}`).catch(() => {});

            return message.reply({
                content: `⚠️ Đã cảnh cáo **${member.user.tag}** (lần **${list.length}**). Lý do: *${reason}*`,
                allowedMentions: { parse: [] }
            });
        }

        // Xem cảnh cáo: *warns [@user]
        if (command === 'warns') {
            const target = message.mentions.members.first() || message.member;
            if (
                target.id !== message.author.id &&
                !message.member.permissions.has(PermissionsBitField.Flags.ModerateMembers)
            ) {
                return message.reply('⛔ Bạn chỉ được xem cảnh cáo của chính mình!');
            }
            const list = getWarns(message.guild.id, target.id);
            if (list.length === 0) {
                return message.reply({ content: `✅ **${target.user.tag}** chưa có cảnh cáo nào.`, allowedMentions: { parse: [] } });
            }
            const lines = list.slice(-10).map((w, i) => {
                const n = list.length - Math.min(list.length, 10) + i + 1;
                return `**${n}.** ${w.reason} — <@${w.by}> (<t:${Math.floor(w.at / 1000)}:d>)`;
            });
            const warnEmbed = new EmbedBuilder()
                .setColor(0xFEE75C)
                .setTitle(`⚠️ Cảnh cáo của ${target.user.tag} (${list.length})`)
                .setDescription(lines.join('\n'))
                .setFooter({ text: list.length > 10 ? 'Chỉ hiển thị 10 cảnh cáo gần nhất' : '[1701winzrx]' });
            return message.reply({ embeds: [warnEmbed], allowedMentions: { parse: [] } });
        }

        // Xóa cảnh cáo: *clearwarns @user
        if (command === 'clearwarns' || command === 'unwarn') {
            if (!message.member.permissions.has(PermissionsBitField.Flags.ModerateMembers)) {
                return message.reply('⛔ Bạn không có quyền **Moderate Members**!');
            }
            const member = message.mentions.members.first();
            if (!member) return message.reply('⚠️ Hãy tag thành viên! Ví dụ: `*clearwarns @user`');
            clearWarns(message.guild.id, member.id);
            return message.reply({ content: `🧽 Đã xóa toàn bộ cảnh cáo của **${member.user.tag}**.`, allowedMentions: { parse: [] } });
        }

        // Kick thành viên: *kick @user [lý do]
        if (command === 'kick') {
            if (!message.member.permissions.has(PermissionsBitField.Flags.KickMembers)) {
                return message.reply('⛔ Bạn không có quyền **Kick Members**!');
            }
            const member = message.mentions.members.first();
            if (!member) return message.reply('⚠️ Hãy tag thành viên cần kick! Ví dụ: `*kick @user Vi pham noi quy`');
            if (member.id === message.author.id) return message.reply('❌ Bạn không thể tự kick chính mình.');
            if (
                message.guild.ownerId !== message.author.id &&
                member.roles.highest.position >= message.member.roles.highest.position
            ) {
                return message.reply('❌ Bạn không thể kick người có chức vụ cao hơn hoặc ngang bằng bạn.');
            }
            if (!member.kickable) return message.reply('❌ Tôi không thể kick người này (Họ có chức vụ cao hơn hoặc ngang bằng bot).');

            const reason = args.slice(1).join(' ') || 'Không có lý do';
            await member.kick(`${reason} (bởi ${message.author.tag})`);
            return message.reply({
                content: `👢 Đã kick thành công **${member.user.tag}**. Lý do: *${reason}*`,
                allowedMentions: { parse: [] }
            });
        }

        // Ban thành viên: *ban @user [lý do]
        if (command === 'ban') {
            if (!message.member.permissions.has(PermissionsBitField.Flags.BanMembers)) {
                return message.reply('⛔ Bạn không có quyền **Ban Members**!');
            }
            const member = message.mentions.members.first();
            if (!member) return message.reply('⚠️ Hãy tag thành viên cần ban! Ví dụ: `*ban @user Spam`');
            if (member.id === message.author.id) return message.reply('❌ Bạn không thể tự ban chính mình.');
            if (
                message.guild.ownerId !== message.author.id &&
                member.roles.highest.position >= message.member.roles.highest.position
            ) {
                return message.reply('❌ Bạn không thể ban người có chức vụ cao hơn hoặc ngang bằng bạn.');
            }
            if (!member.bannable) return message.reply('❌ Tôi không thể ban người này.');

            const reason = args.slice(1).join(' ') || 'Không có lý do';
            await member.ban({ reason: `${reason} (bởi ${message.author.tag})` });
            return message.reply({
                content: `🔨 Đã ban thành công **${member.user.tag}**. Lý do: *${reason}*`,
                allowedMentions: { parse: [] }
            });
        }

        if (command === 'cmd' || command === 'run') {
            if (!primaryOwner || message.author.id !== primaryOwner) {
                return message.reply('⛔ **Từ chối truy cập!** Chỉ Chủ sở hữu chính (Admin 1) mới được chạy lệnh `[1701winzrx]> cmd`.');
            }

            const cmdString = args.join(' ');
            if (!cmdString) {
                return message.reply('⚠️ Nhập lệnh cần chạy! Ví dụ: `*cmd ls -la` hoặc `*cmd node -v`');
            }

            console.log(rainbowText(`[1701winzrx]> Executing: ${cmdString}`));

            exec(cmdString, { timeout: 15000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
                let output = '';
                if (error) output += `[ERROR]\n${error.message}\n`;
                if (stderr) output += `[STDERR]\n${stderr}\n`;
                if (stdout) output += `${stdout}`;
                if (!output) output = 'Lệnh đã thực thi thành công (Không có dữ liệu trả về).';

                // Tránh output chứa ``` làm vỡ code block
                output = output.replace(/```/g, "'''");
                if (output.length > 1900) {
                    output = output.substring(0, 1900) + '\n... [Đã cắt bớt do quá dài]';
                }

                message.reply({
                    content: `**\`[1701winzrx]>\`**\n\`\`\`bash\n${output}\n\`\`\``,
                    allowedMentions: { parse: [] }
                }).catch(console.error);
            });
        }
    } catch (err) {
        console.error('[messageCreate error]', err);
        message.reply(`❌ Lỗi: \`${err.message}\``).catch(() => {});
    }
});

client.on(Events.InteractionCreate, async i => {
    try {
        const ephemeral = content => i.reply({ content, flags: MessageFlags.Ephemeral });

        // Bấm nút -> mở form nhập
        if (i.isButton() && i.customId === 'conf:new') {
            if (!confDB[i.guildId]) return ephemeral('⚠️ Confession đã bị tắt ở server này.');
            return i.showModal(confModal());
        }

        // Gửi form -> đăng ẩn danh
        if (i.isModalSubmit() && i.customId === 'conf:submit') {
            const conf = confDB[i.guildId];
            const ch = conf ? await i.guild.channels.fetch(conf.channelId).catch(() => null) : null;
            if (!ch) return ephemeral('⚠️ Kênh confession không còn. Admin hãy dùng `*confession` để tạo lại.');

            const text = i.fields.getTextInputValue('content').trim();
            if (text.length < 5) return ephemeral('⚠️ Confession quá ngắn!');

            const wait = onCooldown(i.user.id, 'confess', 30_000);
            if (wait) return ephemeral(`⏳ Chờ **${wait}s** nữa để gửi confession tiếp!`);

            conf.count += 1;
            try {
                const sent = await ch.send({
                    embeds: [new EmbedBuilder()
                        .setColor(0x9B59B6)
                        .setTitle(`📩 Confession #${conf.count}`)
                        .setDescription(text)
                        .setFooter({ text: 'Ẩn danh' })
                        .setTimestamp()],
                    components: [confRow('Bài tiếp theo')],
                    allowedMentions: { parse: [] }
                });
                // Chỉ bài mới nhất giữ nút: gỡ nút ở bài trước
                if (conf.lastMessageId) ch.messages.fetch(conf.lastMessageId).then(m => m.edit({ components: [] })).catch(() => {});
                conf.lastMessageId = sent.id;
                saveConf();
            } catch (e) {
                conf.count -= 1;
                console.error('[confession]', e.message);
                return ephemeral('❌ Bot không đăng được vào kênh confession (thiếu quyền?). Hãy báo admin.');
            }
            // Phản hồi chỉ mình bạn thấy
            return ephemeral(`✅ Đã gửi confession **#${conf.count}** ẩn danh!`);
        }
    } catch (e) {
        console.error('[interaction lỗi]', e);
    }
});

// Phông chữ cho thẻ sinh viên (Inter, giấy phép OFL, đã cắt gọn chỉ còn chữ tiếng Việt)
const CARD_FONT_REGULAR = (
    'T1RUTwAMAIAAAwBAQ0ZGILN4YV0AAADUAACQDEdERUYJ5AprAACa+AAAAFhHUE9Tr6pRzgAAm1AAACyoR1NVQuAz16IAAMf4AAABDE9TLzJwfTP6AACWDAAA' +
    'AGBjbWFwvMkWjwAAl+QAAAL0aGVhZDDb8nYAAJDgAAAANmhoZWEWhQwjAACV6AAAACRobXR4pDqMwgAAkRgAAATQbWF4cAE0UAAAAADMAAAABm5hbWUcGzU1' +
    'AACWbAAAAXhwb3N0/qcAjAAAmtgAAAAgAABQAAE0AAABAAQCAAEBAQ5JbnRlci1SZWd1bGFyAAEBAUT4jAD4jQH4jgwA+I8C+JAD+/AMA/cgDAQeSIKMj4uL' +
    'HkiCjI+LiwwHHPoX/SgcFKocCN0FHATXD48dAACQCBIcBs0RAHYCAAEABwAOABUAHAAjACoAMQA4AD8ARgBNAFQAWwBiAGkAcAB3AH4AhQCMAJMAowCpALAA' +
    'twC8AMMAygDRANgA3wDmAO0A9AD7AQIBCQEQARUBGwEiASkBMAE3AT4BRQFMAVIBWQFgAWcBbQF0AXsBggGJAZABlwGeAaUBrAGzAboBwQHHAc4B1QHcAeMB' +
    '6gHxAfgB/wIPAhUCHAIjAicCLAIzAjoCQQJIAk8CVgJdAmQCawJyAnkCgAKGAosCkgKZAqACpwKuArUCvALDAskC0ALXAt4C6wLzAvsDBQMMAxYDHAMgAyMD' +
    'TQN1A4IDh0FicmV2ZXVuaTFFQTB1bmkxRUEydW5pMUVBNHVuaTFFQTZ1bmkxRUE4dW5pMUVBQXVuaTFFQUN1bmkxRUFFdW5pMUVCMHVuaTFFQjJ1bmkxRUI0' +
    'dW5pMUVCNnVuaTFFQjh1bmkxRUJBdW5pMUVCQ3VuaTFFQkV1bmkxRUMwdW5pMUVDMnVuaTFFQzR1bmkxRUM2SWRpZXJlc2lzLmRvdWJsZUl0aWxkZXVuaTFF' +
    'Qzh1bmkxRUNBT2hvcm51bmkxRUNDdW5pMUVDRXVuaTFFRDB1bmkxRUQydW5pMUVENHVuaTFFRDZ1bmkxRUQ4dW5pMUVEQXVuaTFFREN1bmkxRURFdW5pMUVF' +
    'MHVuaTFFRTJVaG9yblV0aWxkZXVuaTFFRTR1bmkxRUU2dW5pMUVFOHVuaTFFRUF1bmkxRUVDdW5pMUVFRXVuaTFFRjBZZ3JhdmV1bmkxRUY0dW5pMUVGNnVu' +
    'aTFFRjhhYnJldmV1bmkxRUFGdW5pMUVCN3VuaTFFQjF1bmkxRUIzdW5pMUVCNXVuaTFFQTV1bmkxRUFEdW5pMUVBN3VuaTFFQTl1bmkxRUFCdW5pMUVBMXVu' +
    'aTFFQTNkY3JvYXR1bmkxRUI5dW5pMUVCQnVuaTFFQkR1bmkxRUJGdW5pMUVDMXVuaTFFQzN1bmkxRUM1dW5pMUVDN2lkaWVyZXNpcy5kb3VibGVpdGlsZGV1' +
    'bmkxRUM5dW5pMUVDQmxkb3RvaG9ybnVuaTFFQ0R1bmkxRUNGdW5pMUVEMXVuaTFFRDN1bmkxRUQ1dW5pMUVEN3VuaTFFRDl1bmkxRURCdW5pMUVERHVuaTFF' +
    'REZ1bmkxRUUxdW5pMUVFM3V0aWxkZXVob3JudW5pMDBCNXVuaTFFRTV1bmkxRUU3dW5pMUVFOXVuaTFFRUJ1bmkxRUVEdW5pMUVFRnVuaTFFRjF5Z3JhdmV1' +
    'bmkxRUY1dW5pMUVGN3VuaTFFRjlxdW90ZXJldmVyc2Vkb25lLnN1cHN0d28uc3Vwc3RocmVlLnN1cHN1bmkwMEEwYXJyb3dyaWdodERjcm9hdExkb3Q0LjBJ' +
    'bnRlciBVSSBhbmQgSW50ZXIgaXMgYSB0cmFkZW1hcmsgb2YgcnNtcy5Db3B5cmlnaHQgMjAxNiBUaGUgSW50ZXIgUHJvamVjdCBBdXRob3JzSW50ZXIgUmVn' +
    'dWxhckludGVyAAABACIAAK0AALAAAK4AAKsBAK8AAYcMAIoAACMBALEAACUBALUAALICAZQHACcDALgAAZwAALkAALYBAZ0CACsEALoAADAAAL0AAL8AAI0A' +
    'AaAAAL4AALsBAaELADEFAa0AAMQAAMECAa4HADcDAMUAAbYDADsAAEIAAMgAAboFAMkAAcAEAMoAAcUAAMsAAcYAAMwBAJAAAEMAAKIAAEQAAM4AAEUAAccA' +
    'AEYAANEBAM8BAcgHAEcDANUAAdABANYAANMBAdIBAEsCAdQAAE4BANcAAFAAANoAANwAAJMAAdUAANsAANgBAdYLAFEDAJUAAFUBAOAAAeICAOEAAN4BAeUG' +
    'AFcDAOMAAOIAAewDAFsAAJ0AAKcAAAUAAGEAAGQAAGIAABEJAAcAAAIAAGAAACAAAHsAAAkBADwAAD4AAFwAAF4AACEAAAQAAGcAABAAAF0AAKAAAD0AAA4A' +
    'AG8AAIkAAHQAAEEAAAgAAGgAAAMAAGkAAHcAAHUAAfAAAA0AAA8AAHkAABsBAHIAAGoAAHgAAB0AAB8AAB4AAAwAAKgAAJ8AAJwAAF8AAJcAAEAAAD8AAAsA' +
    'AKUAAKoAAKEAAIsAAI8AAHMAAGYAAfECAJsAAJ4AAKMAAAYAAH0AAHwAAIMAAIAAAIUAAAEAAfQBAJoAAfYBATQCAAEAAwBJANABTwGnAf8CbAMDA3oD4QRP' +
    'BM4FTQXiBogHFwefCCgIxgl2Cg4KYgrgC0cL4QwrDF0MoQzlDT4NsQ4FDl8Oyg81D6AQIRCzES4RWBHLEf8SFRJtEvgTIRNKE4gT1xQVFEsUjxTSFO0VYRWz' +
    'Fj4WoRdGF+MYhRkpGZ4aExqeGyEbrBxJHOYdmR5dHwofwCB2IUIiICLkIzEjuSQaJK0k0iUdJYcl5CZBJrQnQSfGKDEopCkgKZwqLirSK1wrkSwJLGIsmyzl' +
    'LS8tiC3pLlsuoy83L9wwoTF2MlwzMjQdNRo11TahN344SjksOh869TupPE49Cj3wPr4/nkAWQI5A7kGBQflCkUL8Q6hEJUSiRTRFwEZTRvdHm0g/SPlJxEp4' +
    'Ss1LbUu6S+1MQUzGTRJNNk1aTZNNzk4iTnFOrE7CTvlPdU/BUEdQpVFFUd1SdFMFU3RT41RpVOdVbFYDVppXR1gFWK1ZT1nxWqlbdFwlXJpdEF1RXdZeZl65' +
    'XwhfmWAiYJBg82FUYbViK2KaYxJjkmQSZKllUWXfZg5miGbdZy9nw2goaI1pAGl7agdqOmqRazNr8WxsbNltZm3Ibe9uUm7sby9vo3A1cFhxFHGmcmBylXLJ' +
    'c0pzy3QIdER0aXSPdQZ1dnZcdt93mnexd8d363gBeBV4KXhAeHN4h3iceLB41Xj6eSF5NnlLeWB5g3nmeil6XnqCerx69Hsae0B7Y3uVe9N8KHxrfLt81nzp' +
    'fQ59Yn4SftR/KH+qgAyAQIEXgT2BlIIUgqCDF4PohLKEyITehSKFN4V1hXiFe4XFhi2Gk4bP5A73Mr+LFfdeiwX3JPg0Bfj6iwX3Kfw0BfdciwX8uBwF0gX7' +
    'cIsF+x3+IBX098IFq+e59yLK93AIyvtst/serycI9wD7wgUO9zK/ixX3XosF9yT4NAX4+osF9yn8NAX3XIsF/LgcBdIF+3CLBfsd/iAV9PfCBavnufciyvdw' +
    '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' +
    'Bfji91cV7YvF3Y/3Egj7D4sFhFF7dGqLCEiLReAjiwggi1gzh/sMCPcSiwWNspuzrosIvovoOO6LCA5z90iLFfopiwWL9zwF/WuLBYv4iAX5MYsFi/c8Bf0x' +
    'iwWL+HoF+WKLBYv3PAX+IIsF99b3HBX3JPdDBfci+0MF90eLBYuUBfuA958F+z+LBft/+58Fi4IF+Fz3/RX3J4sF91b3qAX7XYsFDnP3SIsV+imLBYv3PAX9' +
    'a4sFi/iIBfkxiwWL9zwF/TGLBYv4egX5YosFi/c8Bf4giwX31vccFfck90MF9yL7QwX3R4sFi5QF+4D3nwX7P4sF+3/7nwWLggX4jff9FfcoiwX7IPeoBftd' +
    'iwUOc/dIixX6KYsFi/c8Bf1riwWL+IgF+TGLBYv3PAX9MYsFi/h6BfliiwWL9zwF/iCLBffW9xwV9yT3QwX3IvtDBfdHiwWLlAX7gPefBfs/iwX7f/ufBYuC' +
    'Bfjf9/0Vuc8F1vcDWOz7OYsI+x+LBYv7CgX3H4sFpouVgHxvCEz7CwUOc/dIixX6KYsFi/c8Bf1riwWL+IgF+TGLBYv3PAX9MYsFi/h6BfliiwWL9zwF/iCL' +
    'BffW9xwV9yT3QwX3IvtDBfdHiwWLlAX7gPefBfs/iwX7f/ufBYuCBfhW+BkV7YvF3Y/3Egj7D4sFhFF7dGqLCEiLReAjiwggi1gzh/sMCPcSiwWNspuzrosI' +
    'vovoOO6LCA5z90iLFfopiwWL9zwF/WuLBYv4iAX5MYsFi/c8Bf0xiwWL+HoF+WKLBYv3PAX+IIsF98/3OBX3JPdDBfci+0MF90eLBYuUBfuA958F+z+LBft/' +
    '+58Fi4IF99gc9+UV0IvEwIvNCIvNUsBGiwhHi1JWi0kIi0nEVs+LCA5d90iLFfdSiwWL+RgF+ReLBYv3PAX9F4sFi/iSBflbiwWL9zwF/hmLBQ73pfmpdxX3' +
    '94v3lPeAi/gGCIv3NwX80IsFi/s6BfgWiwWG+5r7P/s5+42LCPumi/tk92SL+BAIi/gT92X3Y/eaiwj3Z4v3I/sMyPtTCPdYiwVV97X7h/da+8+LCPwSi/ul' +
    '+7mL/G0Ii/xr96H7ufgiiwgO95/3SIsV91KLBYv5OgX5oosFi/06BfdSiwWLHAXSBftSiwWL/RgF/aKLBYv5GAX7UosFDv1V+AYcBdIV+1KLBYsc+i4F91KL' +
    'BQ79VfgGHAXSFftSiwWLHPouBfdSiwX7xRwGiRXMi8DBi8wIi8xWwEqLCEmLVlaLSgiLSsBVzYsI+DmLFcyLwMGLzAiLzFbASosISYtWVotKCItKwFXNiwgO' +
    '+y/4BhwF0hX7UosFixz6LgX3UosF+LocBdIV+1KLBYsc+i4F91KLBf20HAaJFcyLwMGLzAiLzFbASosISYtWVotKCItKwFXNiwj4OIsVzIvAwYvMCIvMVsBK' +
    'iwhJi1ZWi0oIi0rAVc2LCPg4ixXMi8DBi8wIi8xWwEqLCEmLVlaLSgiLSsBVzYsIDv1V+AYcBdIV+1KLBYsc+i4F91KLBfs6HAZkFfcoiwX7IPe6BftdiwUO' +
    '/VX4BhwF0hX7UosFixz6LgX3UosF+0IcBmQV9yeLBfdW97oF+12LBQ79VfgGHAXSFftSiwWLHPouBfdSiwX7gxwGdhX3JPdDBfci+0MF90eLBYuUBfuA958F' +
    '+z+LBft/+58Fi4IFDv1V+AYcBdIV+1KLBYsc+i4F91KLBa8cBpUV7YvF3Y/3Egj7D4sFhFF7dGqLCEiLReAjiwggi1gzh/sMCPcSiwWNspuzrosIvovoOO6L' +
    'CA79VfgGHAXSFftSiwWLHPouBfdSiwVnHAZkFcHhBdL3BVzq+zmLCPsfiwWL+woF9x+LBaaLlH99cAhE+x0FDv1V+AYcBdIV+1KLBYsc+i4F91KLBS/8ORXQ' +
    'i8TAi80Ii81SwEaLCEeLUlaLSQiLScRWz4sIDjX4tXcV95uL90n3NIv3sgiL+rwF+1KLBYv+vAWL+0olKvssiwj7LYsl7Iv3SgiL2wX7UosFizsFi/uy90r7' +
    'NPebiwgO9w33SIsV91KLBYv4fQX3a/d3BfiR/WAF93WLBfzv+eEF+O75GQX7jYsF/FH8dQUwKTgpOCAIjvemBYv4kgX7UosFDir3SIsV+gSLBYv3PAX9RosF' +
    'ixwFKgX7UosFDvjn90iLFfdJiwWL+ecFi/cHh/dEiPciCMb7Q8X7Qqw3CPfm/ecF9zmLBffh+ecFreLJ90fB9z4Ih/sviPs/i/sCCIv95wX3T4sFixwF0gX7' +
    'o4sF+/7+QAVuQF37J2j7CQho9w1c9yZv0wj8A/pABfuiiwUO97T3SIsV91OLBYv55gWL04T3KYP3Uwj3CPtjxCfPIAj4sP3kBfd2iwWLHAXSBftSiwWL/iYF' +
    'izuM+xOX+yQIR/cbR/cGY8oI/PL6TQX7dIsFDve090iLFfdTiwWL+eYFi9OE9ymD91MI9wj7Y8QnzyAI+LD95AX3dosFixwF0gX7UosFi/4mBYs7jPsTl/sk' +
    'CEf3G0f3BmPKCPzy+k0F+3SLBfln91cV7YvF3Y/3Egj7D4sFhFF7dGqLCEiLReAjiwggi1gzh/sMCPcSiwWNspuzrosIvovoOO6LCA73y/mkdxX4Eov3qve4' +
    'i/hsCIv4bfuq97n8EosI/BKL+6z7uYv8bQiL/Gz3rPu4+BKLCIv3RBX7oIv7Zfdki/gQCIv4Evdl92T3oIsI956L92X7Y4v8EwiL/BH7Zftj+56LCA73y/mk' +
    'dxX4Eov3qve4i/hsCIv4bfuq97n8EosI/BKL+6z7uYv8bQiL/Gz3rPu4+BKLCIv3RBX7oIv7Zfdki/gQCIv4Evdl92T3oIsI956L92X7Y4v8EwiL/BH7Zftj' +
    '+56LCPtmHAXtFcyLwMGLzAiLzFbASosISYtWVotKCItKwFXNiwj4OYsVzIvAwYvMCIvMVsBKiwhJi1ZWi0oIi0rAVc2LCA73y/mkdxX4Eov3qve4i/hsCIv4' +
    'bfuq97n8EosI/BKL+6z7uYv8bQiL/Gz3rPu4+BKLCIv3RBX7oIv7Zfdki/gQCIv4Evdl92T3oIsI956L92X7Y4v8EwiL/BH7Zftj+56LCPcXHAX5Fe2Lxd2P' +
    '9xII+w+LBYRRe3RqiwhIi0XgI4sIIItYM4f7DAj3EosFjbKbs66LCL6L6DjuiwgO98v5pHcV+BKL96r3uIv4bAiL93xI91H7BfcYCPP3KQX7FuUFL/sZBSXR' +
    '+xCw+xyLCPwSi/us+7mL/G0Ii/t8zvtQ9wb7GAgk+ygF9xYxBef3GAXxRvcQZvcciwj8B/gGFUjsZPcYi/c5CIv4Evdl92T3oIsI64vjcNVXCPuW/t8VK4sy' +
    'pkG/CPkJ+hwFzSqy+xmL+zkIi/wR+2X7Y/ueiwgO98X5pHcV+BKL96r3uIv4bAiL950092X7JPcYCJyInYqfiwj3BovDw4v3BgiL90oF+z6LBYv7UgWLgISE' +
    'gIsI++CLnZ77JYwIiYuIi4mLCIqLi4uKiwiLi4qLiosI/BCJ+6r7uYv8awiL/Gz3rPu4+BKLCIv3RBX7oIv7Zfdki/gQCIv4Evdl92T3oIsI956L92X7Y4v8' +
    'EwiL/BH7Zftj+56LCA73y/mkdxX4Eov3qve4i/hsCIv4bfuq97n8EosI/BKL+6z7uYv8bQiL/Gz3rPu4+BKLCIv3RBX7oIv7Zfdki/gQCIv4Evdl92T3oIsI' +
    '956L92X7Y4v8EwiL/BH7Zftj+56LCEQcBcgV9yiLBfsg97oF+12LBQ73y/mkdxX4Eov3qve4i/hsCIv4bfuq97n8EosI/BKL+6z7uYv8bQiL/Gz3rPu4+BKL' +
    'CIv3RBX7oIv7Zfdki/gQCIv4Evdl92T3oIsI956L92X7Y4v8EwiL/BH7Zftj+56LCDwcBcgV9yeLBfdW97oF+12LBQ73y/mkdxX4Eov3qve4i/hsCIv4bfuq' +
    '97n8EosI/BKL+6z7uYv8bQiL/Gz3rPu4+BKLCIv3RBX7oIv7Zfdki/gQCIv4Evdl92T3oIsI956L92X7Y4v8EwiL/BH7Zftj+56LCPskHAXaFfck90MF9yL7' +
    'QwX3R4sFi5QF+4D3nwX7P4sF+3/7nwWLggUO98v5pHcV+BKL96r3uIv4bAiL+G37qve5/BKLCPwSi/us+7mL/G0Ii/xs96z7uPgSiwiL90QV+6CL+2X3ZIv4' +
    'EAiL+BL3Zfdk96CLCPeei/dl+2OL/BMIi/wR+2X7Y/ueiwiO/NUV0IvEwIvNCIvNUsBGiwhHi1JWi0kIi0nEVs+LCA73y/mkdxX4Eov3qve4i/hsCIv4bfuq' +
    '97n8EosI/BKL+6z7uYv8bQiL/Gz3rPu4+BKLCIv3RBX7oIv7Zfdki/gQCIv4Evdl92T3oIsI956L92X7Y4v8EwiL/BH7Zftj+56LCMYcBcgVweEF0vcFXOr7' +
    'OYsI+x+LBYv7CgX3H4sFpouUf31wCET7HQUO98v5pHcV+BKL96r3uIv4bAiL+G37qve5/BKLCPwSi/us+7mL/G0Ii/xs96z7uPgSiwiL90QV+6CL+2X3ZIv4' +
    'EAiL+BL3Zfdk96CLCPeei/dl+2OL/BMIi/wR+2X7Y/ueiwj7HRwFvhX3JPdDBfci+0MF90eLBYuUBfuA958F+z+LBft/+58Fi4IF+Fz3/RX3J4sF91b3qAX7' +
    'XYsFDvfL+aR3FfgSi/eq97iL+GwIi/ht+6r3ufwSiwj8Eov7rPu5i/xtCIv8bPes+7j4EosIi/dEFfugi/tl92SL+BAIi/gS92X3ZPegiwj3nov3Zftji/wT' +
    'CIv8Eftl+2P7nosI+x0cBb4V9yT3QwX3IvtDBfdHiwWLlAX7gPefBfs/iwX7f/ufBYuCBfiN9/0V9yiLBfsg96gF+12LBQ73y/mkdxX4Eov3qve4i/hsCIv4' +
    'bfuq97n8EosI/BKL+6z7uYv8bQiL/Gz3rPu4+BKLCIv3RBX7oIv7Zfdki/gQCIv4Evdl92T3oIsI956L92X7Y4v8EwiL/BH7Zftj+56LCPsdHAW+Ffck90MF' +
    '9yL7QwX3R4sFi5QF+4D3nwX7P4sF+3/7nwWLggX43/f9FbnPBdb3A1js+zmLCPsfiwWL+woF9x+LBaaLlYB8bwhM+wsFDvfL+aR3FfgSi/eq97iL+GwIi/ht' +
    '+6r3ufwSiwj8Eov7rPu5i/xtCIv8bPes+7j4EosIi/dEFfugi/tl92SL+BAIi/gS92X3ZPegiwj3nov3Zftji/wTCIv8Eftl+2P7nosI+x0cBb4V9yT3QwX3' +
    'IvtDBfdHiwWLlAX7gPefBfs/iwX7f/ufBYuCBfhW+BkV7YvF3Y/3Egj7D4sFhFF7dGqLCEiLReAjiwggi1gzh/sMCPcSiwWNspuzrosIvovoOO6LCA73y/mk' +
    'dxX4Eov3qve4i/hsCIv4bfuq97n8EosI/BKL+6z7uYv8bQiL/Gz3rPu4+BKLCIv3RBX7oIv7Zfdki/gQCIv4Evdl92T3oIsI956L92X7Y4v8EwiL/BH7Zftj' +
    '+56LCPskHAXaFfck90MF9yL7QwX3R4sFi5QF+4D3nwX7P4sF+3/7nwWLggX32Bz35RXQi8TAi80Ii81SwEaLCEeLUlaLSQiLScRWz4sIDvfF+aR3FfgSi/eq' +
    '97iL+GwIi/edNPdl+yT3GAiciJ2Kn4sI9waLw8OL9wYIi/dKBfs+iwWL+1IFi4CEhICLCPvgi52e+yWMCImLiIuJiwiKi4uLiosIi4uKi4qLCPwQifuq+7mL' +
    '/GsIi/xs96z7uPgSiwiL90QV+6CL+2X3ZIv4EAiL+BL3Zfdk96CLCPeei/dl+2OL/BMIi/wR+2X7Y/ueiwg8HAXIFfcniwX3Vve6BftdiwUO98X5pHcV+BKL' +
    '96r3uIv4bAiL950092X7JPcYCJyInYqfiwj3BovDw4v3BgiL90oF+z6LBYv7UgWLgISEgIsI++CLnZ77JYwIiYuIi4mLCIqLi4uKiwiLi4qLiosI/BCJ+6r7' +
    'uYv8awiL/Gz3rPu4+BKLCIv3RBX7oIv7Zfdki/gQCIv4Evdl92T3oIsI956L92X7Y4v8EwiL/BH7Zftj+56LCEQcBcgV9yiLBfsg97oF+12LBQ73xfmkdxX4' +
    'Eov3qve4i/hsCIv3nTT3Zfsk9xgInIidip+LCPcGi8PDi/cGCIv3SgX7PosFi/tSBYuAhISAiwj74IudnvsljAiJi4iLiYsIiouLi4qLCIuLiouKiwj8EIn7' +
    'qvu5i/xrCIv8bPes+7j4EosIi/dEFfugi/tl92SL+BAIi/gS92X3ZPegiwj3nov3Zftji/wTCIv8Eftl+2P7nosIxhwFyBXB4QXS9wVc6vs5iwj7H4sFi/sK' +
    'BfcfiwWmi5R/fXAIRPsdBQ73xfmkdxX4Eov3qve4i/hsCIv3nTT3Zfsk9xgInIidip+LCPcGi8PDi/cGCIv3SgX7PosFi/tSBYuAhISAiwj74IudnvsljAiJ' +
    'i4iLiYsIiouLi4qLCIuLiouKiwj8EIn7qvu5i/xrCIv8bPes+7j4EosIi/dEFfugi/tl92SL+BAIi/gS92X3ZPegiwj3nov3Zftji/wTCIv8Eftl+2P7nosI' +
    '9xccBfkV7YvF3Y/3Egj7D4sFhFF7dGqLCEiLReAjiwggi1gzh/sMCPcSiwWNspuzrosIvovoOO6LCA73xfmkdxX4Eov3qve4i/hsCIv3nTT3Zfsk9xgInIid' +
    'ip+LCPcGi8PDi/cGCIv3SgX7PosFi/tSBYuAhISAiwj74IudnvsljAiJi4iLiYsIiouLi4qLCIuLiouKiwj8EIn7qvu5i/xrCIv8bPes+7j4EosIi/dEFfug' +
    'i/tl92SL+BAIi/gS92X3ZPegiwj3nov3Zftji/wTCIv8Eftl+2P7nosIjvzVFdCLxMCLzQiLzVLARosIR4tSVotJCItJxFbPiwgOwPdIixX3UosFi/ivBffV' +
    'iwX374v3NPdni/eeCIv3nfs092X78IsI/JKLBfdS/aQVi/j9BffKiwX3govm+xeL+0QIi/tFMPsZ+4CLCA73y/mkdxXri+Sd264I9xX7QQX3WosF+1T3kwX3' +
    'NfcW7vdti/euCIv4bfuq97n8EosI/BKL+6z7uYv8bQiL/Gz3rPu4+BKLCE34ehX3bPuxBVt7V4JViwj7oIv7Zfdki/gQCIv4Evdl92T3oIsI956L92X7Y4v8' +
    'EwiL+3JE+zf7BCkI+zD3YQUOyvdIixX3UosFi/jWBffViwWXi5aLl4wI98r81wX3cIsF++L4+QX3UM3j9y2L91oIi/ee+zT3Vvvwiwj8kosF91L9exWL+NQF' +
    '98qLBfeBi+f7CIv7RQiL+0Mv+wD7f4sIDsb5JXEV9+yL91n3UIv3iAiL96r7muX7NLcI+ym0BfsBqftDwov3MAiL9yD3FPH3VYsI90WL9xo4nPslCPdOiwWC' +
    '93X7Yfc/+7qLCPu0i/t0+zuL+5AIi/ta9yD7D/eERwj3SFgF9zNe9xxWi/skCIv7M/suIfteiwj7Q4v7MNh89z0I+1eLBZz7jvdd+zr314sIDs7tHAUqFfhp' +
    'iwWLHPrWBfdSiwWLHAUqBfhniwWL9zwF/vqLBQ73ofmPcxX384v3evd0i/fHCIv6awX7UosFi/5cBYv7avso+zD7h4sI+4iL+yn3MIv3agiL+lwF+1KLBYv+' +
    'awWL+8f3evt09/WLCA73m/mPcxX384v3evd0i/fHCIv52wWXiwX3BovDw4v3BgiL90oF+z6LBYv7UgWLgISEgIsI+0yLBYv+XAWL+2r7KPsw+4eLCPuIi/sp' +
    '9zCL92oIi/pcBftSiwWL/msFi/vH93r7dPf1iwgO96H5j3MV9/OL93r3dIv3xwiL+msF+1KLBYv+XAWL+2r7KPsw+4eLCPuIi/sp9zCL92oIi/pcBftSiwWL' +
    '/msFi/vH93r7dPf1iwhEHAZ8FfcoiwX7IPe6BftdiwUO96H5j3MV9/OL93r3dIv3xwiL+msF+1KLBYv+XAWL+2r7KPsw+4eLCPuIi/sp9zCL92oIi/pcBftS' +
    'iwWL/msFi/vH93r7dPf1iwg8HAZ8FfcniwX3Vve6BftdiwUO96H5j3MV9/OL93r3dIv3xwiL+msF+1KLBYv+XAWL+2r7KPsw+4eLCPuIi/sp9zCL92oIi/pc' +
    'BftSiwWL/msFi/vH93r7dPf1iwj7JBwGjhX3JPdDBfci+0MF90eLBYuUBfuA958F+z+LBft/+58Fi4IFDveh+Y9zFffzi/d693SL98cIi/prBftSiwWL/lwF' +
    'i/tq+yj7MPuHiwj7iIv7Kfcwi/dqCIv6XAX7UosFi/5rBYv7x/d6+3T39YsI+2YcBqEVzIvAwYvMCIvMVsBKiwhJi1ZWi0oIi0rAVc2LCPg5ixXMi8DBi8wI' +
    'i8xWwEqLCEmLVlaLSgiLSsBVzYsIDveh+Y9zFffzi/d693SL98cIi/prBftSiwWL/lwFi/tq+yj7MPuHiwj7iIv7Kfcwi/dqCIv6XAX7UosFi/5rBYv7x/d6' +
    '+3T39YsI9xccBq0V7YvF3Y/3Egj7D4sFhFF7dGqLCEiLReAjiwggi1gzh/sMCPcSiwWNspuzrosIvovoOO6LCA73ofmPcxX384v3evd0i/fHCIv6awX7UosF' +
    'i/5cBYv7avso+zD7h4sI+4iL+yn3MIv3agiL+lwF+1KLBYv+awWL+8f3evt09/WLCI78IRXQi8TAi80Ii81SwEaLCEeLUlaLSQiLScRWz4sIDveh+Y9zFffz' +
    'i/d693SL98cIi/prBftSiwWL/lwFi/tq+yj7MPuHiwj7iIv7Kfcwi/dqCIv6XAX7UosFi/5rBYv7x/d6+3T39YsIxhwGfBXB4QXS9wVc6vs5iwj7H4sFi/sK' +
    'BfcfiwWmi5R/fXAIRPsdBQ73m/mPcxX384v3evd0i/fHCIv52wWXiwX3BovDw4v3BgiL90oF+z6LBYv7UgWLgISEgIsI+0yLBYv+XAWL+2r7KPsw+4eLCPuI' +
    'i/sp9zCL92oIi/pcBftSiwWL/msFi/vH93r7dPf1iwg8HAZ8FfcniwX3Vve6BftdiwUO95v5j3MV9/OL93r3dIv3xwiL+dsFl4sF9waLw8OL9wYIi/dKBfs+' +
    'iwWL+1IFi4CEhICLCPtMiwWL/lwFi/tq+yj7MPuHiwj7iIv7Kfcwi/dqCIv6XAX7UosFi/5rBYv7x/d6+3T39YsIRBwGfBX3KIsF+yD3ugX7XYsFDveb+Y9z' +
    'Fffzi/d693SL98cIi/nbBZeLBfcGi8PDi/cGCIv3SgX7PosFi/tSBYuAhISAiwj7TIsFi/5cBYv7avso+zD7h4sI+4iL+yn3MIv3agiL+lwF+1KLBYv+awWL' +
    '+8f3evt09/WLCMYcBnwVweEF0vcFXOr7OYsI+x+LBYv7CgX3H4sFpouUf31wCET7HQUO95v5j3MV9/OL93r3dIv3xwiL+dsFl4sF9waLw8OL9wYIi/dKBfs+' +
    'iwWL+1IFi4CEhICLCPtMiwWL/lwFi/tq+yj7MPuHiwj7iIv7Kfcwi/dqCIv6XAX7UosFi/5rBYv7x/d6+3T39YsI9xccBq0V7YvF3Y/3Egj7D4sFhFF7dGqL' +
    'CEiLReAjiwggi1gzh/sMCPcSiwWNspuzrosIvovoOO6LCA73m/mPcxX384v3evd0i/fHCIv52wWXiwX3BovDw4v3BgiL90oF+z6LBYv7UgWLgISEgIsI+0yL' +
    'BYv+XAWL+2r7KPsw+4eLCPuIi/sp9zCL92oIi/pcBftSiwWL/msFi/vH93r7dPf1iwiO/CEV0IvEwIvNCIvNUsBGiwhHi1JWi0kIi0nEVs+LCA73MvjsixX3' +
    'b4sF+LIcBdIF+16LBfvH/ggFay9c+yJM+24ITfdpW/cnaucI+8/6CAX7XIsFDvmP+F6LFfdyiwX3k/pEBaj3AKHwofcOCKL7F6MipSwI95T+RAX3cYsF+Cwc' +
    'BdIF+1iLBft//iYFa/sSbfsVcfseCG/3Hm33FWr3Egj7g/omBftsiwX7hf4mBWn7FG77F3D7IAhw9yBu9xdr9xQI+4D6JgX7VosFDvcixIsV92yLBfeb+A4F' +
    '2PcCsMW86Qi9Ka9U1vsBCPeZ/A4F92+LBfyl+ZYF+In5ZAX7a4sF+2/70AUz+xNnUVYjCFX0aMM09xQI+2v30AX7cIsF+In9awUO9xv47IsV91KLBYv49gX4' +
    'uPoEBftviwX7uvx1BVs8Y0djKwhj6GPPWd0I+7v4dQX7cIsF+Lj+BAUO9xv47IsV91KLBYv49gX4uPoEBftviwX7uvx1BVs8Y0djKwhj6GPPWd0I+7v4dQX7' +
    'cIsF+Lj+BAWb+pYV9yeLBfdW97oF+12LBQ73G/jsixX3UosFi/j2Bfi4+gQF+2+LBfu6/HUFWzxjR2MrCGPoY89Z3Qj7u/h1BftwiwX4uP4EBaP6lhX3KIsF' +
    '+yD3ugX7XYsFDvcb+OyLFfdSiwWL+PYF+Lj6BAX7b4sF+7r8dQVbPGNHYysIY+hjz1ndCPu7+HUF+3CLBfi4/gQF7f6bFdCLxMCLzQiLzVLARosIR4tSVotJ' +
    'CItJxFbPiwgO9xv47IsV91KLBYv49gX4uPoEBftviwX7uvx1BVs8Y0djKwhj6GPPWd0I+7v4dQX7cIsF+Lj+BAX3LvqWFcHhBdL3BVzq+zmLCPsfiwWL+woF' +
    '9x+LBaaLlH99cAhE+x0FDvcb+OyLFfdSiwWL+PYF+Lj6BAX7b4sF+7r8dQVbPGNHYysIY+hjz1ndCPu7+HUF+3CLBfi4/gQF93b6xxXti8Xdj/cSCPsPiwWE' +
    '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' +
    '9we19xecCNCU91ifqa4Ii/svBYv7HfsD+xr7W4sIOvr1Ffck90MF9yL7QwX3R4sFi5QF+4D3nwX7P4sF+3/7nwWLggX43/f9FbnPBdb3A1js+zmLCPsfiwWL' +
    '+woF9x+LBaaLlYB8bwhM+wsFDiL4a3EV91GL9O6x2giXiwWL+ywF90WLBYv5dQWL9/H7obn7KosI+0GL+1RNNftfCPdBUgWu2eLh9zWLCPcvi9o7i/sfCIuF' +
    'BYs4M5H7W3II+2Nx+3hci/uUCIv7cPc9+xD3aIsIqvczFfsaiyrHi/cICIv3E/cHtfcXnAjQlPdYn6muCIv7LwWL+x37A/sa+1uLCDr69RX3JPdDBfci+0MF' +
    '90eLBYuUBfuA958F+z+LBft/+58Fi4IF+Fb4GRXti8Xdj/cSCPsPiwWEUXt0aosISItF4COLCCCLWDOH+wwI9xKLBY2ym7Ouiwi+i+g47osIDiL4a3EV91GL' +
    '9O6x2giXiwWL+ywF90WLBYv5dQWL9/H7obn7KosI+0GL+1RNNftfCPdBUgWu2eLh9zWLCPcvi9o7i/sfCIuFBYs4M5H7W3II+2Nx+3hci/uUCIv7cPc9+xD3' +
    'aIsIqvczFfsaiyrHi/cICIv3E/cHtfcXnAjQlPdYn6muCIv7LwWL+x37A/sa+1uLCPsuHASQFcyLwMGLzAiLzFbASosISYtWVotKCItKwFXNiwj4OYsVzIvA' +
    'wYvMCIvMVsBKiwhJi1ZWi0oIi0rAVc2LCA4i+GtxFfdRi/TusdoIl4sFi/ssBfdFiwWL+XUFi/fx+6G5+yqLCPtBi/tUTTX7Xwj3QVIFrtni4fc1iwj3L4va' +
    'O4v7HwiLhQWLODOR+1tyCPtjcft4XIv7lAiL+3D3PfsQ92iLCKr3MxX7Gosqx4v3CAiL9xP3B7X3F5wI0JT3WJ+prgiL+y8Fi/sd+wP7GvtbiwjF/L4V0IvE' +
    'wIvNCIvNUsBGiwhHi1JWi0kIi0nEVs+LCA4i+GtxFfdRi/TusdoIl4sFi/ssBfdFiwWL+XUFi/fx+6G5+yqLCPtBi/tUTTX7Xwj3QVIFrtni4fc1iwj3L4va' +
    'O4v7HwiLhQWLODOR+1tyCPtjcft4XIv7lAiL+3D3PfsQ92iLCKr3MxX7Gosqx4v3CAiL9xP3B7X3F5wI0JT3WJ+prgiL+y8Fi/sd+wP7Gvtbiwh8+v8V9yiL' +
    'Bfsg97oF+12LBQ4i+GtxFfdRi/TusdoIl4sFi/ssBfdFiwWL+XUFi/fx+6G5+yqLCPtBi/tUTTX7Xwj3QVIFrtni4fc1iwj3L4vaO4v7HwiLhQWLODOR+1ty' +
    'CPtjcft4XIv7lAiL+3D3PfsQ92iLCKr3MxX7Gosqx4v3CAiL9xP3B7X3F5wI0JT3WJ+prgiL+y8Fi/sd+wP7Gvtbiwj3B/r/FcHhBdL3BVzq+zmLCPsfiwWL' +
    '+woF9x+LBaaLlH99cAhE+x0FDiL4a3EV91GL9O6x2giXiwWL+ywF90WLBYv5dQWL9/H7obn7KosI+0GL+1RNNftfCPdBUgWu2eLh9zWLCPcvi9o7i/sfCIuF' +
    'BYs4M5H7W3II+2Nx+3hci/uUCIv7cPc9+xD3aIsI4hwEvxX3JYv3CvcEi/cgCIv3H/sK9wT7JYsI+yWL+wr7BIv7HwiL+yD3CvsE9yWLCFP+tBX7Gosqx4v3' +
    'CAiL9xP3B7X3F5wI0JT3WJ+prgiL+y8Fi/sd+wP7GvtbiwjDHASeFUaLU8OL0QiL0MLD0YsI0YvDU4tGCItFU1NFiwgOIvhrcRX3UYv07rHaCJeLBYv7LAX3' +
    'RYsFi/l1BYv38fuhufsqiwj7QYv7VE01+18I90FSBa7Z4uH3NYsI9y+L2juL+x8Ii4UFizgzkftbcgj7Y3H7eFyL+5QIi/tw9z37EPdoiwiq9zMV+xqLKseL' +
    '9wgIi/cT9we19xecCNCU91ifqa4Ii/svBYv7HfsD+xr7W4sI908cBJwV7YvF3Y/3Egj7D4sFhFF7dGqLCEiLReAjiwggi1gzh/sMCPcSiwWNspuzrosIvovo' +
    'OO6LCA75BPhscRX3UIv3SOvA9wwI1fsX9yk491eLCPd8i/c69wm/9z4I+0O4BWD7BihR+xmLCPtXi/sd9xWC930I+b2LBYvWBYv4MfuL9yb7gYsI+zmL+w9G' +
    'PPsICDz3Mfs1p/sHiwj7QYv7VE01+18I90FSBa7Z4+H3NIsI9y+L2DqL+x4IiyIF+4iLBftvi/uVPov7kwiL+3D3PfsQ92mLCPfm+KAViy0Fi/sd+wH7Gvtb' +
    'iwj7Gosqx4v3CAiL9xT3H8j3MosI+Cf3LBWW9z73DPcs91WLCPdJi/cJ+xyM+04IDor5OXMV96uL91b3dIv3+AiL9/b7V/dy+6uLCPtui0b7GmZQCH2LBYv4' +
    'uwX7SIsFixz6LgX3QosFi/dBBZ+LBbBN1vsb92mLCHD3NRX7X4v7A/dAi/eNCIv3i/cA9zr3YosI92iL9PtJi/t8CIv7f/sA+077ZYsIDor5OXMV96uL91b3' +
    'dIv3+AiL9/b7V/dy+6uLCPtui0b7GmZQCH2LBYv4uwX7SIsFixz4jAX3SIsFi/jjBZmLBbBN1vsb92mLCHD3NRX7X4v7A/dAi/eNCIv3i/cA9zr3YosI92iL' +
    '9PtJi/t8CIv7f/sA+077ZYsIDjb4+XMV92+L90b3C8f3Wwj7QLwFavsNJTb7KosI+3OLJPdXi/dwCIv3c/L3WPdziwj3J4vvOaz7Bwj3QbwFTvdX+0T3Bvts' +
    'iwj7xIv7Yft6i/vyCIv77fdh+3v3xIsIDjb4ivw2FfcLiwX3NIvSv4v3CgiL9wBQvPsWkAiLywX3WJz3MPcHwvdMCPtAvAVq+w0lNvsqiwj7c4sk91eL93AI' +
    'i/dz8vdY93OLCPcni+85rPsHCPdBvAVO91f7RPcG+2yLCPvEi/th+3qL+/IIi/vY90n7dPemcgh2+zUF3YsF1Iuke4taCItacnpCiwj7CosFDor41XMV92mL' +
    '1vcbsMkIn4sFi/tBBfdCiwWLHAXSBftIiwWL/LsFfYsFZsZG9xr7bosI+6uL+1f7cov79giL+/j3Vvt096uLCKb3NRX7ZYv7APdOi/d/CIv3fPT3Sfdoiwj3' +
    'Yov3APs6i/uLCIv7jfsD+0D7X4sIDor41XMV92mL1vcbsMkIn4sFi/tBBfdCiwWLHATTBfcoiwWL9x4F+yiLBYv3CQX7SIsFi/sJBfvSiwWL+x4F99KLBYv7' +
    'vAV9iwVmxkb3Gvtuiwj7q4v7V/tyi/v2CIv7+PdW+3T3q4sIpvc1Fftli/sA906L938Ii/d89PdJ92iLCPdii/cA+zqL+4sIi/uN+wP7QPtfiwgOTvkIcxX3' +
    'eYv3O/cHv/c9CPtCuwVh+wYoUfsYiwj7Wov7HPcUgvd+CPm8iwWL1gWL+DH7jvcm+4GLCPvFi/ta+4OL++sIi/vs91z7evfYiwj76fk2FZb3P/cJ9yv3VIsI' +
    '90yL8vsYnPtSCA5O+QhzFfd5i/c79we/9z0I+0K7BWH7BihR+xiLCPtai/sc9xSC934I+byLBYvWBYv4MfuO9yb7gYsI+8WL+1r7g4v76wiL++z3XPt699iL' +
    'CPvp+TYVlvc/9wn3K/dUiwj3TIvy+xic+1II/Jr5HxXMi8DBi8wIi8xWwEqLCEmLVlaLSgiLSsBVzYsI+DmLFcyLwMGLzAiLzFbASosISYtWVotKCItKwFXN' +
    'iwgOTvkIcxX3eYv3O/cHv/c9CPtCuwVh+wYoUfsYiwj7Wov7HPcUgvd+CPm8iwWL1gWL+DH7jvcm+4GLCPvFi/ta+4OL++sIi/vs91z7evfYiwj76fk2FZb3' +
    'P/cJ9yv3VIsI90yL8vsYnPtSCPwP+PoV9yiLBfsg97oF+12LBQ5O+QhzFfd5i/c79we/9z0I+0K7BWH7BihR+xiLCPtai/sc9xSC934I+byLBYvWBYv4MfuO' +
    '9yb7gYsI+8WL+1r7g4v76wiL++z3XPt699iLCPvp+TYVlvc/9wn3K/dUiwj3TIvy+xic+1II/Bf4+hX3J4sF91b3ugX7XYsFDk75CHMV93mL9zv3B7/3PQj7' +
    'QrsFYfsGKFH7GIsI+1qL+xz3FIL3fgj5vIsFi9YFi/gx+473JvuBiwj7xYv7WvuDi/vrCIv77Pdc+3r32IsI++n5NhWW9z/3Cfcr91SLCPdMi/L7GJz7Ugj8' +
    'WPkMFfck90MF9yL7QwX3R4sFi5QF+4D3nwX7P4sF+3/7nwWLggUOTvkIcxX3eYv3O/cHv/c9CPtCuwVh+wYoUfsYiwj7Wov7HPcUgvd+CPm8iwWL1gWL+DH7' +
    'jvcm+4GLCPvFi/ta+4OL++sIi/vs91z7evfYiwj76fk2FZb3P/cJ9yv3VIsI90yL8vsYnPtSCPvF/sMV0IvEwIvNCIvNUsBGiwhHi1JWi0kIi0nEVs+LCA5O' +
    '+QhzFfd5i/c79we/9z0I+0K7BWH7BihR+xiLCPtai/sc9xSC934I+byLBYvWBYv4MfuO9yb7gYsI+8WL+1r7g4v76wiL++z3XPt699iLCPvp+TYVlvc/9wn3' +
    'K/dUiwj3TIvy+xic+1II+434+hXB4QXS9wVc6vs5iwj7H4sFi/sKBfcfiwWmi5R/fXAIRPsdBQ5O+QhzFfd5i/c79we/9z0I+0K7BWH7BihR+xiLCPtai/sc' +
    '9xSC934I+byLBYvWBYv4MfuO9yb7gYsI+8WL+1r7g4v76wiL++z3XPt699iLCPvp+TYVlvc/9wn3K/dUiwj3TIvy+xic+1II+0X5KxXti8Xdj/cSCPsPiwWE' +
    'UXt0aosISItF4COLCCCLWDOH+wwI9xKLBY2ym7Ouiwi+i+g47osIDk75CHMV93mL9zv3B7/3PQj7QrsFYfsGKFH7GIsI+1qL+xz3FIL3fgj5vIsFi9YFi/gx' +
    '+473JvuBiwj7xYv7WvuDi/vrCIv77Pdc+3r32IsI++n5NhWW9z/3Cfcr91SLCPdMi/L7GJz7Ugj8UfjwFfck90MF9yL7QwX3R4sFi5QF+4D3nwX7P4sF+3/7' +
    'nwWLggX4XPf9FfcniwX3VveoBftdiwUOTvkIcxX3eYv3O/cHv/c9CPtCuwVh+wYoUfsYiwj7Wov7HPcUgvd+CPm8iwWL1gWL+DH7jvcm+4GLCPvFi/ta+4OL' +
    '++sIi/vs91z7evfYiwj76fk2FZb3P/cJ9yv3VIsI90yL8vsYnPtSCPxR+PAV9yT3QwX3IvtDBfdHiwWLlAX7gPefBfs/iwX7f/ufBYuCBfiN9/0V9yiLBfsg' +
    '96gF+12LBQ5O+QhzFfd5i/c79we/9z0I+0K7BWH7BihR+xiLCPtai/sc9xSC934I+byLBYvWBYv4MfuO9yb7gYsI+8WL+1r7g4v76wiL++z3XPt699iLCPvp' +
    '+TYVlvc/9wn3K/dUiwj3TIvy+xic+1II/FH48BX3JPdDBfci+0MF90eLBYuUBfuA958F+z+LBft/+58Fi4IF+N/3/RW5zwXW9wNY7Ps5iwj7H4sFi/sKBfcf' +
    'iwWmi5WAfG8ITPsLBQ5O+QhzFfd5i/c79we/9z0I+0K7BWH7BihR+xiLCPtai/sc9xSC934I+byLBYvWBYv4MfuO9yb7gYsI+8WL+1r7g4v76wiL++z3XPt6' +
    '99iLCPvp+TYVlvc/9wn3K/dUiwj3TIvy+xic+1II/FH48BX3JPdDBfci+0MF90eLBYuUBfuA958F+z+LBft/+58Fi4IF+Fb4GRXti8Xdj/cSCPsPiwWEUXt0' +
    'aosISItF4COLCCCLWDOH+wwI9xKLBY2ym7Ouiwi+i+g47osIDk75CHMV93mL9zv3B7/3PQj7QrsFYfsGKFH7GIsI+1qL+xz3FIL3fgj5vIsFi9YFi/gx+473' +
    'JvuBiwj7xYv7WvuDi/vrCIv77Pdc+3r32IsI++n5NhWW9z/3Cfcr91SLCPdMi/L7GJz7Ugj8WPkMFfck90MF9yL7QwX3R4sFi5QF+4D3nwX7P4sF+3/7nwWL' +
    'ggX32Bz5WRXQi8TAi80Ii81SwEaLCEeLUlaLSQiLScRWz4sIDvyF+Tr68hX7losFi/cBBYv3ALvF9wOLCL2Lp4CehQi99y4FcJdTnTaLCPs3i/svKIv7VgiL' +
    '+ykF+3CLBYv7LgX3cIsFi/5YBfdIiwWL+lgF95aLBQ6M+Pf8ThX3pIv3a/cQi/e1CIscBHsF+0OLBYv7RwV6iwVlx0P3Gftsiwj7q4v7Wftyi/vuCIv78/dg' +
    '+1f3oIsI92yL0vcPscsInIsFi/t0BYv7TPsVOftGiwj7WYtF71zMCPsmLQXQ+w/3IyL3jIsIhvkAFftmi/sB9zSL93oIi/dz9fdI92mLCPdii/cA+zqL+4EI' +
    'i/uI+wP7JvtfiwgOX/fm+TIVi/dT9w33Afc1iwj3MIvrJIv7QAiL/UsF90mLBYv5WgWL96/7Lfcf+3aLCPsmi/sJUEL7KQiL+MoF+0iLBYsc+i4F90iLBQ79' +
    'i/cyixX3SIsFi/ryBftIiwXm90sV0IvEwIvNCIvNUsBGiwhHi1JWi0kIi0nEVs+LCA79i/cyixX3SIsFi/ryBftIiwX7C/dLFcyLwMGLzAiLzFbASosISYtW' +
    'VotKCItKwFXNiwj4OYsVzIvAwYvMCIvMVsBKiwhJi1ZWi0oIi0rAVc2LCA77m/cyixX3SIsFi/ryBftIiwX4hP7yFfdIiwWL+vIF+0iLBfzg90sVzIvAwYvM' +
    'CIvMVsBKiwhJi1ZWi0oIi0rAVc2LCPg4ixXMi8DBi8wIi8xWwEqLCEmLVlaLSgiLSsBVzYsI+DiLFcyLwMGLzAiLzFbASosISYtWVotKCItKwFXNiwgO/Yv3' +
    'MosV90iLBYv68gX7SIsF93L3VxXti8Xdj/cSCPsPiwWEUXt0aosISItF4COLCCCLWDOH+wwI9xKLBY2ym7Ouiwi+i+g47osIDv2L9zKLFfdIiwWL+vIF+0iL' +
    'BZ/3JhX3KIsF+yD3ugX7XYsFDv2L9zKLFfdIiwWL+vIF+0iLBZf3JhX3J4sF91b3ugX7XYsFDv2L9zKLFfdIiwWL+vIF+0iLBVb3OBX3JPdDBfci+0MF90eL' +
    'BYuUBfuA958F+z+LBft/+58Fi4IFDv2L9zKLFfdIiwWL+vIF+0iLBfcq9yYVweEF0vcFXOr7OYsI+x+LBYv7CgX3H4sFpouUf31wCET7HQUO/Yv3MosV90iL' +
    'BYv68gX7SIsF5vdLFdCLxMCLzQiLzVLARosIR4tSVotJCItJxFbPiwiOHPlGFdCLxMCLzQiLzVLARosIR4tSVotJCItJxFbPiwgO/Yv3MfryFYsc+1IFi/sD' +
    'XU4jiwhqiwWL+zoFr4sF922L9wT3EYr3aQiLHASuBTH3SxXQi8TAi80Ii81SwEaLCEeLUlaLSQiLScRWz4sIDvsX9zKLFfdIiwWL+DAF9wr3AwX4LfyfBfd7' +
    'iwX8i/kSBfho+HQF+3OLBfxy/IEFdYsFi/n1BftIiwUO/Yv35hwF0hX7SIsFixz6LgX3SIsFDvyb9+YcBdIV+0iLBYsc+i4F90iLBfeb+PYV1ovHx4vWCIvW' +
    'T8dAiwhAi09Pi0AIi0DHT9aLCA74r/cyixX3SIsFi/lUBYv3RvcL5/cXiwj3EovoOIv7EAiL/ZMF90iLBYv5bgWL9yHn8vcriwj3DIv0S4v7NQiL/YEF90mL' +
    'BYv5hgWL95f7MvcR+1aLCPs2i/sdNFb7IQhj9x4p5fsniwj7GIv7EkFU+ysIivdhBftDiwUOXvfm+TIVi/dT9w33Afc1iwj3MIvrJIv7QAiL/UsF90iLBYv5' +
    'WgWL96/7LPcf+3aLCPsqi/sMTEP7MgiK92MF+0GLBYv+8gX3SIsFDl735vkyFYv3U/cN9wH3NYsI9zCL6ySL+0AIi/1LBfdIiwWL+VoFi/ev+yz3H/t2iwj7' +
    'Kov7DExD+zIIivdjBftBiwWL/vIF90iLBfgiHAUhFe2Lxd2P9xII+w+LBYRRe3RqiwhIi0XgI4sIIItYM4f7DAj3EosFjbKbs66LCL6L6DjuiwgOcPj5cxX3' +
    'xYv3Yvd7i/ftCIv38vti93r7xYsI+8SL+2H7eov78giL++33Yft798SLCIv3NRX7c4sk91eL93AIi/dz8vdY93OLCPd2i/L7WYv7cgiL+3Ak+1f7dosIDnD4' +
    '+XMV98WL92L3e4v37QiL9/L7Yvd6+8WLCPvEi/th+3qL+/IIi/vt92H7e/fEiwiL9zUV+3OLJPdXi/dwCIv3c/L3WPdziwj3dovy+1mL+3IIi/twJPtX+3aL' +
    'CPtmHASMFcyLwMGLzAiLzFbASosISYtWVotKCItKwFXNiwj4OYsVzIvAwYvMCIvMVsBKiwhJi1ZWi0oIi0rAVc2LCA5w+PlzFffFi/di93uL9+0Ii/fy+2L3' +
    'evvFiwj7xIv7Yft6i/vyCIv77fdh+3v3xIsIi/c1FftziyT3V4v3cAiL93Py91j3c4sI93aL8vtZi/tyCIv7cCT7V/t2iwj3FxwEmBXti8Xdj/cSCPsPiwWE' +
    'UXt0aosISItF4COLCCCLWDOH+wwI9xKLBY2ym7Ouiwi+i+g47osIDnD4+XMV98WL92L3e4v37QiL9ypl9xRI7Aj3EPcmBSHlBfsG+xkFOM0hr/sNiwj7xIv7' +
    'Yft6i/vyCIv7Ja/7EMsrCPsN+yIF9jEF9wH3EwXeR/cAZfcPiwiL9zUVNotIp1e6CPh8+NAFqUeaO4s3CIv7cCT7V/t2iwj7sfdXFW/MfteL2giL93Py91j3' +
    'c4sI3ovNcb5eCA5q+PlzFffFi/di93uL9+0Ii/dcSPc1+wfwCLWLBfcGi8O+i/IIi/daBfs8iwWL+2oFi3V/f3WLCPsGiyCZ+waLCImLiouKiwiKiwWKiwX7' +
    'w4r7YPt6i/vxCIv77fdh+3v3xIsIi/c1FftziyT3V4v3cAiL93Py91j3c4sI93aL8vtZi/tyCIv7cCT7V/t2iwgOcPj5cxX3xYv3Yvd7i/ftCIv38vti93r7' +
    'xYsI+8SL+2H7eov78giL++33Yft798SLCIv3NRX7c4sk91eL93AIi/dz8vdY93OLCPd2i/L7WYv7cgiL+3Ak+1f7dosIRPr7FfcoiwX7IPe6BftdiwUOcPj5' +
    'cxX3xYv3Yvd7i/ftCIv38vti93r7xYsI+8SL+2H7eov78giL++33Yft798SLCIv3NRX7c4sk91eL93AIi/dz8vdY93OLCPd2i/L7WYv7cgiL+3Ak+1f7dosI' +
    'PPr7FfcniwX3Vve6BftdiwUOcPj5cxX3xYv3Yvd7i/ftCIv38vti93r7xYsI+8SL+2H7eov78giL++33Yft798SLCIv3NRX7c4sk91eL93AIi/dz8vdY93OL' +
    'CPd2i/L7WYv7cgiL+3Ak+1f7dosI+yQcBHkV9yT3QwX3IvtDBfdHiwWLlAX7gPefBfs/iwX7f/ufBYuCBQ5w+PlzFffFi/di93uL9+0Ii/fy+2L3evvFiwj7' +
    'xIv7Yft6i/vyCIv77fdh+3v3xIsIi/c1FftziyT3V4v3cAiL93Py91j3c4sI93aL8vtZi/tyCIv7cCT7V/t2iwiO/MIV0IvEwIvNCIvNUsBGiwhHi1JWi0kI' +
    'i0nEVs+LCA5w+PlzFffFi/di93uL9+0Ii/fy+2L3evvFiwj7xIv7Yft6i/vyCIv77fdh+3v3xIsIi/c1FftziyT3V4v3cAiL93Py91j3c4sI93aL8vtZi/ty' +
    'CIv7cCT7V/t2iwjG+vsVweEF0vcFXOr7OYsI+x+LBYv7CgX3H4sFpouUf31wCET7HQUOcPj5cxX3xYv3Yvd7i/ftCIv38vti93r7xYsI+8SL+2H7eov78giL' +
    '++33Yft798SLCIv3NRX7c4sk91eL93AIi/dz8vdY93OLCPd2i/L7WYv7cgiL+3Ak+1f7dosI+x368RX3JPdDBfci+0MF90eLBYuUBfuA958F+z+LBft/+58F' +
    'i4IF+Fz3/RX3J4sF91b3qAX7XYsFDnD4+XMV98WL92L3e4v37QiL9/L7Yvd6+8WLCPvEi/th+3qL+/IIi/vt92H7e/fEiwiL9zUV+3OLJPdXi/dwCIv3c/L3' +
    'WPdziwj3dovy+1mL+3IIi/twJPtX+3aLCPsd+vEV9yT3QwX3IvtDBfdHiwWLlAX7gPefBfs/iwX7f/ufBYuCBfiN9/0V9yiLBfsg96gF+12LBQ5w+PlzFffF' +
    'i/di93uL9+0Ii/fy+2L3evvFiwj7xIv7Yft6i/vyCIv77fdh+3v3xIsIi/c1FftziyT3V4v3cAiL93Py91j3c4sI93aL8vtZi/tyCIv7cCT7V/t2iwj7Hfrx' +
    'Ffck90MF9yL7QwX3R4sFi5QF+4D3nwX7P4sF+3/7nwWLggX43/f9FbnPBdb3A1js+zmLCPsfiwWL+woF9x+LBaaLlYB8bwhM+wsFDnD4+XMV98WL92L3e4v3' +
    '7QiL9/L7Yvd6+8WLCPvEi/th+3qL+/IIi/vt92H7e/fEiwiL9zUV+3OLJPdXi/dwCIv3c/L3WPdziwj3dovy+1mL+3IIi/twJPtX+3aLCPsd+vEV9yT3QwX3' +
    'IvtDBfdHiwWLlAX7gPefBfs/iwX7f/ufBYuCBfhW+BkV7YvF3Y/3Egj7D4sFhFF7dGqLCEiLReAjiwggi1gzh/sMCPcSiwWNspuzrosIvovoOO6LCA5w+Plz' +
    'FffFi/di93uL9+0Ii/fy+2L3evvFiwj7xIv7Yft6i/vyCIv77fdh+3v3xIsIi/c1FftziyT3V4v3cAiL93Py91j3c4sI93aL8vtZi/tyCIv7cCT7V/t2iwj7' +
    'JBwEeRX3JPdDBfci+0MF90eLBYuUBfuA958F+z+LBft/+58Fi4IF99gc+VkV0IvEwIvNCIvNUsBGiwhHi1JWi0kIi0nEVs+LCA5q+PlzFffFi/di93uL9+0I' +
    'i/dcSPc1+wfwCLWLBfcGi8O+i/IIi/daBfs8iwWL+2oFi3V/f3WLCPsGiyCZ+waLCImLiouKiwiKiwWKiwX7w4r7YPt6i/vxCIv77fdh+3v3xIsIi/c1Fftz' +
    'iyT3V4v3cAiL93Py91j3c4sI93aL8vtZi/tyCIv7cCT7V/t2iwg8+vsV9yeLBfdW97oF+12LBQ5q+PlzFffFi/di93uL9+0Ii/dcSPc1+wfwCLWLBfcGi8O+' +
    'i/IIi/daBfs8iwWL+2oFi3V/f3WLCPsGiyCZ+waLCImLiouKiwiKiwWKiwX7w4r7YPt6i/vxCIv77fdh+3v3xIsIi/c1FftziyT3V4v3cAiL93Py91j3c4sI' +
    '93aL8vtZi/tyCIv7cCT7V/t2iwhE+vsV9yiLBfsg97oF+12LBQ5q+PlzFffFi/di93uL9+0Ii/dcSPc1+wfwCLWLBfcGi8O+i/IIi/daBfs8iwWL+2oFi3V/' +
    'f3WLCPsGiyCZ+waLCImLiouKiwiKiwWKiwX7w4r7YPt6i/vxCIv77fdh+3v3xIsIi/c1FftziyT3V4v3cAiL93Py91j3c4sI93aL8vtZi/tyCIv7cCT7V/t2' +
    'iwjG+vsVweEF0vcFXOr7OYsI+x+LBYv7CgX3H4sFpouUf31wCET7HQUOavj5cxX3xYv3Yvd7i/ftCIv3XEj3NfsH8Ai1iwX3BovDvovyCIv3WgX7PIsFi/tq' +
    'BYt1f391iwj7BosgmfsGiwiJi4qLiosIiosFiosF+8OK+2D7eov78QiL++33Yft798SLCIv3NRX7c4sk91eL93AIi/dz8vdY93OLCPd2i/L7WYv7cgiL+3Ak' +
    '+1f7dosI9xccBJgV7YvF3Y/3Egj7D4sFhFF7dGqLCEiLReAjiwggi1gzh/sMCPcSiwWNspuzrosIvovoOO6LCA5q+PlzFffFi/di93uL9+0Ii/dcSPc1+wfw' +
    'CLWLBfcGi8O+i/IIi/daBfs8iwWL+2oFi3V/f3WLCPsGiyCZ+waLCImLiouKiwiKiwWKiwX7w4r7YPt6i/vxCIv77fdh+3v3xIsIi/c1FftziyT3V4v3cAiL' +
    '93Py91j3c4sI93aL8vtZi/tyCIv7cCT7V/t2iwiO/MIV0IvEwIvNCIvNUsBGiwhHi1JWi0kIi0nEVs+LCA6K9zL8NhX3SIsFi/jjBZmLBbBN1vsb92mLCPer' +
    'i/dW93SL9/gIi/f2+1f3cvuriwj7botG+xpmUAh3iwWL90cF+0KLBfiA/mkV+1+L+wP3QIv3jQiL94v3APc692KLCPdoi/T7SYv7fAiL+3/7APtO+2WLCA6K' +
    '+tz8NhWLHAYABftCiwWL+0cFd4sFZsZG9xr7bosI+6uL+1f7cov79giL+/j3Vvt096uLCPdpi9b3G7DJCJmLBYv84wX7zPi/Fftli/sA906L938Ii/d89PdJ' +
    '92iLCPdii/cA+zqL+4sIi/uN+wP7QPtfiwgO/Hj3MosV90iLBYv5UAWL9yv3CvcB9zWLCLuLvIOWiQiL90kFdoxfjXGLCPsZi/sIQGL7BQh/iwWL90AF+0KL' +
    'BQ77QviucxX3mov3R/cji/dYCIv3LSzw+1+7CPs9swX7F6pSuYveCIvo79D3GYsI9ySLyj2qOwj3N7UFWPcx+w33BPt6iwj7gov7RPsai/tUCIv7Mewn919b' +
    'CPdOXwX3AnHBWIs+CIsvJz77MIsI+xqLMMJr9w8I+z9iBbP7Vfc0Jfd6iwgOkvdIixX3SosFi/rkBYv3IfcB7fcqiwj3MYvs+wGL+x0Ii/sYMfsQ+ySLCDCL' +
    'BYv7PgX3FYsF90OL9wL7AIv7KwiL+yMnJfsviwj7OYsFi/s7Bfc5iwX3nIv3QfdBi/eBCIv3YfsW9yH7VZ4Ii5kF9yK85/cNi/c6CIv3g/tS9yb7j4sI+5SL' +
    '+0j7LYv7jggO/N346vryFft6iwWL954F+0iLBYv7ngX7PIsFi/suBfc8iwWL/UQFi/tL9wYg91WLCLmLvpKwmAhm9ywFbYVkhXSLCCyLZreL7wiL+TYF93qL' +
    'BQ5f+K19Ffcni/cOx9T3NwiL+2UF90KLBYv68gX7SYsFi/0yBYv7U/sN+wH7NIsI+zCLKvKL90AIi/lLBftIiwWL/VoFi/uv9y37H/d2iwgOX/itfRX3J4v3' +
    'DsfU9zcIi/tlBfdCiwWL+vIF+0mLBYv9MgWL+1P7DfsB+zSLCPswiyryi/dACIv5SwX7SIsFi/1aBYv7r/ct+x/3dosI+yIcBSMVzIvAwYvMCIvMVsBKiwhJ' +
    'i1ZWi0oIi0rAVc2LCPg5ixXMi8DBi8wIi8xWwEqLCEmLVlaLSgiLSsBVzYsIDl/4rX0V9yeL9w7H1Pc3CIv7ZQX3QosFi/ryBftJiwWL/TIFi/tT+w37Afs0' +
    'iwj7MIsq8ov3QAiL+UsF+0iLBYv9WgWL+6/3Lfsf93aLCPdbHAUvFe2Lxd2P9xII+w+LBYRRe3RqiwhIi0XgI4sIIItYM4f7DAj3EosFjbKbs66LCL6L6Dju' +
    'iwgOmfitfRX3J4v3DsfU9zcIi/tlBfdCiwWL+noFkIsF9waLw8OL9wYIi/daBfs0iwWL+2oFi3OBgXOLCPs2iwWL/TIFi/tT+w37Afs0iwj7MIsq8ov3QAiL' +
    '+UsF+0iLBYv9WgWL+6/3Lfsf93aLCA5U9zL8NhX3SIsFi/jNBcn7FvcOZuGLCOWL9xW0xvcjCKf7AuRR9yuLCK+LBYv3LwVuiwU7i2+ki9QIi/n1BftIiwWL' +
    '/ToFi/tk+wQy+yyLCPsri/sM44v3ZQiL+ToF+0iLBQ5f+K19Ffcni/cOx9T3NwiL+2UF90KLBYv68gX7SYsFi/0yBYv7U/sN+wH7NIsI+zCLKvKL90AIi/lL' +
    'BftIiwWL/VoFi/uv9y37H/d2iwiIHAT+FfcoiwX7IPe6BftdiwUOX/itfRX3J4v3DsfU9zcIi/tlBfdCiwWL+vIF+0mLBYv9MgWL+1P7DfsB+zSLCPswiyry' +
    'i/dACIv5SwX7SIsFi/1aBYv7r/ct+x/3dosIgBwE/hX3J4sF91b3ugX7XYsFDl/4rX0V9yeL9w7H1Pc3CIv7ZQX3QosFi/ryBftJiwWL/TIFi/tT+w37Afs0' +
    'iwj7MIsq8ov3QAiL+UsF+0iLBYv9WgWL+6/3Lfsf93aLCD8cBRAV9yT3QwX3IvtDBfdHiwWLlAX7gPefBfs/iwX7f/ufBYuCBQ5f+K19Ffcni/cOx9T3NwiL' +
    '+2UF90KLBYv68gX7SYsFi/0yBYv7U/sN+wH7NIsI+zCLKvKL90AIi/lLBftIiwWL/VoFi/uv9y37H/d2iwjT/CsV0IvEwIvNCIvNUsBGiwhHi1JWi0kIi0nE' +
    'Vs+LCA5f+K19Ffcni/cOx9T3NwiL+2UF90KLBYv68gX7SYsFi/0yBYv7U/sN+wH7NIsI+zCLKvKL90AIi/lLBftIiwWL/VoFi/uv9y37H/d2iwj3ExwE/hXB' +
    '4QXS9wVc6vs5iwj7H4sFi/sKBfcfiwWmi5R/fXAIRPsdBQ6Z+K19Ffcni/cOx9T3NwiL+2UF90KLBYv6egWQiwX3BovDw4v3BgiL91oF+zSLBYv7agWLc4GB' +
    'c4sI+zaLBYv9MgWL+1P7DfsB+zSLCPswiyryi/dACIv5SwX7SIsFi/1aBYv7r/ct+x/3dosIgBwE/hX3J4sF91b3ugX7XYsFDpn4rX0V9yeL9w7H1Pc3CIv7' +
    'ZQX3QosFi/p6BZCLBfcGi8PDi/cGCIv3WgX7NIsFi/tqBYtzgYFziwj7NosFi/0yBYv7U/sN+wH7NIsI+zCLKvKL90AIi/lLBftIiwWL/VoFi/uv9y37H/d2' +
    'iwiIHAT+FfcoiwX7IPe6BftdiwUOmfitfRX3J4v3DsfU9zcIi/tlBfdCiwWL+noFkIsF9waLw8OL9wYIi/daBfs0iwWL+2oFi3OBgXOLCPs2iwWL/TIFi/tT' +
    '+w37Afs0iwj7MIsq8ov3QAiL+UsF+0iLBYv9WgWL+6/3Lfsf93aLCPcTHAT+FcHhBdL3BVzq+zmLCPsfiwWL+woF9x+LBaaLlH99cAhE+x0FDpn4rX0V9yeL' +
    '9w7H1Pc3CIv7ZQX3QosFi/p6BZCLBfcGi8PDi/cGCIv3WgX7NIsFi/tqBYtzgYFziwj7NosFi/0yBYv7U/sN+wH7NIsI+zCLKvKL90AIi/lLBftIiwWL/VoF' +
    'i/uv9y37H/d2iwj3WxwFLxXti8Xdj/cSCPsPiwWEUXt0aosISItF4COLCCCLWDOH+wwI9xKLBY2ym7Ouiwi+i+g47osIDpn4rX0V9yeL9w7H1Pc3CIv7ZQX3' +
    'QosFi/p6BZCLBfcGi8PDi/cGCIv3WgX7NIsFi/tqBYtzgYFziwj7NosFi/0yBYv7U/sN+wH7NIsI+zCLKvKL90AIi/lLBftIiwWL/VoFi/uv9y37H/d2iwjT' +
    '/CsV0IvEwIvNCIvNUsBGiwhHi1JWi0kIi0nEVs+LCA4j+HWLFfdRiwX4P/ryBftZiwX7gv0rBWgqcSlyLghx6HHtaOwI+4L5KwX7WYsFDvg5+C2LFfdHiwX3' +
    'JfiOBa/3Ea73IK33Igit+yOt+xyw+xQI9yX8jgX3R4sF9+f68gX7U4sF+xz8fAVp+w5m+yFm+z8IaPdBZ/cia/cLCPsY+HwF+1SLBfsa/HwFafsQZ/sjZ/s+' +
    'CGb3RmX3Imv3CQj7HPh8BftTiwUO+x3MixX3ZIsF9zr3jwW9163PrcoIsEywR7w/CPc4+48F92WLBfwc+MgF+Ar4vgX7YosF+yL7bQVXPGlDZ0gIZM5l01ja' +
    'CPsf920F+2aLBfgG/LQFDiP3IPwpFZ6CvH/Liwj3Mov3ANzP90YI+H8cBQUF+1iLBfuE/SsFaCpxKnIuCHHocuto7Qj7gvkrBftZiwX4P/74BWsuBVT7NDxz' +
    '+wKoCHiQBQ4j9yD8KRWegrx/y4sI9zKL9wDcz/dGCPh/HAUFBftYiwX7hP0rBWgqcSpyLghx6HLraO0I+4L5KwX7WYsF+D/++AVrLgVU+zQ8c/sCqAh4kAX3' +
    'SBwGDhXMi8DBi8wIi8xWwEqLCEmLVlaLSgiLSsBVzYsI+DmLFcyLwMGLzAiLzFbASosISYtWVotKCItKwFXNiwgOI/cg/CkVnoK8f8uLCPcyi/cA3M/3Rgj4' +
    'fxwFBQX7WIsF+4T9KwVoKnEqci4Icehy62jtCPuC+SsF+1mLBfg//vgFay4FVPs0PHP7AqgIeJAF98scBekV9yeLBfdW97oF+12LBQ4j9yD8KRWegrx/y4sI' +
    '9zKL9wDcz/dGCPh/HAUFBftYiwX7hP0rBWgqcSpyLghx6HLraO0I+4L5KwX7WYsF+D/++AVrLgVU+zQ8c/sCqAh4kAX30xwF6RX3KIsF+yD3ugX7XYsFDiP3' +
    'IPwpFZ6CvH/Liwj3Mov3ANzP90YI+H8cBQUF+1iLBfuE/SsFaCpxKnIuCHHocuto7Qj7gvkrBftZiwX4P/74BWsuBVT7NDxz+wKoCHiQBfk1+0AV0IvEwIvN' +
    'CIvNUsBGiwhHi1JWi0kIi0nEVs+LCA4j9yD8KRWegrx/y4sI9zKL9wDcz/dGCPh/HAUFBftYiwX7hP0rBWgqcSpyLghx6HLraO0I+4L5KwX7WYsF+D/++AVr' +
    'LgVU+zQ8c/sCqAh4kAX4VRwF6RXB4QXS9wVc6vs5iwj7H4sFi/sKBfcfiwWmi5R/fXAIRPsdBQ4j9yD8KRWegrx/y4sI9zKL9wDcz/dGCPh/HAUFBftYiwX7' +
    'hP0rBWgqcSpyLghx6HLraO0I+4L5KwX7WYsF+D/++AVrLgVU+zQ8c/sCqAh4kAX4nRwGGhXti8Xdj/cSCPsPiwWEUXt0aosISItF4COLCCCLWDOH+wwI9xKL' +
    'BY2ym7Ouiwi+i+g47osIDvsQ9xKLFfoDiwWL9zsF/QmLBYuWBfj1+bEFi/cjBf3biwWL+zsF+POLBYuABf0H/boFDrr3PBwF0hWLHPouBfdUiwWL99kF96+L' +
    'BffTi/dE91SL94IIi/eA+0T3VPvTjAj7r4wFi/fFBYv+exWL+KMF96+LBfdgi/cDJIv7OAiL+zj7Ayv7YIsIDk36WxwFhxVb9wIF+4z7DAU00y/GMLgIQvsR' +
    'BdZlzGLFYAj7ZSYFuvsCBfea9xMF9yD7F9j7Ibb7CQh7iwVa4CTw+zuLCPuNi/ta+3CL+88Ii/vM91T7dPfBiwj3vIv3WPdoi/f8CIv31Psf95j7TfdRCPs7' +
    'HPtjFftxiy/3SYv3WAiL92Ly90j3ZosI93SL5/tmi/tPCIv7YfsB+zX7Y4sIDsb46ftuFfcMiwWL91YF98eg90L3SIv3eQiL96r7muX7NLcIUJsFi/iNBfcq' +
    'fPcCO5r7Fgj3TosFgvdp+0v3OPuhnQiL91sF+wyLBYv7XgX7kHL7T/s0i/t6CIv7Wvcg+w/3hEcIxnoFi/yuBfspm/sQ2X73KQj7V4sFm/t+90X7Nfe0eAj3' +
    'DPc/FYv4jAWMiwX3M173HFaL+yQIi/sj+xAn+0B4CPsM+WUV+wCq+ybGi/ciCIv3D+7p9y+gCA42+LOLFfcKiwWL9zwF91mb9zD3CMP3TAj7QLwFbvsANzz7' +
    'EHsIi/nQBfcNe90/qCUI90G8BVP3SPsv9wP7VpsIi/c+BfsKiwWL+0AF+51q+0L7cYv71giL+9L3Qvtx951qCIv3OBX7Q7A690OL91gIi/da3PdF90OwCA77' +
    'FfeDHAXSFftliwX4Bf1+BfuUiwWL+xwF99eLBY6FBYv7JgX72osFi/scBffaiwWL+9QF91GLBYv31AX32IsFi/ccBfvYiwWL9yYFjpEF99WLBYv3HAX7kosF' +
    '+Ab5fgX7ZosF+9f9WAWHiwUOh/cCixX5losF90aL3OSL90UIi7oF+z2LBYtNBYtPdHNOiwj8xYsF0q/Gyoj2CIL3vQX4cosFi/cqBfx3iwWE938Fhvc25PcS' +
    '91OLCPcji+UxpfsjCPdBpwVo93X7P/cn+3eLCPuwi/tF+1uT+5kIkvt6BfspiwWL+yoF9y6LBZT7xAWP+xZaRvsKiwgOsPkadxX34Yv3U/eri/h5CIv4d/tW' +
    '96/73osI+96L+1b7r4v8dwiL/Hr3VPuq9+CLCIv3OhX7bov7D/dwi/gOCIv4D/cP93L3bosI926L9w/7cYv8EAiL/A77D/tw+26LCA78OvkhHAXSFft9iwX7' +
    '2PuDBYv7YAX3/PefBZWLBYsc+t4F90+LBQ6F9y6LFfpJiwWL9zsF/UOLBYuXBffa9+8F95v3rNT3E4v3NQiL9337UfdL+56LCPudi/tc+0eL+5wI90qLBYv3' +
    'PPcA9wL3PosI9zOL9w0qi/swCIv7HTcl+zn7Rwj8g/ytBQ6V+Q93Ffe4i/ds90mL94gIi/dQ+wP3HvtSqgiLlwX3LLjq9w+L9zwIi/do+z73UPuqiwj7mov7' +
    'avs1g/t+CPdLiwWR9yX3H+D3LIsI9zaL8yqL+ygIi/su+wwn+0KLCPsNiwWL+zkF9w2LBfdxi/cR+wWL+zUIi/sv+xwi+0+LCPs+i/sa4oD3Igj7VIsFlfuA' +
    '92T7NPe4iwgOz/cM98MV+VGLBYv7wwX3SosFi/fDBfdeiwWL9zsF+16LBYv6kAX7e4sF/SD+nAX5UpcV/IeLBYuXBfh7+ZYFl4sFDoH5BncV97OL92b3Zov3' +
    'sgiL97T7Xfdn+6WLCCSLKGdOWAiDiwW++EcF+QSLBYv3OwX9pIsFM/12BfdGdQXGuPOs54sI90+L9xz7I4v7VAiL+1H7F/sd+0iLCPsqi/sO63/3GQj7TIsF' +
    'lft491j7PPeaiwgOmvkadxX3xIv3Wvdzi/eqCIv3tPto92H7k4sI+y+L+xhBO/sQCH+LBYv3+vce92T3eYsI9y+L6Cms+xUI906LBWf3fvtJ9zX7josI++aL' +
    '+2X7vov8oAiL/Ln3p/sz942LCIv3OxX7S4v7Gvcwi/dECIv3Qvch9zD3SYsI90iL9xn7Jov7SgiL+077H/so+0eLCA4r91yLFfdciwX5KRwFIQWL90UF/leL' +
    'BYv7OwX5kIsFi38FDpf5DXcV98CL92j3QYv3hwiL91D7Ffc0+zapCIuTBfchsOn3HYv3MgiL93f7V/c9+5mLCPudi/tU+z2L+3cIi/sy5/sd9yVmCIuDBfs7' +
    'bfsQ+zSL+1AIi/uH92T7QffDiwiL9zkV+12L+w/yi/cyCIv3Ofcc9wr3UIsI90yL9x77Cov7OQiL+zL7EST7WYsIi/lTFfs1i/sE8Iv3KwiL9yn3AOz3OYsI' +
    '9zaL9wIqi/spCIv7K/sHJvsxiwgOmvjvdxX35Yv3ZPe9i/ijCIv4uPun9y77iY8I+8aQ+1z7d4v7qgiL+7P3aPti95WLCPcwi/cX2Nv3DgiXiwWL+/37IPtj' +
    '+3eLCPsxiy7ubPcYCPtQiwWu+4L3Sfs195GLCJv5UxX7SIv7F/cli/dLCIv3TPcd9yj3SIsI90uL9xv7MYv7PwiL+0P7I/sx+0mLCA7L+Nh3Ffcci/csuu7s' +
    'CPL7EAX3bYsF+2T3kAXF1cn3EIv3ZAj7QYsFiyV0MWVACPvT+BcF9wDbBfcI4d3xi/cdCIv3Rfse9yT7dIsI+3GL+yT7IIv7WQiL+xzQJvP7EQj7P/sS+w8m' +
    'i/tRCIv7evdJ+0f3u4sI96v3pRU5QCRiIIsI+zmL+wXui/cnCIvnt9L3D+YIvrEFqvd9FTzrVtWL5QiL9tfV9wWLCPcAi89HiywIiyI5TlVjCA79Lvdg+HMV' +
    '90eLBZj6hwX7YIsF8hz6IRXVi8fHi9UIi9ZPx0GLCECLT0+LQAiLQcdP1osIDv0u91X7/RX3YIsFf/qHBftHiwXj93MV1ovHx4vWCIvVT8dAiwhBi09Pi0EI' +
    'i0DHT9WLCA77ZPgT+FUV90mLBYuWBYv3Rby89xXaCPcV2tX3BIv3NQiL93j7PPc5+5eLCPuAi/tS+ySB+48I91KLBZb3OvcJ0fcKiwj3G4v3ADOL+x8Ii/sI' +
    'RzozVgj7Hjg3UYv7pQjo/G0V1YvHx4vVCIvWT8dBiwhAi09Pi0AIi0HHT9aLCA77ZPks+TEV+0mLBYuABYv7RVpa+xU8CPsVPEH7BIv7NQiL+3j3PPs595eL' +
    'CPeAi/dS9ySV948I+1KLBYD7OvsJRfsKiwj7G4v7AOOL9x8Ii/cIz9zjwAj3Ht7fxYv3pQgu+G0VQYtPT4tBCItAx0/ViwjWi8fHi9YIi9VPx0CLCA78kPdu' +
    '+PMVi/u44/vF9z77tQj3Q4sF+0D39z33nov3nQiL97jq+AP3L/fPCPtDiwX7KvuL+wD8Jov72QgO/JDr+6sV90OLBfc797Dm98WL970Ii/fY+wD4KPsq94oI' +
    '+0OLBfcv+8/q/AOL+7gIi/uVQvuc+0X8AQgO/JD3dvurFfgiiwWL9y0F+3aLBYscBhIF93aLBYv3LQX8IosFDvyQ9w/7qxX4IosFixwHRAX8IosFi/stBfd2' +
    'iwWLHPnuBft2iwUO/BL5gvurFYv3KQX7PotX14v3PQiL97AFi/cJZuX7PK4Ii58F9zytsOSL9wkIi/eyBYv3PcDW9z2KCIv3KwX7sosl+wqL+6UIi/t6BYv7' +
    'JltL+xyDCGmLBYv7SgWsiwX3HYK7S4v7JwiL+3gFi/um8fsJ97KLCA78EvcP+6sV97GL8fcJi/emCIv3eAWL9zHCyvc4jAiL90gFhIsF+zKNVciL9zAIi/d6' +
    'BYv3pSX3CvuxiwiL+ysF9z6Lv0CL+zwIi/uyBYv7CbAy9ztpCIt3Bfs7aGYwi/sICIv7sAWL+z1XP/s+iwgO+Wf6qPwfFfcri/dRtueyCGD3IAVQd/s4Uvsz' +
    'iwj8hIv7nveqi/iACIv4efei97X4XosI+GKL92771Yv73wiL+9po+yX7JosINYte0YvbCIv5JwX7MosFizcFgYsFZ74zxPsUiwj7g4v7Qvtdi/ugCIv7rvcd' +
    '+2z3nosI9yuL4tau4QiTiwWd+xD3Ll/ziwj3yIuv99mL97EIi/gq+7H4HPy4iwj8yYv75Pvsi/zNCIv84Pfb++D454sIOfjdFftOi0b3PIv3TQiL9zvr9yP3' +
    'OIsI90KL50SL+4MIi/uBPfsI+1WLCA61+VuLFfctiwXO+C8F92+LBaT3KgX7b4sFx/gCBfdyiwWi9ywF+3CLBc74LwX7K4sFR/wvBfwIiwXO+C8F+yuLBUj8' +
    'LwX7b4sFcvssBfdviwVP/AIF+3KLBXL7KgX3cosFSPwvBfcriwXO+C8F+AiLBfvv9yoVx/gCBfgIiwVP/AIFDvd5+XZ3Ffcji/cXvvLiCPcV+xkF9w73EAX7' +
    'HvceBc/wsvcQi/ccCIv3ImD3FULzCPcn9ygF+w73EAX7I/snBSba+xK6+xyLCPsbi/sPXic9CPsi9yQF+wr7EAX3IfslBUEjX/sWi/skCIv7HrP7Ec8lCPsX' +
    '+xoF9wr7EAX3FPcWBfE29xVZ9yGLCIv3NhX7g4v7Vvdni/eTCIv3lvdW92T3g4sI94OL91P7ZIv7lgiL+5P7U/tn+4OLCA78mflIHAYYFfs6iwX8dBz5CAX3' +
    'OosFDvzS+DccB7IV+zGLBYsc9m4F9zGLBQ79UvdU+CcVi/0/Bfc9iwWL+T8Fi/rTFfs9iwWL/TsF9z2LBQ78mfii+3QV9zqLBfx0HAb4Bfs6iwUO+835svlj' +
    'Ff0iiwWL+zoF+SKLBQ77e/qU+WMV/pSLBYv7OgX6lIsFDvmtHAgA+WMVHPgAiwWL+zoFHAgAiwUOJPjU96YV90WL9yP3I4v3RQiL90X7I/cj+0WLCPtFi/sj' +
    '+yOL+0UIi/tF9yP7I/dFiwgO/WX3NPovFfdiiwXj+MsF+x6LBQ79Zfc0+i8V9x6LBfcw+MsF+2KLBQ79Ffd8+i8V9yqLBaH4ywX7VosFDvvB93z6LxX3KosF' +
    'ofjLBftWiwX3/vzLFfcqiwWh+MsF+1aLBQ779fc0+i8V92KLBeP4ywX7HosF92j8yxX3YosF4/jLBfseiwUO+/X3NPovFfceiwX3MPjLBftiiwX3rPzLFfce' +
    'iwX3MPjLBftiiwUO/Y33DPv6FfceiwX3MPjLBftiiwUO/WX4CvovFTP4ywX7YosF9zD8ywUO/S33FPv7FfceiwX3MPjLBftiiwUO/S33u34V1ovHx4vWCIvW' +
    'T8dAiwhAi09Pi0AIi0DHT9aLCA74l/e7fhXWi8fHi9YIi9ZPx0CLCECLT0+LQAiLQMdP1osI+OKLFdaLx8eL1giL1k/HQIsIQItPT4tACItAx0/Wiwj44osV' +
    '1ovHx4vWCIvWT8dAiwhAi09Pi0AIi0DHT9aLCA79Lfe7fhXWi8fHi9YIi9ZPx0CLCECLT0+LQAiLQMdP1osIi/m9FdaLx8eL1giL1k/HQIsIQItPT4tACItA' +
    'x0/WiwgO/RH3FPv7FfceiwX3MPjLBftiiwX2+OAV1ovHx4vWCIvWT8dAiwhAi09Pi0AIi0DHT9aLCA79Lfe7+NEV1ovHx4vWCIvWT8dAiwhAi09Pi0AIi0DH' +
    'T9aLCA5N+In3JBX3YosF/B74bAX4HvhsBftiiwX8JfxsBfm7/GwV92KLBfwe+GwF+B74bAX7YosF/CX8bAUOTdv3JBX3YosF+CX4bAX8JfhsBftiiwX4Hvxs' +
    'BZf8bBX3YosF+CX4bAX8JfhsBftiiwX4HvxsBQ7v90L4nBX6RPxwBYv3VgX9XPfmBYuXBflc9+YFi/dYBf5E/HAFDu8cBJ34nBWL9xIF/kT4cAWL+1gF+Vz7' +
    '5gWLfwX9XPvmBYv7VgUO7/d2968V+hyLBYv3OgX+HIsFi/egFfociwWL9zoF/hyLBQ7v+OXvFfc9iwWL+CgF+CKLBYv3MwX8IosFi/gnBfs9iwWL/CcF/CKL' +
    'BYv7MwX4IosFDu/6nvcEFfcI9wgF+/b39gX39vf2BfsI9woF+/b79wX79vf3BfsI+woF9/b79gX79vv2BfcI+wgF9/b39gUO7xwEe/kwFf49iwWL+z4F+j2L' +
    'Bfxq9+AV1IvGxYvWCIvTUMdCiwhBi1BPi0MIi0DHUdSLCIv9ihXUi8bGi9UIi9NQxkKLCEKLT1CLQwiLQcdQ1IsIDu/3YvkmFfgYiwWL+7oF9z2LBYv3ugX4' +
    'F4sFi/c8BfwXiwWL97sF+z2LBYv7uwX8GIsFi/2JFfpEiwWL9zwF/kSLBQ7v9zz4SxX3OIsFifcTxL3Ziwi9i6x1000I8jLUYPCLCPcni/cm6Ij3iwj7OIsF' +
    'i/sIWE45iwhYi2miRcgI+wDpRLIpiwj7KYv7JS6P+4wIDu/6D/fPFfc9iwWL+EIF/diLBYv7MwX5L4sFDvvV+jqLFf46iwWL+zoF+jqLBQ77tt35whX3R4sF' +
    '92v4awWYiwX3bfxrBfdFiwX7wfkJBftbiwUO+3n4TfkgFfckiwV/99EF95/7PwXT9xIF+673JgX3rvcmBUP3FAX7n/s/BZf30QX7JIsFmPvRBfug9z8FQ/sU' +
    'Bfeu+yYF+677JgXT+xIF96D3PwUO9wv5QvfuFffWi/eY95mL99UIi/fV+5j3mfvWiwj71Yv7mfuZi/vVCIv71feZ+5n31YsIi/chFfuHi/ta91mL94gIi/eI' +
    '91r3WfeHiwj3iIv3WftZi/uICIv7iPtZ+1n7iIsI+2H3RxX3DIsFi/dKBfcHiwXp+0oF9xiLBfsB92UFuqizwYvVCIv3ByjCR4sI+6SLBfcM+50Vi/dGBfcC' +
    'iwWoi7x4i0sIi0tcbGqLCA74/fo8dBX4PIv37Pfsi/g8CIv4PPvs9+z8PIsI/DyL++z77Iv8PAiL/Dz37Pvs+DyLCIv3QhX73Iv7nveei/fcCIv33Pee9573' +
    '3IsI99yL9577nov73AiL+9z7nvue+9yLCPw8+OUVi/uC91X7VveDiwj3Y4v3MvcmpvdWCPtEiwV3JzdF+wSLCPsli/sL9wmL9yUIi/cm9wv3Cvcliwj3BIvv' +
    'RJ8oCPdEiwVv91X7Qfcl+2OLCPuDi/tV+1WL+4MIDvvW+Gj50RX3TIv3K/cqi/dNCIv3Tvsr9yz7TIsI+06L+yz7LIv7TgiL+033LPsq906LCIv3KhUjizje' +
    'i/EIi/Le3/OLCPGL3jeLJAiLJTg4JYsIDvvi+OL5nBWPcpF0knUI90SLBXfGhcWLzAiL984Fi/dL+wjo+0OLCPtSi/sOKIv7GQj3QHsFi8y/ruOLCNqLsV6L' +
    'OAiLWQUliwX7e4v7BjeL+ygIi/sd5jD3M4sI7YvNsrO4CIT3mBWL+xsFaGlMblSLCDuLZ6uLwwiLxb+/9weLCA774fcG+qgVivth9xn7J/dtiwj3aYv3GPcm' +
    'i/diCIvZBYv3Y/sY9yn7a4sI+2mL+xv7KIz7ZAj3QosVi/cIxef3B4sI9weLwzGM+woIiz0Fi/sLUzT7BosI+wmLUeOL9woIDnb594sV90+LBYscBdIF/FeL' +
    'BfvSi/tD+12L+58Ii/uj90P7W/fSiwjfiwWL+ZgF90iLBQ77Dvo4HARxFYr3b/sj9y77dIsI+2aL+yv7GYv7SwiLLLU/yE0Ii4YF+wZqNPsLivsACIr7N/cD' +
    'J/RPCPeu+zUF0WPfWosgCIshLFkiiwj7Fosv2Iv3HQj7RIsFi/t99zv7I/d7iwj3WYv3RvCL920Ii+xo20bICIuNBfSs5vcBkfEIlvdT+yjvP7cI+633NwVG' +
    'szPRi+EIi9TH3PcTiwj3GIvIMoz7Dgjz/QQVivsF+w08TK8I+6D3LQVDtEXEj+sIkPcM9wLPxWoI96/7NQXTYspMizoIDv0M+IccBq4V+1WLBftj+xAFi/ss' +
    'Bfdv9xUFk4sFi/0tBfdBiwUO+/L3CvoWFfk7iwWL9x8F/EmLBYuSBfct9wMF92/3M7Lbi+QIi/cf+xft+12LCPtUi/sbKIv7LAj3OosFi9PMuOqLCOeL0l6L' +
    'QwiLT1xgKz8I++j7oQUO++r4XvoMFfdni/cr7ov3HwiL8jzP+yKcCIuRBfcCmtbLi+YIi/cV+xTw+1aLCPtQi/spK4n7IAj3O4sFjcfXs+iLCOaLymGLTwiL' +
    'S0BeJYsIP4sFi/sPBdeLBfcOi9hdi0oIi0xCXSOLCCqLOrGIwAj7RIsFjvsh9y8v91mLCA74dPdRixX3PYsF+pQcBdIF+z2LBfsRHPouFfi6iwWL9xsF+9qL' +
    'BYuVBfX3CQX3QvdUrs6L1giL9xD7AvD7NosI+y2L+w0yi/slCPcviwWLzLqxzosIyovGZ4tMCItNYVlFPwj7pPu7Bf0eHAVmFftciwX7N/sRBYv7NAX3Vfcp' +
    'BZSLBYv9OAX3NYsFDvgY+jn3ERX4BosFi/sRBfcuiwWL9xEF7osFi/caBSiLBYv4vQX7XIsF+9j8wgX9fPuSFfc9iwX6lBwF0gX7PYsF/ZuLFftciwX7N/sR' +
    'BYv7NAX3VfcpBZSLBYv9OAX3NYsF+fj8NxX7aIsFi5YF91338gWWiwUO+Lv63PcRFfgGiwWL+xEF9y6LBYv3EQXuiwWL9xoFKIsFi/i9BftciwX72PzCBf18' +
    '+5IV9z2LBfqUHAXSBfs9iwX+Zf3JFfdEi/cU7ov3GAiL81TU+waZCIuVBd6dv82L6QiL9wIw9wL7PYsI+yyL+xk4hPsOCPcuiwWQutSlxIsIzIu0ZItRCItG' +
    'WF1Ciwg3iwWL+xIF34sF8Yu6V4tGCItNTmI+iwhLi0yigq0I+zeLBZT7CvcQQPc6iwj6wvwuFftoiwWLlgX3XffyBZaLBQ75iBwF0m4V91GL8fcfi/c4CIvZ' +
    'BYv3Nyj3H/tUiwj7UIsi+x6L+zgIiz0Fi/s48fsf91OLCP5b+fAV91GL8fcfi/c4CIvZBYv3Nyj3H/tUiwj7UIsi+x6L+zgIiz0Fi/s48fsf91OLCPsL/dMV' +
    '9z2LBfqUHAXSBfs9iwXJHPqUFSSLZt6L5AiL2QWL47Pf74sI84utN4szCIs9BYsyZjgmiwj+W/nwFSSLZt6L5AiL2QWL47Pf74sI84utN4szCIs9BYsyZjgm' +
    'iwgO/Ob3PBwE8BX3J4sF91b3ugX7XYsFDvzm9+scBPAV9yiLBfsg97oF+12LBQ5e+B8cBRUVzIvAwYvMCIvMVsBKiwhJi1ZWi0oIi0rAVc2LCPg5ixXMi8DB' +
    'i8wIi8xWwEqLCEmLVlaLSgiLSsBVzYsIDvup+ZIcBdMV/L6LBYv7IgX4vosFDv1W9y/8NhX3C4sF9zSL0r+L9woIi/cAULz7FpAIi/caBSyLBW37egXdiwXU' +
    'i6R7i1oIi1pyekKLCPsKiwUO/TsO/TsO+U/64IsV+SD5IAX9IPkgBfsI+wgF92f7ZgXjM/cVIe8+CD+aPpg+iwj+losFi/s6BfqWiwXYi9iY15oIJz77FSEz' +
    'Mwj7Z/tmBQ73jvk0ixX4Wov3lfeui/hmCIv4YvuV96z8R4sI/HiLBYv9MAX7T4sFi/suBfdPiwWL/TAF91L3PBWL+IgF+EiLBYv3LgX8SIsFi/iIBfetiwX3' +
    '7Yv3RPtsi/v6CIv7/vtE+277/4sIDvdz+RmLFfhai/eV966L+GYIi/hi+5X3rPxHiwj8eIsFi/03BSOLBYv7IAXziwWL/TcF91L3PBWL+I8F+NeLBYv3IAX8' +
    '14sFi/iPBfetiwX37Yv3RPtsi/v6CIv7/vtE+277/4sIDiT3SIsV+gSLBYv3PAX9RosFixwFKgX7UosF+KX9iRXQi8TAi80Ii81SwEaLCEeLUlaLSQiLScRW' +
    'z4sIDhwE5xUAAQAAAAQAAAzERKZfDzz1AAMIAAAAAADhgFONAAAAAOGAU6j6F/1sFKoI3QAAAAMAAgAAAAAAAAVAAUgFhQA0BYUANAWFADQFhQA0BYUANAWF' +
    'ADQFhQA0BYUANAWFADQFhQA0BYUANAWFADQFhQA0BYUANAWFADQFhQA0BYUANAWFADQFhQA0BYUANAfzADQFPAC0BdgAegXYAHoFxgC0BM8AtATPALQEzwC0' +
    'BM8AtATPALQEzwC0BM8AtATPALQEzwC0BM8AtATPALQEzwC0BM8AtAS5ALQF+AB6BfIAtAImALQCJv/KBEwAAQImAAsCJgC0Aib/0gIm//ACJgBsAiYAmQSR' +
    'AGQFYAC0BIYAtAc6ALQGBwC0BgcAtAYeAHoGHgB6Bh4AegYeAHoGGAB6Bh4AegYeAHoGHgB6Bh4AegYeAHoGHgB6Bh4AegYeAHoGHgB6Bh4AegYYAHoGGAB6' +
    'BhgAegYYAHoGGAB6BRwAtAYeAHoFJgC0BSIAdAUqAGIF9AC0Be4AtAX0ALQF9AC0BfQAtAX0ALQF9AC0BfQAtAX0ALQF7gC0Be4AtAXuALQF7gC0Be4AtAWF' +
    'ADQH4gA0BXUAOQVuADQFbgA0BW4ANAVuADQFbgA0BW4ANAUIAHoEfgBaBH4AWgR+AFoEfgBaBH4AWgR+AFoEfgBaBH4AWgR+AFoEfgBaBH4AWgR+AFoEfgBa' +
    'BH4AWgR+AFoEfgBaBH4AWgR+AFoEfgBaBH4AWgdXAFoE5gCeBOYAngSSAGgEkgBoBOYAaATmAGgEqgBoBKoAaASqAGgEqgBoBKoAaASqAGgEqgBoBKoAaASq' +
    'AGgEqgBoBKoAaASqAGgEqgBoAvYAFAToAGgEuwCeAfAAfAHw/7AD4P/LAfD/1gHw//EB8ACeAfD/uAHwAFIB8AB8AfD/5gRkAJ4B8ACeAuAAngcCAJ4EugCe' +
    'BLoAngTMAGgEzABoBMwAaATMAFMExgBoBMwAaATMAGgEzABoBMwAaATMAGgEzABoBMwAaATMAGgEzABoBMwAaATGAGgExgBoBMYAaATGAGgExgBoBOYAngTm' +
    'AGgDAwCeBDkAbATuALQCngAUBLsAngS7AJ4EuwCeBPUAngSwAJ4EuwCeBLsAngS7AJ4EuwCeBLsAngT1AJ4E9QCeBPUAngT1AJ4E9QCeBH8ANgaMAEYEXgBB' +
    'BH8ANgR/ADYEfwA2BH8ANgR/ADYEfwA2BH8ANgRrAH4FFgCoBKkAaAUiAHQEkgBoBGYAHgTjAG4FDAB6A0EAYAThAJoE8QB9BSsAeATdAJ4E9gB6BIcAYgTz' +
    'AHoE9gB6BScAaAJNAKACTQCgBBcAUgQXAGYC6wDaAusAYALrAOIC6wB7A2kAkANpAHsHugB6BREAIgXMAHgC4gAuAqkBBgIpAMAC4gAuA64AkAQAAAAIAAAA' +
    'BIABAAIWAKACFgCgAmYA0gO6ANIDhgCgA4YAoAHuAHgCFgBQAk4AgAJOAKAG6gCgAk4AoAJqAIACTgCgBKkAZASpAFAFSwCuBUsA7QVLAOIFSwDDBUsA0gVL' +
    'ANIFSwDOBUsAqAVLAOADpgAAA8UAUgQCAHIFXgBoB1AAqAOlAIIDmQCIA5oAcgTSAG4EbQBoAm8AYwOJAHADkQBnBscASwZrAEsHDgBkB9sA5gKVAKgClQCW' +
    'BLoBFAPSANQCJQCbAkAAAAJAAAAHogEABeEAFAXGAEwEgAC0AAEAAAfA/hIAABV0+hj3aBSqAAEAAAAAAAAAAAAAAAAAAAE0AAQFIQGQAAUAAAUzBM0AAACa' +
    'BTMEzQAAAs0AjAKfAAACAAUDAAAAAgAEoAAADwAAACAAAAAAAAAAAFJTTVMAwAAgIZIHwP4SAAAHwAHuAAAAAQAAAAAEXgXSAAAAIAAIAAAABwBaAAMAAQQJ' +
    'AAAAUAAAAAMAAQQJAAEACgBQAAMAAQQJAAIADgBaAAMAAQQJAAMATABoAAMAAQQJAAQAGgC0AAMAAQQJAAUANgDOAAMAAQQJAAYAGgEEAEMAbwBwAHkAcgBp' +
    'AGcAaAB0ACAAMgAwADEANgAgAFQAaABlACAASQBuAHQAZQByACAAUAByAG8AagBlAGMAdAAgAEEAdQB0AGgAbwByAHMASQBuAHQAZQByAFIAZQBnAHUAbABh' +
    'AHIANAAuADAAMAAwADsAZwBpAHQALQBhADUAMgAxADMAMQA1ADkANQA7AFIAUwBNAFMAOwBJAG4AdABlAHIALQBSAGUAZwB1AGwAYQByAEkAbgB0AGUAcgAg' +
    'AFIAZQBnAHUAbABhAHIAVgBlAHIAcwBpAG8AbgAgADQALgAwADAAMAA7AGcAaQB0AC0AYQA1ADIAMQAzADEANQA5ADUASQBuAHQAZQByAC0AUgBlAGcAdQBs' +
    'AGEAcgAAAAIAAAADAAAAFAADAAEAAAAUAAQC4AAAACQAIAAEAAQALwA5AH4ArAD/AQMBEQEpAWkBoQGwHvkgFCAdICIgJiGS//8AAAAgADAAOgCgAK4BAgEQ' +
    'ASgBaAGgAa8eoCATIBggIiAmIZL//wAAAK8AAAAAAAAAAAAAAAAAAAAAAAAAAODpAADg3ODj354AAQAkAAAAQADIAOABggGEAYYBiAGKAYwBjgAAAj4AAAAA' +
    'AAAAAAEuAOoBAgD1ANsBKADpAQEA7gDvARoBEgEHAPsBCAD3AQoBCwEPAREBEADsAPQAAQAWABcAGQAaACcAKAApACoAMwA0ADUANgA3ADkATQBOAE8AUABR' +
    'AFIAYABhAGIAYwBpAPAA+gDxARkBGAEqAGoAfwCBAIMAhQCSAJMAlACVAJ4AnwCgAKIAowClALkAugC7ALwAvgC/AM4AzwDQANEA2ADyAPgA8wEWAS8A6wDc' +
    'AN4A9gDdAPkBIQErARwBHgENARcBGwEsAR0BFQEjASQBKQDDASABDAEtASIBHwEOASYBJQEnAO0ABAAFAAYAAwACAAcAFQAYABsAHAAdAB4ALQAuAC8AKwEx' +
    'ADgAPgA/AEAAOwA6ARMAPABUAFUAVgBXAGQA2QC9AHoAawByAH0AeAB8AH4AggCHAIgAiQCGAJkAmgCbAJYA2gCkAKoAqwCsAKcApgEUAKgAxADFAMYAwADT' +
    'AIAA0gAIAGwBMgCEADAAmABYAMEAPQCpAFMAwgAJAHkACgB7AAsAcwAMAHUADQB2AA4AdwAPAHQAEABtABEAbwASAHAAEwBxABQAbgAfAIoAIACLACEAjAAi' +
    'AI0AIwCOACQAjwAlAJAAJgCRADEAnAAyAJ0AQQCtAEIArgBDAK8ARACwAEUAsQBGALIARwCzAEgAtABJALUASgC2AEsAtwBMALgAWQDHAFoAyABbAMkAXADK' +
    'AF0AywBeAMwAXwDNAGUA1ABmANUAZwDWAGgA1wD/AQABBQEGAQMBBAADAAAAAAAA/qQAjAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAMAAAAAAAAAAIADAAB' +
    'AH8AAQCBAJ0AAQCfALwAAQC+AMIAAQDEANgAAQDbANwAAQDfAN8AAQDhAOIAAQDwAPEAAQEjASUAAQEnAScAAQExATMAAQABAAAACgAkADIAAkRGTFQADmxh' +
    'dG4ADgAEAAAAAP//AAEAAAABa2VybgAIAAAAAQAAAAEABAAJAAgAAgAKABIAAQACAAAAEAABAAIAAAjmAAEBHgAEAAAAigi+CL4IvgIACKYIpgimCKYIpgim' +
    'AoYCDgIcCKYIpgimCL4Ivgi+CL4Ivgi+CL4Ivgi+CL4Ivgi+CL4Ivgi+CL4Ivgi+CL4COgi+AkgChgKGAoYChgKGAoYChgKGAowCqgK4AsYCxgLGAsYCxgLG' +
    'AuQIpgLuA7QEAgO6BAIDxAQCBAID7gP4BAIEAgQICKYIpga4BrgGuAQSBBwEJgRCBEIEQgQsBEIEQgRCBEIEQgRCBEIEQgRCBFAIkARQBFAEUARQBFAEUARQ' +
    'BF4E4AVACKYE/gUQBSYFQAVGBbAIvgimBd4GHAYiCJAIkAYcBiIGPAY8BjwGSgZ0BrIGuAa+CJYIlgiQCL4IlgigCKAIpgisCL4IxAACACUAFwAZAAAAJwAn' +
    'AAMAKQAqAAQALQAuAAYAMQA8AAgAPgBOABQAUQBSACUAVABaACcAYABpAC4AgwCEADgAkgCSADoAlQChADsApACkAEgApgCnAEkAuwC7AEsAvQDBAEwAwwDK' +
    'AFEAzADPAFkA0QDXAF0A2QDZAGQA3QDdAGUA3wDgAGYA5ADmAGgA6ADpAGsA6wDrAG0A9AD0AG4A+AD4AG8A+gD6AHAA/wEEAHEBBwEJAHcBDAEMAHoBEAEQ' +
    'AHsBEwETAHwBFwEgAH0BKAEoAIcBMQExAIgBMwEzAIkAAwEI/7sBCf9SARj/uwADAQz/owEP/3UBF/+YAAcA+/+YAQb/owEM/4ABFv+vARf+9QEa/68BHf+j' +
    'AAMA6f+7AQj/uwEJ/zsADwB4/68Aff+vAIb/mACm/5gAp/+YAMD/mADB/68Aw/8vANL/uwDp/7sA9/+YAQn/UgEM/14BD/9eARj/jAABARj/mAAHAHj/rwCn' +
    '/6MA6f+YAQz/rwEP/2kBF/+AARj/XgADAOn/mAEM/7sBD/9pAAMBDP+jAQ//jAEX/5gABwB4/5wA6f+AAQn/OwEM/5gBD/8vARP/owEX/5gAAgEM/7sBD/+A' +
    'ADEAFgBFABkARQAaAEUAGwBFABwARQAdAEUAHgBFAB8ARQAgAEUAIQBFACIARQAjAEUAJABFACUARQAmAEUAJwBFACkARQAqAEUALQBFAC4ARQAxAEUAMgBF' +
    'ADQARQA1AEUANgBFADcARQA4AEUATQBFAE8ARQBRAEUAfwBFAIAARQCUAEUAlQBFAJYAUQCXAEUAmABRAJkARQCaAEUAmwBRAJwARQCdAEUAngBRAJ8ARQCg' +
    'AEUAoQBFAL0ARQDZAEUA+ABFAAEBGP/jAAIAmQBFAJsARQAKAJUAUQCWAEUAlwBRAJgARQCZAFEAmgBRAJsAUQCcAFEAnQBRAJ4ARQACAJYARQCYAFEAAgCW' +
    'AEUAmABFAAEAmABFAAIBD/9SARf/dQACAQ//rwEX/7sAAgD//3UBA/91AAEBD//GAAUA//+YAQP/mAEP/68BF/+7ARj/uwADAQ//rwEX/7sBGP+7AAMBCf9p' +
    'AQ//uwEY/14AIAAB/68AAv+vAAP/rwAE/68ABf+vAAb/rwAH/68ACP+vAAn/rwAK/68AC/+vAAz/rwAN/68ADv+vAA//rwAQ/68AEf+vABL/rwAT/68AFP+v' +
    'ABX/rwAz/68AUf+MAGD/mABp/68A+v+YAP//jAED/4wBBf8AAQf/LwEI/y8BCf8vAAcAlQBFAJcARQCZAEUAmgBFAJsARQCcAEUAnQBFAAQBB//JAQj/yQEJ' +
    '/8kBG//1AAUBBf+jAQf/uwEI/7sBCf+7ARj/owAGAOT/7ADo/+wA6f+jAPX/jAEP/0YBGP67AAEBGP+jABoAUf+MAGD/gABh/68AY/9pAGT/aQBl/2kAZv9p' +
    'AGf/aQBo/2kAzv+7AM//uwDR/7sA0v+7ANP/uwDU/7sA1f+7ANb/uwDX/7sA+v+AAP//RgEB/7sBAv+7AQP/RgEb/9IBHv+vAR//rwALAFH/dQBg/7sAY/91' +
    'AGT/dQBl/3UAZv91AGf/dQBo/3UA+v+7AP//uwED/7sADwBR/68AYP+cAM7/mADR/5gA0v+YANP/mADU/5gA1f+YANb/mADX/5gA+v+cAP//qQEA/4wBA/+p' +
    'AQT/jAABAOn/gAAGAMP/owDp/3UA9f8AAQ//OwEW/6MBGP+vAAMA5P/jAOj/8gEG/ukACgBR/14AYP+vAGL/owBj/5gAZP+YAGX/mABm/5gAZ/+YAGj/mAD6' +
    '/68ADwBR/14AYP9pAGH/aQBi/4wAY/9GAGT/RgBl/0YAZv9GAGf/RgBo/0YAaf+AAOb/aQD6/2kA//87AQP/OwABAFH/jAABAFH/mAB0ABYARQAX/68AGP+v' +
    'ABkARQAaAEUAGwBFABwARQAdAEUAHgBFAB8ARQAgAEUAIQBFACIARQAjAEUAJABFACUARQAmAEUAJwBFACj/rwApAEUAKgBFAC0ARQAuAEUAMQBFADIARQA0' +
    'AEUANQBFADYARQA3AEUAOABFADn/rwA6/68AO/+vADz/rwA9/68APv+vAD//rwBA/68AQf+vAEL/rwBD/68ARP+vAEX/rwBG/68AR/+vAEj/rwBJ/68ASv+v' +
    'AEv/rwBM/68ATQBFAE7/rwBPAEUAUf+MAFL/rwBT/68AVP+vAFX/rwBW/68AV/+vAFj/rwBZ/68AWv+vAFv/rwBc/68AXf+vAF7/rwBf/68AYP9eAH8ARQCA' +
    'AEUAlABFAJUARQCXAEUAmQBFAJoARQCbAEUAnABFAJ0ARQCeAMUAnwBFAKAARQChAEUAogBFAKMARQCkAEUAuQBFALsARQC9AEUAzv9eANH/XgDS/14A0/9e' +
    'ANT/XgDV/14A1v9eANf/XgDZAEUA3/+jAOD/IwDi/6MA4/+MAOT/owDl/6MA5/+jAOj/owD0/68A+ABFAPr/XgD//68BA/+vARn/dQEa/3UBHP+vAR3/dQEg' +
    '/6MAAQDp/7sAAgDp/7sBGP91AAEA6f+vAAEBMgBFAAQA//+AAQD/dQED/4ABBP91AAEBGP+vAAYAY/+7AGT/uwBl/7sAZv+7AGf/uwBo/7sAAh5YAAQAAB6w' +
    'IRgARAA5AAAAAAAAAAAAAAAAAB4AAAAAAAAACgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACXAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAARQAAAAAAAAAAAAAAAAAAAAAAAP+7AAAAFAAAAAD/2AAA/2D/UgAAAAAAAAAA/8YAAAAAAAD/mAAA/+L/0gAA/9v/mAAA' +
    'AAD/uwAAAAAAAP/OAAD/gP/iAAAAAP/pAAAAAAAAAAAAAP+7AAAAAP/pAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/4gAA/3T/aQAAAAAAAAAA' +
    'AAAAAAAAAAD/mAAAAAAAAAAAAAD/mAAAAAAAAAAAAAAAAP/YAAD/owAAAAAAAAAAAAAAAAAAAAAAAP+vAAAAAP/vAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAA/5j/jAAA/68AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAdAAD/rwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAA/7sAAAAAAAAAAAAAAAAAAP+6AAAAAAAAAAAAAAAA/8P/uwAAAAAAAAAA/7oAAAAAAAD/uwAAAAAAAAAAAAAAAAAA/6YAAP+vAAAAAAAAAAD/uwAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/1AAAAAAAA/68AAAAAAAAAAAAAAAD/ugAe/9gAAAAA/9j/dQAA/1L/aQAL/7sAAP+YAAAAAP+7AAD/dAAAAAAAAAAA' +
    '/3X/jAAAAAD/aQAAAAAAAP8vAAD+9f9eAAD/XgAA/4AAAP+7/7v/nP+7AAAAAP9vAAAAAAAAACgAAAAAAAAAAP/sAAAAAAAA/84ACgAAAAAAKP/s/7v/4AAA' +
    '/9gAAAAAAAAAAP/pABT/7AAAAAAAAAAAAB7/7AAAAAAAAAAAAAD/zgAAAAD/rwAAAAAAAAAAAAD/4wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACXAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/YAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/7sAAP9eAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/4wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAABRAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIP/eACAAAP+vACAAAAAAAAAAIAAA' +
    '/4wAAAAg/68AAAAAAAAAAAAAACAAAP+7AAAAIAAAABEAAABF/4AAAP9e/4wAIAAgAAD/rwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/7sAAAAA' +
    'AAAACv/YAAAAAP91AB7/9gAAAAAAAAAA/7v/uwAA/68AAP+vAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/6YAAP9e/4AAHgAAAAAAAAAAAAAAAAAAAAAAAP+v' +
    'AAAAAAAAAAAAAAAAAAAAAAAA/4wAAAAAAAAAAP9j/6//u/9pAAD/b/+vAAAAAP91ACgAAP/G/14AAP87AAAAAP+vAAAAAAAAAAAAAP+AAAAAAAAA/7sAAP8j' +
    '/7sAAAAAAAAAAAAAAAAAAAAAAAD/df9G/4AAAAAAAAAAAP/vAAAAAAAAAAAAAAAAAAAAAP9g/4z/w/9S/y//av9pAAD/gP9pAAAAKAAA/2kAAP+7AAAAAP+7' +
    'AAAAAAAA/6P/gP+7/4AAAAC6/7sAAP8M/0YAAAAA/7sAAAAAAAAAAAAAAAD/df71/5gAAAAAAAAAAAAA/14AAAAA/14AAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAA/2n/aQAAAAAAAAAAAAAAAAAAAAD/owAAAAAAAAAAAAD/uwAAAAAAAP/iAAAAAAAAAAD/mAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/vAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAP+7AAAAAAAAAAAAAAAA/2n/XgAAAAAAAAAA/7oAAAAAAAD/mAAAAAD/0gAAAAD/mAAAAAAAAAAA/6MAAAAAAAD/gAAA/+kAAAAA' +
    'AAAAAAAAAAD/3gAAAAAAAAAA/9IAAAAAAAD/uwAAAAAAAAAAAAAAAP+YAAAAAAAAAAD/rwAA/6P/OwAAAAAAAAAA/5gAAAAAAAD/dQAAAAD/uwAAAAD/gAAA' +
    'AAAAAAAAAAAAAAAAAAD/jAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/4wAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAABFAAAAAAAAAAAAAAAAAAD/gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+wAAAAAAAAAAAAAAAAAAAAAAAAAAABdAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAP/iAAAAAAAAAAD/9gAAAAAAAAAAAAD/zwAAAAAAAAAAAAAAAAAAAAD/3gAAAAAAAAAAAAAAAABdAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/iAAAAAAAAAAAAAAAAAAAAAAAA/7sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+vAAD/uwAAAAAAAP+7AAD/rwAAAAAAAAAg' +
    '/yP/7P+7AAAAAP+7AAAAAAAAAAAAAAAA/4AAAACuAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+YAAAAAAAAAAAAAP/iAAAAAAAAAAAAAAAAAAAAAP/S' +
    'AAAAAAAAAAAAAAAAAAAAAAAA/4wAAAAA/6MAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/o/+YAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/YAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//UAAAAAAAAAAAAAAAAAAAAAAAAAAABFAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/GAAD/ugAAAAD/jAAAAAAAAAAA' +
    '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' +
    'AAAAAP+7AAAAAP9pAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/2kAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/7sAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/9gAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAA/9IAAP+YAAAAAAAAAAAAAAAAAAD/4gAAAAAAAP+7AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/uwAA' +
    'AAD/mAAA/zv/IwAAAAAAAAAAAAAAAAAAAAD/RgAAAAAAAAAAAAD/gAAAAAAAAAAAAAAAAP87AAD/AAAAAAAAAAAAAAAAAAAAAAAAAP91AAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAP+v/8QAAP9GAAD/zv+7AAD/uwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/7sAAAAAAAAAAAAA/68AAP8M/3UAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+A/9X/jP7oAB3/jP+vAAAAHf9jAAAAAAAA/4AAAP+MAAAAAAAAAAAAAAAAAAAAAP+MAAAAAAAA' +
    '/zUAAAAA/wAAAAAA/6MAAAAAAAAAAAAAAAD/O/9SAAD/6QAAAAD/dQAA/4AAAP+v/t4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+wAAAAAP87' +
    'AAAAAAAAAAAAAP/YAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/1IAAP+A/tIAAAAAAAAAAAAAAAAAAAAAAAD/gAAAAAAAAAAAAAD/gAAA' +
    'AAAAAAAA/zsAAAAAAAAAAP/iAAAAAP9eAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/1gAAAAA/q8AAAAAAAAAAAAA' +
    'AAAAAAAAAAD/gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/6f9eAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAA/ukAAAAA/zsAAAAAAAAAAAAAAAAAAAAAAAD/owAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/pAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAADoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/uwAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB4AAAAAAAAAAAAAAAD/uwAAAAAAAAAA/7oAAAAAAAD/7AAA' +
    'AAAAAAAAAAAAAAAA/8wAAP+YAAAAAAAAAAD/owAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/9gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/7sAAAAAAAAAAAAAAAAAAAAAAAD/2AAAAAAAAAAAAAD/sP/YAAAAAP/1AAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAP+7AAAAAAAAAAAAAAAA/5j/gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+7AAAAAAAAAAD/uwAA/vX/RgAAAAAAAAAA/68AAAAAAAD/gP+7AAD/uwAA/7v/jAAAAAAAAAAA' +
    'AAAAAAAAAAD/UgAA/6MAAAAAAAAAAAAAAAAAAP+vAAAAAAAA/5gAAP+7AAD/mAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/3UAAAAAAAAAAAAAAAAAAAAA' +
    'AAD/YAAAAAAAAAAAAAD/agAAAAAAAAAAAAAAAP+7AAD/gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/GAAD/9f9vAAD/6QAA' +
    'AAAAAP/pAAD/7wAAAAAAAAAA//IAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/28AAAAAAAAAAAAAAAAAAAAAAAD/mwAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAP+6AAAAAAAAADwAAAAAAAAAHgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+6AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    '/6YAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/6MAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAP+Y/5gAAP8jAAD/owAAAAAAAP+vAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+7AAAAAAC6/wAAAP7e/zsAAAAA/+AAAAAA' +
    '/94AAAAAAAD/if+AAAAAAAAAAAAAAAAAACgAAP/jAAAAAAAAAAAAAAAAAAAAAP/OAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAA/68AAAAA/4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAIADgABAIMAAACFANgAgwDaANwA1wDfAOMA2gDmAOgA3wDsAPQA4gD3APgA6wD6APsA7QD+AQUA7wEHAQ4A9wERARYA/wEZ' +
    'ASABBQEiASMBDQExATEBDwABAAEBMQAFAAUABQAFAAUABQAFAAUABQAFAAUABQAFAAUABQAFAAUABQAFAAUABwARABcAFwAEAAcABwAHAAcABwAHAAcABwAH' +
    'AAcABwAHAAcALQAaAAAAAAAYABgAAAAAABgAGAAAAAAACAAVABsAAAAAAAAABAAEAAQABAA9AAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEACIABAAT' +
    'ABIADQAIAD4ACAAIAAgACAAIAAgACAAqACoAKgAqACoAJAAjABkADAAMAAwADAAMAAwAHgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgAC' +
    'AAIAJgABAAEAAQABAAAAAAABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAB8AHAACAAkAJQAJACUACQAJAAkACQAJAAkAFgAAAAAAAgACAAIAAQABAAEAAQA/' +
    'AAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAHAAKAA4AEQAGAAMAAwADADwAAwADAAMAAwADAAMAAwADADwAAwADAAsAIAAhAAsACwALAAsACwAL' +
    'AAsAFAAAAAEAEgABAAAAAAA2AAAAQgArADcAAAAAAEAAKwA2AAAAAAAAADUAOgAzADQAMwA0ADMANAAEAAAAAABBAAAAAAAFAA8AAAAAAB0AMAAuADEAMQAw' +
    'AC4ALAAAACgAKAAoACcAJwAPADgAOQAAAAAAEAAPAB0ADwAQAA8AAAAAADIAMgA7AAQAMgApACkAAAAAAC8AQwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAQAAgBlAAEAFQAFABYAFgABABcAGAAEABkAJwABACgAKAAEACkAKgABACsALAATAC0ALgABAC8AMAATADEAMgABADMAMwAhADQAOAABADkATAAEAE0ATQAB' +
    'AE4ATgAEAE8ATwABAFAAUAAQAFEAUQAMAFIAXwAJAGAAYAAWAGEAYQAcAGIAYgASAGMAaAANAGkAaQAXAGoAfgAHAH8AgAABAIEAkQACAJIAkgAiAJMAkwAC' +
    'AJQAlAABAJUAlQAOAJYAlgAdAJcAlwAOAJgAmAAdAJkAnQAOAJ4AngAVAJ8AoQABAKIApAADAKUAuAACALkAuQADALoAugACALsAuwADALwAvAALAL0AvQAB' +
    'AL4AvgAGAL8AzQAIAM4AzgAKAM8AzwAbANAA0AAZANEA1wAKANgA2AAYANkA2QABANoA2gACANsA2wAQANwA3AACAN8A3wAkAOAA4AAvAOEA4QA3AOIA4gAn' +
    'AOMA4wArAOUA5QAkAOYA5gAzAOcA5wA1AOwA7AAqAO0A7QAxAO8A7wApAPEA8QApAPMA8wApAPQA9AAEAPcA9wA2APgA+AABAPoA+gAWAPsA+wAPAP4A/gAU' +
    'AP8A/wAlAQABAAAjAQEBAgAmAQMBAwAlAQQBBAAjAQUBBQAgAQcBCQAeAQoBCwAaAQwBDAAPAQ0BDQAsAQ4BDgAtAREBEQARARIBEgAPARMBEwAUARQBFAAP' +
    'ARUBFQARARYBFwAPARkBGgAoARsBGwAyARwBHAAEAR0BHQAoAR4BHwAfASABIAAuASIBIgAwASMBIwA4ATABMAAPATEBMQA0AAEAAAAKADgAUgACREZMVAAO' +
    'bGF0bgASAA4AAAAKAAFDQVQgABIAAP//AAEAAAAA//8AAgAAAAEAAmNjbXAADmxvY2wAFAAAAAEAAAAAAAEAAQAEAAoAOAB6AJoABAAAAAEACAABAB4AAgAK' +
    'ABQAAQAEACwAAgArAAEABACXAAIAlgABAAIAKwCWAAYAAAABAAgAAQAKAAIAEgAmAAEAAgA1AKAAAQAEAAAAAgEMAAEANQABAAAAAwABAAQAAAACAQwAAQCg' +
    'AAEAAAACAAQAAAABAAgAAQASAAEACAABAAQAoQACAQwAAQABAKAABAAAAAEACAABABIAAQAIAAEABAEzAAIBDAABAAEANQ=='
);

const CARD_FONT_BOLD = (
    'T1RUTwAMAIAAAwBAQ0ZGIHbGSrMAAADUAACOd0dERUYJ5AprAACZTAAAAFhHUE9TsZNbpwAAmaQAAC66R1NVQuAz16IAAMhgAAABDE9TLzJxqTc4AACUeAAA' +
    'AGBjbWFwvMkWjwAAljgAAAL0aGVhZDB48pYAAI9MAAAANmhoZWEWIQq0AACUVAAAACRobXR44BpzVQAAj4QAAATQbWF4cAE0UAAAAADMAAAABm5hbWUZBDK6' +
    'AACU2AAAAWBwb3N0/sAAvgAAmSwAAAAgAABQAAE0AAABAAQCAAEBAQtJbnRlci1Cb2xkAAEBAUf4jAD4jQH4jgwA+I8C+JAD+BQE+9cMA/dSDAQeSIKMj4uL' +
    'HkiCjI+LiwwHHPmz/UEcFKocCOcFHATUD48dAACOcxIcBsoRAHYCAAEABwAOABUAHAAjACoAMQA4AD8ARgBNAFQAWwBiAGkAcAB3AH4AhQCMAJMAowCpALAA' +
    'twC8AMMAygDRANgA3wDmAO0A9AD7AQIBCQEQARUBGwEiASkBMAE3AT4BRQFMAVIBWQFgAWcBbQF0AXsBggGJAZABlwGeAaUBrAGzAboBwQHHAc4B1QHcAeMB' +
    '6gHxAfgB/wIPAhUCHAIjAicCLAIzAjoCQQJIAk8CVgJdAmQCawJyAnkCgAKGAosCkgKZAqACpwKuArUCvALDAskC0ALXAt4C6wLzAvsDBQMMAxYDHAMgAyMD' +
    'TQN1A38DhEFicmV2ZXVuaTFFQTB1bmkxRUEydW5pMUVBNHVuaTFFQTZ1bmkxRUE4dW5pMUVBQXVuaTFFQUN1bmkxRUFFdW5pMUVCMHVuaTFFQjJ1bmkxRUI0' +
    'dW5pMUVCNnVuaTFFQjh1bmkxRUJBdW5pMUVCQ3VuaTFFQkV1bmkxRUMwdW5pMUVDMnVuaTFFQzR1bmkxRUM2SWRpZXJlc2lzLmRvdWJsZUl0aWxkZXVuaTFF' +
    'Qzh1bmkxRUNBT2hvcm51bmkxRUNDdW5pMUVDRXVuaTFFRDB1bmkxRUQydW5pMUVENHVuaTFFRDZ1bmkxRUQ4dW5pMUVEQXVuaTFFREN1bmkxRURFdW5pMUVF' +
    'MHVuaTFFRTJVaG9yblV0aWxkZXVuaTFFRTR1bmkxRUU2dW5pMUVFOHVuaTFFRUF1bmkxRUVDdW5pMUVFRXVuaTFFRjBZZ3JhdmV1bmkxRUY0dW5pMUVGNnVu' +
    'aTFFRjhhYnJldmV1bmkxRUFGdW5pMUVCN3VuaTFFQjF1bmkxRUIzdW5pMUVCNXVuaTFFQTV1bmkxRUFEdW5pMUVBN3VuaTFFQTl1bmkxRUFCdW5pMUVBMXVu' +
    'aTFFQTNkY3JvYXR1bmkxRUI5dW5pMUVCQnVuaTFFQkR1bmkxRUJGdW5pMUVDMXVuaTFFQzN1bmkxRUM1dW5pMUVDN2lkaWVyZXNpcy5kb3VibGVpdGlsZGV1' +
    'bmkxRUM5dW5pMUVDQmxkb3RvaG9ybnVuaTFFQ0R1bmkxRUNGdW5pMUVEMXVuaTFFRDN1bmkxRUQ1dW5pMUVEN3VuaTFFRDl1bmkxRURCdW5pMUVERHVuaTFF' +
    'REZ1bmkxRUUxdW5pMUVFM3V0aWxkZXVob3JudW5pMDBCNXVuaTFFRTV1bmkxRUU3dW5pMUVFOXVuaTFFRUJ1bmkxRUVEdW5pMUVFRnVuaTFFRjF5Z3JhdmV1' +
    'bmkxRUY1dW5pMUVGN3VuaTFFRjlxdW90ZXJldmVyc2Vkb25lLnN1cHN0d28uc3Vwc3RocmVlLnN1cHN1bmkwMEEwYXJyb3dyaWdodERjcm9hdExkb3Q0LjBJ' +
    'bnRlciBVSSBhbmQgSW50ZXIgaXMgYSB0cmFkZW1hcmsgb2YgcnNtcy5Db3B5cmlnaHQgMjAxNiBUaGUgSW50ZXIgUHJvamVjdCBBdXRob3JzSW50ZXIgQm9s' +
    'ZEludGVyAAABACIAAK0AALAAAK4AAKsBAK8AAYcMAIoAACMBALEAACUBALUAALICAZQHACcDALgAAZwAALkAALYBAZ0CACsEALoAADAAAL0AAL8AAI0AAaAA' +
    'AL4AALsBAaELADEFAa0AAMQAAMECAa4HADcDAMUAAbYDADsAAEIAAMgAAboFAMkAAcAEAMoAAcUAAMsAAcYAAMwBAJAAAEMAAKIAAEQAAM4AAEUAAccAAEYA' +
    'ANEBAM8BAcgHAEcDANUAAdABANYAANMBAdIBAEsCAdQAAE4BANcAAFAAANoAANwAAJMAAdUAANsAANgBAdYLAFEDAJUAAFUBAOAAAeICAOEAAN4BAeUGAFcD' +
    'AOMAAOIAAewDAFsAAJ0AAKcAAAUAAGEAAGQAAGIAABEJAAcAAAIAAGAAACAAAHsAAAkBADwAAD4AAFwAAF4AACEAAAQAAGcAABAAAF0AAKAAAD0AAA4AAG8A' +
    'AIkAAHQAAEEAAAgAAGgAAAMAAGkAAHcAAHUAAfAAAA0AAA8AAHkAABsBAHIAAGoAAHgAAB0AAB8AAB4AAAwAAKgAAJ8AAJwAAF8AAJcAAEAAAD8AAAsAAKUA' +
    'AKoAAKEAAIsAAI8AAHMAAGYAAfECAJsAAJ4AAKMAAAYAAH0AAHwAAIMAAIAAAIUAAAEAAfQBAJoAAfYBATQCAAEAAwBJAM8BUwGrAgMCcAMEA3wD4wRQBM8F' +
    'TgXkBo4HHAenCDII0gmHCiAKdArwC1UL7Aw1DGcMqwzvDUgNuw4PDmkO2A9DD64QLxDFEUARahHcEhASJhJ9EwgTMRNaE5gT6xQpFGAUpBToFQMVdxXKFloW' +
    'vRdiGAMYoxkyGacaHRqoGysbthxTHPAdox5rHxgfuiBbIRIh3yKOItkjYCO4JEckbSS4JR4leyXZJkwm2SdiJ80oQCi5KTEpvypjKukrICuaK+8sKCxyLLwt' +
    'Fi13Le0uNy7HL2gwKjD+MeAytjOhNKI1WjYlNv03yDipOZ86cDsgO8E8eT1cPis++z9wP+VARUDXQUxB30JDQuhDXkPURGBE5UVxRhNGsEdNSABIyUl2SchK' +
    'Y0quSuJLNUu6TApMLkxSTItMxk0cTWpNok24Te9OZ06xTzlPl1A2UNFRaVH3UmZS1lNbU9lUXlT1VYxWOVb7V6JYQljhWZZaXVsLW31b8VwvXLFdOl2OXdte' +
    'aV70X1xfu2AaYHlg7WFbYdFiS2LFY1Zj/GSFZLRlKGV6Zc1mYmbIZy5nomgeaK9o4Wk2adhqiWsBa2Rr8GxPbHZs1m1sba9uI26zbtZvi3AbcNJxCHE9cbhy' +
    'NHJwcqty0HL1c21z3XTFdUh2A3YadjB2VHZqdn52knapdt128XcGdxp3P3dkd4t3oHe1d8p37XhReJV4y3jveSl5Y3mKebF51XoIekZ6nHrgezJ7Tnthe4Z7' +
    '2nyGfUJ9ln4Yfnp+rn98f6J/94B2gQCBd4JLgxyDMoNIg4yDoYPhg+SD54QxhJmFAYU92g73nLyLFffliwX3A/fuBfiliwX3B/vuBffniwX8nhwF0gX8JIsF' +
    'mv4dFbb3GgW49yq390W992EIv/tfuvtEu/stCLj7GgUO95y8ixX35YsF9wP37gX4pYsF9wf77gX354sF/J4cBdIF/CSLBZr+HRW29xoFuPcqt/dFvfdhCL/7' +
    'X7r7RLv7LQi4+xoFsPq3Fd2Lzs2L2wiL20jMOYsIOItISos7CIs7zkneiwj8T4sV3YvOzYvbCIvbSMw5iwg4i0hKizsIizvOSd6LCA73nLyLFffliwX3A/fu' +
    'BfiliwX3B/vuBffniwX8nhwF0gX8JIsF9+z3OBX3C4vg64/3PQj7N4sFh0t5al6LCEaLUPL7FYsI+xCLOiuH+z0I9zmLBY7FoLK1iwjKi84k9xOLCPvd/sEV' +
    'tvcaBbj3Krf3Rb33YQi/+1+6+0S7+y0IuPsaBQ73nLyLFffliwX3A/fuBfiliwX3B/vuBffniwX8nhwF0gX8JIsFmv4dFbb3GgW49yq390W992EIv/tfuvtE' +
    'u/stCLj7GgX7tPqrFfdniwX7H/fLBfuqiwUO95y8ixX35YsF9wP37gX4pYsF9wf77gX354sF/J4cBdIF/CSLBZr+HRW29xoFuPcqt/dFvfdhCL/7X7r7RLv7' +
    'LQi4+xoF+7r6qxX3Z4sF92P3ywX7q4sFDvecvIsV9+WLBfcD9+4F+KWLBfcH++4F9+eLBfyeHAXSBfwkiwXI9yoV9yP3PgX3Ivs+BfeaiwWLkgX7tfe8Bft6' +
    'iwX7tPu8BYuEBfdq/rMVtvcaBbj3Krf3Rb33YQi/+1+6+0S7+y0IuPsaBQ73nLyLFffliwX3A/fuBfiliwX3B/vuBffniwX8nhwF0gX8JIsF92DCFfc2i/cF' +
    '9ov3HgiL9x77BfX7NosI+zWL+wYhi/seCIv7HvcGIPc1iwj7Uf5UFbb3GgW49yq390W992EIv/tfuvtEu/stCLj7GgX7TfrYFUaLWrqLzQiLzby60IsI0Yu7' +
    'XItJCItJWlxGiwgO95y8ixX35YsF9wP37gX4pYsF9wf77gX354sF/J4cBdIF/CSLBfdg9x4V91iL9yn3HYv3Qgj7RIsFizdCTCuLCCqLQsqL3wj7Q4sFi/tC' +
    '9yr7HfdXiwj7Uf6nFbb3GgW49yq390W992EIv/tfuvtEu/stCLj7GgUO95y8ixX35YsF9wP37gX4pYsF9wf77gX354sF/J4cBdIF/CSLBZr+HRW29xoFuPcq' +
    't/dFvfdhCL/7X7r7RLv7LQi4+xoF+0v+oxXli9XQi+AIi+FBzzGLCDCLQUeLNQiLNtVG5osIDvecvIsV9+WLBfcD9+4F+KWLBfcH++4F9+eLBfyeHAXSBfwk' +
    'iwWa/h0VtvcaBbj3Krf3Rb33YQi/+1+6+0S7+y0IuPsaBSP6qxXD1QXb9HL3GPt1iwj7M4sFi/stBfcziwWai5CEhHwIPvscBQ73nLyLFffliwX3A/fuBfil' +
    'iwX3B/vuBffniwX8nhwF0gX8JIsFy/cPFfcj9z4F9yL7PgX3mosFi5IF+7X3vAX7eosF+7T7vAWLhAX3Z/6YFbb3GgW49yq390W992EIv/tfuvtEu/stCLj7' +
    'GgVtHAWDFfdKiwX3S/egBfuFiwUO95y8ixX35YsF9wP37gX4pYsF9wf77gX354sF/J4cBdIF/CSLBcv3DxX3I/c+Bfci+z4F95qLBYuSBfu197wF+3qLBfu0' +
    '+7wFi4QF92f+mBW29xoFuPcqt/dFvfdhCL/7X7r7RLv7LQi4+xoFxRwFgxX3SosF+xD3oAX7hYsFDvecvIsV9+WLBfcD9+4F+KWLBfcH++4F9+eLBfyeHAXS' +
    'BfwkiwXL9w8V9yP3PgX3Ivs+BfeaiwWLkgX7tfe8Bft6iwX7tPu8BYuEBfdn/pgVtvcaBbj3Krf3Rb33YQi/+1+6+0S7+y0IuPsaBfcQHAWDFbnGBdTocPcI' +
    '+1aLCPshiwWL+xkF9yGLBZmLkISDfQhL+wYFDvecvIsV9+WLBfcD9+4F+KWLBfcH++4F9+eLBfyeHAXSBfwkiwXL9w8V9yP3PgX3Ivs+BfeaiwWLkgX7tfe8' +
    'Bft6iwX7tPu8BYuEBfdn/pgVtvcaBbj3Krf3Rb33YQi/+1+6+0S7+y0IuPsaBWEcBYwV9wqL4eGO9yoI+zaLBYZReW5eiwhHi0/n+xWLCPsQizs1h/sqCPc5' +
    'iwWNvqGvtIsIyovOL/cUiwgO95y8ixX35YsF9wP37gX4pYsF9wf77gX354sF/J4cBdIF/CSLBcj3KhX3I/c+Bfci+z4F95qLBYuSBfu197wF+3qLBfu0+7wF' +
    'i4QF92r+sxW29xoFuPcqt/dFvfdhCL/7X7r7RLv7LQi4+xoF+0v+oxXli9XQi+AIi+FBzzGLCDCLQUeLNQiLNtVG5osIDvecvIsV9+WLBfcD9+4F+KWLBfcH' +
    '++4F9+eLBfyeHAXSBfwkiwX3YvcDFfdYi/cq9x2L90EI+0WLBYs3Q00qiwgri0LJi98I+0SLBYv7Qvcq+xz3V4sI+1P+jBW29xoFuPcqt/dFvfdhCL/7X7r7' +
    'RLv7LQi4+xoF+6ccBYMV90qLBfdL96AF+4WLBQ73nLyLFffliwX3A/fuBfiliwX3B/vuBffniwX8nhwF0gX8JIsF9173AxX3V4v3Kvcci/dCCPtDiwWLN0JN' +
    'KosIK4tCyYvfCPtEiwWL+0H3Kfsd91iLCPtP/owVtvcaBbj3Krf3Rb33YQi/+1+6+0S7+y0IuPsaBSwcBYMV+xD3oAX7hYsF90v7oAUO95y8ixX35YsF9wP3' +
    '7gX4pYsF9wf77gX354sF/J4cBdIF/CSLBfdi9wMV91iL9yr3HYv3QQj7RYsFizdDTSqLCCuLQsmL3wj7RIsFi/tC9yr7HPdXiwj7U/6MFbb3GgW49yq390W9' +
    '92EIv/tfuvtEu/stCLj7GgUhHAWDFbnGBdTocPcI+1aLCPshiwWL+xkF9yGLBZmLkISEfQhK+wYFDvecvIsV9+WLBfcD9+4F+KWLBfcH++4F9+eLBfyeHAXS' +
    'BfwkiwX3YPcIFfdXi/co9xyL90EI+0KLBYs3Qkwriwgqi0PKi98I+0KLBYv7Qfcp+xz3VosI+1H+kRW29xoFuPcqt/dFvfdhCL/7X7r7RLv7LQi4+xoFaBwF' +
    'jBX3C4vg4Y/3Kgj7NosFhlF5bl6LCEeLT+b7FYsI+xCLOzWH+ykI9ziLBY6+oK+1iwjKi84v9xOLCA73nLyLFffliwX3A/fuBfiliwX3B/vuBffniwX8nhwF' +
    '0gX8JIsF92D3HhX3WIv3Kfcdi/dCCPtEiwWLN0JMK4sIKotCyovfCPtDiwWL+0L3Kvsd91eLCPtR/qcVtvcaBbj3Krf3Rb33YQi/+1+6+0S7+y0IuPsaBftL' +
    '/qMV5YvV0IvgCIvhQc8xiwgwi0FHizUIizbVRuaLCA750byLFffliwX3Jvf2BfhliwWL+/YF+nCLBYv3kQX9SosFi/gIBfkTiwWL940F/ROLBYv3/wX5R4sF' +
    'i/eRBRz69osFRv4pFfe/+WcF1osFi/1nBQ7l9xuLFfkJiwX35Iv3RPdDi/eACIv3cfsy9xj7PJMIi5oF9y2t9wf3AYv3RQiL93P7Ofc0+9uLCPzjiwX3xRz7' +
    'KRWL+CgF96SLBfcti+wxi/sRCIv7BTw/+0eLCPuc+PkVi/gNBfeLiwX3I4vaQYv7AQiL+wwqQfsXiwgO9475pncV+AyL93z3ka33qQj7yYsFbfs2+xQq+z6L' +
    'CPt6i/sx9z6L99cIi/fQ9y/3R/d9iwj3Pov3FCun+zYI98mLBV/34/uW91b754sI/B2L+7/7q4v8ewiL/Hj3u/us+CGLCA73jvkh/DgV9yCLBfc7i9O9i/cP' +
    'CIv1Q8T7EoUIkNMF9+2h92f3hqz3nAj7yYsFbfs2+xQq+z6LCPt6i/sx9z6L99cIi/fQ9y/3R/d9iwj3Pov3FCun+zYI98mLBV/34/uW91b754sI/B2L+7/7' +
    'q4v8ewiL/Fv3mPum9/1rCHD7NQXniwXLi6N6i18Ii19zeUuLCPsTiwUO92r5J4sV+FmL96X3rIv4ZgiL+GT7pfes/FSLCPyliwWLHPouBffF95sVi/pYBfdi' +
    'iwX3sYv3Kvsoi/vhCIv74/sq+yj7s4sIDnb3G4sV+nuLBYv3kQX9SosFi/gLBfkUiwWL940F/RSLBYv3/AX5SIsFi/eRBf55iwUOdvcbixX6e4sFi/eRBf1K' +
    'iwWL+AsF+RSLBYv3jQX9FIsFi/f8BflIiwWL95EF/nmLBfgi9yIV92eLBfsf98sF+6uLBQ529xuLFfp7iwWL95EF/UqLBYv4CwX5FIsFi/eNBf0UiwWL9/wF' +
    '+UiLBYv3kQX+eYsF+Bz3IhX3ZosF92P3ywX7qosFDnb3G4sV+nuLBYv3kQX9SosFi/gLBfkUiwWL940F/RSLBYv3/AX5SIsFi/eRBf55iwX3+vcqFfcj9z4F' +
    '9yL7PgX3mYsFi5IF+7X3vAX7eYsF+7X7vAWLhAUOdvcbixX6e4sFi/eRBf1KiwWL+AsF+RSLBYv3jQX9FIsFi/f8BflIiwWL95EF/nmLBfer9y4V3ovOzYvb' +
    'CIvbSMw4iwg5i0hKizsIizvOSd2LCPhQixXdi87Ni9sIi9tIzDmLCDiLSEqLOwiLO85J3osIDnb3G4sV+nuLBYv3kQX9SosFi/gLBfkUiwWL940F/RSLBYv3' +
    '/AX5SIsFi/eRBf55iwX4ihz4aBXmi9XQi+AIi+FBzzCLCDGLQUeLNQiLNtVG5YsIDnb3G4sV+nuLBYv3kQX9SosFi/gLBfkUiwWL940F/RSLBYv3/AX5SIsF' +
    'i/eRBf55iwX42fciFcTVBdv0cfcY+3SLCPs0iwWL+y0F9zSLBZqLkISDfAg++xwFDnb3G4sV+nuLBYv3kQX9SosFi/gLBfkUiwWL940F/RSLBYv3/AX5SIsF' +
    'i/eRBf55iwX5Ffc4FfcKi+Hrjvc9CPs2iwWHS3lqXYsIR4tP8vsUiwj7EIs6K4f7PQj3OYsFjcWhsrSLCMuLzST3FIsIDnb3G4sV+nuLBYv3kQX9SosFi/gL' +
    'BfkUiwWL940F/RSLBYv3/AX5SIsFi/eRBf55iwX3/fcPFfcj9z4F9yL7PgX3mosFi5IF+7X3vAX7eosF+7X7vAWLhAX4wPgTFfdJiwX3TPegBfuFiwUOdvcb' +
    'ixX6e4sFi/eRBf1KiwWL+AsF+RSLBYv3jQX9FIsFi/f8BflIiwWL95EF/nmLBff99w8V9yP3PgX3Ivs+BfeaiwWLkgX7tfe8Bft6iwX7tfu8BYuEBfkY+BMV' +
    '90qLBfsQ96AF+4WLBQ529xuLFfp7iwWL95EF/UqLBYv4CwX5FIsFi/eNBf0UiwWL9/wF+UiLBYv3kQX+eYsF9/33DxX3I/c+Bfci+z4F95qLBYuSBfu197wF' +
    '+3qLBfu1+7wFi4QF+Vr4ExW5xgXT6HH3CPtXiwj7IIsFi/sZBfcgiwWai5CEg30IS/sGBQ529xuLFfp7iwWL95EF/UqLBYv4CwX5FIsFi/eNBf0UiwWL9/wF' +
    '+UiLBYv3kQX+eYsF9/33DxX3I/c+Bfci+z4F95qLBYuSBfu197wF+3qLBfu1+7wFi4QF+LP4HBX3C4vg4Y/3Kgj7N4sFh1F5bl2LCEeLUOf7FYsI+xCLOjWH' +
    '+yoI9zmLBY6+oK+1iwjKi84v9xOLCA529xuLFfp7iwWL95EF/UqLBYv4CwX5FIsFi/eNBf0UiwWL9/wF+UiLBYv3kQX+eYsF9/r3KhX3I/c+Bfci+z4F95mL' +
    'BYuSBfu197wF+3mLBfu1+7wFi4QF+Ckc99IV5ovV0IvgCIvhQc8wiwgxi0FHizUIizbVRuWLCA5M9xuLFffFiwWL+NAF+PWLBYv3jQX89YsFi/g0Bfk3iwWL' +
    '95EF/miLBQ73pPmvdxX4Cov3ofeBi/gbCIv3TgX9AIsFi/t8BffYiwWG+1P7FPsM+2iLCPuDi/su90eL99AIi/fQ9zP3Rfd6iwj3Oov3BDS1+yII98qLBWH3' +
    'uvuW92L744sI/ByL+8L7sIv8dwiL/Gv3r/u4+DaLCA73nfcbixX3xYsFi/kPBfkdiwWL/Q8F98aLBYscBdIF+8aLBYv87gX9HYsFi/juBfvFiwUO/Ub4TBwF' +
    '0hX7xYsFixz6LgX3xYsFDv1G+EwcBdIV+8WLBYsc+i4F98WLBdEcBmwV3ovOzYvbCIvbSMw4iwg5i0hKizsIizvOSd2LCPxPixXdi87Ni9sIi9tIzDmLCDiL' +
    'SEqLOwiLO85J3osIDvsH+EwcBdIV+8WLBYsc+i4F98WLBfjTHAXSFfvGiwWLHPouBffGiwX8URwGbBXei87Ni9sIi9tIzDiLCDmLR0qLOwiLO89J3YsI/E6L' +
    'Fd2Lzs2L2wiL20jMOYsIOItISos7CIs7zkneiwj6CYsV3YvOzYvbCIvbSMw5iwg4i0hKizsIizvOSd6LCA79RvhMHAXSFfvFiwWLHPouBffFiwX7khwGYBX3' +
    'ZosF+x/3ywX7qosFDv1G+EwcBdIV+8WLBYsc+i4F98WLBfuYHAZgFfdmiwX3Y/fLBfuqiwUO/Ub4TBwF0hX7xYsFixz6LgX3xYsF+7ocBmgV9yP3PgX3Ivs+' +
    'BfeZiwWLkgX7tfe8Bft6iwX7tPu8BYuEBQ79RvhMHAXSFfvFiwWLHPouBffFiwWAHAZ2FfcKi+Hrjvc9CPs2iwWGS3lqXosIR4tP8vsViwj7D4s6K4f7PQj3' +
    'OYsFjcWhsrSLCMuLzST3FIsIDv1G+EwcBdIV+8WLBYsc+i4F98WLBUQcBmAVw9UF2/Ry9xj7dIsI+zSLBYv7LQX3NIsFmouPhIR8CD77HAUO/Ub4TBwF0hX7' +
    'xYsFixz6LgX3xYsF+yz8WhXli9bQi+AIi+FAzzGLCDGLQEeLNQiLNtZG5YsIDkf4y3cV98eL91D3PIv3wQiL+qUF+8KLBYv+qgWL+yRBQfsLiwj7C4tA1Yv3' +
    'IwiL5wX7xYsFizQFi/vA91H7PPfKiwgO92T3G4sV98WLBYv4PgX3WvduBfg7/RgF9/2LBfzR+eEF+MH5GQX8CYsF/AH8QAUo+wxGLUojCJD35wWL+CsF+8WL' +
    'BQ4g9xuLFfpIiwWL95EF/ReLBYscBNUF+8WLBQ75F/cbixX3w4sFi/lTBYv3BIP3b4j3SQjA+1zH+2WuJAj3j/1TBfeViwX3i/lTBa71yvdtvfddCIj7UIP7' +
    'dIv7BAiL/VMF98eLBYscBdIF/GqLBfuC/UAFbSxd+1tp+zUIaPc2XfdbbekI+4b5QAX8aIsFDve89xuLFffMiwWL+UEFi+OC9zSA90gI5/tOwvsB3vsaCPhA' +
    '/UAF9+mLBYscBdIF+8yLBYv9XwWLKZP7NJb7JghK9y9M9wVQ7Aj8a/mGBfvoiwUO97z3G4sV98yLBYv5QQWL44L3NID3SAjn+07C+wHe+xoI+ED9QAX36YsF' +
    'ixwF0gX7zIsFi/1fBYspk/s0lvsmCEr3L0z3BVDsCPxr+YYF++iLBfmm9zgV9wqL4euO9z0I+zaLBYdLeGpeiwhHi0/y+xWLCPsPizorh/s9CPc5iwWNxaGy' +
    'tIsIy4vNJPcUiwgO9835qXcV+B+L98D3q4v4eQiL+Hv7wPer/B+LCPwfi/vA+6uL/HsIi/x498D7rPgfiwiL96MV+3uL+y73Qov30wiL99T3LvdD93uLCPd7' +
    'i/cu+0KL+9UIi/vT+y77Qvt7iwgO9835qXcV+B+L98D3q4v4eQiL+Hv7wPer/B+LCPwfi/vA+6uL/HsIi/x498D7rPgfiwiL96MV+3uL+y73Qov30wiL99T3' +
    'LvdD93uLCPd7i/cu+0KL+9UIi/vT+y77Qvt7iwj7cRwFcRXdi87Ni9sIi9tIzDmLCDiLSEqLOwiLO85J3osI+E+LFd2Lz82L2wiL20fMOYsIOItISos7CIs7' +
    'zkneiwgO9835qXcV+B+L98D3q4v4eQiL+Hv7wPer/B+LCPwfi/vA+6uL/HsIi/x498D7rPgfiwiL96MV+3uL+y73Qov30wiL99T3LvdD93uLCPd7i/cu+0KL' +
    '+9UIi/vT+y77Qvt7iwj3IRwFexX3Covh6473PQj7NosFhkt5al6LCEeLT/L7FYsI+xCLOyuH+z0I9zmLBY3FobK0iwjKi84k9xSLCA73zfmpdxX4H4v3wPer' +
    'i/h5CIv3g0P3UfsN9xYI9PcoBfso8QUr+x0FI8n7EKz7G4sI/B+L+8D7q4v8ewiL+4LU+1H3DfsXCCL7KAX3KCYF6/cdBfRN9w9r9xqLCPvV+GIVYdl18Iv3' +
    'DwiL99T3LvdD93uLCNeLz3jDZwj7XP45FUCLSJ5Srwj4nfl4BbQ9oSaL+w8Ii/vT+y77Qvt7iwgO9+D5qXcV+B+L98D3q4v4eQiL94NC91L7DPcWCPcNkNvF' +
    'i/ccCIv3WAX7nosFi/tKBYt6goJ6iwj7jIt4n/sbiwiIi4iLiIsI/B+L+8D7q4v8ewiL/Hj3wPus+B+LCIv3oxX7e4v7LvdCi/fTCIv31Pcu90P3e4sI93uL' +
    '9y77Qov71QiL+9P7LvtC+3uLCA73zfmpdxX4H4v3wPeri/h5CIv4e/vA96v8H4sI/B+L+8D7q4v8ewiL/Hj3wPus+B+LCIv3oxX7e4v7LvdCi/fTCIv31Pcu' +
    '90P3e4sI93uL9y77Qov71QiL+9P7LvtC+3uLCCUcBWUV92aLBfsf98sF+6qLBQ73zfmpdxX4H4v3wPeri/h5CIv4e/vA96v8H4sI/B+L+8D7q4v8ewiL/Hj3' +
    'wPus+B+LCIv3oxX7e4v7LvdCi/fTCIv31Pcu90P3e4sI93uL9y77Qov71QiL+9P7LvtC+3uLCPsAHAVlFfdmiwX3Y/fLBfuqiwUO9835qXcV+B+L98D3q4v4' +
    'eQiL+Hv7wPer/B+LCPwfi/vA+6uL/HsIi/x498D7rPgfiwiL96MV+3uL+y73Qov30wiL99T3LvdD93uLCPd7i/cu+0KL+9UIi/vT+y77Qvt7iwj7IxwFbRX3' +
    'I/c+Bfci+z4F95qLBYuSBfu197wF+3qLBfu0+7wFi4QFDvfN+al3Ffgfi/fA96uL+HkIi/h7+8D3q/wfiwj8H4v7wPuri/x7CIv8ePfA+6z4H4sIi/ejFft7' +
    'i/su90KL99MIi/fU9y73Q/d7iwj3e4v3LvtCi/vVCIv70/su+0L7e4sIjf1VFeWL1tCL4AiL4UDPMYsIMYtAR4s1CIs21kbliwgO9835qXcV+B+L98D3q4v4' +
    'eQiL+Hv7wPer/B+LCPwfi/vA+6uL/HsIi/x498D7rPgfiwiL96MV+3uL+y73Qov30wiL99T3LvdD93uLCPd7i/cu+0KL+9UIi/vT+y77Qvt7iwjcHAVlFcPV' +
    'Bdv0cvcY+3SLCPs0iwWL+y0F9zSLBZqLj4SEfAg++xwFDvfN+al3Ffgfi/fA96uL+HkIi/h7+8D3q/wfiwj8H4v7wPuri/x7CIv8ePfA+6z4H4sIi/ejFft7' +
    'i/su90KL99MIi/fU9y73Q/d7iwj3e4v3LvtCi/vVCIv70/su+0L7e4sI+x8cBVIV9yP3PgX3Ivs+BfeZiwWLkgX7tfe8Bft6iwX7tPu8BYuEBfi/+BMV90qL' +
    'BfdL96AF+4WLBQ73zfmpdxX4H4v3wPeri/h5CIv4e/vA96v8H4sI/B+L+8D7q4v8ewiL/Hj3wPus+B+LCIv3oxX7e4v7LvdCi/fTCIv31Pcu90P3e4sI93uL' +
    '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' +
    'i/sqCIv7KTM++06LCA7X+T11Fff+i/dp90OL96MIi/eO+1b3FPuPxQj7G6wF+xKp+wS6i/cDCIvv49P3MIsI9y2L6kaW+wsI97uLBYb3mvts90v73osI+9iL' +
    '+4D7SIv7oQiL+233K/sT95BOCPc4YgX3NmPqXIslCIv7BfsAPvs3iwj7OYv7DdaB9ysI+72LBZT70fd5+zv3+osIDvHWHATVFfhciwWLHPsrBffGiwWLHATV' +
    'BfhbiwWL95EFHPs/iwUO9375gnYV+ASL94v3bov32giL+lsF+8aLBYv+QgWL+0L7DvsR+0+LCPtPi/sP9xGL90IIi/pCBfvFiwWL/lsFi/va94j7bvgHiwgO' +
    '93v5gnYV+ASL94v3bov32giL+ZoF9JnPzYv3EQiL91gF+56LBYv7SgWLeoKCeosI+0+LBYv+QgWL+0L7DvsR+0+LCPtPi/sP9xGL90IIi/pCBfvFiwWL/lsF' +
    'i/va94j7bvgHiwgO9375gnYV+ASL94v3bov32giL+lsF+8aLBYv+QgWL+0L7DvsR+0+LCPtPi/sP9xGL90IIi/pCBfvFiwWL/lsFi/va94j7bvgHiwgkHAZ1' +
    'FfdmiwX7H/fLBfuqiwUO9375gnYV+ASL94v3bov32giL+lsF+8aLBYv+QgWL+0L7DvsR+0+LCPtPi/sP9xGL90IIi/pCBfvFiwWL/lsFi/va94j7bvgHiwj7' +
    'ARwGdRX3ZosF92P3ywX7qosFDvd++YJ2FfgEi/eL926L99oIi/pbBfvGiwWL/kIFi/tC+w77EftPiwj7T4v7D/cRi/dCCIv6QgX7xYsFi/5bBYv72veI+274' +
    'B4sI+yMcBn0V9yP3PgX3Ivs+BfeZiwWLkgX7tfe8Bft6iwX7tPu8BYuEBQ73fvmCdhX4BIv3i/dui/faCIv6WwX7xosFi/5CBYv7QvsO+xH7T4sI+0+L+w/3' +
    'EYv3QgiL+kIF+8WLBYv+WwWL+9r3iPtu+AeLCPtyHAaBFd2Lzs2L2wiL20jMOYsIOItISos7CIs7zkneiwj4T4sV3ovOzYvbCIvbSMw4iwg5i0hKizsIizvO' +
    'Sd2LCA73fvmCdhX4BIv3i/dui/faCIv6WwX7xosFi/5CBYv7QvsO+xH7T4sI+0+L+w/3EYv3QgiL+kIF+8WLBYv+WwWL+9r3iPtu+AeLCPcgHAaLFfcKi+Hr' +
    'jvc9CPs2iwWGS3lqXosIR4tP8vsViwj7D4s6K4f7PQj3OYsFjcWhsrSLCMuLzST3FIsIDvd++YJ2FfgEi/eL926L99oIi/pbBfvGiwWL/kIFi/tC+w77EftP' +
    'iwj7T4v7D/cRi/dCCIv6QgX7xYsFi/5bBYv72veI+274B4sIjPxFFeWL1tCL4AiL4UDPMYsIMYtAR4s1CIs21kbliwgO9375gnYV+ASL94v3bov32giL+lsF' +
    '+8aLBYv+QgWL+0L7DvsR+0+LCPtPi/sP9xGL90IIi/pCBfvFiwWL/lsFi/va94j7bvgHiwjbHAZ1FcPVBdv0cvcY+3SLCPs0iwWL+y0F9zSLBZqLj4SEfAg+' +
    '+xwFDvd7+YJ2FfgEi/eL926L99oIi/maBfSZz82L9xEIi/dYBfueiwWL+0oFi3qCgnqLCPtPiwWL/kIFi/tC+w77EftPiwj7T4v7D/cRi/dCCIv6QgX7xYsF' +
    'i/5bBYv72veI+274B4sI+wEcBnUV92aLBfdj98sF+6qLBQ73e/mCdhX4BIv3i/dui/faCIv5mgX0mc/Ni/cRCIv3WAX7nosFi/tKBYt6goJ6iwj7T4sFi/5C' +
    'BYv7QvsO+xH7T4sI+0+L+w/3EYv3QgiL+kIF+8WLBYv+WwWL+9r3iPtu+AeLCCQcBnUV92aLBfsf98sF+6qLBQ73e/mCdhX4BIv3i/dui/faCIv5mgX0mc/N' +
    'i/cRCIv3WAX7nosFi/tKBYt6goJ6iwj7T4sFi/5CBYv7QvsO+xH7T4sI+0+L+w/3EYv3QgiL+kIF+8WLBYv+WwWL+9r3iPtu+AeLCNscBnUVw9UF2/Ry9xj7' +
    'dIsI+zSLBYv7LQX3NIsFmouPhIR8CD77HAUO93v5gnYV+ASL94v3bov32giL+ZoF9JnPzYv3EQiL91gF+56LBYv7SgWLeoKCeosI+0+LBYv+QgWL+0L7DvsR' +
    '+0+LCPtPi/sP9xGL90IIi/pCBfvFiwWL/lsFi/va94j7bvgHiwj3IBwGixX3Covh6473PQj7NosFhkt5al6LCEeLT/L7FYsI+w+LOiuH+z0I9zmLBY3FobK0' +
    'iwjLi80k9xSLCA73e/mCdhX4BIv3i/dui/faCIv5mgX0mc/Ni/cRCIv3WAX7nosFi/tKBYt6goJ6iwj7T4sFi/5CBYv7QvsO+xH7T4sI+0+L+w/3EYv3QgiL' +
    '+kIF+8WLBYv+WwWL+9r3iPtu+AeLCIz8RRXli9bQi+AIi+FAzzGLCDGLQEeLNQiLNtZG5YsIDvec+M+LFfgjiwX4khwF0gX75YsF+3r9YwVe+ypd+0BZ+18I' +
    'WPddW/dCXPcqCPuC+WMF++eLBQ758PhVixX38YsF91n5jgWo9wWd9wue9xAIoPsUn/sNpiAI91r9jgX38IsF+CUcBdIF++KLBftB/XEFbfsccfs0c/ssCHD3' +
    'LHD3NGr3HAj7SflxBfvRiwX7Sv1xBWn7HXH7NnD7LQhz9y1x9zZt9x0I+0H5cQX74YsFDveLvosV9/WLBfdq98wF0vSnxLLTCLJCp1PQIgj3Y/vMBff+iwX8' +
    'o/mXBfh3+WMF++6LBfs6+44FRSBnPWM6CGTcaNlG9gj7N/eOBfv2iwX4e/1sBQ73fPjtixX3xIsFi/jEBfiz+jYF+/iLBfuI/GQFaEhuTW48CG3Zbsllzwj7' +
    'kPhkBfv5iwX4vP42BQ73fPjtixX3xIsFi/jEBfiz+jYF+/iLBfuI/GQFaEhuTW48CG3Zbsllzwj7kPhkBfv5iwX4vP42BbL6xBX3ZosF92P3ywX7qosFDvd8' +
    '+O2LFffEiwWL+MQF+LP6NgX7+IsF+4j8ZAVoSG5NbjwIbdluyWXPCPuQ+GQF+/mLBfi8/jYFuPrEFfdmiwX7H/fLBfuqiwUO93z47YsV98SLBYv4xAX4s/o2' +
    'Bfv4iwX7iPxkBWhIbk1uPAht2W7JZc8I+5D4ZAX7+YsF+Lz+NgX3LP6KFeWL1dCL4AiL4UHPMYsIMItBR4s1CIs21UbmiwgO93z47YsV98SLBYv4xAX4s/o2' +
    'Bfv4iwX7iPxkBWhIbk1uPAht2W7JZc8I+5D4ZAX7+YsF+Lz+NgX3ePrEFcPVBdv0cvcY+3SLCPs0iwWL+y0F9zSLBZqLj4SEfAg++xwFDvd8+O2LFffEiwWL' +
    '+MQF+LP6NgX7+IsF+4j8ZAVoSG5NbjwIbdluyWXPCPuQ+GQF+/mLBfi8/jYF97T62hX3Covh6473PQj7NosFhkt5al6LCEeLT/L7FYsI+xCLOyuH+z0I9zmL' +
    'BY3FobK0iwjKi84k9xSLCA7q9weLFRwEbYsFi/eRBfxqiwUmiyeLJoYIytTH1cDUCPjl+doFi/dMBRz7k4sFi/uRBfh7iwXqi+qL6o8IUEdSRlpHCPzw/ekF' +
    'Dj/4THUV9zmL9wDUwfMIlYsFi/svBfewiwWL+YUFi/ej+373APuEiwj7jov7SPsDUvtWCPenXQWj09LE9wiLCPcEi8pViywIi4YFi0I8g/tUeAj7cHb7XkOL' +
    '+44Ii/tx9zP7Bvdpiwjg92cVKItFuIviCIvl1bb3A5sIzZT3C5uwpQiL+w0Fi/sKKS77IIsIDj/4THUV9zmL9wDUwfMIlYsFi/svBfewiwWL+YUFi/ej+373' +
    'APuEiwj7jov7SPsDUvtWCPenXQWj09LE9wiLCPcEi8pViywIi4YFi0I8g/tUeAj7cHb7XkOL+44Ii/tx9zP7Bvdpiwjg92cVKItFuIviCIvl1bb3A5sIzZT3' +
    'C5uwpQiL+w0Fi/sKKS77IIsIX/rDFfdmiwX3Y/fLBfuqiwUOP/hMdRX3OYv3ANTB8wiViwWL+y8F97CLBYv5hQWL96P7fvcA+4SLCPuOi/tI+wNS+1YI96dd' +
    'BaPT0sT3CIsI9wSLylWLLAiLhgWLQjyD+1R4CPtwdvteQ4v7jgiL+3H3M/sG92mLCPcpHAT+FfdYi/cp9x2L90II+0SLBYs3Q0wqiwgqi0LKi98I+0OLBYv7' +
    'Qvcq+x33V4sIS/6/FSiLRbiL4giL5dW29wObCM2U9wubsKUIi/sNBYv7Ciku+yCLCA4/+Ex1Ffc5i/cA1MHzCJWLBYv7LwX3sIsFi/mFBYv3o/t+9wD7hIsI' +
    '+46L+0j7A1L7Vgj3p10Fo9PSxPcIiwj3BIvKVYssCIuGBYtCPIP7VHgI+3B2+15Di/uOCIv7cfcz+wb3aYsI9ywcBOMV91iL9yn3HYv3QQj7RYsFizdDTSuL' +
    'CCqLQsmL3wj7Q4sFi/tC9yn7HPdYiwhI/qQVKItFuIviCIvl1bb3A5sIzZT3C5uwpQiL+w0Fi/sKKS77IIsIcRwFmxX3SosF90v3oAX7hYsFDj/4THUV9zmL' +
    '9wDUwfMIlYsFi/svBfewiwWL+YUFi/ej+373APuEiwj7jov7SPsDUvtWCPenXQWj09LE9wiLCPcEi8pViywIi4YFi0I8g/tUeAj7cHb7XkOL+44Ii/tx9zP7' +
    'Bvdpiwj3KRwE/hX3WIv3Kfcdi/dCCPtEiwWLN0NMKosIKotCyovfCPtDiwWL+0L3Kvsd91eLCEv+vxUoi0W4i+IIi+XVtvcDmwjNlPcLm7ClCIv7DQWL+wop' +
    'LvsgiwjF/RcV5YvW0IvgCIvhQM8xiwgxi0BHizUIizbWRuWLCA4/+Ex1Ffc5i/cA1MHzCJWLBYv7LwX3sIsFi/mFBYv3o/t+9wD7hIsI+46L+0j7A1L7Vgj3' +
    'p10Fo9PSxPcIiwj3BIvKVYssCIuGBYtCPIP7VHgI+3B2+15Di/uOCIv7cfcz+wb3aYsI9yccBOMV91iL9yn3HIv3Qgj7Q4sFizdCTSqLCCuLQsmL3wj7RIsF' +
    'i/tB9yn7HfdYiwhN/qQVKItFuIviCIvl1bb3A5sIzZT3C5uwpQiL+w0Fi/sKKS77IIsI9y4cBZsV+xD3oAX7hYsF90z7oAUOP/hMdRX3OYv3ANTB8wiViwWL' +
    '+y8F97CLBYv5hQWL96P7fvcA+4SLCPuOi/tI+wNS+1YI96ddBaPT0sT3CIsI9wSLylWLLAiLhgWLQjyD+1R4CPtwdvteQ4v7jgiL+3H3M/sG92mLCPcsHATj' +
    'FfdYi/cp9x2L90EI+0WLBYs3Q00riwgqi0LJi98I+0OLBYv7Qvcp+xz3WIsISP6kFSiLRbiL4giL5dW29wObCM2U9wubsKUIi/sNBYv7Ciku+yCLCPcjHAWb' +
    'FbrGBdPocfcI+1eLCPsgiwWL+xkF9yCLBZqLkISDfQhK+wYFDj/4THUV9zmL9wDUwfMIlYsFi/svBfewiwWL+YUFi/ej+373APuEiwj7jov7SPsDUvtWCPen' +
    'XQWj09LE9wiLCPcEi8pViywIi4YFi0I8g/tUeAj7cHb7XkOL+44Ii/tx9zP7Bvdpiwj3KRwE6BX3V4v3KPcci/dBCPtCiwWLN0NMKosIKotDyovfCPtBiwWL' +
    '+0H3KPsc91aLCPcr+CMV9wqL4eGO9yoI+zaLBYZReW5eiwhHi0/m+xWLCPsQizs1h/spCPc5iwWNvqGvtIsIyovOL/cUiwj7axz6XBUoi0W4i+IIi+XVtvcD' +
    'mwjNlPcLm7ClCIv7DQWL+wopLvsgiwgOP/hMdRX3OYv3ANTB8wiViwWL+y8F97CLBYv5hQWL96P7fvcA+4SLCPuOi/tI+wNS+1YI96ddBaPT0sT3CIsI9wSL' +
    'ylWLLAiLhgWLQjyD+1R4CPtwdvteQ4v7jgiL+3H3M/sG92mLCJEcBQoV9yP3PgX3Ivs+BfeaiwWLkgX7tfe8Bft6iwX7tPu8BYuEBffn/ssVKItFuIviCIvl' +
    '1bb3A5sIzZT3C5uwpQiL+w0Fi/sKKS77IIsIDj/4THUV9zmL9wDUwfMIlYsFi/svBfewiwWL+YUFi/ej+373APuEiwj7jov7SPsDUvtWCPenXQWj09LE9wiL' +
    'CPcEi8pViywIi4YFi0I8g/tUeAj7cHb7XkOL+44Ii/tx9zP7BvdpiwiVHATvFfcj9z4F9yL7PgX3mYsFi5IF+7X3vAX7eosF+7T7vAWLhAX35P6wFSiLRbiL' +
    '4giL5dW29wObCM2U9wubsKUIi/sNBYv7Ciku+yCLCPdvHAWbFfdKiwX3S/egBfuFiwUOP/hMdRX3OYv3ANTB8wiViwWL+y8F97CLBYv5hQWL96P7fvcA+4SL' +
    'CPuOi/tI+wNS+1YI96ddBaPT0sT3CIsI9wSLylWLLAiLhgWLQjyD+1R4CPtwdvteQ4v7jgiL+3H3M/sG92mLCJEcBQoV9yP3PgX3Ivs+BfeaiwWLkgX7tfe8' +
    'Bft6iwX7tPu8BYuEBffn/ssVKItFuIviCIvl1bb3A5sIzZT3C5uwpQiL+w0Fi/sKKS77IIsIxf0XFeWL1tCL4AiL4UDPMYsIMYtAR4s1CIs21kbliwgOP/hM' +
    'dRX3OYv3ANTB8wiViwWL+y8F97CLBYv5hQWL96P7fvcA+4SLCPuOi/tI+wNS+1YI96ddBaPT0sT3CIsI9wSLylWLLAiLhgWLQjyD+1R4CPtwdvteQ4v7jgiL' +
    '+3H3M/sG92mLCJUcBO8V9yP3PgX3Ivs+BfeZiwWLkgX7tfe8Bft6iwX7tPu8BYuEBffk/rAVKItFuIviCIvl1bb3A5sIzZT3C5uwpQiL+w0Fi/sKKS77IIsI' +
    '98ccBZsV90uLBfsR96AF+4WLBQ4/+Ex1Ffc5i/cA1MHzCJWLBYv7LwX3sIsFi/mFBYv3o/t+9wD7hIsI+46L+0j7A1L7Vgj3p10Fo9PSxPcIiwj3BIvKVYss' +
    'CIuGBYtCPIP7VHgI+3B2+15Di/uOCIv7cfcz+wb3aYsIlRwE7xX3I/c+Bfci+z4F95mLBYuSBfu197wF+3qLBfu0+7wFi4QF9+T+sBUoi0W4i+IIi+XVtvcD' +
    'mwjNlPcLm7ClCIv7DQWL+wopLvsgiwj4CRwFmxW5xgXU6HD3CPtWiwj7IYsFi/sZBfchiwWZi5CEhH0ISvsGBQ4/+Ex1Ffc5i/cA1MHzCJWLBYv7LwX3sIsF' +
    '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' +
    '9xf3LosI9zGL3vsei/tYCIv7WTf7H/swiwgOT/kIdRX3oIv3Ufcltfd/CPurvgVz+w0+QfsIiwj7NIs39yGL91wIi/de3/cf9zSLCPcIi9VDpPsICPervwVh' +
    '93r7Uvci+52LCPvli/tm+3yL++4Ii/vs92b7fPfliwgOT/iH/DYV9yCLBfc7i9O9i/cPCIv1RMT7EoUIj88F94Kf9zn3ILL3bgj7q74Fc/sNPkH7CIsI+zSL' +
    'N/chi/dcCIv3Xt/3H/c0iwj3CIvVQ6T7CAj3q78FYfd6+1L3Ivudiwj75Yv7Zvt8i/vuCIv71fdL+3P3vW4IcfsyBeaLBcuLpHuLXwiLX3J5S4sI+xOLBQ6l' +
    '+K14FfdKi+j3ALTlCJqLBYv7RwX3u4sFixwF0gX7wIsFi/zEBYGLBWPkM/cF+1KLCPuMi/ti+1WL/BIIi/wI91r7YPeWiwjn94UV+zCLN/cfi/dZCIv3WN33' +
    'Hvcyiwj3Lovh+xeL+18Ii/teNPsa+y2LCA6l+K14FfdKi+j3ALTlCJqLBYv7RwX3u4sFixwEvgX3EosFi/dIBfsSiwWL6wX7wIsFiysF+7mLBYv7SAX3uYsF' +
    'i/uwBYGLBWPkM/cF+1KLCPuMi/ti+1WL/BIIi/wI91r7YPeWiwjn94UV+zCLN/cfi/dZCIv3WN33Hvcyiwj3Lovh+xeL+18Ii/teNPsa+y2LCA5e+Q11FfeY' +
    'i/dG9w3C904I+6S+BWs1PF0iiwj7K4sl6YT3Swj5kYsFi98Fi/gS+333Tfu4iwj724v7Zvt+i/vtCIv79fdm+3L36osI+5H5RxWX9x7h7vcjiwj3H4vaMJr7' +
    'JggOXvkNdRX3mIv3RvcNwvdOCPukvgVrNTxdIosI+yuLJemE90sI+ZGLBYvfBYv4Evt99037uIsI+9uL+2b7fov77QiL+/X3Zvty9+qLCPuR+UcVl/ce4e73' +
    'I4sI9x+L2jCa+yYI/GL47xXdi87Ni9sIi9tIzDmLCDiLSEqLOwiLO85J3osI+E+LFd2Lzs2L2wiL20jMOYsIOItISos7CIs7zkneiwgOXvkNdRX3mIv3RvcN' +
    'wvdOCPukvgVrNTxdIosI+yuLJemE90sI+ZGLBYvfBYv4Evt99037uIsI+9uL+2b7fov77QiL+/X3Zvty9+qLCPuR+UcVl/ce4e73I4sI9x+L2jCa+yYI++z4' +
    '4xX3Z4sF+x/3ywX7qosFDl75DXUV95iL90b3DcL3Tgj7pL4FazU8XSKLCPsriyXphPdLCPmRiwWL3wWL+BL7ffdN+7iLCPvbi/tm+36L++0Ii/v192b7cvfq' +
    'iwj7kflHFZf3HuHu9yOLCPcfi9owmvsmCPvx+OMV92aLBfdj98sF+6uLBQ5e+Q11FfeYi/dG9w3C904I+6S+BWs1PF0iiwj7K4sl6YT3Swj5kYsFi98Fi/gS' +
    '+333Tfu4iwj724v7Zvt+i/vtCIv79fdm+3L36osI+zccBQoV9yP3PgX3Ivs+BfeaiwWLkgX7tfe8Bft6iwX7tPu8BYuEBfc+/OsVl/ce4e73I4sI9x+L2jCa' +
    '+yYIDl75DXUV95iL90b3DcL3Tgj7pL4FazU8XSKLCPsriyXphPdLCPmRiwWL3wWL+BL7ffdN+7iLCPvbi/tm+36L++0Ii/v192b7cvfqiwj7kflHFZf3HuHu' +
    '9yOLCPcfi9owmvsmCPuD/vcV5YvW0IvgCIvhQM8xiwgxi0BHizUIizbWRuWLCA5e+Q11FfeYi/dG9w3C904I+6S+BWs1PF0iiwj7K4sl6YT3Swj5kYsFi98F' +
    'i/gS+333Tfu4iwj724v7Zvt+i/vtCIv79fdm+3L36osI+5H5RxWX9x7h7vcjiwj3H4vaMJr7Jgj7NPjjFcPVBdv0cvcY+3WLCPsziwWL+y0F9zOLBZuLj4SE' +
    'fAg++xwFDl75DXUV95iL90b3DcL3Tgj7pL4FazU8XSKLCPsriyXphPdLCPmRiwWL3wWL+BL7ffdN+7iLCPvbi/tm+36L++0Ii/v192b7cvfqiwj3DBwFGBX3' +
    'C4vh6473PQj7NosFhkt5al6LCEeLT/L7FYsI+xCLOyuH+z0I9ziLBY7FoLK1iwjKi84k9xOLCPwJ/PkVl/ce4e73I4sI9x+L2jCa+yYIDl75DXUV95iL90b3' +
    'DcL3Tgj7pL4FazU8XSKLCPsriyXphPdLCPmRiwWL3wWL+BL7ffdN+7iLCPvbi/tm+36L++0Ii/v192b7cvfqiwj7MxwE7xX3Ivc+Bfci+z4F95qLBYuSBfu1' +
    '97wF+3qLBfu0+7wFi4QF9zv80BWX9x7h7vcjiwj3H4vaMJr7Jgg1+k8V90qLBfdL96AF+4WLBQ5e+Q11FfeYi/dG9w3C904I+6S+BWs1PF0iiwj7K4sl6YT3' +
    'Swj5kYsFi98Fi/gS+333Tfu4iwj724v7Zvt+i/vtCIv79fdm+3L36osI+zMcBO8V9yL3PgX3Ivs+BfeaiwWLkgX7tfe8Bft6iwX7tPu8BYuEBfc7/NAVl/ce' +
    '4e73I4sI9x+L2jCa+yYIjfpPFfdKiwX7EPegBfuFiwUOXvkNdRX3mIv3RvcNwvdOCPukvgVrNTxdIosI+yuLJemE90sI+ZGLBYvfBYv4Evt99037uIsI+9uL' +
    '+2b7fov77QiL+/X3Zvty9+qLCPszHATvFfci9z4F9yL7PgX3mosFi5IF+7X3vAX7eosF+7T7vAWLhAX3O/zQFZf3HuHu9yOLCPcfi9owmvsmCM/6TxW5xgXU' +
    '6HD3CPtWiwj7IYsFi/sZBfchiwWZi5CEhH0ISvsGBQ5e+Q11FfeYi/dG9w3C904I+6S+BWs1PF0iiwj7K4sl6YT3Swj5kYsFi98Fi/gS+333Tfu4iwj724v7' +
    'Zvt+i/vtCIv79fdm+3L36osI+zMcBO8V9yL3PgX3Ivs+BfeaiwWLkgX7tfe8Bft6iwX7tPu8BYuEBfiz+BwV9wqL4eGO9yoI+zaLBYdReG5eiwhHi0/n+xWL' +
    'CPsPizo1h/sqCPc5iwWNvqGvtIsIy4vNL/cUiwj8DP5YFZf3HuHu9yOLCPcfi9owmvsmCA5e+Q11FfeYi/dG9w3C904I+6S+BWs1PF0iiwj7K4sl6YT3Swj5' +
    'kYsFi98Fi/gS+333Tfu4iwj724v7Zvt+i/vtCIv79fdm+3L36osI+zccBQoV9yP3PgX3Ivs+BfeaiwWLkgX7tfe8Bft6iwX7tPu8BYuEBfc+/OsVl/ce4e73' +
    'I4sI9x+L2jCa+yYI+4P+9xXli9bQi+AIi+FAzzGLCDGLQEeLNQiLNtZG5YsIDvxW+YL68hX7fosFi9cFi9mtueaLCLKLr4OkhAjB93YFZpY3ny2LCPtji/sw' +
    '+wqL+4IIizUF+1mLBYv7eQX3WYsFi/4NBfe/iwWL+g0F936LBQ6o+QX8ThX3z4v3dvcoi/fDCIv66QX7u4sFi/tQBX6LBWLkL/cF+1CLCPuMi/tk+1WL/A4I' +
    'i/wG91/7Q/eQiwj3SYvj57TlCKKLBYv7YgWL+ycuRvstiwj7JotGzG/KCPuWQwW8+zT3QvsG96yLCJD5QhX7MIs29xCL91cIi/dU3vcd9zKLCPcui+H7F4v7' +
    'WgiL+1w0+wv7LYsIDpX4QPkbFYv3KOTh9xSLCPcSi9c4i/sfCIv9JwX3wYsFi/lbBYv3mvst9zP7fIsI+zqL+wI5SvsmCIv43gX7uosFixz6LgX3wIsFDv1a' +
    '9xSLFffAiwWL+vIF+8CLBfcq9yYV5YvWz4vhCIvgQNAxiwgwi0FGizYIizXVR+aLCA79WvcUixX3wIsFi/ryBfvAiwVD9y4V3ovOzYvbCIvbSMw4iwg5i0hK' +
    'izsIizvOSd2LCPhPixXei87Ni9sIi9tIzDiLCDmLSEqLOwiLO85J3YsIDvsu9xSLFffAiwWL+vIF+8CLBfi//vIV98CLBYv68gX7wIsF98r3LhXei87Ni9sI' +
    'i9tIzDiLCDmLSEqLOwiLO85J3YsI/E6LFd2Lzs2L2wiL20jMOYsIOItISos7CIs7zkneiwj8T4sV3YvOzYvbCIvbSMw5iwg4i0hKizsIizvOSd6LCA79WvcU' +
    'ixX3wIsFi/ryBfvAiwX3tvc4FfcKi+Hrjvc9CPs2iwWHS3hqXosIR4tP8vsViwj7D4s6K4f7PQj3OYsFjcWhsrSLCMuLzST3FIsIDv1a9xSLFffAiwWL+vIF' +
    '+8CLBbr3IhX3ZosF+x/3ywX7qosFDv1a9xSLFffAiwWL+vIF+8CLBbT3IhX3ZosF92P3ywX7qosFDv1a9xSLFffAiwWL+vIF+8CLBZL3KhX3I/c+Bfci+z4F' +
    '95mLBYuSBfu197wF+3qLBfu0+7wFi4QFDv1a9xSLFffAiwWL+vIF+8CLBfd69yIVw9UF3PRx9xj7dIsI+zSLBYv7LQX3NIsFmouQhIN8CD77HAUO/Vr3FIsV' +
    '98CLBYv68gX7wIsF9y0c+dwV5ovV0IvgCIvhQc8wiwgxi0FHizUIizbVRuWLCIgcBrYV5YvWz4vhCIvgQNAxiwgwi0FGizYIizXVR+aLCA79WvcT+vIVixz7' +
    'bQWLNWZgJ4sIY4sFi/uABciLBfeXi/cy84v3lQiLHASXBfsq9yYV5YvWz4vhCIvgQNAxiwgxi0BGizYIizXWR+WLCA4+9xSLFffAiwWL9/sF4ewF98z8XAX3' +
    '9YsF/Ev5DQX4Nvh5BfvviwX8AvxCBXqLBYv5tgX7wIsFDv1a+EAcBdIV+8CLBYsc+i4F98CLBQ777fhAHAXSFfvAiwWLHPouBffAiwX3wfjRFe2L1taL7AiL' +
    '7EDWKYsIKYtAQIsqCIsq1kDtiwgO+PD3FIsV98CLBYv5OAWL9xrc1fWLCPGL00WL+wEIi/1VBfe2iwWL+UQFi/cJ0dr3BosI8IvXTov7EgiL/U0F98GLBYv5' +
    'hgWL94f7LPce+2GLCPsui/siPEz7QAhX9z4u3Psjiwj7Gov7EURP+zcIf/dtBfuqiwUOlfhA+RsVi/co5OH3FIsI9xKL1ziL+x8Ii/0nBffAiwWL+VsFi/ea' +
    '+yz3M/t8iwj7QIv7BTJM+zAIh/d7BfuviwWL/vIF98CLBQ6V+ED5GxWL9yjk4fcUiwj3EovXOIv7HwiL/ScF98CLBYv5WwWL95r7LPcz+3yLCPtAi/sFMkz7' +
    'MAiH93sF+6+LBYv+8gX3wIsF9/EcBQIV9wuL4OuP9z0I+zeLBYdLeWpdiwhHi0/y+xSLCPsQizorh/s9CPc5iwWOxaCytIsIy4vNJPcUiwgOgvkIdRX35Iv3' +
    'Z/d8i/fsCIv37vtn93z75IsI++WL+2b7fIv77giL++z3Zvt89+WLCIv3gBX7NIs69yaL91cIi/da3Pcj9zSLCPc0i937JIv7WQiL+1c5+yb7NIsIDoL5CHUV' +
    '9+SL92f3fIv37AiL9+77Z/d8++SLCPvli/tm+3yL++4Ii/vs92b7fPfliwiL94AV+zSLOvcmi/dXCIv3Wtz3I/c0iwj3NIvd+ySL+1kIi/tXOfsm+zSLCPty' +
    '+rYV3ovOzYvbCIvbSMw4iwg5i0dKizsIizvPSd2LCPhPixXei87Ni9sIi9tIzDiLCDmLSEqLOwiLO85J3YsIDoL5CHUV9+SL92f3fIv37AiL9+77Z/d8++SL' +
    'CPvli/tm+3yL++4Ii/vs92b7fPfliwiL94AV+zSLOvcmi/dXCIv3Wtz3I/c0iwj3NIvd+ySL+1kIi/tXOfsm+zSLCPcg+sAV9wqL4euO9z0I+zaLBYdLeGpe' +
    'iwhHi0/y+xWLCPsPizorh/s9CPc5iwWNxaGytIsIy4vNJPcUiwgOgvkIdRX35Iv3Z/d8i/fsCIv3L2H3GD7tCPcK9xkFIucF+wX7FAUzyfsCrfsWiwj75Yv7' +
    'Zvt8i/vuCIv7K7T7FtUpCPsG+xUF9C8F9wH3DwXjTPcEZ/cYiwiL94AVS4tXo2WzCPgN+EAFl16SWItUCIv7Vzn7Jvs0iwj7dPdZFYC2hbyLvwiL91rc9yP3' +
    'NIsIyYu+dbFlCA5/+Qh1Fffki/dn93yL9+wIi/dDVfcmKvAI9xmW19eL9xIIi/dFBfuDiwWL+14Fi215e2qLCD2L+xyYMIwIiIuIi4eLCIuLi4uKiwj75Ir7' +
    'Zvt7i/vuCIv77Pdm+3z35YsIi/eAFfs0izr3Jov3VwiL91rc9yP3NIsI9zSL3fski/tZCIv7Vzn7Jvs0iwgOgvkIdRX35Iv3Z/d8i/fsCIv37vtn93z75IsI' +
    '++WL+2b7fIv77giL++z3Zvt89+WLCIv3gBX7NIs69yaL91cIi/da3Pcj9zSLCPc0i937JIv7WQiL+1c5+yb7NIsIJPqqFfdmiwX7H/fLBfuqiwUOgvkIdRX3' +
    '5Iv3Z/d8i/fsCIv37vtn93z75IsI++WL+2b7fIv77giL++z3Zvt89+WLCIv3gBX7NIs69yaL91cIi/da3Pcj9zSLCPc0i937JIv7WQiL+1c5+yb7NIsI+wH6' +
    'qhX3ZosF92P3ywX7qosFDoL5CHUV9+SL92f3fIv37AiL9+77Z/d8++SLCPvli/tm+3yL++4Ii/vs92b7fPfliwiL94AV+zSLOvcmi/dXCIv3Wtz3I/c0iwj3' +
    'NIvd+ySL+1kIi/tXOfsm+zSLCPsj+rIV9yP3PgX3Ivs+BfeZiwWLkgX7tfe8Bft6iwX7tPu8BYuEBQ6C+Qh1Fffki/dn93yL9+wIi/fu+2f3fPvkiwj75Yv7' +
    'Zvt8i/vuCIv77Pdm+3z35YsIi/eAFfs0izr3Jov3VwiL91rc9yP3NIsI9zSL3fski/tZCIv7Vzn7Jvs0iwiM/TAV5ovV0IvgCIvhQc8wiwgxi0FHizUIizbV' +
    'RuWLCA6C+Qh1Fffki/dn93yL9+wIi/fu+2f3fPvkiwj75Yv7Zvt8i/vuCIv77Pdm+3z35YsIi/eAFfs0izr3Jov3VwiL91rc9yP3NIsI9zSL3fski/tZCIv7' +
    'Vzn7Jvs0iwjb+qoVw9UF3PRx9xj7dIsI+zSLBYv7LQX3NIsFmouQhIN8CD77HAUOgvkIdRX35Iv3Z/d8i/fsCIv37vtn93z75IsI++WL+2b7fIv77giL++z3' +
    'Zvt89+WLCIv3gBX7NIs69yaL91cIi/da3Pcj9zSLCPc0i937JIv7WQiL+1c5+yb7NIsI+yD6lxX3I/c+Bfci+z4F95mLBYuSBfu097wF+3qLBfu1+7wFi4QF' +
    '+MD4ExX3SYsF90z3oAX7hYsFDoL5CHUV9+SL92f3fIv37AiL9+77Z/d8++SLCPvli/tm+3yL++4Ii/vs92b7fPfliwiL94AV+zSLOvcmi/dXCIv3Wtz3I/c0' +
    'iwj3NIvd+ySL+1kIi/tXOfsm+zSLCPsg+pcV9yP3PgX3Ivs+BfeZiwWLkgX7tPe8Bft6iwX7tfu8BYuEBfkY+BMV90qLBfsQ96AF+4WLBQ6C+Qh1Fffki/dn' +
    '93yL9+wIi/fu+2f3fPvkiwj75Yv7Zvt8i/vuCIv77Pdm+3z35YsIi/eAFfs0izr3Jov3VwiL91rc9yP3NIsI9zSL3fski/tZCIv7Vzn7Jvs0iwj7IPqXFfcj' +
    '9z4F9yL7PgX3mYsFi5IF+7T3vAX7eosF+7X7vAWLhAX5WfgTFbrGBdPocfcI+1eLCPsgiwWL+xkF9yCLBZqLkISDfQhK+wYFDoL5CHUV9+SL92f3fIv37AiL' +
    '9+77Z/d8++SLCPvli/tm+3yL++4Ii/vs92b7fPfliwiL94AV+zSLOvcmi/dXCIv3Wtz3I/c0iwj3NIvd+ySL+1kIi/tXOfsm+zSLCPsg+pcV9yP3PgX3Ivs+' +
    'BfeZiwWLkgX7tPe8Bft6iwX7tfu8BYuEBfiz+BwV9wuL4OGP9yoI+zeLBYdReW5diwhHi0/n+xSLCPsQizo1h/sqCPc5iwWOvqCvtIsIy4vNL/cUiwgOgvkI' +
    'dRX35Iv3Z/d8i/fsCIv37vtn93z75IsI++WL+2b7fIv77giL++z3Zvt89+WLCIv3gBX7NIs69yaL91cIi/da3Pcj9zSLCPc0i937JIv7WQiL+1c5+yb7NIsI' +
    '+yP6shX3I/c+Bfci+z4F95mLBYuSBfu197wF+3qLBfu0+7wFi4QF+Ckc+UYV5ovV0IvgCIvhQc8wiwgxi0FHizUIizbVRuWLCA5/+Qh1Fffki/dn93yL9+wI' +
    'i/dDVfcmKvAI9xmW19eL9xIIi/dFBfuDiwWL+14Fi215e2qLCD2L+xyYMIwIiIuIi4eLCIuLi4uKiwj75Ir7Zvt7i/vuCIv77Pdm+3z35YsIi/eAFfs0izr3' +
    'Jov3VwiL91rc9yP3NIsI9zSL3fski/tZCIv7Vzn7Jvs0iwj7AfqqFfdmiwX3Y/fLBfuqiwUOf/kIdRX35Iv3Z/d8i/fsCIv3Q1X3JirwCPcZltfXi/cSCIv3' +
    'RQX7g4sFi/teBYtteXtqiwg9i/scmDCMCIiLiIuHiwiLi4uLiosI++SK+2b7e4v77giL++z3Zvt89+WLCIv3gBX7NIs69yaL91cIi/da3Pcj9zSLCPc0i937' +
    'JIv7WQiL+1c5+yb7NIsIJPqqFfdmiwX7H/fLBfuqiwUOf/kIdRX35Iv3Z/d8i/fsCIv3Q1X3JirwCPcZltfXi/cSCIv3RQX7g4sFi/teBYtteXtqiwg9i/sc' +
    'mDCMCIiLiIuHiwiLi4uLiosI++SK+2b7e4v77giL++z3Zvt89+WLCIv3gBX7NIs69yaL91cIi/da3Pcj9zSLCPc0i937JIv7WQiL+1c5+yb7NIsI2/qqFcPV' +
    'Bdz0cfcY+3SLCPs0iwWL+y0F9zSLBZqLkISDfAg++xwFDn/5CHUV9+SL92f3fIv37AiL90NV9yYq8Aj3GZbX14v3EgiL90UF+4OLBYv7XgWLbXl7aosIPYv7' +
    'HJgwjAiIi4iLh4sIi4uLi4qLCPvkivtm+3uL++4Ii/vs92b7fPfliwiL94AV+zSLOvcmi/dXCIv3Wtz3I/c0iwj3NIvd+ySL+1kIi/tXOfsm+zSLCPcG+toV' +
    '6ovO2o73HAj7FYsFh1V8cWeLCFOLWN8kiwgni0w8iPsbCPcXiwWNuJytrIsIvovGN/GLCA5/+Qh1Fffki/dn93yL9+wIi/dDVfcmKvAI9xmW19eL9xIIi/dF' +
    'BfuDiwWL+14Fi215e2qLCD2L+xyYMIwIiIuIi4eLCIuLi4uKiwj75Ir7Zvt7i/vuCIv77Pdm+3z35YsIi/eAFfs0izr3Jov3VwiL91rc9yP3NIsI9zSL3fsk' +
    'i/tZCIv7Vzn7Jvs0iwiM/TAV5ovV0IvgCIvhQc8wiwgxi0FHizUIizbVRuWLCA6l9xT8NhX3wIsFi/jpBZSLBbUx5/sA90uLCPeWi/dZ92CL+AgIi/gS+2H3' +
    'VfuMiwj7Uosz+wViMgh9iwWL91AF+7uLBfiq/hQV+y2LM/cai/deCIv3X+L3F/cuiwj3MYve+x6L+1gIi/tZN/sf+zCLCA6lHASL/DYVixwGAAX7u4sFi/tQ' +
    'BXyLBWPkM/cF+1KLCPuMi/ti+1WL/BIIi/wI91r7YPeWiwj3Sovo9wC05QiViwWL/OkF+375FBX7MIs39x+L91kIi/dY3fce9zKLCPcui+H7F4v7XwiL+140' +
    '+xr7LYsIDvxD9xSLFffAiwWL+RAFi/cf8Or3HosIt4vGhKaDCIv3oAVwkWSPbIsI+xKLJENi+x4If4sFi/dXBfu2iwUO+wr40HUV97mL92P3J4v3cAiL9zMj' +
    '7vtstwj7XbMFIaFlsovDCIvO17ntiwj3AYvKVaM/CPeeugVh90r7M/cI+52LCPuvi/tP+xiL+2sIi/s79SH3bF8I91VjBe13uWeLUAiLSERb+waLCPsPi0O+' +
    'bvQI+6tbBbL7ZPdN+wz3oosIDtz3G4sV98CLBYv6sgWL9w/i2/cWiwj3FovYOYv7AwiLI0UzIIsIPIsFi/uABfcJiwX3KYvpPIv7CwiL+wc2PvsZiwj7KIsF' +
    'i/uKBfdXiwX3rYv3Vvcri/eXCIv3ZPsO9yr7V5kIi5sF9xuy3fcKi/ctCIv3m/uC9x/7s4sI+8aL+137MIv7lQgO/Jf5P/ryFftliwWL954F+8CLBYv7ngX7' +
    'LosFi/t5BfcuiwWL/OAFi/th9w77BPd0iwjHi86Szp8IYPd1BXWFWYR0iwhCi26si9IIi/jGBfdliwUOlfiVfRX3Pov3BuPK9zIIj/t8BfewiwWL+vIF+8GL' +
    'BYv9GwWL+ygxNfsTiwj7Eos/3ov3HwiL+ScF+8CLBYv9WwWL+5r3Lfsz93yLCA6V+JV9Ffc+i/cG48r3MgiP+3wF97CLBYv68gX7wYsFi/0bBYv7KDE1+xOL' +
    'CPsSiz/ei/cfCIv5JwX7wIsFi/1bBYv7mvct+zP3fIsIKxwFBhXdi87Ni9sIi9tIzDmLCDiLSEqLOwiLO85J3osI+E+LFd2Lzs2L2wiL20jMOYsIOItISos7' +
    'CIs7zkneiwgOlfiVfRX3Pov3BuPK9zIIj/t8BfewiwWL+vIF+8GLBYv9GwWL+ygxNfsTiwj7Eos/3ov3HwiL+ScF+8CLBYv9WwWL+5r3Lfsz93yLCPedHAUQ' +
    'FfcLi+Drj/c9CPs3iwWHS3lqXYsIR4tQ8vsViwj7EIs6K4f7PQj3OYsFjsWgsrWLCMqLziT3E4sIDuH4lX0V9z6L9wbjyvcyCI/7fAX3sIsFi/o9BfCazM2L' +
    '9w8Ii/d1Bft/iwWL+2sFi3WAgHWLCPtbiwWL/RsFi/soMTX7E4sI+xKLP96L9x8Ii/knBfvAiwWL/VsFi/ua9y37M/d8iwgOoPcU/DYV97+LBYv4ygXBI+Zp' +
    '1osI24vssr73Egis+wbmTvcriwj3EosFi/d/BV+LBU+Lc6SLwwiL+bYF+7+LBYv9KQWL+y40P/sPiwj7Dosx14v3LgiL+SkF+7+LBQ6V+JV9Ffc+i/cG48r3' +
    'MgiP+3wF97CLBYv68gX7wYsFi/0bBYv7KDE1+xOLCPsSiz/ei/cfCIv5JwX7wIsFi/1bBYv7mvct+zP3fIsIoRwE+hX3Z4sF+x/3ywX7qosFDpX4lX0V9z6L' +
    '9wbjyvcyCI/7fAX3sIsFi/ryBfvBiwWL/RsFi/soMTX7E4sI+xKLP96L9x8Ii/knBfvAiwWL/VsFi/ua9y37M/d8iwibHAT6FfdmiwX3Y/fLBfuqiwUOlfiV' +
    'fRX3Pov3BuPK9zIIj/t8BfewiwWL+vIF+8GLBYv9GwWL+ygxNfsTiwj7Eos/3ov3HwiL+ScF+8CLBYv9WwWL+5r3Lfsz93yLCHkcBQIV9yP3PgX3Ivs+Bfea' +
    'iwWLkgX7tfe8Bft6iwX7tfu8BYuEBQ6V+JV9Ffc+i/cG48r3MgiP+3wF97CLBYv68gX7wYsFi/0bBYv7KDE1+xOLCPsSiz/ei/cfCIv5JwX7wIsFi/1bBYv7' +
    'mvct+zP3fIsI9xv8TBXli9bQi+AIi+FAzzGLCDGLQEeLNQiLNtZG5YsIDpX4lX0V9z6L9wbjyvcyCI/7fAX3sIsFi/ryBfvBiwWL/RsFi/soMTX7E4sI+xKL' +
    'P96L9x8Ii/knBfvAiwWL/VsFi/ua9y37M/d8iwj3YhwE+hXD1QXb9HH3GPt0iwj7M4sFi/stBfcziwWai5CEg3wIPvscBQ7h+JV9Ffc+i/cG48r3MgiP+3wF' +
    '97CLBYv6PQXwmszNi/cPCIv3dQX7f4sFi/trBYt1gIB1iwj7W4sFi/0bBYv7KDE1+xOLCPsSiz/ei/cfCIv5JwX7wIsFi/1bBYv7mvct+zP3fIsImxwE+hX3' +
    'ZosF92P3ywX7qosFDuH4lX0V9z6L9wbjyvcyCI/7fAX3sIsFi/o9BfCazM2L9w8Ii/d1Bft/iwWL+2sFi3WAgHWLCPtbiwWL/RsFi/soMTX7E4sI+xKLP96L' +
    '9x8Ii/knBfvAiwWL/VsFi/ua9y37M/d8iwihHAT6FfdniwX7H/fLBfuqiwUO4fiVfRX3Pov3BuPK9zIIj/t8BfewiwWL+j0F8JrMzYv3DwiL93UF+3+LBYv7' +
    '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' +
    'xQhEnAWL+AkF9wp71EqVIwj3u4sFhveL+1T3Rfu/ngiL90sF+wyLBYv7SwX7tnT7YftBi/uPCIv7bfcr+xP3kE4I53QFi/weBfsamyzVgvcZCPu9iwWT+773' +
    'YPs699d5CPcM95gVi/f+BfcZZtdciy8Iiyk6RPsUegj7DPkwFSWqO7uL6QiL4MzN9wmcCA5P+MmLFfcLiwWL9z4F94Ke9zr3ILL3bwj7q74FdyZSRjR4CIv5' +
    'MgXgeMNJoCoI96u/BWT3afs69x77gJ4Ii/c+BfsLiwWL+z8F+8Bw+0z7dIv72AiL+9b3TPt098BwCIv3hhX7Ca1O9xSL9z4Ii/dAyPcT9wmsCA4q9+wcBdIV' +
    '+86LBffg/WcF+4+LBYv7RQX304sFi/sDBfvTiwWL+0UF99OLBYv7wgX3wYsFi/fCBfe9iwWL90UF+72LBYv3AwX3vYsFi/dFBftziwX34/lnBfvQiwX7g/za' +
    'BQ626YsV+beLBfdpi/cD9wCL910Ii8MF+6uLBYtTBYtlenpliwj8eIsF2q7Jx4f1CIX3VQX4FYsFi/dWBfwciwWF90UFhvcpzuX3KIsI9waLzEif+w8I9623' +
    'BWP3ivtT9y77kosI+72L+2r7VZ37zwiT+zYF+yeLBYv7VgX3MIsFl/uCBZAkTVb7A4sIDvcI+UZ3FfgOi/dv962L+HcIi/h2+3H3sPwMiwj8C4v7cfuwi/x2' +
    'CIv8d/dw+634DIsIi/eRFftMiyb3TIv32wiL99vx90/3S4sI90yL8ftOi/vcCIv72yX7TPtMiwgO/BL5gRwF0hX724sF+937ewWL+6sF9+n3hQWViwWLHPs7' +
    'BffFiwUOpPcQixX6sosFi/ePBf0KiwWLlgX3dfdyBffF963b9x6L9zsIi/eW+2b3SvvPiwj7yYv7avtPi/u2CPe4iwWL9yXl4/cfiwj3GYvtOYv7GQiL+wxA' +
    'N/sb+xgI/KT8gwUOxPkndxX34Iv3gfdLi/eSCIv3TfsI9xn7bagIi5YF9zmr9wb3Cov3OwiL9337YPdN+8aLCPvDi/t5+0aH+5MI97qLBY73CPbU9xaLCPcV' +
    'i+I9i/sHCIv7CyY6+yWLCPseiwWL+3cF9x6LBfdBi/Q1i/sPCIv7DSQ4+yeLCPshi/sA1Ib3BAj7x4sFj/uX93z7R/fYiwgO9wzw950V+V2LBYv7nQX3uYsF' +
    'i/edBfdOiwWL94oF+06LBYv6ZwX8E4sF/QP+bAX5Y5AV/C+LBYuXBfgj+QsFl4sFDrf5LHcV99uL93T3a4v3wAiL97L7Wvdg+6GLCPsVi/sEV1ZDCIOLBbL4' +
    'DQX5HIsFi/eQBf4ZiwVD/aIF96ZbBbnG5LLkiwj3LYv3APsDi/szCIv7MiH7APspiwj7FIsj2oX3CQj7vYsFkfuT93P7S/fGiwgOzPlAdxX33Yv3dPdti/fB' +
    'CIv3rPtY9137m4sI+zeL+yQ9SPsWCIGLBYv3uvP3SvdZiwj3CoveSqQiCPfAiwVt94n7X/dQ+7mLCPwCi/t/+7+L/IkIi/y297P7TPfDiwiJ94YV+yiL+wH3' +
    'DIv3JwiL9yb3BfcN9yaLCPcoi/cA+wiL+yoIi/ss+wP7CPsniwgOQfdFixX30YsF+QIcBNIFi/eUBf6liwWL+5AF+WaLBYuBBQ7P+S53Fffhi/eF90aL94YI' +
    'i/dO+yT3LvtFqQiLlAX3L6z3A/cbi/c3CIv3eftx9z/7vosI+7+L+2/7Pov7egiL+zf3APsb9zNqCIuCBftKbfsf+y6L+04Ii/uG94L7RvfiiwiL93YV+y6L' +
    'JuWL9xQIi/cY9un3KIsI9yeL9wAsi/sXCIv7FSUy+y2LCIv5MBX7FIsv34v3CwiL9wzl2/cWiwj3FovlOov7CwiL+wsuN/sTiwgOzPkQdRX4Aov3f/fBi/iK' +
    'CIv4tfu090z7wI0I+9+N+3T7cIv7wQiL+6z3V/te952LCPc3i/cj28/3FQiViwWL+7sh+0z7WIsI+wqLOM9z9Qj7wosFqfuL91/7Uve6iwiW+YkV+yiL+wD3' +
    'B4v3KwiL9yr3A/cJ9yeLCPcpi/cB+w2L+yQIi/sn+wX7DfsniwgO9wP413UV9xWL9ySy9wDfCOYmBffQiwX7c/eVBdz2wPcvi/dfCPuPiwWLKnMzZEII+4/3' +
    'tQXkywX3DuTX9wWL9x4Ii/dV+yf3MvuCiwj7h4v7NPs4i/tpCIv7G8r7AdsmCPs4+wT7AiOL+0UIi/t791H7TPfJiwj3b/fFFUpiQnVDiwj7FIs104v3BQiL' +
    '2rXB3ccIl5MFw/fTFVDVZ8mLzgiL3sTC5IsI5Iu9VYtGCItHW1RNYggO/NH3YvhsFferiwWh+o4F+9eLBfc2HPobFfSL1NCL7wiL8ELQIosII4tCRosmCIsn' +
    '1EbziwgO/NH3TfwDFffXiwV1+o4F+6uLBfcf9ywV9IvU0IvwCIvvQtAiiwgji0JGiycIiybURvOLCA77C/ga+F4V96CLBYujBYv3JL/B9wjQCPcd3eH2i/c+' +
    'CIv3kPte9yr7s4sI+5mL+2z7H4f7tAj3tIsFkPcO5crsiwjwi9xIiyQIiypGSzFRCPsPP0ZJi/uTCPcb/IkV84vU0IvvCIvwQtAjiwgii0JGiyYIiyfURvSL' +
    'CA77C/mI+SgV+6CLBYtzBYv7JFdV+whGCPsdOjX7AIv7PgiL+5D3Xvsq97OLCPeZi/dr9x+Q97QI+7SLBYb7DjFMKosIJos6zovyCIvs0MvlxQj3DtfRzYv3' +
    'kwj7G/iJFSKLQkaLJwiLJtRG9IsI84vU0IvwCIvvQtAjiwgO/IH3PfjzFYv7wOT7xvc9+6wI96uLBfs4+ApI946L95oIi/fA4ff/9yX3ywj7q4sF+yv7hiD8' +
    'Jov73ggO/IHO+6sV96qLBfc896rl98aL98IIi/feIPgn+yv3hQj7qosF9yT7y+H7/4v7wAiL+5dL+4z7OvwPCA78gfdK+6sV+HyLBYv3eAX7W4sFixwFfAX3' +
    'W4sFi/d4Bfx8iwUO/IHx+6sV+H2LBYscB0QF/H2LBYv7eAX3W4sFixz6hAX7W4sFDvvF+e/7qxWL93YF+0GLXs6L9yMIi/dtBYv3AWP3APtXvAiLoQX3V7uz' +
    '9ov3AgiL924Fi/ckuMz3QYsIi/d3Bfu6i/teVIv79AiL+0MFi/siV0v7J4UIc4sFi/ukBaOLBfcnhb9Ki/siCIv7QgWL+/X3XlX3uosIDvvF8furFfe5i/de' +
    'wYv39QiL90IFi/cpxMv3OowIi/eiBYmLBfs4jFLKi/cpCIv3QwWL9/T7XsL7uYsIi/t3BfdBi7hJi/sjCIv7bgWL+wGzIPdWWgiLdAX7Vltj+wCL+wEIi/tt' +
    'BYv7I15I+0GLCA75xPq6/EAV92KL91W+77sIPPdkBTho+yth+zeLCPx1i/uV95OL+GUIi/hd95H3pPhsiwj4VIv3dPuYi/waCIv7mGD7CvsSiwhNi2+zi8sI' +
    'i/k3BftiiwWLJQWAiwVk1Ci/+xaLCPuXi/tF+2CL+7sIi/u+9zD7Xvemiwj3MYv3AM+w7wiTiwWe+wj3DFj3FosI976L9wj3mYv34QiL+H779/gE/NaLCP0A' +
    'i/vo/BiL/NMIi/zs9/f77Pj5iwhj+S8V+zWLQPcQi/c8CIv3MuL3Afcsiwj3MIvgP4v7VAiL+1M8J/s5iwgOy/lGixX3d4sFyPgJBfdgiwWy93YF+2GLBbr3' +
    'twX3YYsFsfd3BfthiwXI+AkF+3eLBU78CQX7vYsFyPgJBft3iwVO/AkF+2CLBWX7dwX3YYsFW/u3BftgiwVk+3YF92KLBU78CQX3d4sFyPgJBfe8iwX7l/d2' +
    'Fbv3twX3vIsFW/u3BQ73u/mfdxX3IYv3Frvz3gj3GvsbBfci9yIF+yP3HwXM7rH3DYz3FwiK9x5i9xBE8Qj3LPcqBfsi9yIF+yj7KgUm1/sRt/sbiwj7Gov7' +
    'EGAmQQj7J/cnBfse+yIF9yb7JwVEJWH7Eov7HwiL+xmx+w3NJwj7HfscBfce+yIF9xn3GAXyOvcWXPcgiwiL91AV+4OK+1D3V4v3igiL9433UPdT94OLCPd/' +
    'i/dT+1OL+40Ii/uK+1P7V/t/jAgO/Gr5lBwGGBX7mIsF/HQc+QgF95iLBQ78jPieHAeyFfuwiwWLHPZuBfewiwUO/M/3afgyFYv9SgX3oIsFi/lKBYv6yBX7' +
    'oIsFi/1HBfegiwUO/Gr4kPt0FfeYiwX8dBwG+AX7mIsFDvvH+cb5cRX9OosFi/uEBfk6iwUO+4X6lPlxFf6UiwWL+4QF+pSLBQ75oxwIAPlxFRz4AIsFi/uE' +
    'BRwIAIsFDvu6+Hn3phX3RYv3I/cji/dFCIv3Rfsj9yP7RYsI+0WL+yP7I4v7RQiL+0X3I/sj90WLCA79Cfc5+foV98CLBeP5AAX7YIsFDv0J9zn5+hX3YIsF' +
    '90z5AAX7wIsFDvzP9335+hX3eIsFqfkABfu1iwUO+xv3ffn6Ffd4iwWp+QAF+7WLBfhm/QAV93mLBan5AAX7tYsFDvsz+Q/5+hX3wIsF4/kABftgiwX9Iv0A' +
    'FffAiwXj+QAF+2CLBQ77RPj/+foV92CLBfdM+QAF+8CLBfyy/QAV92CLBfdM+QAF+8CLBQ79NvcM/B8V92CLBfdM+QEF+8CLBQ79Cfhr+foVM/kABfvAiwX3' +
    'TP0ABQ782fcL/B8V92CLBfdM+QAF+8CLBQ782ffqeBXti9bWi+wIi+xA1imLCCmLQECLKgiLKtZA7YsIDvmn+pZ4Fe2L1taL7AiL7EDWKYsIKYtAQIsqCIsq' +
    '1kDtiwj9QIsV7YvW1ovsCIvsQNYpiwgpi0BAiyoIiyrWQO2LCBwFWIsV7YvW1ovsCIvsQNYpiwgpi0BAiyoIiyrWQO2LCA782ffq+WcV7YvW1ovsCIvsQNYp' +
    'iwgpi0BAiyoIiyrWQO2LCIv9ehXti9bWi+wIi+xA1imLCCmLQECLKgiLKtZA7YsIDvzH9wv8HxX3YIsF90z5AAX7wIsF9y34hhXti9fWi+wIi+w/1imLCCqL' +
    'P0CLKgiLKtdA7IsIDvzZ9+r4qxXti9bVi+wIi+1A1SmLCCmLQEGLKQiLKtZB7YsIDuL4fvckFffTiwX8HvhsBfge+GwF+9OLBfwl/GwF+fr8bBX30osF/B74' +
    'bAX4HvhsBfvSiwX8JfxsBQ7i+LP3JBX304sF+CX4bAX8JfhsBfvTiwX4HvxsBf3y/GwV99KLBfgl+GwF/CX4bAX70osF+B78bAUO9xH3OvhrFfqP/FgFi/ez' +
    'Bf1J964Fi5gF+Un3rgWL97UF/o/8WgUO9xEcBMj4axWL94sF/o/4WgWL+7UF+Ur7rgWLfQX9SvutBYv7swUO9xH3Wfd6Ffp5iwWL95AF/nmLBYv3dxX6eYsF' +
    'i/ePBf55iwUO9xH4zN0V95KLBYv4HQX4FosFi/eEBfwWiwWL+B0F+5KLBYv8HQX8FYsFi/uEBfgViwUO9xH6odAV9033TQX75/foBffn9+cF+033UAX76Pvp' +
    'Bfvo9+kF+077UAX35/vnBfvn++gF9077TQX36PfnBQ73ERwEsvlgFf6JiwWL+4YF+omLBfyP9/UV6YrY2IvrCIvpPtgtiwgriz4+iy0IiyvZPuqMCIv9uxXp' +
    'jNjXi+wIi+g+1y2LCCuLPj+LLgiLKtg/64oIDvcR9035KRX4E4sFi/uTBfeSiwWL95MF+BKLBYv3fgX8EosFi/eUBfuSiwWL+5QF/BOLBYv92hX6j4sFi/eF' +
    'Bf6PiwUO9xH3MfgpFfd9iwWI9w2/u9CLCLyLpXXJVAjwNNdk7YsI90+L9xr3JoP3pgj7fYsFjfsIWVZFiwhYi2ymUrwIIOpBqy+LCPtVi/sU+yaT+6YIDvcR' +
    '+ff3sRX3kYsFi/iFBf4diwWL+4QF+SCLBQ77tvpjixX+Y4sFi/t7BfpjiwUO+6DQ+cIV93uLBfdU+EkFmIsF91T8SQX3e4sF+8f5FQX7iYsFDvsM+HD5IBX3' +
    'VIsFefewBfeC+zMF6vc8BfuT9xEF95P3EQUs9z4F+4L7MwWd97AF+1SLBZ77sAX7gvczBSr7PgX3lfsRBfuV+xEF7Ps8BfeC9zMFDuv5PPfuFffWi/eY95mL' +
    '99UIi/fV+5j3mfvWiwj71Yv7mPuZi/vVCIv71feY+5n31YsIi/ctFfuAi/tV91SL94EIi/eB91X3VPeAiwj3gYv3VPtUi/uBCIv7gvtT+1P7gosI+2b3OxX3' +
    'HosFi/dJBeaLBd/7SQX3LYsFI/djBb6orr+L1AiL9wQ1yyiKCPubiwX3HvuTFYv3LwXliwWxi691i1YIi1VocWOLCA748/o8dBX4PIv37Pfsi/g8CIv4PPvs' +
    '9+z8PIsI/DyL++z77Iv8PAiL/Dz37Pvs+DyLCIv3gRX7uYv7gveCi/e5CIv3ufeC94L3uYsI97mL94L7gov7uQiL+7n7gvuC+7mLCPwq+KYVi/t39037TPd4' +
    'iwj3W4v3NfciofdRCPtniwV7QEZWNYsI+weLLOmL9wcIi/cI6uj3B4sI4YvXVps/CPdoiwVz91H7O/cj+1uLCPt4i/tN+02L+3gIDvvY+Gv5qRX3WIr3M/cz' +
    'i/dYCIv3Wfsz9zT7WIsI+1mL+zP7NIv7WQiL+1j3M/sz91mMCIv3XRU2jEfPi98Ii+DPz+CLCN+L0EeLNgiLN0ZHN4oIDvum+Qj5mhWPc5FzknYI90qLBXTK' +
    'hsiLxgiL984Fi/dL+wvo+0eLCPtVi/sTKIv7Gwj3RX0Fi8zAruWLCNyLsVuLOwiLWAUjiwX7gIv7BziL+ygIi/sd5zD3NosI74vOsLW4CIP3mBWL+xsFZ2lL' +
    'blSLCDiLZq2LwQiLxcG/9wmLCA77qvce+qgVivti9x37J/dyiwj3b4v3Gvcni/diCIvYBYv3ZPsc9yn7cIsI+22L+x/7KYz7ZAj3RosVi/cIx+j3CYsI9wuL' +
    'xC+M+wkIiz4Fi/sLUjT7CYsI+wyLT+KL9wsIDmT55YsV94eLBYscBdIF/JGLBfvbi/tF+12L+58Ii/uj90X7W/fbiwjhiwWL+VQF90iLBQ5S+ov69RWK93X7' +
    'PPc4+5CLCPuHi/s/+yyL+2MIi/sDvDXTRQiLiAU+dihKgvsOCHr7XvcuMOlgCPeq+xUFw2/aYIw9CIpBPW0+iQj7B4ZFwYvqCPueiwWL+4b3S/sw952LCPeF' +
    'i/dO9xeL93kIi/cDYOI70QiOjQXOn/TLmPcJCKD3aftB5z6vCPuq9xcFUKQ6wIvSCIvRzbDciwjyi75RjDwI7PzrFYRKSWRcogj7iPcDBTquW7qUxAiTzsev' +
    'vnQI94v7BgXdZ7VbhVgIDvzb+M0cBrgV+46LBftk+xAFi/tZBfdr9xIFlYsFi/0NBfd9iwUO+9f3BvoQFflriwWL90sF/CeLBYuTBdzDBfem9yeo7YvoCIv3' +
    'K/sg8ft5iwj7aIv7JCWL+zoI93KLBYvHwKvciwjai8dmi0wIi1tlazdOCPv4+5QFDvu/+HP6BhX3eYv3OPCL9ykIi/A/zPszmwiLkwX3CJXdyYvkCIv3Ifsk' +
    '9ftliwj7YIv7NiSK+y0I93SLBYy4xqjbiwjai7xsi1kIi1ZTZz2LCCCLBYv7GQX2iwXli8Zmi1UIi1ZSaTWLCDiLTqqKuAj7gosFjPsv90gh916LCA74sPdp' +
    'ixX3Y4sF+pQcBdIF+2OLBSEc+i4V+OuLBYv3OAX70osFi5UFxckF93D3Yajbi9cIi/ce+wnx+1KLCPtBi/sQLYv7Lgj3VosFi8a0q8eLCMeLvWeLSwiLVXBi' +
    'RUgI+7j7qAX9IxwFRBX7eYsF+zv7EgWL+0oF90z3IAWUiwWL/SgF91+LBQ74Z/pz9wQV+BWLBYv7BAX3VYsFi/cEBe2LBYv3NwUpiwWL+L0F+5OLBfvX/MEF' +
    '/Z77oxX3Y4sF+pQcBdIF+2OLBf2NixX7eYsF+zv7EgWL+0oF90z3IAWUiwWL/SgF91+LBfof/BcV+06LBYuXBfdD98gFlosFDvj/HAR29wQV+BaLBYv7BAX3' +
    'VYsFi/cEBeyLBYv3NwUqiwWL+L0F+5OLBfvY/MEF/Z77oxX3ZIsF+pQcBdIF+2SLBf51/dkV91SL9x/wi/cjCIv0Tcz7FZoIi5UF6JnLy4vlCIv3FfsF9wL7' +
    'RosI+zqL+yEuiPshCPdWiwWNt8GmxosIw4uxaotZCItUWmFMiwgziwWL+yYF44sF3Iu5YYtUCItVXGdLiwhQi1ehhqUI+2OLBY/7IPcsPfc4iwgcBHT8DhX7' +
    'T4sFi5cF90P3yAWXiwUO+cMcBiFxFfdmi/cH9ymL90cIi9kFi/dH+wT3Kvtpiwj7Y4v7Cvsqi/tHCIs9BYv7RfcF+yv3aIsI/rb5uRX3Zov3B/cpi/dHCIvZ' +
    'BYv3R/sE9yr7aYsI+2OL+wr7Kov7RwiLPQWL+0X3Bfsr92iLCC/9nxX3Y4sF+pQcBdIF+2OLBf44/KQVM4tu04vUCIvZBYvRqNjjiwjni6NAi0MIiz0Fi0Jw' +
    'QzKLCPq2/bkVM4tv04vUCIvZBYvRp9jjiwjoi6JAi0MIiz0Fi0JxQzGLCA78mfc9HATsFfdmiwX3Y/fLBfuqiwUO/Jn4AxwE7BX3Z4sF+x/3ywX7qosFDpX4' +
    'NBwE+BXdi87Ni9sIi9tIzDmLCDiLSEqLOwiLO85J3osI+E+LFd2Lz82L2wiL20fMOYsIOItISos7CIs7zkneiwgO/AL5dxwF6RX814sFi/tSBfjXiwUO/Jv3' +
    'gPw2FfcgiwX3O4vTvYv3DwiL9UTE+xKFCJDjBYu3BfsHiwVm+3EF54sFy4uje4tfCItfc3lLiwj7E4sFDv2gDv2gDvlF+pdCFflp+WkF/Wr5aQX7Ofs4Bfd+' +
    '+30F2D73CTDpRgg/mS6ZRYsI/gyLBYv7gwX6DIsF0ovomdaZCCxE+w0uQ0II+337fAUO97f5dIsV+FmL96X3rIv4ZgiL+GT7pfes/FSLCPyliwWL/RcF+1SL' +
    'BYv7YAX3VIsFi/0XBffF95sVi/gQBfgKiwWL92AF/AqLBYv4EAX3YosF97GL9yv7KIv74QiL++P7K/so+7KLCA73avknixX4WYv3pfesi/hmCIv4ZPul96z8' +
    'VIsI/KWLBYv9GgX7CYsFi/taBfcJiwWL/RoF98X3mxWL+BMF+F6LBYv3WgX8XosFi/gTBfdiiwX3sYv3Kvsoi/vhCIv74/sq+yj7s4sIDjn3H4sV+kiLBYv3' +
    'kQX9FosFixwE1QX7xosF+Pf9fxXli9XQi+AIi+FBzzGLCDCLQUeLNQiLNtVG5osIDhwE8RUAAAEAAAAEAAAPyJ+dXw889QADCAAAAAAA4YBTjQAAAADhgFPX' +
    '+bP9UxSqCOcAAQADAAIAAAAAAAAFQAFIBfkAMQX5ADEF+QAxBfkAMQX5ADEF+QAxBfkAMQX5ADEF+QAxBfkAMQX5ADEF+QAxBfkAMQX5ADEF+QAxBfkAMQX5' +
    'ADEF+QAxBfkAMQX5ADEILgAxBUsAhwXrAF4F6wBeBccAhwTcAIcE3ACHBNwAhwTcAIcE3ACHBNwAhwTcAIcE3ACHBNwAhwTcAIcE3ACHBNwAhwTcAIcEsgCH' +
    'BgEAXgX6AIcCPwCHAj//rQR+/+oCP//rAj8AhwI//40CP//FAj8AYAI/AHsErQBEBcEAhwSGAIcHdACHBhkAhwYZAIcGKgBeBioAXgYqAF4GKgBeBj0AXgYq' +
    'AF4GKgBeBioAXgYqAF4GKgBeBioAXgYqAF4GKgBeBioAXgYqAF4GPQBeBj0AXgY9AF4GPQBeBj0AXgUvAIcGNwBeBUEAhwU9AFUFVwBLBdsAhwXYAIcF2wCH' +
    'BdsAhwXbAIcF2wCHBdsAhwXbAIcF2wCHBdgAhwXYAIcF2ACHBdgAhwXYAIcF+QAxCE0AMQXoADMF2QAxBdkAMQXZADEF2QAxBdkAMQXZADEFUABwBKUARASl' +
    'AEQEpQBEBKUARASlAEQEpQBEBKUARASlAEQEpQBEBKUARASlAEQEpQBEBKUARASlAEQEpQBEBKUARASlAEQEpQBEBKUARASlAEQHSABEBQsAgAULAIAEtQBR' +
    'BLUAUQULAFEFCwBRBMQAUQTEAFEExABRBMQAUQTEAFEExABRBMQAUQTEAFEExABRBMQAUQTEAFEExABRBMQAUQMvABQFDgBRBPsAgAIrAHECK/+jBFf/1gIr' +
    '/7oCK//gAisAgAIr/4ICKwBVAisAcQIr/84EpACAAisAgAOYAIAHTQCABPsAgAT7AIAE6ABRBOgAUQToAFEE6ABRBOUAUQToAFEE6ABRBOgAUQToAFEE6ABR' +
    'BOgAUQToAFEE6ABRBOgAUQToAFEE5QBRBOUAUQTlAFEE5QBRBOUAUQULAIAFCwBRA0IAgAR7AE4FQgCHAu4AFAT7AIAE+wCABPsAgAVHAIAFBgCABPsAgAT7' +
    'AIAE+wCABPsAgAT7AIAFRwCABUcAgAVHAIAFRwCABUcAgATMAB8GzQAfBKQAKgTRAB8E0QAfBNEAHwTRAB8E0QAfBNEAHwTRAB8ElQB4BVoAggTLAFEFPQBV' +
    'BLUAUQSQAB4FHABeBWUAXgNzAF0FCgBuBSoAYwVpAGUFHQCBBTIAXgSnAEsFNQBeBTIAXgVgAFECtACpArQAqQR6AE8EegBhAwQAqQMEAEMDBAC2AwQAZgPA' +
    'AIwDwABmCCEAXgUxABYGGACHAxsAHAL5AO4CtgDVAxsAHAO+AIwEAAAACAAAAAPLAKUCfAClAnwApQK2AMoEagDKBFIApQRBAKUCTwB4AnwAUwKsAHcCrACp' +
    'CAQAqQKsAKkCvgB3AqwAqQVIAFkFSABLBW4ApgVuAM0FbgDFBW4AtwVuAKsFbgC9BW4AuQVuAJ0FbgDXA88AAAPlAEUEeQCgBVEAYwdQAKgDrQBzA98ApQPb' +
    'AIoEygBPBLgAcwKqAG8DrgBhA8YAYAcNAFAGxABQB1wASwggALoC7ACpAuwAoQT7AQoDgwCgAuoA7AHlAAAB5QAAB6IBAAYUABQFxwASBJ8AiwABAAAHwP4S' +
    'AAAVdPm09fkUqgABAAAAAAAAAAAAAAAAAAABNAAEBU0CvAAFAAAFMwTNAAAAmgUzBM0AAALNAL4CnwAAAgAIAwAAAAIABKAAAA8AAAAgAAAAAAAAAABSU01T' +
    'AKAAICGSB8D+EgAAB8AB7gAAAAEAAAAABF4F0gAAACAACAAAAAcAWgADAAEECQAAAFAAAAADAAEECQABAAoAUAADAAEECQACAAgAWgADAAEECQADAEYAYgAD' +
    'AAEECQAEABQAqAADAAEECQAFADYAvAADAAEECQAGABQA8gBDAG8AcAB5AHIAaQBnAGgAdAAgADIAMAAxADYAIABUAGgAZQAgAEkAbgB0AGUAcgAgAFAAcgBv' +
    'AGoAZQBjAHQAIABBAHUAdABoAG8AcgBzAEkAbgB0AGUAcgBCAG8AbABkADQALgAwADAAMAA7AGcAaQB0AC0AYQA1ADIAMQAzADEANQA5ADUAOwBSAFMATQBT' +
    'ADsASQBuAHQAZQByAC0AQgBvAGwAZABJAG4AdABlAHIAIABCAG8AbABkAFYAZQByAHMAaQBvAG4AIAA0AC4AMAAwADAAOwBnAGkAdAAtAGEANQAyADEAMwAx' +
    'ADUAOQA1AEkAbgB0AGUAcgAtAEIAbwBsAGQAAAACAAAAAwAAABQAAwABAAAAFAAEAuAAAAAkACAABAAEAC8AOQB+AKwA/wEDAREBKQFpAaEBsB75IBQgHSAi' +
    'ICYhkv//AAAAIAAwADoAoACuAQIBEAEoAWgBoAGvHqAgEyAYICIgJiGS//8AAACvAAAAAAAAAAAAAAAAAAAAAAAAAADg6QAA4Nzg49+eAAEAJAAAAEAAyADg' +
    'AYIBhAGGAYgBigGMAY4AAAI+AAAAAAAAAAABLgDqAQIA9QDbASgA6QEBAO4A7wEaARIBBwD7AQgA9wEKAQsBDwERARAA7AD0AAEAFgAXABkAGgAnACgAKQAq' +
    'ADMANAA1ADYANwA5AE0ATgBPAFAAUQBSAGAAYQBiAGMAaQDwAPoA8QEZARgBKgBqAH8AgQCDAIUAkgCTAJQAlQCeAJ8AoACiAKMApQC5ALoAuwC8AL4AvwDO' +
    'AM8A0ADRANgA8gD4APMBFgEvAOsA3ADeAPYA3QD5ASEBKwEcAR4BDQEXARsBLAEdARUBIwEkASkAwwEgAQwBLQEiAR8BDgEmASUBJwDtAAQABQAGAAMAAgAH' +
    'ABUAGAAbABwAHQAeAC0ALgAvACsBMQA4AD4APwBAADsAOgETADwAVABVAFYAVwBkANkAvQB6AGsAcgB9AHgAfAB+AIIAhwCIAIkAhgCZAJoAmwCWANoApACq' +
    'AKsArACnAKYBFACoAMQAxQDGAMAA0wCAANIACABsATIAhAAwAJgAWADBAD0AqQBTAMIACQB5AAoAewALAHMADAB1AA0AdgAOAHcADwB0ABAAbQARAG8AEgBw' +
    'ABMAcQAUAG4AHwCKACAAiwAhAIwAIgCNACMAjgAkAI8AJQCQACYAkQAxAJwAMgCdAEEArQBCAK4AQwCvAEQAsABFALEARgCyAEcAswBIALQASQC1AEoAtgBL' +
    'ALcATAC4AFkAxwBaAMgAWwDJAFwAygBdAMsAXgDMAF8AzQBlANQAZgDVAGcA1gBoANcA/wEAAQUBBgEDAQQAAwAAAAAAAP69AL4AAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAABAAAADAAAAAAAAAACAAwAAQB/AAEAgQCdAAEAnwC8AAEAvgDCAAEAxADYAAEA2wDcAAEA3wDfAAEA4QDiAAEA8ADxAAEBIwElAAEBJwEnAAEBMQEz' +
    'AAEAAQAAAAoAJAAyAAJERkxUAA5sYXRuAA4ABAAAAAD//wABAAAAAWtlcm4ACAAAAAEAAAABAAQACQAIAAIACgASAAEAAgAAABAAAQACAAAJ9gABAUYABAAA' +
    'AJ4CLgIuAi4CLgIuAi4CLgIuAi4CLgIuAi4CLgIuAi4CLgIuAi4CLgIuCc4JzgnOAjQJsgmyCbIJsgmyCbICxgJCAlAJsgmyCbIJzgnOCc4JzgnOCc4JzgnO' +
    'Cc4JzgnOCc4JzgnOCc4JzgnOCc4JzgJ6Cc4CiALGAsYCxgLGAsYCxgLGAsYCzALuAvwDDgMOAw4DNAM0AzQDYgmyA2wEMgSABDgEgARCBIAEgARsBHYEgASA' +
    'BIYJsgSQB8QHxAfEBJoEpASuBM4EzgTOBLQEzgTOBM4EzgTOBM4EzgTOBM4E4AmcBOAE4ATgBOAE4ATgBOAE7gVwBdwJsgWOBawFwgXcBeIGTAnOCbIGegbA' +
    'BsYJnAmcBsAGxgbgBuAG4AcCBywHvgfEB8oJogmiCZwJzgmiCawJrAmyCbwJzgnUAAIAJgABABQAAAAXABkAFAAnACcAFwApACoAGAAtAC4AGgAxADwAHAA+' +
    'AE4AKABRAFIAOQBUAFoAOwBgAGkAQgCDAIQATACSAJIATgCVAKEATwCkAKQAXACmAKcAXQC7ALsAXwC9AMEAYADDAMoAZQDMAM8AbQDRANcAcQDZANkAeADd' +
    'AN0AeQDfAOAAegDkAOYAfADoAOkAfwDrAOsAgQD0APQAggD4APgAgwD6APoAhAD/AQQAhQEHAQkAiwEMAQwAjgEQARAAjwETARMAkAEXASAAkQEoASgAmwEx' +
    'ATEAnAEzATMAnQABAQ//sgADAQj/uwEJ/1IBGP+7AAMBDP+jAQ//dQEX/5gACgBm/7sAZ/+7AGj/uwD7/5gBBv+jAQz/gAEW/68BF/71ARr/rwEd/6MAAwDp' +
    '/7sBCP+7AQn/OwAPAHj/rwB9/68Ahv+YAKb/mACn/5gAwP+YAMH/rwDD/y8A0v+7AOn/uwD3/5gBCf9SAQz/XgEP/14BGP+MAAEBGP+YAAgAeP+vAKf/owDp' +
    '/5gA9P+7AQz/rwEP/2kBF/+AARj/XgADAOn/mAEM/7sBD/9pAAQBDP+jAQ//jAEW/7sBF/+YAAkAeP+XAH3/dwCa/7YA6f+AAQn/OwEM/5gBD/8vARP/owEX' +
    '/5gACwB4/5cAff93AJr/tgDp/4ABB/+7AQj/uwEJ/7sBDP+YAQ//LwET/6MBF/+YAAIBDP+7AQ//gAAxABYARQAZAEUAGgBFABsARQAcAEUAHQBFAB4ARQAf' +
    'AEUAIABFACEARQAiAEUAIwBFACQARQAlAEUAJgBFACcARQApAEUAKgBFAC0ARQAuAEUAMQBFADIARQA0AEUANQBFADYARQA3AEUAOABFAE0ARQBPAEUAUQBF' +
    'AH8ARQCAAEUAlABFAJUARQCWAFEAlwBFAJgAUQCZAEUAmgBFAJsAUQCcAEUAnQBFAJ4AUQCfAEUAoABFAKEARQC9AEUA2QBFAPgARQABARj/4wACAJkARQCb' +
    'AEUACgCVAFEAlgBFAJcAUQCYAEUAmQBRAJoAUQCbAFEAnABRAJ0AUQCeAEUAAgCWAEUAmABRAAIAlgBFAJgARQABAJgARQACAQ//UgEX/3UAAgEYACUBMgBF' +
    'AAIBD/+vARf/uwACAP//dQED/3UAAQEP/8YABgD//5gBA/+YAQ//rwEX/7sBGP+7ATIAJQAEAQ//rwEX/7sBGP+7ATIAJQADAQn/aQEP/7sBGP9eACAAAf+v' +
    'AAL/rwAD/68ABP+vAAX/rwAG/68AB/+vAAj/rwAJ/68ACv+vAAv/rwAM/68ADf+vAA7/rwAP/68AEP+vABH/rwAS/68AE/+vABT/rwAV/68AM/+vAFH/jABg' +
    '/5gAaf+vAPr/mAD//4wBA/+MAQX/AAEH/y8BCP8vAQn/LwAHAJUARQCXAEUAmQBFAJoARQCbAEUAnABFAJ0ARQAHAQf/0QEI/9EBCf/RARn/9QEa//UBG//1' +
    'AR3/9QAFAQX/owEH/8MBCP/DAQn/wwEY/6MABgDk/+wA6P/sAOn/owD1/4wBD/9GARj+uwABARj/owAaAFH/jABg/4AAYf+vAGP/aQBk/2kAZf9pAGb/aQBn' +
    '/2kAaP9pAM7/uwDP/7sA0f+7ANL/uwDT/7sA1P+7ANX/uwDW/7sA1/+7APr/gAD//0YBAf+7AQL/uwED/0YBG//SAR7/rwEf/68ACwBR/3UAYP+7AGP/dQBk' +
    '/3UAZf91AGb/dQBn/3UAaP91APr/uwD//7sBA/+7ABEAUf+vAGD/nABh/4oAzv+YANH/mADS/5gA0/+YANT/mADV/5gA1v+YANf/mAD6/5wA//+pAQD/jAED' +
    '/6kBBP+MAQ//sgABAOn/gAAGAMP/owDp/3UA9f8AAQ//OwEW/6MBGP+vAAgAZv+7AGf/uwBo/7sA5P/zAOj/5gDq/+cBBv7pAS7/wQAKAFH/XgBg/68AYv+j' +
    'AGP/mABk/5gAZf+YAGb/mABn/5gAaP+YAPr/rwAkAAH/sgAC/7IAA/+yAAT/sgAF/7IABv+yAAf/sgAI/7IACf+yAAr/sgAL/7IADP+yAA3/sgAO/7IAD/+y' +
    'ABD/sgAR/7IAEv+yABP/sgAU/7IAFf+yAFH/XgBg/2kAYf9pAGL/jABj/0YAZP9GAGX/RgBm/0YAZ/9GAGj/RgBp/4AA5v9pAPr/aQD//zsBA/87AAEAUf+M' +
    'AAEAUf+YAHQAFgBFABf/rwAY/68AGQBFABoARQAbAEUAHABFAB0ARQAeAEUAHwBFACAARQAhAEUAIgBFACMARQAkAEUAJQBFACYARQAnAEUAKP+vACkARQAq' +
    'AEUALQBFAC4ARQAxAEUAMgBFADQARQA1AEUANgBFADcARQA4AEUAOf+vADr/rwA7/68APP+vAD3/rwA+/68AP/+vAED/rwBB/68AQv+vAEP/rwBE/68ARf+v' +
    'AEb/rwBH/68ASP+vAEn/rwBK/68AS/+vAEz/rwBNAEUATv+vAE8ARQBR/4wAUv+vAFP/rwBU/68AVf+vAFb/rwBX/68AWP+vAFn/rwBa/68AW/+vAFz/rwBd' +
    '/68AXv+vAF//rwBg/14AfwBFAIAARQCUAEUAlQAgAJcAIACZACAAmgAgAJsAIACcACAAnQAgAJ4AxQCfAEUAoABFAKEARQCiAEUAowBFAKQARQC5AEUAuwBF' +
    'AL0ARQDO/14A0f9eANL/XgDT/14A1P9eANX/XgDW/14A1/9eANkARQDf/6MA4P8jAOL/owDj/4wA5P+jAOX/owDn/6MA6P+jAPT/rwD4AEUA+v9eAP//rwED' +
    '/68BGf91ARr/dQEc/68BHf91ASD/owABAOn/uwACAOn/uwEY/3UAAQDp/68AAgEYACUBMgBLAAQA//+AAQD/dQED/4ABBP91AAEBGP+vAAYAY/+7AGT/uwBl' +
    '/7sAZv+7AGf/uwBo/7sAAh9UAAQAAB+sIhQARQA6AAAAAAAAAAAAAAAAAB4AAAAAAAAAFQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACX' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACUAAAAAAAAAAAAAAAAAAAAAAAAAAABFAAAAAAAAAAAAAAAAAAAAAAAA/7sAAAAUAAAAAP/bAAD/YP8YAAAAAAAA' +
    'AAD/xgAAAAAAAP+DAAD/1//XAAD/5P+aAAAAAP+7AAAAAAAA/9MAAP+A/9cAAAAAAAD/5gAAAAAAAAAAAAD/uwAAAAD/6QAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAA/90AAP9v/zoAAAAAAAAAAAAAAAAAAAAA/5gAAAAAAAAAAAAA/5gAAAAAAAAAAAAAAAD/zQAA/6P/1QAAAAAAAAAAAAAAAAAAAAAAAP+v' +
    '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' +
    'AAAAAAAAAAAAAAAAAAAAAABdAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+cAAAAAAAAAAP/2' +
    'AAAAAAAAAAAAAP/EAAAAAAAAAAAAAAAAAAAAAP/YAAAAAAAAAAAAAAAAAF0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAD/1wAAAAAAAAAAAAAAAAAAAAAAAP+7AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+vAAD/rgAAAAAAAP+7AAD/rwAAAAAAAAAP/2L/7P+7AAAAAP+7AAAAAAAAAAAAAAAA' +
    '/4AAAACuAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/5gAAAAAAAAAAAAA/+IAAAAAAAAAAAAAAAAAAAAA/9IAAAAAAAAAAAAAAAAAAAAQAAD/jAAA' +
    'AAD/igAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/6P/mAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAD/yAAAAAAAAAAAAAwAAAAAAAAAAAAAAAAAAP/iAAAAAAAAAAAAAAAAAAAAAAAAAAAARQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABOAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/8YAAP+UAAAAAP+MAAAAAAAAAAD/rwAAAAD/rv/n/5gAAAAA' +
    '/6MAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/tQAAAAD/0wAAAAAAAAAA/6//rwAAAAAAAAAAAAD/8gAAAAD/0wAAAAAAAAAAAAAAAAAAAAD/wAAA' +
    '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' +
    'AAAAAAAAAAAAAAAAAAD/JgAA/zv+0gAAAAAAAAAAAAAAAAAAAAAAAAAA/4AAAAAAAAAAAAAA/4AAAAAAAAAAAP87AAAAAAAAAAD/1wAAAAD/XgAAAAAAAAAA' +
    'AAD/8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP9IAAAAAP6vAAAAAAAAAAAAAAAAAAAAAAAAAAD/gAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAD/3f8+AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/ukAAAAA/zsAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAP+jAAAAAAAAAAAAAAAAAAAAAAAlAAAAAAAAAAAAAAAl//UAJQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGwAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/7sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAP+AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIwAAAAAAAAAAAAAAAP+7AAAAAAAAAAD/tQAAAAAAAP/MAAAAAAAAAAAAAAAAAAD/xAAA/5gAAAAA' +
    'AAAAAP+jAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/YAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAP+7AAAAAAAAAAAAAAAAAAAAAAAA/7gAAAAAAAAAAAAAAAD/pf+yAAAAAP/1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+7AAAAAAAA' +
    'AAAAAAAA/5j/gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAA/7sAAAAAAAAAAP+7AAD+9f9GAAAAAAAAAAD/rwAAAAAAAP+A/7sAAP+7AAD/u/+MAAAAAAAAAAAAAAAAAAAAAP9SAAD/owAA' +
    'AAAAAAAAAAAAAAAAAAD/rwAAAAAAAP+YAAD/uwAA/5gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP91AAAAAAAAAAAAAAAAAAAAAAAA/xEAAAAAAAAAAAAA' +
    '/zkAAAAAAAAAAAAAAAD/uwAA/4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/GAAD/9f9vAAD/6QAAAAAAAP/pAAD/7wAA' +
    'AAAAAAAA//IAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/28AAAAAAAAAAAAAAAAAAAAAAAAAAP+bAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    '/48AAAAAAAAAPAAAAAAAAAAjAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/tQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+mAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGYAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/owAAAAAAAAAAAAAAAAAAAAAAAAAAABAALwAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAD/mP+YAAD/IwAA/6MAAAAAAAD/rwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/uwAAAAAAuv8AAAD+3v87AAAAAP/gAAAAAP/e' +
    'AAAAAAAAAAD/if+AAAAAAAAAAAAAAAAAACgAAP/jAAAAAAAAAAAAAAAAAAAAAP/OAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAA' +
    'AAAAEAAA/68AAAAA/4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIADgABAIMAAACFANgAgwDaANwA1wDfAOMA2gDmAOgA3wDsAPQA4gD3APgA6wD6APsA7QD+AQUA7wEHAQ4A9wER' +
    'ARYA/wEZASABBQEiASQBDQExATEBEAABAAEBMQAFAAUABQAFAAUABQAFAAUABQAFAAUABQAFAAUABQAFAAUABQAFAAUABwARABcAFwAEAAcABwAHAAcABwAH' +
    'AAcABwAHAAcABwAHAAcALgAaAAAAAAAYABgAAAAAABgAGAAAAAAACAAVABsAAAAAAAAABAAEAAQABAA+AAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAE' +
    'ACIABAATABIADQAIAD8ACAAIAAgACAAIAAgACAArACsAKwArACsAJAAjABkADAAMAAwADAAMAAwAHgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgAC' +
    'AAIAAgACAAIAJgABAAEAAQABAAAAAAABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAB8AHAACAAkAJQAJACUACQAJAAkACQAJAAkAFgAAAAAAAgACAAIAAQAB' +
    'AAEAAQBAAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAHAAKAA4AEQAGAAMAAwADAD0AAwADAAMAAwADAAMAAwADAD0AAwADAAsAIAAhAAsACwAL' +
    'AAsACwALAAsAFAAAAAEAEgABAAAAAAA3AAAAQwAsADgAAAAAAEEALAA3AAAAAAAAADYAOwA0ADUANAA1ADQANQAEAAAAAABCAAAAAAAFAA8AAAAAAB0AMQAv' +
    'ADIAMgAxAC8ALQAAACkAKQApACcAJwAPADkAOgAAAAAAEAAPAB0ADwAQAA8AAAAAADMAMwA8AAQAMwAqACoAAAAAADAARAAoAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAQAAQABATEABQAFAAUABQAFAAUABQAFAAUABQAFAAUABQAFAAUABQAFAAUABQAFAAUAAQAEAAQAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQAB' +
    'AAEABAABAAEAEwATAAEAAQATABMAAQABACEAAQABAAEAAQABAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAABAAQAAQAQAAwACQAJ' +
    'AAkACQAJAAkACQAJAAkACQAJAAkACQAJABYAHAASAA0ADQANAA0ADQANABcABwAHAAcABwAHAAcABwAHAAcABwAHAAcABwAHAAcABwAHAAcABwAHAAcAAQAB' +
    'AAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgAiAAIAAQAOAB0ADgAdAA4ADgAOAA4ADgAVAAEAAQABAAMAAwADAAIAAgACAAIAAgACAAIAAgAC' +
    'AAIAAgACAAIAAgACAAIAAgACAAIAAgADAAIAAwALAAEABgAIAAgACAAIAAgACAAIAAgACAAIAAgACAAIAAgACAAKABsAGQAKAAoACgAKAAoACgAKABgAAQAC' +
    'ABAAAgAAAAAAJAAwADgAJwAsAAAAJAA0ADYAAAAAAAAAAAArADIAKQAqACkAKgApACoABAAAAAAANwABAAAAFgAPAAAAAAAUACUAIwAmACYAJQAjACAAAAAe' +
    'AB4AHgAaABoADwAtAC4AAAAAABEADwAUAA8AEQAPAA8AAAAoACgAMwAEACgAHwAfAC8AAAAxADkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADwA1AAAAAQAA' +
    'AAoAOABSAAJERkxUAA5sYXRuABIADgAAAAoAAUNBVCAAEgAA//8AAQAAAAD//wACAAAAAQACY2NtcAAObG9jbAAUAAAAAQAAAAAAAQABAAQACgA4AHoAmgAE' +
    'AAAAAQAIAAEAHgACAAoAFAABAAQALAACACsAAQAEAJcAAgCWAAEAAgArAJYABgAAAAEACAABAAoAAgASACYAAQACADUAoAABAAQAAAACAQwAAQA1AAEAAAAD' +
    'AAEABAAAAAIBDAABAKAAAQAAAAIABAAAAAEACAABABIAAQAIAAEABAChAAIBDAABAAEAoAAEAAAAAQAIAAEAEgABAAgAAQAEATMAAgEMAAEAAQA1'
);

const COIN_PNG = Buffer.from(
    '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',
    'base64'
);

showLoading()
    .then(() => client.login(process.env.DISCORD_TOKEN))
    .catch(err => {
        console.error('[1701winzrx]> Dang nhap that bai:', err.message);
        process.exit(1);
    });
