// Spec 25 §3.12: the Companion action to send a saved WebRTC source to a player
// output, from the module's action builder through the host's action dispatcher.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { buildActions, type ActionDeps } from '../packages/companion-module-pconair/src/actions';
import { webrtcSourcesSnapshot } from '../packages/companion-module-pconair/src/players';
import { createStateStore, type StateStore } from '../src/main/state';
import { createFullServer } from './_test-server';

const fakeContext = { parseVariablesInString: async (s: string) => s.replaceAll('$(test:src)', 'Cam 1') } as never;

describe('companion: webrtc_source_to_output definition', () => {
  const make = (app: Record<string, unknown>) => {
    const dispatched: Array<{ actionId: string; params: Record<string, unknown> }> = [];
    const deps: ActionDeps = {
      dispatch: async (actionId, params) => { dispatched.push({ actionId, params }); },
      gscPost: async () => ({}),
      getApp: () => app as never,
      log: () => {},
      getScriptDocs: () => [],
    };
    return { dispatched, actions: buildActions(deps) };
  };

  it('lists saved sources and player outputs as dropdowns, with Unassigned', () => {
    const { actions } = make({
      webrtcSources: [{ id: 'a', name: 'Cam 1' }],
      players: { lectern: { id: 'lectern', name: 'Lectern', status: 'online', outputs: [{ index: 0, showing: null }, { index: 1, showing: null }] } },
    });
    const [source, output] = actions.webrtc_source_to_output.options as Array<{ choices: Array<{ id: string; label: string }>; allowCustom: boolean }>;
    expect(source.choices).toEqual([{ id: 'a', label: 'Cam 1' }]);
    expect(output.choices.map((c) => c.id)).toEqual(['', 'player:lectern:0', 'player:lectern:1']);
    expect(source.allowCustom && output.allowCustom).toBe(true);
  });

  it('dispatches with variables expanded', async () => {
    const { actions, dispatched } = make({});
    await actions.webrtc_source_to_output.callback({ options: { source: '$(test:src)', output: 'player:lectern:0' } } as never, fakeContext);
    expect(dispatched).toEqual([{ actionId: 'webrtc_source_to_output', params: { source: 'Cam 1', output: 'player:lectern:0' } }]);
  });

  it('snapshot changes only when ids or names do', () => {
    expect(webrtcSourcesSnapshot(undefined)).toBe('[]');
    expect(webrtcSourcesSnapshot([{ id: 'a', name: 'A' }])).not.toBe(webrtcSourcesSnapshot([{ id: 'a', name: 'B' }]));
  });
});

describe('host action: webrtc_source_to_output', () => {
  let srv: ReturnType<typeof createFullServer>;
  let store: StateStore;
  const act = (params: Record<string, unknown>) =>
    request(srv.app).post('/api/action?operator_pin=1234').send({ action_id: 'webrtc_source_to_output', params });

  beforeEach(async () => {
    store = createStateStore();
    srv = createFullServer({ store, operatorPin: '1234', adminPin: 'supersecret', port: 0 });
    // after creation: the server loads the (empty) profile list into state at boot
    store.setState({
      players: { lectern: { id: 'lectern', name: 'Lectern', tier: 'browser', status: 'offline', address: '', rttMs: null, lastSeenAt: 0, appVersion: null, outputs: [] } },
      webrtcAllowedOrigins: ['https://vdo.ninja'],
      webrtcSources: [{ id: 'a', name: 'Cam 1', url: 'https://vdo.ninja/?view=a' }, { id: 'b', name: 'Old', url: 'https://gone.example/' }],
    });
    await srv.listen();
  });
  afterEach(() => srv.close());

  it('assigns by id or by name, releases with a blank output, refuses the rest', async () => {
    expect((await act({ source: 'a', output: 'player:lectern:0' })).status).toBe(200);
    expect(store.getState().sourceOutputs).toEqual({ a: 'player:lectern:0' });
    expect((await act({ source: 'Cam 1', output: '' })).status).toBe(200);
    expect(store.getState().sourceOutputs).toEqual({});
    expect((await act({ source: 'Cam 1', output: 'player:lectern:0' })).status).toBe(200);

    expect((await act({ source: 'nope', output: 'player:lectern:0' })).status).toBe(400);
    expect((await act({ source: 'Cam 1', output: 'display-1' })).status).toBe(400);
    const disallowed = await act({ source: 'Old', output: 'player:lectern:0' });
    expect(disallowed.status).toBe(400);
    expect(disallowed.body.error.code).toBe('WEBRTC_ORIGIN_NOT_ALLOWED');
  });
});
