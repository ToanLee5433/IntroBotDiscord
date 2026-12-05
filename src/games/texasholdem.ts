import { Message, ComponentType, ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } from 'discord.js';
import { getBalance, updateBalance, getDebt, getChatBanExpires } from '../database';
import { formatMoney, parseMoneyInput, activeGamePlayers, sleep } from '../utils';

// @ts-ignore
import { Hand } from 'pokersolver';

interface Card {
    suit: string; // ♠, ♥, ♦, ♣
    value: string; // 2, 3, ..., A
}

interface HPlayer {
    userId: string;
    chips: number;          // Stack chip còn lại trên bàn
    hand: Card[];           // 2 lá bài tẩy
    folded: boolean;        // Đã úp bài trong ván hiện tại
    allIn: boolean;         // Đã tất tay trong ván hiện tại
    out: boolean;           // Đã rời bàn / cháy túi (không được chia bài ván sau)
    streetBet: number;      // Tiền đã cược trong vòng hiện tại
    totalCommitted: number; // Tổng tiền đã bỏ vào hũ trong ván này
    hasActed: boolean;      // Đã hành động kể từ lần tố đủ gần nhất (luật reopen betting)
    lastAction: string;     // Nhãn hành động gần nhất để hiển thị
    cashed: boolean;        // Đã rút tiền rời bàn giữa phiên (khỏi liệt kê lại lúc đóng sòng)
}

const suits = ["♠", "♥", "♦", "♣"];
const values = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"];

const MAX_SEATS = 9;
const MIN_BUYIN = 20;
const TURN_TIME = 60000;        // 60s mỗi lượt
const LOBBY_TIME = 180000;      // 3 phút chờ phòng
const SESSION_TIME = 2700000;   // 45 phút tối đa cả phiên
const BETWEEN_TIME = 120000;    // 2 phút giữa các ván

function createDeck(): Card[] {
    const deck: Card[] = [];
    for (const suit of suits) {
        for (const value of values) {
            deck.push({ suit, value });
        }
    }
    return deck;
}

function shuffleDeck(deck: Card[]): Card[] {
    const d = [...deck];
    for (let i = d.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [d[i], d[j]] = [d[j], d[i]];
    }
    return d;
}

function toPokerSolverFormat(card: Card): string {
    const val = card.value === "10" ? "T" : card.value;
    let s = "s";
    if (card.suit === "♥") s = "h";
    else if (card.suit === "♦") s = "d";
    else if (card.suit === "♣") s = "c";
    else if (card.suit === "♠") s = "s";
    return val + s;
}

const formatCard = (c: Card) => `\`[ ${c.value}${c.suit} ]\``;

/**
 * Dữ liệu cược thuần túy để tính hũ (tách khỏi Discord để test được)
 */
export interface PotCommit {
    userId: string;
    totalCommitted: number;
    folded: boolean;
    out: boolean;
}

/**
 * Dựng hũ chính + các hũ phụ (side pot) theo mức committed của người còn tranh hũ.
 * Tiền của người đã fold vẫn được gộp đúng tầng hũ mà họ đã theo.
 */
export function buildSidePots(commits: PotCommit[]): { amount: number; eligible: string[] }[] {
    const left = commits.filter(p => !p.folded && !p.out);
    const levels = [...new Set(left.map(p => p.totalCommitted))].sort((a, b) => a - b);
    const pots: { amount: number; eligible: string[] }[] = [];
    let prev = 0;
    for (const lvl of levels) {
        let amount = 0;
        for (const p of commits) {
            amount += Math.max(0, Math.min(p.totalCommitted, lvl) - Math.min(p.totalCommitted, prev));
        }
        const eligible = left.filter(p => p.totalCommitted >= lvl).map(p => p.userId);
        if (amount > 0 && eligible.length > 0) {
            const last = pots[pots.length - 1];
            if (last && last.eligible.length === eligible.length && last.eligible.every(id => eligible.includes(id))) {
                last.amount += amount; // Gộp các tầng trùng người tranh hũ
            } else {
                pots.push({ amount, eligible });
            }
        }
        prev = lvl;
    }
    return pots;
}

/**
 * Tính phần cược không ai theo (uncalled bet) phải hoàn lại — đúng luật kể cả
 * khi có người fold giữa chừng hoặc all-in ngắn hơn. Trả về null nếu không có.
 */
export function computeUncalledRefund(commits: PotCommit[]): { userId: string; amount: number } | null {
    const left = commits.filter(p => !p.folded && !p.out);
    if (left.length === 0) return null;
    let top = left[0];
    for (const p of left) if (p.totalCommitted > top.totalCommitted) top = p;
    const othersMax = Math.max(0, ...commits.filter(p => p !== top && !p.out).map(p => p.totalCommitted));
    const uncalled = top.totalCommitted - othersMax;
    return uncalled > 0 ? { userId: top.userId, amount: uncalled } : null;
}

/**
 * Khởi động phòng chờ và chạy sòng Texas Hold'em truyền thống (nhiều ván)
 */
