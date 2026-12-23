import test from 'node:test';
import assert from 'node:assert/strict';
import { codecTryOrder, h264ProfileRank, planCodecs, withStereoOpus } from './peer';

test('offers the H.264 profiles Windows encodes in hardware first', () => {
  const main = h264ProfileRank('level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f');
  const baseline = h264ProfileRank('level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f');
  const constrained = h264ProfileRank('level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f');
  assert.ok(main > baseline && baseline > constrained && constrained > h264ProfileRank(undefined));
});

test('tries the preferred codec first, then VP8 and VP9', () => {
  assert.deepEqual(codecTryOrder('H264', []), ['H264', 'VP8', 'VP9']);
  assert.deepEqual(codecTryOrder('H265', []), ['H265', 'VP8', 'VP9', 'H264']);
});

test('skips codecs that already froze on this TV', () => {
  assert.deepEqual(codecTryOrder('H264', ['H264']), ['VP8', 'VP9']);
  assert.deepEqual(codecTryOrder('H264', ['h264', 'vp8']), ['VP9']);
  assert.deepEqual(codecTryOrder('H264', ['H264', 'VP8', 'VP9']), []);
});

test('starts over when every format is remembered as failed', () => {
  assert.deepEqual(planCodecs('H264', ['H264']), { codec: 'VP8', exclude: ['H264'], startOver: false });
  assert.deepEqual(planCodecs('H264', ['H264', 'VP8', 'VP9']), { codec: 'H264', exclude: [], startOver: true });
});

test('asks for stereo Opus and leaves the rest of the answer alone', () => {
  const sdp = [
    'v=0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'a=rtpmap:96 H264/90000',
    'a=fmtp:96 packetization-mode=1',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111 9',
    'a=rtpmap:111 opus/48000/2',
    'a=fmtp:111 minptime=10;useinbandfec=1;stereo=0',
    'a=rtpmap:9 G722/8000',
    ''
  ].join('\r\n');
  const wanted = 'a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=192000';
  assert.equal(withStereoOpus(sdp), sdp.replace('a=fmtp:111 minptime=10;useinbandfec=1;stereo=0', wanted));
  assert.equal(withStereoOpus(withStereoOpus(sdp)), withStereoOpus(sdp));
  // No fmtp line for Opus: one is added after its rtpmap.
  assert.match(withStereoOpus('a=rtpmap:111 opus/48000/2\r\na=mid:1'), /opus\/48000\/2\r\na=fmtp:111 stereo=1;[^\r]*\r\na=mid:1$/);
  assert.equal(withStereoOpus('v=0\r\n'), 'v=0\r\n');
});
