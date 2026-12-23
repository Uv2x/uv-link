import test from 'node:test';
import assert from 'node:assert/strict';
import { pickReceiver } from './lastTv';

const tvs = (...ids: string[]) => ids.map((id) => ({ id }));

test('keeps the chosen TV, then falls back to the last one cast to', () => {
  assert.equal(pickReceiver(tvs('a', 'b'), 'b', 'a'), 'b');
  assert.equal(pickReceiver(tvs('a', 'b'), 'gone', 'a'), 'a');
});

test('never switches to an unfamiliar device by itself', () => {
  assert.equal(pickReceiver(tvs('stranger'), 'living-room', 'living-room'), '');
  assert.equal(pickReceiver(tvs('stranger', 'other'), '', null), '', 'two new TVs: the viewer chooses');
  assert.equal(pickReceiver(tvs('first'), '', null), 'first', 'very first use');
  assert.equal(pickReceiver([], 'a', 'a'), '');
});
