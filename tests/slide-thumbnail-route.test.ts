import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createStateStore } from '../src/main/state';
import { createAuthManager } from '../src/main/auth';
import { createSlidesRouter } from '../src/main/routes/slides';
import { createSlideThumbnailStore } from '../src/main/slides/thumbnail-store';
import { createFullServer } from './_test-server';
import { makeSlidesState } from '../src/shared/types';

const PNG = 'data:image/png;base64,' + Buffer.from('hello').toString('base64');

function build() {
  const store = createStateStore();
  const thumbnails = createSlideThumbnailStore();
  const auth = createAuthManager({ operatorPin: '1234', adminPin: 'supersecret' } as never);
  const app = express();
  app.use('/api/slides', createSlidesRouter(store, auth, { windowManager: { thumbnails } as never }));
  return { app, thumbnails };
}

describe('GET /api/slides/thumbnail/:which', () => {
  let ctx: ReturnType<typeof build>;
  beforeEach(() => { ctx = build(); });

  it('204s when none captured', async () => {
    const res = await request(ctx.app).get('/api/slides/thumbnail/current?rev=0');
    expect(res.status).toBe(204);
  });

  it('serves the image bytes with a revalidating cache policy', async () => {
    ctx.thumbnails.set('current', PNG);
    const res = await request(ctx.app).get('/api/slides/thumbnail/current?rev=1');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['cache-control']).toMatch(/no-cache/);
    expect(res.body.toString()).toBe('hello');
  });

  it('redirects remote next thumbnails', async () => {
    ctx.thumbnails.set('next', 'https://example.com/n.png');
    const res = await request(ctx.app).get('/api/slides/thumbnail/next?rev=1').redirects(0);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('https://example.com/n.png');
  });

  it('404s on an unknown name', async () => {
    const res = await request(ctx.app).get('/api/slides/thumbnail/bogus');
    expect(res.status).toBe(404);
  });

  it('keeps the legacy /thumbnails endpoint', async () => {
    ctx.thumbnails.set('current', PNG);
    const res = await request(ctx.app).get('/api/slides/thumbnails');
    expect(res.body).toEqual({ current: PNG, next: null });
  });
});

describe('slides state carries revisions, not images', () => {
  it('makeSlidesState defaults revs to 0 and has no image fields', () => {
    const s = makeSlidesState({ deckId: 'd', deckTitle: 't', slideIndex: 0, slideCount: 1, isLoading: false });
    expect(s.thumbnailCurrentRev).toBe(0);
    expect(s.thumbnailNextRev).toBe(0);
    expect('thumbnailCurrent' in s).toBe(false);
  });

  it('render page loads the thumbnail by URL', async () => {
    const { app } = createFullServer({ store: createStateStore(), operatorPin: '1234', adminPin: 'supersecret' });
    const res = await request(app).get('/render/slides');
    expect(res.text).toContain('/api/slides/thumbnail/current?rev=');
    expect(res.text).not.toMatch(/thumbnailCurrent(?!Rev)/);
  });
});