export async function playTexasHoldem(message: Message, buyIn: number) {
    const creatorId = message.author.id;

    // Kiểm tra nợ của chủ phòng (luật "Nợ là Danh dự" như các sòng khác)
    const debt = await getDebt(creatorId);
    if (debt >= 500) {
        const embed = new EmbedBuilder()
            .setTitle("🚫 BỊ CẤM CỬA VÀO SÒNG CASINO")
            .setDescription(`💀 **MÀY ĐANG NỢ KỊCH TRẦN (>= 500K)!**\nHiện tại mày đang nợ ngân hàng BotToan tổng cộng **${formatMoney(debt)}**.\nTheo luật **"Nợ là Danh dự"**, mày bị cấm lập sòng Texas Hold'em khi nợ kịch trần! Mau gõ \`@BotToan tra no het\` rồi quay lại con ạ!`)
            .setColor(0xFF0000)
            .setThumbnail(message.author.displayAvatarURL());
        await message.reply({ embeds: [embed] });
        return;
    }

    if (buyIn < MIN_BUYIN) {
        await message.reply(`❌ Buy-in tối thiểu để mở sòng Texas Hold'em là **${formatMoney(MIN_BUYIN)}**!`);
        return;
    }

    let creatorBalance = await getBalance(creatorId);
    if (creatorBalance < buyIn) {
        await message.reply(`❌ **ĐÉO ĐỦ TIỀN LẬP SÒNG!** Mày chỉ còn **${formatMoney(creatorBalance)}**, không đủ buy-in **${formatMoney(buyIn)}**.`);
        return;
    }

    // Khấu trừ buy-in của chủ phòng (chip trên bàn = tiền thật, rút lúc đóng sòng)
    creatorBalance -= buyIn;
    await updateBalance(creatorId, creatorBalance);

    const sb = Math.max(1, Math.floor(buyIn / 100));
    const bb = sb * 2;
    const sessionPlayers: string[] = [creatorId];
    let isStarted = false;

    const lobbyRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId('he_join').setLabel(`🤝 Vào bàn (Buy-in ${formatMoney(buyIn)})`).setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId('he_start').setLabel('🃏 Bắt đầu chia bài').setStyle(ButtonStyle.Primary)
    );

    const updateLobbyEmbed = () => {
        const playersList = sessionPlayers.map((id, idx) => `**${idx + 1}.** <@${id}>`).join("\n");
        return new EmbedBuilder()
            .setTitle("🃏 SÒNG TEXAS HOLD'EM ROYAL")
            .setDescription(`Chủ phòng <@${creatorId}> đã mở sòng **Texas Hold'em chuẩn quốc tế**!\n\n💰 **Buy-in:** **${formatMoney(buyIn)}/người** (chip = tiền thật, rút khi rời bàn)\n🔒 **Blinds:** SB **${formatMoney(sb)}** / BB **${formatMoney(bb)}**\n👥 **Ghế đã ngồi (${sessionPlayers.length}/${MAX_SEATS}):**\n${playersList}\n\n📜 **Luật chơi:** Chia 2 bài tẩy + 5 bài chung, 4 vòng cược Pre-flop/Flop/Turn/River. Đầy đủ Check / Bet / Tố / Theo / Tất tay / Úp bài, hũ phụ (side pot) khi all-in, nút Dealer xoay mỗi ván. Chơi liên tục nhiều ván tới khi cháy túi hoặc chủ phòng đóng sòng!\n\n*Tối thiểu 2 người. Chủ phòng nhấn Bắt đầu khi đủ ghế.*`)
            .setColor(0xF1C40F)
            .setFooter({ text: "Phòng chờ tự hủy sau 3 phút, tiền buy-in sẽ được hoàn trả" });
    };

    if (!('send' in message.channel)) return;
    const lobbyMsg = await (message.channel as any).send({
        embeds: [updateLobbyEmbed()],
        components: [lobbyRow]
    });
    // Chỉ add vào Set SAU khi lobbyMsg tồn tại — đảm bảo luôn được xoá khi kết thúc
    activeGamePlayers.add(creatorId);

    const lobbyCollector = lobbyMsg.createMessageComponentCollector({
        componentType: ComponentType.Button,
        time: LOBBY_TIME
    });

    lobbyCollector.on('collect', async (i: any) => {
        const userId = i.user.id;

        const banExpires = await getChatBanExpires(userId);
        if (banExpires > Date.now()) {
            await i.reply({ content: "🚓 Mày đang bóc lịch trong đồn mà vẫn lén dùng điện thoại đánh bạc à? Cất ngay!", ephemeral: true }).catch(() => { });
            return;
        }

        try {
            if (i.customId === 'he_join') {
                if (isStarted) return;

                if (sessionPlayers.includes(userId)) {
                    await i.reply({ content: "Mày đã ngồi trong bàn rồi, chờ chủ phòng chia bài đi!", ephemeral: true }).catch(() => { });
                    return;
                }
                if (activeGamePlayers.has(userId)) {
                    await i.reply({ content: "Mày đang kẹt trong một game khác rồi! Chơi xong đi rồi qua đây.", ephemeral: true }).catch(() => { });
                    return;
                }
                if (sessionPlayers.length >= MAX_SEATS) {
                    await i.reply({ content: `Bàn đã đầy! Texas Hold'em tối đa ${MAX_SEATS} ghế thôi.`, ephemeral: true }).catch(() => { });
                    return;
                }

                const userDebt = await getDebt(userId);
                if (userDebt >= 500) {
                    await i.reply({ content: `❌ **CẤM ĐỎ ĐEN!** Mày đang nợ BotToan kịch trần **${formatMoney(userDebt)}**. Trả bớt nợ (dưới 500k) rồi mới được vào sòng con ạ!`, ephemeral: true }).catch(() => { });
                    return;
                }

                let userBalance = await getBalance(userId);
                if (userBalance < buyIn) {
                    await i.reply({ content: `Ví mày còn đúng **${formatMoney(userBalance)}**, đéo đủ buy-in **${formatMoney(buyIn)}** để vào bàn!`, ephemeral: true }).catch(() => { });
                    return;
                }

                userBalance -= buyIn;
                await updateBalance(userId, userBalance);

                sessionPlayers.push(userId);
                activeGamePlayers.add(userId);
                await i.reply({ content: `🤝 Mày đã vào bàn Texas Hold'em với **${formatMoney(buyIn)}** chip!`, ephemeral: true }).catch(() => { });
                await lobbyMsg.edit({ embeds: [updateLobbyEmbed()] }).catch(() => { });
            }
            else if (i.customId === 'he_start') {
                if (userId !== creatorId) {
                    await i.reply({ content: "Chỉ chủ phòng mới được bấm chia bài!", ephemeral: true }).catch(() => { });
                    return;
                }
                if (sessionPlayers.length < 2) {
                    await i.reply({ content: "Chưa đủ tay chơi! Texas Hold'em cần tối thiểu 2 người.", ephemeral: true }).catch(() => { });
                    return;
                }

                isStarted = true;
                lobbyCollector.stop();
                await i.deferUpdate().catch(() => { });
                await runTable(lobbyMsg, sessionPlayers, buyIn, creatorId, sb, bb);
            }
        } catch (err) {
            console.error("[HOLDEM LOBBY LỖI]:", err);
        }
    });

    lobbyCollector.on('end', async () => {
        if (!isStarted) {
            // Hoàn buy-in cho tất cả vì phòng bị hủy
            for (const pId of sessionPlayers) {
                activeGamePlayers.delete(pId);
                let bal = await getBalance(pId);
                bal += buyIn;
                await updateBalance(pId, bal);
            }
            const cancelEmbed = new EmbedBuilder()
                .setTitle("🃏 SÒNG TEXAS HOLD'EM - ĐÃ HỦY")
                .setDescription(`Phòng chờ của <@${creatorId}> đã tự hủy do quá 3 phút không bắt đầu.\nHệ thống đã hoàn trả **${formatMoney(buyIn)}** buy-in cho tất cả mọi người.`)
                .setColor(0x7F8C8D);
            await lobbyMsg.edit({ embeds: [cancelEmbed], components: [] }).catch(() => { });
        }
    });
}

