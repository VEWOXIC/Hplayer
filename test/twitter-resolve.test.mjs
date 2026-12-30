import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveImportUrls } from '../importers.mjs';

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('resolveImportUrls 用 FxTwitter 解析推文图片和最高码率视频', async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response(JSON.stringify({
      code: 200,
      message: 'OK',
      tweet: {
        text: 'Excuse me？ https://t.co/demo',
        media: {
          all: [
            { type: 'photo', id: '1001', url: 'https://pbs.twimg.com/media/one.jpg' },
            {
              type: 'video',
              id: '2001',
              formats: [
                { url: 'https://video.twimg.com/video-low.mp4?tag=29', bitrate: 256000, container: 'mp4' },
                { url: 'https://video.twimg.com/video-high.mp4?tag=29', bitrate: 10368000, container: 'mp4' },
                { url: 'https://video.twimg.com/video.m3u8', container: 'm3u8' }
              ]
            }
          ]
        }
      }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const groups = await resolveImportUrls(['https://x.com/demo/status/2137994920841675004']);

  assert.equal(calls.length, 1);
  assert.equal(calls[0], 'https://api.fxtwitter.com/status/2137994920841675004');
  assert.equal(groups.length, 1);
  assert.equal(groups[0].kind, 'twitter');
  assert.equal(groups[0].title, 'Twitter Excuse me？');
  assert.deepEqual(groups[0].files.map((file) => file.url), [
    'https://pbs.twimg.com/media/one.jpg?name=orig',
    'https://video.twimg.com/video-high.mp4?tag=29'
  ]);
  assert.deepEqual(groups[0].files.map((file) => file.name), [
    'twitter-2137994920841675004-1001.jpg',
    'twitter-2137994920841675004-2001.mp4'
  ]);
});

test('resolveImportUrls 在 FxTwitter 不可用时回退到 syndication', async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('api.fxtwitter.com')) {
      return new Response('{"error":"rate limited"}', { status: 429 });
    }
    return new Response(JSON.stringify({
      text: 'fallback',
      mediaDetails: [
        { type: 'photo', id_str: '3001', media_url_https: 'https://pbs.twimg.com/media/fallback.png' },
        {
          type: 'animated_gif',
          id_str: '4001',
          video_info: { variants: [
            { url: 'https://video.twimg.com/fallback-lo.mp4', bitrate: 100, content_type: 'video/mp4' },
            { url: 'https://video.twimg.com/fallback-hi.mp4', bitrate: 900, content_type: 'video/mp4' }
          ] }
        }
      ]
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const groups = await resolveImportUrls(['https://twitter.com/demo/status/99']);

  assert.equal(calls.length, 2);
  assert.match(calls[0], /api\.fxtwitter\.com/);
  assert.match(calls[1], /cdn\.syndication\.twimg\.com/);
  assert.equal(groups[0].files.length, 2);
  assert.equal(groups[0].files[0].url, 'https://pbs.twimg.com/media/fallback.png?name=orig');
  assert.equal(groups[0].files[1].url, 'https://video.twimg.com/fallback-hi.mp4');
});

test('resolveImportUrls 在 FxTwitter 和 syndication 都失败时用 TwitterVideoDownloader 兜底并选最高清晰度', async () => {
  const calls = [];
  const homePage = '<form id="myForm" action="/download" method="post"><input type="hidden" name="csrfmiddlewaretoken" value="csrf-demo"><input type="hidden" name="gql" value="gql-demo"></form>';
  const resultPage = '<a href="https://video.twimg.com/amplify_video/9101/vid/avc1/480x270/low.mp4?tag=29" data-filename="480x270: mp4">Download 480x270</a>'
    + '<a href="https://video.twimg.com/amplify_video/9101/vid/avc1/1280x720/high.mp4?tag=29" data-filename="1280x720: mp4">Download 1280x720</a>'
    + '<a href="https://video.twimg.com/amplify_video/9102/vid/avc1/720x1280/second.mp4?tag=29" data-filename="720x1280: mp4">Download 720x1280</a>'
    + '<a href="https://evil.example/amplify_video/9102/vid/avc1/1920x1080/evil.mp4" data-filename="1920x1080: mp4">evil</a>';
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    calls.push({ url: target, method: options.method || 'GET', body: options.body || '' });
    if (target.includes('api.fxtwitter.com')) return new Response('{"code":404}', { status: 404 });
    if (target.includes('cdn.syndication.twimg.com')) return new Response('forbidden', { status: 403 });
    if (target === 'https://twittervideodownloader.com/en/') {
      return new Response(homePage, { status: 200, headers: { 'content-type': 'text/html', 'set-cookie': 'csrftoken=csrf-cookie; Path=/' } });
    }
    if (target === 'https://twittervideodownloader.com/download') {
      assert.equal(options.method, 'POST');
      assert.match(String(options.headers.cookie || ''), /csrftoken=csrf-cookie/);
      assert.match(String(options.headers['x-csrftoken'] || ''), /csrf-demo/);
      const form = new URLSearchParams(String(options.body || ''));
      assert.equal(form.get('tweet'), 'https://x.com/demo/status/2132157324391260637');
      assert.equal(form.get('gql'), 'gql-demo');
      return new Response(resultPage, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    throw new Error('unexpected fetch ' + target);
  };

  const groups = await resolveImportUrls(['https://x.com/demo/status/2132157324391260637']);

  assert.equal(calls.length, 4);
  assert.match(calls[0].url, /api\.fxtwitter\.com/);
  assert.match(calls[1].url, /cdn\.syndication\.twimg\.com/);
  assert.equal(calls[2].url, 'https://twittervideodownloader.com/en/');
  assert.equal(calls[3].url, 'https://twittervideodownloader.com/download');
  assert.equal(groups.length, 1);
  assert.equal(groups[0].title, 'Twitter 2132157324391260637');
  assert.deepEqual(groups[0].files.map((file) => file.url), [
    'https://video.twimg.com/amplify_video/9101/vid/avc1/1280x720/high.mp4?tag=29',
    'https://video.twimg.com/amplify_video/9102/vid/avc1/720x1280/second.mp4?tag=29'
  ]);
  assert.deepEqual(groups[0].files.map((file) => file.name), [
    'twitter-2132157324391260637-9101.mp4',
    'twitter-2132157324391260637-9102.mp4'
  ]);
});
