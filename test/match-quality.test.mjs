import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MIN_CONFIDENCE, matchContext, onlyWorkThatDay, usesFromAnswer } from '../scripts/item-matcher.mjs';
import { guessHistory } from '../scripts/ai-memory.mjs';

const item = (over) => ({
  key: 'r1:a', receiptId: 'r1', lineId: 'a', text: 'INJ VALVE', kind: 'part', qty: 1, remaining: 1, unitCost: 80,
  date: '2026-12-05', vendor: 'MHC', vehicleId: null, truckChoices: null, ...over,
});
const work = (id, date, vehicleId, itemName) => ({ id, type: 'repair', date, vehicleId, vehicleName: vehicleId.toUpperCase(), itemName });
const names = new Map([['t40', 'T-40'], ['t36', 'T-36']]);

test('a guess under the minimum is dropped: the item stays open', () => {
  const { refs } = matchContext([item({ date: '2026-11-20' })], [work('e1', '2026-11-22', 't36', 'PM')], { names });
  const out = usesFromAnswer({ matches: [{ item: 'I1', repair: 'R1', qty: 1, confidence: MIN_CONFIDENCE - 1, reason: 'weak' }] }, refs, { names });
  assert.deepEqual(out, []);
  const kept = usesFromAnswer({ matches: [{ item: 'I1', repair: 'R1', qty: 1, confidence: MIN_CONFIDENCE, reason: 'maybe' }] }, refs, { names });
  assert.equal(kept[0].status, 'doubt');
});

test('bought for this truck, its only work within a day: counts without asking', () => {
  const it = item({ vehicleId: 't40', date: '2026-11-20' });
  const { refs } = matchContext([it], [work('e1', '2026-11-20', 't40', 'Fuel dozer')], { names });
  const [u] = usesFromAnswer({ matches: [{ item: 'I1', repair: 'R1', qty: 1, confidence: 70, reason: 'Same day.' }] }, refs, { names });
  assert.equal(u.status, 'auto');
  assert.equal(u.confidence, 70);
  assert.match(u.reason, /only work that day/);
});

test('not obvious: two jobs on the truck that day, no truck on the item, or a weak guess', () => {
  const two = [work('e1', '2026-11-20', 't40', 'Fuel dozer'), work('e2', '2026-11-21', 't40', 'PM')];
  const it = item({ vehicleId: 't40', date: '2026-11-20' });
  assert.equal(onlyWorkThatDay(it, two[0], two), false);
  assert.equal(onlyWorkThatDay(item({ date: '2026-11-20' }), two[0], [two[0]]), false);
  assert.equal(onlyWorkThatDay(it, work('e3', '2026-11-24', 't40', 'Later'), [work('e3', '2026-11-24', 't40', 'Later')]), false);
  const { refs } = matchContext([it], two, { names });
  const [u] = usesFromAnswer({ matches: [{ item: 'I1', repair: 'R1', qty: 1, confidence: 70, reason: 'x' }] }, refs, { names });
  assert.equal(u.status, 'doubt');
  const { refs: one } = matchContext([it], [two[0]], { names });
  assert.deepEqual(usesFromAnswer({ matches: [{ item: 'I1', repair: 'R1', qty: 1, confidence: 30, reason: 'x' }] }, one, { names }), []);
});

test('an obvious match on a new receipt counts at once (it is not held back as new)', () => {
  const it = item({ vehicleId: 't40', date: '2026-12-13' });
  const { refs } = matchContext([it], [work('e1', '2026-12-13', 't40', 'Fuel dozer')], { names });
  const [u] = usesFromAnswer({ matches: [{ item: 'I1', repair: 'R1', qty: 1, confidence: 60, reason: 'x' }] }, refs, { names, today: '2026-12-14' });
  assert.equal(u.status, 'auto');
});

test('the AI hears how its unsure guesses turned out', () => {
  const answered = (n, status, extra = {}) => Array.from({ length: n }, (_, i) => ({ by: 'ai', confidence: 55, status, itemText: `PART ${status} ${i}`, logId: 'e1', vehicleName: 'T-40', checkedAt: `2026-12-0${i + 1}T00:00:00Z`, ...extra }));
  const repairs = { e1: { itemName: 'Cambio de balatas', date: '2026-12-01', vehicleName: 'T-40' } };
  assert.equal(guessHistory(answered(4, 'confirmed'), repairs), '');
  const text = guessHistory([...answered(8, 'confirmed'), ...answered(2, 'rejected'), { by: 'ai', confidence: 95, status: 'confirmed' }, { by: 'rule', confidence: 50, status: 'confirmed' }, ...answered(1, 'doubt')], repairs);
  assert.match(text, /admin confirmed 8 of 10/);
  assert.match(text, /too cautious/);
  assert.match(text, /"PART confirmed 7" -> "Cambio de balatas" on T-40 \(2026-12-01\), you said 55%: right/);
  assert.match(text, /: wrong/);
  assert.match(guessHistory([...answered(3, 'confirmed'), ...answered(4, 'rejected')], repairs), /too sure/);
});