/**
 * Bộ máy chính của bàn Texas Hold'em: chạy nhiều ván liên tục trên cùng 1 message
 */
async function runTable(tableMsg: Message, userIds: string[], buyIn: number, creatorId: string, sb: number, bb: number) {
    const players: HPlayer[] = userIds.map(userId => ({
        userId, chips: buyIn, hand: [], folded: false, allIn: false, out: false,
        streetBet: 0, totalCommitted: 0, hasActed: false, lastAction: '', cashed: false
    }));

    let dealerId = players[Math.floor(Math.random() * players.length)].userId;
    let deck: Card[] = [];
    let community: Card[] = [];
    let street: 'PRE_FLOP' | 'FLOP' | 'TURN' | 'RIVER' | 'SHOWDOWN' = 'PRE_FLOP';
    let currentBet = 0;      // Mức cược cao nhất vòng hiện tại
    let minRaise = bb;       // Mức tố tối thiểu (bằng lần tố đủ gần nhất)
    let activeIdx = -1;
    let handNumber = 0;
    let betweenHands = false;
    let sessionOver = false;
    let revealAll = false;   // Lật ngửa bài khi runout all-in / showdown
    let busy = false;        // Khóa chống xử lý trùng lượt
    let actionToken = 0;     // Token chống modal tố hết hạn lượt
    let turnTimer: NodeJS.Timeout | null = null;
    let betweenTimer: NodeJS.Timeout | null = null;
    const logs: string[] = [];

    const addLog = (s: string) => { logs.push(s); if (logs.length > 5) logs.shift(); };
    const seated = () => players.filter(p => !p.out);
    const contenders = () => players.filter(p => !p.folded && !p.out);
    const actors = () => contenders().filter(p => !p.allIn);
    const potTotal = () => players.reduce((s, p) => s + p.totalCommitted, 0);
    const byId = (id: string) => players.find(p => p.userId === id)!;
    const clearTurnTimer = () => { if (turnTimer) { clearTimeout(turnTimer); turnTimer = null; } };

    // Người kế tiếp còn ngồi bàn (không out) sau một vị trí
    const nextSeatedId = (afterId: string): string => {
        const start = players.findIndex(p => p.userId === afterId);
        for (let k = 1; k <= players.length; k++) {
            const q = players[(start + k + players.length) % players.length];
            if (!q.out) return q.userId;
        }
        return afterId;
    };

    // Index người kế tiếp còn hành động được (không fold/out/all-in)
    const nextActorIdxAfter = (afterId: string): number => {
        const start = players.findIndex(p => p.userId === afterId);
        for (let k = 1; k <= players.length; k++) {
            const idx = (start + k + players.length) % players.length;
            const q = players[idx];
            if (!q.folded && !q.out && !q.allIn) return idx;
        }
        return -1;
    };

    const streetName = () => {
        if (street === 'PRE_FLOP') return '🔒 PRE-FLOP';
        if (street === 'FLOP') return '🃏 FLOP (3 lá chung)';
        if (street === 'TURN') return '🃏 TURN (lá thứ 4)';
        if (street === 'RIVER') return '🃏 RIVER (lá cuối)';
        return '🏆 SHOWDOWN';
    };

    const boardDisplay = () => {
        const revealed = street === 'PRE_FLOP' ? 0 : street === 'FLOP' ? 3 : street === 'TURN' ? 4 : 5;
        return community.map((c, idx) => idx < revealed ? formatCard(c) : '[ 🂠 ]').join(' ');
    };

    const renderEmbed = (activePlayerId = '') => {
        const dealerIdx = players.findIndex(p => p.userId === dealerId);
        const list = players.map((p, idx) => {
            if (p.out) return `💀 **${idx + 1}.** <@${p.userId}>: Đã rời bàn`;
            const arrow = p.userId === activePlayerId ? '👉 ' : '';
            const tags: string[] = [];
            if (idx === dealerIdx) tags.push('📍D');
            if (p.lastAction.startsWith('🔒 SB')) tags.push('SB');
            if (p.lastAction.startsWith('🔒 BB')) tags.push('BB');
            const tagStr = tags.length ? ` [${tags.join(' ')}]` : '';
            let status: string;
            if (p.folded) status = '🏃 Úp bài';
            else if (p.allIn) status = '🔥 ALL-IN';
            else status = p.lastAction || '⏳ Chờ';
            const cards = (revealAll && !p.folded && p.hand.length === 2) ? ` 🎴 ${p.hand.map(formatCard).join('')}` : '';
            const betStr = p.streetBet > 0 ? ` | 💵 ${formatMoney(p.streetBet)}` : '';
            return `${arrow}**${idx + 1}.** <@${p.userId}>${tagStr}${cards}: 💰 **${formatMoney(p.chips)}**${betStr} — ${status}`;
        }).join('\n');

        const betLine = currentBet > 0 ? `\n🎯 **Cược hiện tại:** **${formatMoney(currentBet)}** (tố tối thiểu lên **${formatMoney(currentBet + minRaise)}**)` : '';

        return new EmbedBuilder()
            .setTitle(`🃏 TEXAS HOLD'EM ROYAL - VÁN #${handNumber}`)
            .setDescription(`🎲 **Bài chung:** ${boardDisplay()}\n💰 **Tổng hũ:** **${formatMoney(potTotal())}**${betLine}\n⌛ **Vòng:** \`${streetName()}\` | 🔒 Blinds **${formatMoney(sb)}/${formatMoney(bb)}**\n\n👥 **Bàn đấu:**\n${list}\n\n📝 **Nhật ký:**\n${logs.join('\n')}`)
            .setColor(0x2ECC71)
            .setFooter({ text: "60s mỗi lượt — AFK sẽ tự Check (nếu được) hoặc Úp bài!" });
    };

    const actionRow = (p: HPlayer) => {
        const callAmount = Math.min(currentBet - p.streetBet, p.chips);
        const checkCallBtn = p.streetBet === currentBet
            ? new ButtonBuilder().setCustomId('he_checkcall').setLabel('✅ Check').setStyle(ButtonStyle.Success)
            : new ButtonBuilder().setCustomId('he_checkcall').setLabel(`📞 Theo ${formatMoney(callAmount)}`).setStyle(ButtonStyle.Success);
        const raiseBtn = new ButtonBuilder().setCustomId('he_raise')
            .setLabel(currentBet > 0 ? '⬆️ Tố (Raise)' : '💰 Cược (Bet)')
            .setStyle(ButtonStyle.Primary);
        return new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder().setCustomId('he_fold').setLabel('🏳️ Úp bài').setStyle(ButtonStyle.Danger),
            checkCallBtn,
            raiseBtn,
            new ButtonBuilder().setCustomId('he_allin').setLabel(`🔥 Tất tay ${formatMoney(p.chips)}`).setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId('he_view').setLabel('👁️ Xem bài').setStyle(ButtonStyle.Secondary)
        );
    };

    const betweenRow = () => new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId('he_next').setLabel('▶️ Ván tiếp').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId('he_leave').setLabel('🚪 Rời bàn & rút tiền').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('he_cashout').setLabel('🏁 Đóng sòng (Chủ phòng)').setStyle(ButtonStyle.Danger)
    );

    const renderTurn = async () => {
        const p = players[activeIdx];
        await tableMsg.edit({ embeds: [renderEmbed(p.userId)], components: [actionRow(p)] }).catch(() => { });
        startTurnTimer(p);
    };

    // ==================== VÒNG CƯỢC & HÀNH ĐỘNG ====================

    const postBlind = (p: HPlayer, amount: number, tag: string) => {
        const pay = Math.min(amount, p.chips);
        p.chips -= pay;
        p.streetBet = pay;
        p.totalCommitted = pay;
        if (p.chips === 0) p.allIn = true;
        p.lastAction = `🔒 ${tag} ${formatMoney(pay)}`;
    };

    const doFold = (p: HPlayer) => {
        p.folded = true;
        p.lastAction = '🏳️ Úp bài';
        addLog(`🏳️ <@${p.userId}> úp bài, vứt 2 lá tẩy vào sọt rác.`);
    };

    const doCheck = (p: HPlayer) => {
        p.hasActed = true;
        p.lastAction = '✅ Check';
        addLog(`✅ <@${p.userId}> check, gõ bàn ra vẻ nguy hiểm.`);
    };

    const doCall = (p: HPlayer) => {
        const pay = Math.min(currentBet - p.streetBet, p.chips);
        p.chips -= pay;
        p.streetBet += pay;
        p.totalCommitted += pay;
        p.hasActed = true;
        if (p.chips === 0) {
            p.allIn = true;
            p.lastAction = '🔥 ALL-IN (theo)';
            addLog(`🔥 <@${p.userId}> theo ${formatMoney(pay)} bằng cách ALL-IN! Không còn đường lùi!`);
        } else {
            p.lastAction = `📞 Theo ${formatMoney(pay)}`;
            addLog(`📞 <@${p.userId}> theo **${formatMoney(pay)}**.`);
        }
    };

    // Tố lên mức target (tổng cược của p trong vòng này). Chỉ gọi khi target > currentBet
    const doRaise = (p: HPlayer, target: number) => {
        const pay = target - p.streetBet;
        p.chips -= pay;
        p.streetBet = target;
        p.totalCommitted += pay;
        p.hasActed = true;
        const increment = target - currentBet;
        if (p.chips === 0) p.allIn = true;

        if (increment >= minRaise) {
            // Tố đủ (full raise): nâng mức tố tối thiểu & mở lại quyền tố cho mọi người
            minRaise = increment;
            currentBet = target;
            for (const q of players) {
                if (q !== p && !q.folded && !q.allIn && !q.out) q.hasActed = false;
            }
            p.lastAction = p.allIn ? '🔥 ALL-IN (tố)' : `⬆️ Tố ${formatMoney(target)}`;
            addLog(p.allIn
                ? `🔥 <@${p.userId}> ALL-IN tố lên **${formatMoney(target)}**! Cả bàn toát mồ hôi!`
                : `⬆️ <@${p.userId}> tố lên **${formatMoney(target)}**!`);
        } else {
            // All-in tố thiếu (short raise): KHÔNG mở lại quyền tố cho người đã hành động
            currentBet = target;
            p.lastAction = '🔥 ALL-IN (tố thiếu)';
            addLog(`🔥 <@${p.userId}> ALL-IN **${formatMoney(target)}** (tố thiếu, không mở lại vòng tố).`);
        }
    };

    const doAllIn = (p: HPlayer) => {
        const target = p.streetBet + p.chips;
        if (target <= currentBet) {
            doCall(p); // Tất tay nhưng chỉ đủ theo -> tính là theo
            return;
        }
        if (p.hasActed) {
            // Vòng tố chưa mở lại -> không được tố thêm, chỉ được theo
            doCall(p);
            return;
        }
        doRaise(p, target);
    };

    // Kiểm tra vòng cược đã khép kín chưa rồi chuyển lượt / chuyển vòng
    const progress = async () => {
        clearTurnTimer();
        actionToken++;

        const left = contenders();
        if (left.length === 1) {
            await endHandByFold(left[0]);
            return;
        }

        const canAct = actors();
        const roundDone = canAct.every(p => p.hasActed && p.streetBet === currentBet);
        if (roundDone) {
            await advanceStreet();
            return;
        }

        const nextIdx = nextActorIdxAfter(players[activeIdx]?.userId ?? dealerId);
        if (nextIdx === -1) {
            await advanceStreet();
            return;
        }
        activeIdx = nextIdx;
        await renderTurn();
    };

    // Chuyển vòng đấu: FLOP -> TURN -> RIVER -> SHOWDOWN (tự runout khi all-in)
    const advanceStreet = async () => {
        if (street === 'RIVER') {
            await showdown();
            return;
        }
        street = street === 'PRE_FLOP' ? 'FLOP' : street === 'FLOP' ? 'TURN' : 'RIVER';
        for (const p of players) {
            if (!p.out) { p.streetBet = 0; p.hasActed = false; }
        }
        currentBet = 0;
        minRaise = bb;
        addLog(`🃏 **${streetName()}** lộ diện! Hũ hiện tại **${formatMoney(potTotal())}**.`);

        const canAct = actors();
        if (canAct.length <= 1) {
            // Tất cả (hoặc chỉ 1 người) đã all-in -> lật bài chạy đủ board, không cược nữa
            revealAll = true;
            addLog(`🔥 Các đấu sĩ đã tất tay! BotToan tự lật bài chạy đến hết...`);
            await tableMsg.edit({ embeds: [renderEmbed()], components: [] }).catch(() => { });
            await sleep(2500);
            await advanceStreet();
            return;
        }

        activeIdx = nextActorIdxAfter(dealerId);
        await renderTurn();
    };

    // Hoàn phần cược không ai theo (uncalled bet) — đúng luật kể cả khi có người fold/all-in
    const refundUncalled = () => {
        const refund = computeUncalledRefund(players);
        if (refund) {
            const top = byId(refund.userId);
            top.chips += refund.amount;
            top.totalCommitted -= refund.amount;
            addLog(`↩️ Hoàn **${formatMoney(refund.amount)}** tiền cược không ai theo cho <@${top.userId}>.`);
        }
    };

    const endHandByFold = async (winner: HPlayer) => {
        clearTurnTimer();
        refundUncalled();
        const won = potTotal();
        winner.chips += won;
        addLog(`🏆 <@${winner.userId}> hốt trọn hũ **${formatMoney(won)}** vì cả bàn đã úp bài!`);

        const embed = new EmbedBuilder()
            .setTitle(`🏆 VÁN #${handNumber} KẾT THÚC - THẮNG KHÔNG CẦN LẬT BÀI`)
            .setDescription(`🏳️ Tất cả đối thủ đã úp bài!\n\n👑 <@${winner.userId}> ôm trọn hũ **${formatMoney(won)}** (không cần show bài).\n💰 Stack hiện tại: **${formatMoney(winner.chips)}**\n\n📝 **Nhật ký:**\n${logs.join('\n')}`)
            .setColor(0xF1C40F);
        await finishHand(embed);
    };

    // Dựng hũ chính + các hũ phụ (side pot) khi showdown
    const buildPots = () => buildSidePots(players);

    const showdown = async () => {
        clearTurnTimer();
        street = 'SHOWDOWN';
        revealAll = true;
        refundUncalled();

        const left = contenders();
        const solvedMap = new Map<string, any>();
        for (const p of left) {
            const solved = Hand.solve([...p.hand, ...community].map(toPokerSolverFormat));
            solved.playerId = p.userId;
            solvedMap.set(p.userId, solved);
        }

        const pots = buildPots();
        const winnings = new Map<string, number>();
        const potLines: string[] = [];
        const dealerIdx = players.findIndex(p => p.userId === dealerId);

        for (let pi = 0; pi < pots.length; pi++) {
            const pot = pots[pi];
            const solvedHands = pot.eligible.map(id => solvedMap.get(id));
            const winners = Hand.winners(solvedHands);
            const winnerIds: string[] = winners.map((w: any) => w.playerId);
            const share = Math.floor(pot.amount / winnerIds.length);
            let remainder = pot.amount - share * winnerIds.length;

            // Chip lẻ dư: chia theo thứ tự ghế bên trái Dealer (luật quốc tế)
            const ordered = [...winnerIds].sort((a, b) => {
                const ia = (players.findIndex(p => p.userId === a) - dealerIdx + players.length) % players.length;
                const ib = (players.findIndex(p => p.userId === b) - dealerIdx + players.length) % players.length;
                return ia - ib;
            });
            for (const id of ordered) {
                let gain = share;
                if (remainder > 0) { gain += 1; remainder--; }
                winnings.set(id, (winnings.get(id) || 0) + gain);
            }

            const potName = pi === 0 ? 'Hũ chính' : `Hũ phụ ${pi}`;
            const winText = ordered.map(id => `<@${id}>`).join(', ');
            potLines.push(`💰 **${potName} ${formatMoney(pot.amount)}:** ${winText} (${solvedMap.get(winnerIds[0]).descr})`);
        }

        for (const [id, gain] of winnings) byId(id).chips += gain;

        const handLines = left.map(p => {
            const gain = winnings.get(p.userId) || 0;
            const cards = p.hand.map(formatCard).join(' ');
            return `- <@${p.userId}>: ${cards} → **${solvedMap.get(p.userId).descr}**${gain > 0 ? ` 👑 **+${formatMoney(gain)}**` : ' 💀'}`;
        }).join('\n');

        addLog(`🏆 Showdown ván #${handNumber}: ${[...winnings.keys()].map(id => `<@${id}>`).join(', ')} thắng hũ!`);

        const embed = new EmbedBuilder()
            .setTitle(`🏆 SHOWDOWN - KẾT QUẢ VÁN #${handNumber}`)
            .setDescription(`🎲 **Bài chung:** ${community.map(formatCard).join(' ')}\n\n🃏 **So bài (pokersolver chấm chuẩn quốc tế):**\n${handLines}\n\n${potLines.join('\n')}\n\n📝 **Nhật ký:**\n${logs.join('\n')}`)
            .setColor(0xF1C40F);
        await finishHand(embed);
    };

    // Kết thúc ván: đánh dấu cháy túi, hỏi ván tiếp hoặc đóng sòng
    const finishHand = async (resultEmbed: EmbedBuilder) => {
        for (const p of players) {
            if (!p.out && p.chips <= 0) {
                p.out = true;
                addLog(`💀 <@${p.userId}> cháy túi, bị đá khỏi bàn!`);
            }
        }
        const stillSeated = seated();
        if (stillSeated.length < 2) {
            await tableMsg.edit({ embeds: [resultEmbed], components: [] }).catch(() => { });
            await endSession('Chỉ còn 1 người trụ lại — sòng tự động đóng cửa!');
            return;
        }

        betweenHands = true;
        const stackList = stillSeated.map(p => `- <@${p.userId}>: 💰 **${formatMoney(p.chips)}**`).join('\n');
        resultEmbed.addFields({ name: '📊 Stack sau ván đấu', value: stackList });
        resultEmbed.setFooter({ text: "Chủ phòng bấm Ván tiếp trong 2 phút, không thì sòng tự đóng và hoàn chip!" });
        await tableMsg.edit({ embeds: [resultEmbed], components: [betweenRow()] }).catch(() => { });

        if (betweenTimer) clearTimeout(betweenTimer);
        betweenTimer = setTimeout(() => { endSession('Quá 2 phút không ai bấm ván tiếp.'); }, BETWEEN_TIME);
    };

    const startHand = async () => {
        betweenHands = false;
        revealAll = false;
        if (betweenTimer) { clearTimeout(betweenTimer); betweenTimer = null; }
        logs.length = 0;
        handNumber++;

        for (const p of players) if (p.chips <= 0) p.out = true;
        const stillSeated = seated();
        if (stillSeated.length < 2) {
            await endSession('Không đủ 2 người còn chip để tiếp tục.');
            return;
        }

        // Xoay nút Dealer sang người kế tiếp (ván đầu giữ nguyên random)
        if (handNumber > 1) dealerId = nextSeatedId(dealerId);

        for (const p of players) {
            p.folded = false; p.allIn = false; p.streetBet = 0;
            p.totalCommitted = 0; p.hasActed = false; p.lastAction = ''; p.hand = [];
        }

        deck = shuffleDeck(createDeck());
        for (const p of stillSeated) p.hand = [deck.pop()!, deck.pop()!];
        community = [deck.pop()!, deck.pop()!, deck.pop()!, deck.pop()!, deck.pop()!];
        street = 'PRE_FLOP';
        currentBet = bb;
        minRaise = bb;

        // Đóng blinds (heads-up: Dealer làm SB và đi trước pre-flop)
        let sbPlayer: HPlayer, bbPlayer: HPlayer;
        if (stillSeated.length === 2) {
            sbPlayer = byId(dealerId);
            bbPlayer = stillSeated.find(p => p.userId !== dealerId)!;
        } else {
            sbPlayer = byId(nextSeatedId(dealerId));
            bbPlayer = byId(nextSeatedId(sbPlayer.userId));
        }
        postBlind(sbPlayer, sb, 'SB');
        postBlind(bbPlayer, bb, 'BB');
        currentBet = Math.max(sbPlayer.streetBet, bbPlayer.streetBet);
        addLog(`🔒 Blinds: <@${sbPlayer.userId}> SB **${formatMoney(sbPlayer.streetBet)}**, <@${bbPlayer.userId}> BB **${formatMoney(bbPlayer.streetBet)}**. Nút Dealer: <@${dealerId}>.`);

        const canAct = actors();
        if (canAct.length === 0) {
            // Hiếm: cả bàn all-in từ blinds -> chạy board luôn
            revealAll = true;
            await tableMsg.edit({ embeds: [renderEmbed()], components: [] }).catch(() => { });
            await sleep(2000);
            await advanceStreet();
            return;
        }

        const firstId = stillSeated.length === 2 ? sbPlayer.userId : nextSeatedId(bbPlayer.userId);
        activeIdx = players.findIndex(p => p.userId === firstId);
        if (players[activeIdx].allIn || players[activeIdx].folded) {
            activeIdx = nextActorIdxAfter(bbPlayer.userId);
        }
        addLog(`🎲 Đã chia 2 lá bài tẩy bí mật! Bấm 👁️ Xem bài để ngó bài của mày.`);
        await renderTurn();
    };

    // Rút chip về ví thật & đóng sòng
    const endSession = async (reason: string) => {
        if (sessionOver) return;
        sessionOver = true;
        clearTurnTimer();
        if (betweenTimer) { clearTimeout(betweenTimer); betweenTimer = null; }
        tableCollector.stop();

        const cashLines: string[] = [];
        for (const p of players) {
            activeGamePlayers.delete(p.userId);
            if (p.chips > 0) {
                let bal = await getBalance(p.userId);
                bal += p.chips;
                await updateBalance(p.userId, bal);
                const profit = p.chips - buyIn;
                const profitStr = profit >= 0 ? `📈 lãi **+${formatMoney(profit)}**` : `📉 lỗ **${formatMoney(-profit)}**`;
                cashLines.push(`- <@${p.userId}>: rút **${formatMoney(p.chips)}** (${profitStr})`);
                p.chips = 0;
                p.cashed = true;
            } else if (!p.cashed) {
                cashLines.push(`- <@${p.userId}>: cháy túi, mất trắng **${formatMoney(buyIn)}** 💀`);
            }
        }

        const finalEmbed = new EmbedBuilder()
            .setTitle('🏁 SÒNG TEXAS HOLD\'EM ĐÃ ĐÓNG CỬA')
            .setDescription(`📢 **Lý do:** ${reason}\n🃏 Tổng số ván đã chơi: **${handNumber}**\n\n💸 **Quyết toán chip về ví:**\n${cashLines.join('\n') || '*Không còn ai còn chip.*'}\n\nCảm ơn các con giời đã cúng tiền cho sòng bạc hoàng gia BotToan! 🎰`)
            .setColor(0x95A5A6);
        await tableMsg.edit({ embeds: [finalEmbed], components: [] }).catch(() => { });
    };

    // Hẹn giờ 60s mỗi lượt: AFK tự Check nếu được, nếu không tự Úp bài
    const startTurnTimer = (p: HPlayer) => {
        clearTurnTimer();
        turnTimer = setTimeout(async () => {
            if (sessionOver || betweenHands) return;
            const q = players[activeIdx];
            if (!q || q.userId !== p.userId) return;
            if (busy) { startTurnTimer(q); return; }
            busy = true;
            try {
                if (q.streetBet === currentBet) {
                    q.hasActed = true;
                    q.lastAction = '✅ Check (AFK)';
                    addLog(`⏰ <@${q.userId}> AFK quá 60s → tự động **Check**.`);
                } else {
                    q.folded = true;
                    q.lastAction = '🏳️ Úp bài (AFK)';
                    addLog(`⏰ <@${q.userId}> AFK quá 60s không theo cược → tự động **Úp bài**!`);
                }
                await progress();
            } catch (err) {
                console.error("[HOLDEM TIMER LỖI]:", err);
            } finally {
                busy = false;
            }
        }, TURN_TIME);
    };

    // ==================== COLLECTOR TƯƠNG TÁC CẢ PHIÊN ====================

    const tableCollector = tableMsg.createMessageComponentCollector({
        componentType: ComponentType.Button,
        time: SESSION_TIME
    });

    tableCollector.on('collect', async (i: any) => {
        const userId = i.user.id;
        if (sessionOver) {
            await i.reply({ content: "Sòng đã đóng cửa rồi con ạ!", ephemeral: true }).catch(() => { });
            return;
        }

        // Xem bài tẩy: ai ngồi bàn cũng xem được, ẩn danh
        if (i.customId === 'he_view') {
            const p = players.find(pl => pl.userId === userId && !pl.out);
            if (!p || p.hand.length !== 2) {
                await i.reply({ content: "Mày có ngồi bàn này đâu mà đòi ngó bài!", ephemeral: true }).catch(() => { });
                return;
            }
            await i.reply({ content: `🃏 Bài tẩy của mày: ${p.hand.map(formatCard).join(' ')}`, ephemeral: true }).catch(() => { });
            return;
        }

        // Giai đoạn nghỉ giữa các ván
        if (betweenHands) {
            if (i.customId === 'he_next') {
                if (userId !== creatorId) {
                    await i.reply({ content: "Chỉ chủ phòng mới được bấm Ván tiếp!", ephemeral: true }).catch(() => { });
                    return;
                }
                await i.deferUpdate().catch(() => { });
                await startHand();
            }
            else if (i.customId === 'he_leave') {
                const p = players.find(pl => pl.userId === userId && !pl.out);
                if (!p) {
                    await i.reply({ content: "Mày đã rời bàn rồi mà!", ephemeral: true }).catch(() => { });
                    return;
                }
                await i.deferUpdate().catch(() => { });
                const cash = p.chips;
                if (cash > 0) {
                    let bal = await getBalance(userId);
                    bal += cash;
                    await updateBalance(userId, bal);
                }
                p.chips = 0;
                p.out = true;
                p.cashed = true;
                activeGamePlayers.delete(userId);
                if (seated().length < 2) {
                    await endSession(`<@${userId}> rời bàn, không đủ 2 người chơi tiếp.`);
                    return;
                }
                const stackList = seated().map(pl => `- <@${pl.userId}>: 💰 **${formatMoney(pl.chips)}**`).join('\n');
                const embed = new EmbedBuilder()
                    .setTitle('🚪 NGƯỜI CHƠI RỜI BÀN')
                    .setDescription(`<@${userId}> đã rút **${formatMoney(cash)}** chip về ví và rời bàn.\n\n📊 **Stack còn lại:**\n${stackList}\n\n*Chủ phòng bấm Ván tiếp trong 2 phút, không thì sòng tự đóng!*`)
                    .setColor(0x3498DB);
                await tableMsg.edit({ embeds: [embed], components: [betweenRow()] }).catch(() => { });
                if (betweenTimer) clearTimeout(betweenTimer);
                betweenTimer = setTimeout(() => { endSession('Quá 2 phút không ai bấm ván tiếp.'); }, BETWEEN_TIME);
            }
            else if (i.customId === 'he_cashout') {
                if (userId !== creatorId) {
                    await i.reply({ content: "Chỉ chủ phòng mới được đóng sòng!", ephemeral: true }).catch(() => { });
                    return;
                }
                await i.deferUpdate().catch(() => { });
                await endSession('Chủ phòng ra lệnh đóng sòng, quyết toán chip!');
            }
            return;
        }

        // Trong ván: chỉ người đến lượt mới được hành động
        const activePlayer = players[activeIdx];
        if (!activePlayer || userId !== activePlayer.userId) {
            await i.reply({ content: "Đéo phải lượt của mày! Đợi bài chuyền đến tay đã.", ephemeral: true }).catch(() => { });
            return;
        }

        const banExpires = await getChatBanExpires(userId);
        if (banExpires > Date.now()) {
            await i.reply({ content: "🚓 Đang bóc lịch mà còn lén đánh bạc à? Cất điện thoại ngay!", ephemeral: true }).catch(() => { });
            return;
        }

        if (busy) {
            await i.reply({ content: "⏳ Đang xử lý hành động trước đó, chờ 1 giây!", ephemeral: true }).catch(() => { });
            return;
        }

        // Nút Tố/Cược: mở modal nhập số tiền
        if (i.customId === 'he_raise') {
            const p = activePlayer;
            if (p.hasActed) {
                await i.reply({ content: "❌ Có người all-in tố thiếu nên vòng tố CHƯA mở lại cho mày — chỉ được **Theo / Úp bài / Tất tay theo** thôi!", ephemeral: true }).catch(() => { });
                return;
            }
            const minTo = currentBet > 0 ? currentBet + minRaise : bb;
            const maxTo = p.streetBet + p.chips;
            if (maxTo <= currentBet) {
                await i.reply({ content: "Chip mày không đủ tố, chỉ có thể Theo hoặc Tất tay!", ephemeral: true }).catch(() => { });
                return;
            }
            const token = actionToken;
            const modalId = `he_modal_${handNumber}_${token}`;
            const modal = new ModalBuilder().setCustomId(modalId).setTitle(currentBet > 0 ? '⬆️ Tố (Raise)' : '💰 Cược (Bet)');
            const amountInput = new TextInputBuilder()
                .setCustomId('he_amount')
                .setLabel(`Tố lên thành (${formatMoney(Math.min(minTo, maxTo))} - ${formatMoney(maxTo)})`)
                .setStyle(TextInputStyle.Short)
                .setPlaceholder(`VD: ${formatMoney(Math.min(minTo, maxTo))}, 1tr... (nhập max = Tất tay)`)
                .setRequired(true);
            modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(amountInput));
            await i.showModal(modal).catch(() => { });

            let sub: any;
            try {
                sub = await i.awaitModalSubmit({ time: TURN_TIME, filter: (m: any) => m.user.id === userId && m.customId === modalId });
            } catch {
                return; // Hết giờ nhập -> turn timer sẽ tự xử lý AFK
            }

            // Chống modal nộp muộn khi lượt đã trôi qua
            if (sessionOver || betweenHands || token !== actionToken || players[activeIdx]?.userId !== userId) {
                await sub.reply({ content: "⏰ Lượt của mày đã trôi qua rồi, nhập muộn mất tiêu!", ephemeral: true }).catch(() => { });
                return;
            }

            const amt = parseMoneyInput(sub.fields.getTextInputValue('he_amount'));
            if (amt === null || amt <= 0) {
                await sub.reply({ content: "❌ Số tiền đéo hợp lệ! Nhập ví dụ `50k`, `1tr`, `200`.", ephemeral: true }).catch(() => { });
                return;
            }
            if (amt >= maxTo) {
                // Nhập >= max -> xử lý như Tất tay
                await sub.deferUpdate().catch(() => { });
                busy = true;
                try { doAllIn(p); await progress(); } catch (err) { console.error("[HOLDEM LỖI]:", err); } finally { busy = false; }
                return;
            }
            if (amt <= currentBet || amt < minTo) {
                await sub.reply({ content: `❌ Tố tối thiểu phải lên **${formatMoney(minTo)}** (luật min-raise). Muốn cược ít hơn thì bấm **🔥 Tất tay** hoặc **Theo**!`, ephemeral: true }).catch(() => { });
                return;
            }
            await sub.deferUpdate().catch(() => { });
            busy = true;
            try { doRaise(p, amt); await progress(); } catch (err) { console.error("[HOLDEM LỖI]:", err); } finally { busy = false; }
            return;
        }

        await i.deferUpdate().catch(() => { });
        busy = true;
        try {
            if (i.customId === 'he_fold') doFold(activePlayer);
            else if (i.customId === 'he_checkcall') {
                if (activePlayer.streetBet === currentBet) doCheck(activePlayer);
                else doCall(activePlayer);
            }
            else if (i.customId === 'he_allin') doAllIn(activePlayer);
            await progress();
        } catch (err) {
            console.error("[HOLDEM GAMEPLAY LỖI]:", err);
        } finally {
            busy = false;
        }
    });

    tableCollector.on('end', () => {
        if (!sessionOver) endSession('Hết giờ phiên chơi tối đa 45 phút.');
    });

    // Khởi động ván đầu tiên
    await startHand();
}