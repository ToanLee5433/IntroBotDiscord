const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildSidePots, computeUncalledRefund } = require('../dist/games/texasholdem');

const P = (userId, totalCommitted, folded = false, out = false) => ({ userId, totalCommitted, folded, out });

test('side pot: all-in ngắn tầng tạo hũ chính + hũ phụ đúng luật', () => {
    // A all-in 100, B all-in 300, C theo 300, D fold sau khi bỏ 50
    const commits = [P('A', 100), P('B', 300), P('C', 300), P('D', 50, true)];
    const pots = buildSidePots(commits);
    assert.deepEqual(pots, [
        { amount: 350, eligible: ['A', 'B', 'C'] }, // 100*3 + 50 của D
        { amount: 400, eligible: ['B', 'C'] }       // 200*2
    ]);
    // Bảo toàn tiền: tổng hũ = tổng committed
    assert.equal(pots.reduce((s, p) => s + p.amount, 0), 750);
});

test('side pot: tiền người fold được gộp đúng tầng hũ họ đã theo', () => {
    // A 100, B 50 (all-in), C fold 80 -> 30 của C phải nằm ở hũ phụ chỉ A tranh
    const commits = [P('A', 100), P('B', 50), P('C', 80, true)];
    const pots = buildSidePots(commits);
    assert.deepEqual(pots, [
        { amount: 150, eligible: ['A', 'B'] }, // 50*3
        { amount: 80, eligible: ['A'] }        // 50 của A + 30 của C
    ]);
});

test('side pot: mọi người bằng nhau thì chỉ 1 hũ, gộp tầng trùng', () => {
    const commits = [P('A', 200), P('B', 200), P('C', 200)];
    const pots = buildSidePots(commits);
    assert.deepEqual(pots, [{ amount: 600, eligible: ['A', 'B', 'C'] }]);
});

test('side pot: 3 tầng all-in khác nhau', () => {
    const commits = [P('A', 50), P('B', 150), P('C', 400), P('D', 400)];
    const pots = buildSidePots(commits);
    assert.deepEqual(pots, [
        { amount: 200, eligible: ['A', 'B', 'C', 'D'] }, // 50*4
        { amount: 300, eligible: ['B', 'C', 'D'] },      // 100*3
        { amount: 500, eligible: ['C', 'D'] }            // 250*2
    ]);
});

test('uncalled bet: hoàn phần cược cao hơn người đã fold/all-in', () => {
    // A tố 150, B fold 100, C all-in 50 -> A được hoàn 50 (không phải 100)
    const commits = [P('A', 150), P('B', 100, true), P('C', 50)];
    assert.deepEqual(computeUncalledRefund(commits), { userId: 'A', amount: 50 });
});

test('uncalled bet: không hoàn khi 2 người cùng mức cao nhất', () => {
    const commits = [P('A', 100), P('B', 100), P('C', 40, true)];
    assert.equal(computeUncalledRefund(commits), null);
});

test('uncalled bet: heads-up fold về BB thì BB được hoàn phần SB thiếu', () => {
    // SB=1 fold, BB=2 -> BB được hoàn 1
    const commits = [P('SB', 1, true), P('BB', 2)];
    assert.deepEqual(computeUncalledRefund(commits), { userId: 'BB', amount: 1 });
});

test('bảo toàn tiền: tổng hũ + hoàn cược = tổng tiền đã bỏ vào', () => {
    const commits = [P('A', 500), P('B', 300, true), P('C', 120), P('D', 120)];
    const refund = computeUncalledRefund(commits);
    assert.deepEqual(refund, { userId: 'A', amount: 200 });
    const after = commits.map(p => p.userId === 'A' ? P('A', 300) : p);
    const pots = buildSidePots(after);
    const total = pots.reduce((s, p) => s + p.amount, 0) + refund.amount;
    assert.equal(total, 1040);
});